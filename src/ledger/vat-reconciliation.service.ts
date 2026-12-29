// F203: Rekonsiliasi PPN Lebih/Kurang Bayar.
// Sumber: faktur pajak (tax_invoices POSTED), faktur komersial (sales_invoices/purchase_invoices
// POSTED) untuk cek silang, setoran PPN (tax_payments POSTED), dan kompensasi lebih bayar masa
// sebelumnya (vat_reconciliations LEBIH_BAYAR). Jurnal koreksi: Dr PPN Keluaran / Cr PPN Masukan /
// Cr Utang PPN (KB) atau Dr Lebih Bayar PPN (LB).
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, postJournal, reverseJournal } from "../ledger.js";
import { isValidDateStr } from "./terms.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function validMonth(month: string | undefined): string {
  if (!month || !MONTH_RE.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
  return month;
}

function prevMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

function monthEnd(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(d).padStart(2, "0")}`;
}

function dateIso(v: string | Date): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

async function accountByCode(db: Queryable, companyId: string, code: string): Promise<{ id: string }> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0];
}

interface TaxInvoiceRow {
  number: string;
  date: string | Date;
  tax_invoice_no: string;
  partner_name: string;
  direction: string;
  dpp: string;
  ppn: string;
  creditable: boolean;
}

interface ReconRow {
  id: string;
  period: string;
  type: string;
  output: string;
  input: string;
  prior_credit: string;
  payable: string;
  journal_id: string;
  journal_number: string | null;
  void_journal_id: string | null;
  memo: string;
  status: string;
  created_at: string | Date;
}

function toReconJson(r: ReconRow) {
  return {
    id: r.id,
    period: r.period,
    type: r.type,
    output: fmt(dec(r.output)),
    input: fmt(dec(r.input)),
    priorCredit: fmt(dec(r.prior_credit)),
    payable: fmt(dec(r.payable)),
    journalId: r.journal_id,
    journalNumber: r.journal_number ?? null,
    voidJournalId: r.void_journal_id ?? null,
    memo: r.memo,
    status: r.status,
    createdAt: r.created_at,
  };
}

const RECON_SELECT = `SELECT v.id, v.period, v.type, v.output, v.input, v.prior_credit, v.payable,
       v.journal_id, j.number AS journal_number, v.void_journal_id, v.memo, v.status, v.created_at
  FROM vat_reconciliations v
  LEFT JOIN journals j ON j.id = v.journal_id`;

export async function vatReconciliation(
  db: Queryable,
  companyId: string,
  month?: string,
  priorCredit?: string | number,
) {
  const m = validMonth(month);

  // 1) Faktur pajak (NSFP) POSTED pada masa.
  const ti = await db.query<TaxInvoiceRow>(
    `SELECT number, date, tax_invoice_no, partner_name, direction, dpp, ppn, creditable
       FROM tax_invoices
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2
      ORDER BY date, number`,
    [companyId, m],
  );
  let output = 0n;
  let input = 0n;
  const outputDetail: unknown[] = [];
  const inputDetail: unknown[] = [];
  for (const row of ti.rows) {
    const ppn = dec(row.ppn);
    const item = {
      number: row.number,
      date: dateIso(row.date),
      taxInvoiceNo: row.tax_invoice_no,
      partnerName: row.partner_name,
      dpp: fmt(dec(row.dpp)),
      ppn: fmt(ppn),
      creditable: Boolean(row.creditable),
    };
    if (row.direction === "OUT") {
      output += ppn;
      outputDetail.push(item);
    } else {
      input += ppn;
      inputDetail.push(item);
    }
  }

  // 2) Faktur komersial POSTED pada masa (cek silang DPP PPN komersial vs faktur pajak).
  const sInv = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(tax_amount),0) AS total FROM sales_invoices
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2`,
    [companyId, m],
  );
  const pInv = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(tax_amount),0) AS total FROM purchase_invoices
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2`,
    [companyId, m],
  );
  const commercialOutput = dec(sInv.rows[0]?.total ?? "0");
  const commercialInput = dec(pInv.rows[0]?.total ?? "0");

  // 3) Setoran PPN pada masa (tax_payments POSTED).
  const pay = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount),0) AS total FROM tax_payments
      WHERE company_id = $1 AND status = 'POSTED' AND tax_kind = 'PPN' AND period = $2`,
    [companyId, m],
  );
  const paid = dec(pay.rows[0]?.total ?? "0");

  // 4) Kompensasi lebih bayar: eksplisit atau dari rekonsiliasi LEBIH_BAYAR bulan sebelumnya.
  let prior = 0n;
  let priorSource: string = "none";
  if (priorCredit !== undefined && priorCredit !== null && priorCredit !== "") {
    prior = dec(priorCredit);
    if (prior < 0n) throw new LedgerError("priorCredit must be non-negative", 400);
    priorSource = "manual";
  } else {
    const prev = await db.query<{ payable: string }>(
      `${RECON_SELECT}
        WHERE v.company_id = $1 AND v.period = $2 AND v.status = 'POSTED' AND v.type = 'LEBIH_BAYAR'`,
      [companyId, prevMonth(m)],
    );
    if (prev.rows.length) {
      // payable negatif pada rekonsiliasi LB; nilai kompensasi = |payable|
      prior = -dec(prev.rows[0].payable);
      if (prior > 0n) priorSource = "previous_overpayment";
    }
  }

  const payable = output - input - prior;
  const status = payable > 0n ? "KURANG_BAYAR" : payable < 0n ? "LEBIH_BAYAR" : "NOL";
  const overpayment = payable < 0n ? -payable : 0n;
  const taxPayable = payable > 0n ? payable : 0n;
  const remaining = taxPayable - paid;
  const settled = taxPayable === 0n || remaining <= 0n;

  const lines: { code: string; label: string; debit: string; credit: string }[] = [];
  const pushLine = (code: string, label: string, debit: bigint, credit: bigint) => {
    if (debit === 0n && credit === 0n) return;
    lines.push({ code, label, debit: fmt(debit), credit: fmt(credit) });
  };
  pushLine("OUTPUT", "PPN Keluaran (faktur pajak)", 0n, output);
  pushLine("INPUT", "PPN Masukan (faktur pajak)", input, 0n);
  pushLine("PRIOR_CREDIT", "Kompensasi lebih bayar masa sebelumnya", prior, 0n);
  pushLine("PAID", "Setoran PPN (SSP/PBK)", paid, 0n);
  if (taxPayable > 0n) pushLine("PAYABLE", "Kurang bayar PPN", 0n, taxPayable);
  if (overpayment > 0n) pushLine("OVERPAYMENT", "Lebih bayar PPN (kompensasi)", overpayment, 0n);

  const posted = await db.query<ReconRow>(
    `${RECON_SELECT}
      WHERE v.company_id = $1 AND v.period = $2 AND v.status = 'POSTED'`,
    [companyId, m],
  );

  return {
    month: m,
    output: fmt(output),
    input: fmt(input),
    priorCredit: fmt(prior),
    priorSource,
    paid: fmt(paid),
    payable: fmt(payable),
    status,
    overpayment: fmt(overpayment),
    remaining: fmt(remaining > 0n ? remaining : 0n),
    settled,
    taxInvoice: { output: fmt(output), input: fmt(input) },
    commercial: {
      output: fmt(commercialOutput),
      input: fmt(commercialInput),
      differenceOutput: fmt(commercialOutput - output),
      differenceInput: fmt(commercialInput - input),
      matched: commercialOutput === output && commercialInput === input,
    },
    lines,
    outputDetail,
    inputDetail,
    posted: posted.rows[0] ? toReconJson(posted.rows[0]) : null,
  };
}

export function vatReconciliationCsv(db: Queryable, companyId: string, month?: string, priorCredit?: string | number) {
  return vatReconciliation(db, companyId, month, priorCredit).then((rep) => ({
    filename: `rekonsiliasi-ppn-${rep.month}.csv`,
    header: ["Masa Pajak", "Kode", "Keterangan", "Debit", "Kredit"],
    rows: rep.lines.map((l) => [rep.month, l.code, l.label.replace(/,/g, ";"), l.debit, l.credit]),
  }));
}

export async function postVatReconciliation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    month?: string;
    date?: string;
    priorCredit?: string | number;
    memo?: string;
  },
) {
  const m = validMonth(body?.month);
  if (body?.date !== undefined && body?.date !== null && body?.date !== "" && !isValidDateStr(body.date)) {
    throw new LedgerError("Invalid date", 400);
  }
  const rep = await vatReconciliation(db, ctx.companyId, m, body?.priorCredit);
  if (rep.status === "NOL") throw new LedgerError(`No VAT payable or overpayment for ${m}`, 400);

  const dup = await db.query(
    `SELECT 1 FROM vat_reconciliations WHERE company_id = $1 AND period = $2 AND status = 'POSTED'`,
    [ctx.companyId, m],
  );
  if (dup.rows.length) throw new LedgerError(`VAT reconciliation already posted for ${m}`, 409);

  const output = dec(rep.output);
  const input = dec(rep.input);
  const prior = dec(rep.priorCredit);
  const payable = dec(rep.payable);

  const pref = await getModulePreferenceValues(db, ctx.companyId, "tax");
  const outputAcc = await accountByCode(db, ctx.companyId, String(pref.vatOutputAccount || "2110"));
  const inputAcc = await accountByCode(db, ctx.companyId, String(pref.vatInputAccount || "1150"));
  const payableAcc = await accountByCode(db, ctx.companyId, String(pref.vatPayableAccount || "2200"));
  const overAcc = await accountByCode(db, ctx.companyId, String(pref.vatOverpaymentAccount || "1160"));

  const lines: { accountId: string; debit?: string; credit?: string }[] = [];
  if (output > 0n) lines.push({ accountId: outputAcc.id, debit: fmt(output) });
  if (input > 0n) lines.push({ accountId: inputAcc.id, credit: fmt(input) });
  if (prior > 0n) lines.push({ accountId: overAcc.id, credit: fmt(prior) });
  if (payable > 0n) lines.push({ accountId: payableAcc.id, credit: fmt(payable) });
  if (payable < 0n) lines.push({ accountId: overAcc.id, debit: fmt(-payable) });

  const date = body?.date ? String(body.date) : monthEnd(m);
  const memo = typeof body?.memo === "string" && body.memo.trim()
    ? body.memo.trim()
    : `Rekonsiliasi PPN ${rep.status} masa ${m}`;
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: `PPN-RECON-${m}`,
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO vat_reconciliations
       (id, company_id, period, type, output, input, prior_credit, payable, journal_id, memo, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, ctx.companyId, m, rep.status, rep.output, rep.input, rep.priorCredit, rep.payable, journal.id, memo, ctx.userId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "vat_reconciliation",
    entityId: id,
    detail: { period: m, type: rep.status, payable: rep.payable, journal: journal.number },
  });
  const row = await db.query<ReconRow>(`${RECON_SELECT} WHERE v.id = $1 AND v.company_id = $2`, [id, ctx.companyId]);
  return toReconJson(row.rows[0]);
}

export async function listVatReconciliations(db: Queryable, companyId: string, period?: string, status?: string) {
  const where = ["v.company_id = $1"];
  const params: unknown[] = [companyId];
  if (period) {
    if (!MONTH_RE.test(period)) throw new LedgerError("period must be YYYY-MM", 400);
    params.push(period);
    where.push(`v.period = $${params.length}`);
  }
  if (status) {
    if (status !== "POSTED" && status !== "VOID") throw new LedgerError("Invalid status", 400);
    params.push(status);
    where.push(`v.status = $${params.length}`);
  }
  const r = await db.query<ReconRow>(
    `${RECON_SELECT} WHERE ${where.join(" AND ")} ORDER BY v.period DESC, v.created_at DESC`,
    params,
  );
  return { data: r.rows.map(toReconJson) };
}

export async function voidVatReconciliation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<ReconRow>(`${RECON_SELECT} WHERE v.id = $1 AND v.company_id = $2`, [id, ctx.companyId]);
  if (!r.rows.length) throw new LedgerError("VAT reconciliation not found", 404);
  const cur = r.rows[0];
  if (cur.status === "VOID") throw new LedgerError("VAT reconciliation already voided", 409);
  const rev = await reverseJournal(db, ctx.companyId, cur.journal_id, {
    userId: ctx.userId,
    memo: `Reversal of VAT reconciliation ${cur.period}`,
  });
  await db.query(
    `UPDATE vat_reconciliations SET status = 'VOID', void_journal_id = $1 WHERE id = $2 AND company_id = $3`,
    [rev.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "vat_reconciliation",
    entityId: id,
    detail: { period: cur.period, reversal: rev.number },
  });
  const out = await db.query<ReconRow>(`${RECON_SELECT} WHERE v.id = $1 AND v.company_id = $2`, [id, ctx.companyId]);
  return toReconJson(out.rows[0]);
}
