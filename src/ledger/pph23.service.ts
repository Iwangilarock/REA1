import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { parseBranchFilter, resolveTaxBranchId } from "./tax-branch.js";
import { isValidDateStr } from "./terms.js";
import { pph21Annual } from "./pph21.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

// F215: daftar kode objek pajak PPh 23 (format DJP XX-XXX-XX).
export const PPH23_OBJECT_CODES = [
  { code: "24-102-01", name: "Sewa dan penghasilan lain sehubungan dengan penggunaan harta" },
  { code: "24-103-01", name: "Bunga (kecuali bunga deposito/tabungan dan obligasi)" },
  { code: "24-104-01", name: "Jasa Teknik" },
  { code: "24-104-02", name: "Jasa Manajemen" },
  { code: "24-104-03", name: "Jasa Konsultan" },
  { code: "24-104-04", name: "Jasa Lainnya" },
  { code: "24-104-05", name: "Jasa Katering / Tata Boga" },
  { code: "24-104-06", name: "Jasa Pengangkutan / Ekspedisi" },
  { code: "24-104-07", name: "Jasa Pelayanan Pelabuhan" },
  { code: "24-105-01", name: "Dividen" },
  { code: "24-106-01", name: "Royalti" },
];
const OBJECT_CODE_RE = /^\d{2}-\d{3}-\d{2}$/;

export function normalizeObjectCode(v: unknown): string {
  const code = typeof v === "string" ? v.trim() : "";
  if (code && !OBJECT_CODE_RE.test(code)) throw new LedgerError("Invalid taxObjectCode (format XX-XXX-XX)", 400);
  return code;
}

// F230: label objek pajak dari kumpulan kode baris (untuk bukti potong otomatis).
export function pph23ObjectLabel(codes: string[]): { taxObject: string; taxObjectCode: string } {
  const uniq = [...new Set(codes.filter(Boolean))];
  if (uniq.length === 0) return { taxObject: "PPh 23", taxObjectCode: "" };
  if (uniq.length > 1) return { taxObject: "Berbagai objek PPh 23", taxObjectCode: "" };
  const code = uniq[0];
  const found = PPH23_OBJECT_CODES.find((o) => o.code === code);
  return { taxObject: found ? found.name : "PPh 23", taxObjectCode: code };
}

// F230: tarif (persen, 4 desimal) dari base & amount berskala 1e4.
export function pph23RateFromAmount(base: bigint, amount: bigint): bigint {
  if (base <= 0n) return 0n;
  return (amount * 1_000_000n) / base;
}

async function accountByCode(db: Queryable, companyId: string, code: string): Promise<{ id: string; type: string }> {
  const r = await db.query<{ id: string; type: string }>(
    `SELECT id, type FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0];
}

const WITHHOLDING_SELECT = `SELECT w.id, w.number, w.date, w.type, w.counterpart_name, w.contact_id,
       w.tax_object, w.tax_object_code, w.base_amount, w.rate, w.amount,
       w.expense_account_id, ea.name AS expense_account_name,
       w.revenue_account_id, ra.name AS revenue_account_name,
       w.bank_account_id, ba.name AS bank_account_name,
       w.journal_id, j.number AS journal_number, w.note, w.status,
       w.void_journal_id, w.created_at,
       w.certificate_number, w.source_type, w.source_id, w.auto_generated
  FROM pph23_withholdings w
  LEFT JOIN accounts ea ON ea.id = w.expense_account_id
  LEFT JOIN accounts ra ON ra.id = w.revenue_account_id
  LEFT JOIN bank_accounts ba ON ba.id = w.bank_account_id
  LEFT JOIN journals j ON j.id = w.journal_id`;

interface WithholdingRow {
  id: string; number: string; date: string | Date; type: string;
  counterpart_name: string; contact_id: string | null; tax_object: string; tax_object_code: string;
  base_amount: string; rate: string; amount: string;
  expense_account_id: string | null; expense_account_name: string | null;
  revenue_account_id: string | null; revenue_account_name: string | null;
  bank_account_id: string; bank_account_name: string | null;
  journal_id: string; journal_number: string | null; note: string;
  status: string; void_journal_id: string | null; created_at: string | Date;
  certificate_number: string; source_type: string; source_id: string | null; auto_generated: boolean;
}

function withholdingJson(r: WithholdingRow) {
  return {
    id: r.id,
    number: r.number,
    date: dateOnly(r.date),
    type: r.type,
    counterpartName: r.counterpart_name,
    contactId: r.contact_id,
    taxObject: r.tax_object,
    taxObjectCode: r.tax_object_code ?? "",
    baseAmount: fmt(dec(r.base_amount)),
    rate: fmt(dec(r.rate)),
    amount: fmt(dec(r.amount)),
    expenseAccount: r.expense_account_name ?? null,
    revenueAccount: r.revenue_account_name ?? null,
    bankAccount: r.bank_account_name ?? null,
    journalId: r.journal_id,
    journalNumber: r.journal_number ?? null,
    note: r.note,
    status: r.status,
    voidJournalId: r.void_journal_id,
    certificateNumber: r.certificate_number,
    sourceType: r.source_type,
    sourceId: r.source_id,
    autoGenerated: r.auto_generated,
    createdAt: r.created_at,
  };
}

async function getWithholdingRow(db: Queryable, companyId: string, id: string): Promise<WithholdingRow> {
  const r = await db.query<WithholdingRow>(
    `${WITHHOLDING_SELECT} WHERE w.id = $1 AND w.company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("PPh 23 withholding not found", 404);
  return r.rows[0];
}

export async function listPph23Withholdings(
  db: Queryable,
  companyId: string,
  q: { month?: string; type?: string } = {},
) {
  const where = ["w.company_id = $1"];
  const params: unknown[] = [companyId];
  if (q.month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(q.month)) throw new LedgerError("month must be YYYY-MM", 400);
    params.push(q.month);
    where.push(`to_char(w.date,'YYYY-MM') = $${params.length}`);
  }
  if (q.type) {
    if (q.type !== "WITHHELD" && q.type !== "RECEIVED") throw new LedgerError("Invalid type", 400);
    params.push(q.type);
    where.push(`w.type = $${params.length}`);
  }
  const r = await db.query<WithholdingRow>(
    `${WITHHOLDING_SELECT} WHERE ${where.join(" AND ")} ORDER BY w.date DESC, w.number DESC`,
    params,
  );
  let totalBase = 0n;
  let totalAmount = 0n;
  const data = r.rows.map((row) => {
    totalBase += dec(row.base_amount);
    totalAmount += dec(row.amount);
    return withholdingJson(row);
  });
  return { data, total: { baseAmount: fmt(totalBase), amount: fmt(totalAmount) } };
}

export async function getPph23Withholding(db: Queryable, companyId: string, id: string) {
  return withholdingJson(await getWithholdingRow(db, companyId, id));
}

export async function createPph23Withholding(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    type?: string;
    counterpartName?: string;
    contactId?: string | null;
    taxObject?: string;
    taxObjectCode?: string;
    baseAmount?: string | number;
    rate?: string | number;
    expenseAccountId?: string | null;
    revenueAccountId?: string | null;
    bankAccountId?: string;
    note?: string;
    branchId?: string | null;
  },
) {
  const date = body?.date;
  if (!date || !isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  const branchId = await resolveTaxBranchId(db, ctx.companyId, body?.branchId);
  const type = body?.type;
  if (type !== "WITHHELD" && type !== "RECEIVED") throw new LedgerError("Invalid type", 400);
  const counterpartName = typeof body?.counterpartName === "string" ? body.counterpartName.trim() : "";
  if (!counterpartName) throw new LedgerError("counterpartName required", 400);
  const taxObject = typeof body?.taxObject === "string" ? body.taxObject.trim() : "";
  if (!taxObject) throw new LedgerError("taxObject required", 400);
  const taxObjectCode = normalizeObjectCode(body?.taxObjectCode);

  if (body?.baseAmount === undefined || body?.baseAmount === null || body?.baseAmount === "") {
    throw new LedgerError("baseAmount required", 400);
  }
  const baseAmount = dec(body.baseAmount);
  if (baseAmount <= 0n) throw new LedgerError("baseAmount must be greater than 0", 400);

  let rate: bigint;
  if (body?.rate !== undefined && body?.rate !== null && body?.rate !== "") {
    rate = dec(body.rate);
  } else {
    const t = await db.query<{ rate: string }>(
      `SELECT rate FROM taxes WHERE company_id = $1 AND kind = 'PPH23' AND is_active = true ORDER BY code LIMIT 1`,
      [ctx.companyId],
    );
    rate = t.rows.length ? dec(t.rows[0].rate) : dec("2");
  }
  if (rate <= 0n || rate > dec("100")) {
    throw new LedgerError("rate must be greater than 0 and at most 100", 400);
  }

  const amount = (baseAmount * rate) / 1_000_000n;

  let contactId: string | null = null;
  if (body?.contactId !== undefined && body?.contactId !== null && body?.contactId !== "") {
    const c = await db.query(`SELECT 1 FROM contacts WHERE id = $1 AND company_id = $2`, [body.contactId, ctx.companyId]);
    if (!c.rows.length) throw new LedgerError("Contact not found", 400);
    contactId = body.contactId;
  }

  if (!body?.bankAccountId) throw new LedgerError("Bank account not found", 400);
  const bankRes = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  const bank = bankRes.rows[0];
  if (!bank) throw new LedgerError("Bank account not found", 400);

  const taxAccount = await accountByCode(db, ctx.companyId, String((await getModulePreferenceValues(db, ctx.companyId, "tax")).pphPayableAccount || "2200"));
  let expenseAccountId: string | null = null;
  let revenueAccountId: string | null = null;
  const lines: { accountId: string; debit?: string; credit?: string }[] = [];
  let memo: string;

  if (type === "WITHHELD") {
    const exp = body.expenseAccountId
      ? await db.query<{ id: string; type: string }>(
          `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
          [body.expenseAccountId, ctx.companyId],
        )
      : { rows: [] as { id: string; type: string }[] };
    if (!exp.rows.length || exp.rows[0].type !== "EXPENSE") {
      throw new LedgerError("Expense account must be an EXPENSE account", 400);
    }
    expenseAccountId = exp.rows[0].id;
    const net = baseAmount - amount;
    lines.push({ accountId: expenseAccountId, debit: fmt(baseAmount) });
    lines.push({ accountId: taxAccount.id, credit: fmt(amount) });
    if (net > 0n) lines.push({ accountId: bank.account_id, credit: fmt(net) });
    memo = `PPh 23 dipotong ${counterpartName} - ${taxObject}`;
  } else {
    let rev: { id: string; type: string } | undefined;
    if (body.revenueAccountId) {
      const r = await db.query<{ id: string; type: string }>(
        `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
        [body.revenueAccountId, ctx.companyId],
      );
      rev = r.rows[0];
      if (!rev) throw new LedgerError("Revenue account not found", 400);
    } else {
      const r = await db.query<{ id: string; type: string }>(
        `SELECT id, type FROM accounts WHERE company_id = $1 AND code = '4100'`,
        [ctx.companyId],
      );
      rev = r.rows[0];
      if (!rev) throw new LedgerError("Revenue account not found", 400);
    }
    if (rev.type !== "REVENUE") throw new LedgerError("Revenue account must be a REVENUE account", 400);
    revenueAccountId = rev.id;
    const prepaid = await accountByCode(db, ctx.companyId, String((await getModulePreferenceValues(db, ctx.companyId, "tax")).pphPrepaidAccount || "1160"));
    const received = baseAmount - amount;
    if (received > 0n) lines.push({ accountId: bank.account_id, debit: fmt(received) });
    lines.push({ accountId: prepaid.id, debit: fmt(amount) });
    lines.push({ accountId: revenueAccountId, credit: fmt(baseAmount) });
    memo = `PPh 23 dipotong pihak lain ${counterpartName} - ${taxObject}`;
  }

  const number = await nextNumber(db, ctx.companyId, "BP23", "pph23_withholdings", undefined, ctx.userId);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: number,
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO pph23_withholdings
       (id, company_id, number, date, type, counterpart_name, contact_id, tax_object, tax_object_code,
        base_amount, rate, amount, expense_account_id, revenue_account_id, bank_account_id,
        journal_id, note, branch_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [
      id, ctx.companyId, number, date, type, counterpartName, contactId, taxObject, taxObjectCode,
      fmt(baseAmount), fmt(rate), fmt(amount), expenseAccountId, revenueAccountId,
      bank.id, journal.id, typeof body?.note === "string" ? body.note : "", branchId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "pph23_withholding",
    entityId: id,
    detail: { number, journal: journal.number, type, amount: fmt(amount) },
  });
  return withholdingJson(await getWithholdingRow(db, ctx.companyId, id));
}

export async function voidPph23Withholding(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getWithholdingRow(db, ctx.companyId, id);
  if (cur.status === "VOID") throw new LedgerError("PPh 23 withholding already voided", 409);
  if (cur.auto_generated) {
    throw new LedgerError("Auto-generated withholding must be voided from its source document", 400);
  }
  const j = await db.query<{ date: string | Date }>(
    `SELECT date FROM journals WHERE id = $1 AND company_id = $2`,
    [cur.journal_id, ctx.companyId],
  );
  const date = j.rows[0] ? dateOnly(j.rows[0].date) ?? undefined : undefined;
  const rev = await reverseJournal(db, ctx.companyId, cur.journal_id, {
    userId: ctx.userId,
    date,
    memo: `Reversal of PPh 23 withholding ${cur.number}`,
  });
  await db.query(
    `UPDATE pph23_withholdings SET status = 'VOID', void_journal_id = $1 WHERE id = $2 AND company_id = $3`,
    [rev.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "pph23_withholding",
    entityId: id,
    detail: { number: cur.number, reversal: rev.number },
  });
  return withholdingJson(await getWithholdingRow(db, ctx.companyId, id));
}

// ------------------------------------------------------------ reports

function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function currentYear(): string {
  return new Date().toISOString().slice(0, 4);
}

function validMonth(month: string | undefined): string {
  const m = month && month !== "" ? month : currentMonth();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new LedgerError("month must be YYYY-MM", 400);
  return m;
}

export async function pph23Return(db: Queryable, companyId: string, month?: string, branchId?: string) {
  const m = validMonth(month);
  // F231: filter cabang (branch_id pada pph23_withholdings).
  const br = parseBranchFilter(branchId);
  const params: unknown[] = [companyId, m];
  let branchCond = "";
  if (br) { params.push(br); branchCond = ` AND branch_id = $${params.length}`; }
  const r = await db.query<{
    type: string; counterpart_name: string; tax_object: string;
    count: number; base_amount: string; amount: string;
  }>(
    `SELECT type, counterpart_name, tax_object, count(*)::int AS count,
            COALESCE(SUM(base_amount),0) AS base_amount,
            COALESCE(SUM(amount),0) AS amount
       FROM pph23_withholdings
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2${branchCond}
      GROUP BY type, counterpart_name, tax_object
      ORDER BY type, counterpart_name, tax_object`,
    params,
  );
  let withheldBase = 0n;
  let withheldAmount = 0n;
  let receivedBase = 0n;
  let receivedAmount = 0n;
  const rows = r.rows.map((row) => {
    const base = dec(row.base_amount);
    const amount = dec(row.amount);
    if (row.type === "WITHHELD") {
      withheldBase += base;
      withheldAmount += amount;
    } else {
      receivedBase += base;
      receivedAmount += amount;
    }
    return {
      type: row.type,
      counterpartName: row.counterpart_name,
      taxObject: row.tax_object,
      count: row.count,
      baseAmount: fmt(base),
      amount: fmt(amount),
    };
  });
  return {
    month: m,
    branchId: br ?? null,
    rows,
    totals: {
      withheld: { baseAmount: fmt(withheldBase), amount: fmt(withheldAmount) },
      received: { baseAmount: fmt(receivedBase), amount: fmt(receivedAmount) },
      baseAmount: fmt(withheldBase + receivedBase),
      amount: fmt(withheldAmount + receivedAmount),
    },
  };
}

function effectiveRate(base: string, amount: string): string {
  const b = Number(base);
  const a = Number(amount);
  if (!b) return "0";
  const pct = (a / b) * 100;
  return String(Number(pct.toFixed(4)));
}

export async function pph23ReturnCsv(db: Queryable, companyId: string, month?: string, branchId?: string) {
  const rep = await pph23Return(db, companyId, month, branchId);
  return {
    filename: `pph23-return-${rep.month}.csv`,
    header: ["Bulan", "Jenis", "Nama Pemotong/Dipotong", "Objek Pajak", "Jumlah", "Dasar", "Tarif", "PPh 23"],
    rows: rep.rows.map((row) => [
      rep.month,
      row.type,
      row.counterpartName,
      row.taxObject,
      row.count,
      row.baseAmount,
      effectiveRate(row.baseAmount, row.amount),
      row.amount,
    ]),
  };
}

export async function pph23ItemLines(db: Queryable, companyId: string, month?: string, direction?: string) {
  const m = validMonth(month);
  // F229: direction PURCHASE = PPh 23 dipotong atas faktur pembelian (lawan = pemasok); default SALES.
  const dir = direction === undefined || direction === "" ? "SALES" : String(direction).toUpperCase();
  if (dir !== "SALES" && dir !== "PURCHASE") throw new LedgerError("direction must be SALES or PURCHASE", 400);
  const r = dir === "PURCHASE"
    ? await db.query<{
        invoice_number: string; date: string | Date; counterpart_name: string; description: string;
        amount: string; pph23_object_code: string; pph23_rate: string | null; pph23_base: string; pph23_amount: string;
      }>(
        `SELECT pi.number AS invoice_number, pi.date, pi.supplier_name AS counterpart_name, pil.description,
                pil.amount, pil.pph23_object_code, pil.pph23_rate, pil.pph23_base, pil.pph23_amount
           FROM purchase_invoice_lines pil
           JOIN purchase_invoices pi ON pi.id = pil.invoice_id AND pi.company_id = pil.company_id
          WHERE pil.company_id = $1 AND pi.status = 'POSTED' AND pil.pph23_amount > 0
            AND to_char(pi.date,'YYYY-MM') = $2
          ORDER BY pi.date, pi.number, pil.id`,
        [companyId, m],
      )
    : await db.query<{
        invoice_number: string; date: string | Date; counterpart_name: string; description: string;
        amount: string; pph23_object_code: string; pph23_rate: string | null; pph23_base: string; pph23_amount: string;
      }>(
        `SELECT si.number AS invoice_number, si.date, si.customer_name AS counterpart_name, sil.description,
                sil.amount, sil.pph23_object_code, sil.pph23_rate, sil.pph23_base, sil.pph23_amount
           FROM sales_invoice_lines sil
           JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
          WHERE sil.company_id = $1 AND si.status = 'POSTED' AND sil.pph23_amount > 0
            AND to_char(si.date,'YYYY-MM') = $2
          ORDER BY si.date, si.number, sil.id`,
        [companyId, m],
      );
  let totalBase = 0n;
  let totalAmount = 0n;
  const byCodeMap = new Map<string, { objectCode: string; count: number; baseAmount: bigint; amount: bigint }>();
  const rows = r.rows.map((row) => {
    const base = dec(row.pph23_base);
    const amount = dec(row.pph23_amount);
    totalBase += base;
    totalAmount += amount;
    const cur = byCodeMap.get(row.pph23_object_code) ?? { objectCode: row.pph23_object_code, count: 0, baseAmount: 0n, amount: 0n };
    cur.count += 1;
    cur.baseAmount += base;
    cur.amount += amount;
    byCodeMap.set(row.pph23_object_code, cur);
    return {
      invoiceNumber: row.invoice_number,
      date: dateOnly(row.date),
      customerName: row.counterpart_name,
      counterpartName: row.counterpart_name,
      description: row.description,
      lineAmount: fmt(dec(row.amount)),
      objectCode: row.pph23_object_code,
      rate: row.pph23_rate !== null && row.pph23_rate !== undefined ? fmt(dec(row.pph23_rate)) : "",
      baseAmount: fmt(base),
      amount: fmt(amount),
    };
  });
  const byCode = [...byCodeMap.values()]
    .sort((a, b) => a.objectCode.localeCompare(b.objectCode))
    .map((c) => ({
      objectCode: c.objectCode,
      count: c.count,
      baseAmount: fmt(c.baseAmount),
      amount: fmt(c.amount),
    }));
  return {
    month: m,
    direction: dir,
    count: rows.length,
    rows,
    byCode,
    totals: { baseAmount: fmt(totalBase), amount: fmt(totalAmount) },
  };
}

export async function pph23ItemLinesCsv(db: Queryable, companyId: string, month?: string, direction?: string) {
  const rep = await pph23ItemLines(db, companyId, month, direction);
  return {
    filename: `pph23-item-lines-${rep.direction.toLowerCase()}-${rep.month}.csv`,
    header: ["Bulan", "Nomor Faktur", "Tanggal", rep.direction === "PURCHASE" ? "Pemasok" : "Pelanggan", "Deskripsi", "Nilai Baris", "Kode Objek", "Tarif", "DPP PPh 23", "PPh 23"],
    rows: rep.rows.map((row) => [
      rep.month,
      row.invoiceNumber,
      row.date,
      row.customerName,
      row.description,
      row.lineAmount,
      row.objectCode,
      row.rate,
      row.baseAmount,
      row.amount,
    ]),
  };
}

export async function pph21Summary(db: Queryable, companyId: string, year?: string) {
  const y = year && year !== "" ? year : currentYear();
  if (!/^\d{4}$/.test(y)) throw new LedgerError("year must be YYYY", 400);
  const r = await db.query<{
    employee_id: string; employee_name: string; npwp: string; ptkp_status: string;
    months: number; gross: string; pph21: string; pension_contribution: string; bpjs_health: string; net: string;
  }>(
    `SELECT p.employee_id, e.name AS employee_name, e.npwp, e.ptkp_status,
            count(DISTINCT p.period)::int AS months,
            COALESCE(SUM(p.gross),0) AS gross,
            COALESCE(SUM(p.pph21),0) AS pph21,
            COALESCE(SUM(p.pension_contribution),0) AS pension_contribution,
            COALESCE(SUM(p.bpjs_health),0) AS bpjs_health,
            COALESCE(SUM(p.net),0) AS net
       FROM payrolls p
       JOIN employees e ON e.id = p.employee_id
      WHERE p.company_id = $1 AND p.period LIKE $2
        AND COALESCE(p.status, 'POSTED') <> 'VOID'
      GROUP BY p.employee_id, e.name, e.npwp, e.ptkp_status
      ORDER BY e.name`,
    [companyId, `${y}-%`],
  );
  let totalGross = 0n;
  let totalPph = 0n;
  let totalPension = 0n;
  let totalBpjs = 0n;
  let totalNet = 0n;
  const rows = r.rows.map((row) => {
    const gross = dec(row.gross);
    const pph = dec(row.pph21);
    const pn = dec(row.pension_contribution);
    const bp = dec(row.bpjs_health);
    const net = dec(row.net);
    totalGross += gross;
    totalPph += pph;
    totalPension += pn;
    totalBpjs += bp;
    totalNet += net;
    return {
      employeeId: row.employee_id,
      employeeName: row.employee_name,
      npwp: row.npwp,
      ptkpStatus: row.ptkp_status,
      months: row.months,
      gross: fmt(gross),
      pph21: fmt(pph),
      pensionContribution: fmt(pn),
      bpjsHealth: fmt(bp),
      net: fmt(net),
    };
  });
  return {
    year: y,
    rows,
    total: {
      gross: fmt(totalGross),
      pph21: fmt(totalPph),
      pensionContribution: fmt(totalPension),
      bpjsHealth: fmt(totalBpjs),
      net: fmt(totalNet),
    },
  };
}

export async function pph21SummaryCsv(db: Queryable, companyId: string, year?: string) {
  const rep = await pph21Summary(db, companyId, year);
  return {
    filename: `pph21-summary-${rep.year}.csv`,
    header: ["Tahun", "Nama", "NPWP", "PTKP", "Bulan", "Bruto", "PPh 21", "Iuran Pensiun", "BPJS Kesehatan", "Neto"],
    rows: rep.rows.map((row) => [
      rep.year,
      row.employeeName,
      row.npwp,
      row.ptkpStatus,
      row.months,
      row.gross,
      row.pph21,
      row.pensionContribution,
      row.bpjsHealth,
      row.net,
    ]),
  };
}

// Form 1721-A1 per employee per year: annual PPh 21 recomputed from posted payrolls.
export async function pph211721a1(db: Queryable, companyId: string, year?: string) {
  const y = year && year !== "" ? year : currentYear();
  if (!/^\d{4}$/.test(y)) throw new LedgerError("year must be YYYY", 400);
  const company = await db.query<{ npwp: string; name: string }>(
    `SELECT COALESCE(cs.npwp, '') AS npwp, COALESCE(c.name, '') AS name
       FROM companies c LEFT JOIN company_settings cs ON cs.company_id = c.id
      WHERE c.id = $1`,
    [companyId],
  );
  const r = await db.query<{
    employee_id: string; employee_name: string; npwp: string; position: string; ptkp_status: string;
    months: number; gross: string; pph21: string; pension_contribution: string; bpjs_health: string; net: string;
  }>(
    `SELECT p.employee_id, e.name AS employee_name, e.npwp, e.position, e.ptkp_status,
            count(DISTINCT p.period)::int AS months,
            COALESCE(SUM(p.gross),0) AS gross,
            COALESCE(SUM(p.pph21),0) AS pph21,
            COALESCE(SUM(p.pension_contribution),0) AS pension_contribution,
            COALESCE(SUM(p.bpjs_health),0) AS bpjs_health,
            COALESCE(SUM(p.net),0) AS net
       FROM payrolls p
       JOIN employees e ON e.id = p.employee_id
      WHERE p.company_id = $1 AND p.period LIKE $2
        AND COALESCE(p.status, 'POSTED') <> 'VOID'
      GROUP BY p.employee_id, e.name, e.npwp, e.position, e.ptkp_status
      ORDER BY e.name`,
    [companyId, `${y}-%`],
  );
  let totalGross = 0n;
  let totalWithheld = 0n;
  let totalTax = 0n;
  const rows = r.rows.map((row) => {
    const gross = dec(row.gross);
    const withheld = dec(row.pph21);
    const pension = dec(row.pension_contribution);
    const bpjs = dec(row.bpjs_health);
    const annual = pph21Annual(fmt(gross), row.ptkp_status, fmt(pension));
    const tax = BigInt(annual.tax) * 10000n;
    const diff = tax - withheld;
    totalGross += gross;
    totalWithheld += withheld;
    totalTax += tax;
    return {
      employee_id: row.employee_id,
      employee_name: row.employee_name,
      npwp: row.npwp,
      position: row.position,
      ptkp_status: row.ptkp_status,
      months: row.months,
      gross: fmt(gross),
      biaya_jabatan: fmt(BigInt(annual.biayaJabatan) * 10000n),
      pension_contribution: fmt(pension),
      bpjs_health: fmt(bpjs),
      ptkp: fmt(BigInt(annual.ptkp) * 10000n),
      pkp: fmt(BigInt(annual.pkp) * 10000n),
      tax_withheld: fmt(withheld),
      tax_annual: fmt(tax),
      tax_difference: fmt(diff),
      net: fmt(dec(row.net)),
    };
  });
  return {
    year: y,
    company: { name: company.rows[0]?.name ?? "", npwp: company.rows[0]?.npwp ?? "" },
    rows,
    total: {
      gross: fmt(totalGross),
      tax_withheld: fmt(totalWithheld),
      tax_annual: fmt(totalTax),
      tax_difference: fmt(totalTax - totalWithheld),
    },
  };
}

export async function pph211721a1Csv(db: Queryable, companyId: string, year?: string) {
  const rep = await pph211721a1(db, companyId, year);
  return {
    filename: `1721-A1-${rep.year}.csv`,
    header: [
      "Tahun", "NPWP", "Nama", "Jabatan", "PTKP", "Masa Kerja (Bulan)", "Bruto", "Biaya Jabatan",
      "Iuran Pensiun", "BPJS Kesehatan", "PTKP (Rp)", "PKP", "PPh 21 Disetor", "PPh 21 Terutang", "Selisih",
    ],
    rows: rep.rows.map((row) => [
      rep.year,
      row.npwp,
      row.employee_name,
      row.position,
      row.ptkp_status,
      row.months,
      row.gross,
      row.biaya_jabatan,
      row.pension_contribution,
      row.bpjs_health,
      row.ptkp,
      row.pkp,
      row.tax_withheld,
      row.tax_annual,
      row.tax_difference,
    ]),
  };
}

// F233: Rincian Formulir 1721-A1 per pegawai (bukti potong pegawai tetap tahunan) + CSV.
const UUID_RE_233 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function pph211721a1Detail(db: Queryable, companyId: string, year: string | undefined, employeeId: string) {
  const y = year && year !== "" ? year : currentYear();
  if (!/^\d{4}$/.test(y)) throw new LedgerError("year must be YYYY", 400);
  if (!employeeId || !UUID_RE_233.test(employeeId)) throw new LedgerError("employeeId must be a valid UUID", 400);
  const emp = await db.query<{
    id: string; name: string; npwp: string; position: string; ptkp_status: string;
    address: string; id_number: string;
  }>(
    `SELECT id, name, npwp, position, ptkp_status,
            COALESCE(address, '') AS address, COALESCE(id_number, '') AS id_number
       FROM employees WHERE id = $1 AND company_id = $2`,
    [employeeId, companyId],
  );
  if (!emp.rows.length) throw new LedgerError("Employee not found", 404);
  const company = await db.query<{ npwp: string; name: string; address: string }>(
    `SELECT COALESCE(cs.npwp, '') AS npwp, COALESCE(c.name, '') AS name, COALESCE(cs.address, '') AS address
       FROM companies c LEFT JOIN company_settings cs ON cs.company_id = c.id
      WHERE c.id = $1`,
    [companyId],
  );
  const r = await db.query<{
    id: string; number: string; date: string | Date; period: string;
    gross: string; pph21: string; pension_contribution: string; bpjs_health: string; net: string;
  }>(
    `SELECT id, number, date, period, gross, pph21, pension_contribution, bpjs_health, net
       FROM payrolls
      WHERE company_id = $1 AND employee_id = $2 AND period LIKE $3
        AND COALESCE(status, 'POSTED') <> 'VOID'
      ORDER BY period, date, number`,
    [companyId, employeeId, `${y}-%`],
  );
  if (!r.rows.length) throw new LedgerError("No payroll for employee in year", 404);
  let gross = 0n, withheld = 0n, pension = 0n, bpjs = 0n, net = 0n;
  const months = r.rows.map((row) => {
    const g = dec(row.gross), p = dec(row.pph21), pn = dec(row.pension_contribution);
    const bp = dec(row.bpjs_health), n = dec(row.net);
    gross += g; withheld += p; pension += pn; bpjs += bp; net += n;
    return {
      month: Number(row.period.slice(5, 7)),
      period: row.period,
      number: row.number,
      date: dateOnly(row.date) ?? "",
      gross: fmt(g),
      pph21: fmt(p),
      pension_contribution: fmt(pn),
      bpjs_health: fmt(bp),
      net: fmt(n),
    };
  });
  const annual = pph21Annual(fmt(gross), emp.rows[0].ptkp_status, fmt(pension));
  const tax = BigInt(annual.tax) * 10000n;
  const biayaJabatan = BigInt(annual.biayaJabatan) * 10000n;
  const ptkpValue = BigInt(annual.ptkp) * 10000n;
  const pkpValue = BigInt(annual.pkp) * 10000n;
  return {
    form: "1721-A1",
    year: y,
    company: {
      name: company.rows[0]?.name ?? "",
      npwp: company.rows[0]?.npwp ?? "",
      address: company.rows[0]?.address ?? "",
    },
    employee: {
      id: emp.rows[0].id,
      name: emp.rows[0].name,
      npwp: emp.rows[0].npwp,
      id_number: emp.rows[0].id_number,
      position: emp.rows[0].position,
      address: emp.rows[0].address,
      ptkp_status: emp.rows[0].ptkp_status,
    },
    months,
    summary: {
      months: months.length,
      gross: fmt(gross),
      biaya_jabatan: fmt(biayaJabatan),
      pension_contribution: fmt(pension),
      bpjs_health: fmt(bpjs),
      net_income: fmt(gross - biayaJabatan - pension),
      ptkp: fmt(ptkpValue),
      pkp: fmt(pkpValue),
      tax_withheld: fmt(withheld),
      tax_annual: fmt(tax),
      tax_difference: fmt(tax - withheld),
      net: fmt(net),
    },
  };
}

export async function pph211721a1DetailCsv(db: Queryable, companyId: string, year: string | undefined, employeeId: string) {
  const rep = await pph211721a1Detail(db, companyId, year, employeeId);
  const s = rep.summary;
  const header = [
    "Formulir", "Tahun Pajak", "NPWP Pemberi Kerja", "Nama Pemberi Kerja", "Nama Pegawai",
    "NPWP Pegawai", "NIK Pegawai", "Jabatan", "Alamat", "Status PTKP", "Masa Kerja (Bulan)",
    "Penghasilan Bruto", "Biaya Jabatan", "Iuran Pensiun", "BPJS Kesehatan", "Penghasilan Neto",
    "PTKP", "PKP", "PPh 21 Dipotong", "PPh 21 Terutang", "Selisih", "Neto",
  ];
  const rows: (string | number)[][] = [
    [
      rep.form, rep.year, rep.company.npwp, rep.company.name, rep.employee.name,
      rep.employee.npwp, rep.employee.id_number, rep.employee.position, rep.employee.address,
      rep.employee.ptkp_status, s.months, s.gross, s.biaya_jabatan, s.pension_contribution,
      s.bpjs_health, s.net_income, s.ptkp, s.pkp, s.tax_withheld, s.tax_annual, s.tax_difference, s.net,
    ],
    [],
    ["Masa", "Nomor", "Tanggal", "Bruto", "PPh 21", "Iuran Pensiun", "BPJS Kesehatan", "Neto"],
    ...rep.months.map((m) => [
      m.period, m.number, m.date, m.gross, m.pph21, m.pension_contribution, m.bpjs_health, m.net,
    ]),
  ];
  return { filename: `1721-A1-${rep.year}-${rep.employee.npwp || rep.employee.id.slice(0, 8)}.csv`, header, rows };
}

// F46: Form 1721 Tahunan (SPT Tahunan PPh 21) — rekap bulanan + lampiran 1721-I.
export async function pph21Form1721(db: Queryable, companyId: string, year?: string) {
  const y = year && year !== "" ? year : currentYear();
  if (!/^\d{4}$/.test(y)) throw new LedgerError("year must be YYYY", 400);
  const company = await db.query<{ npwp: string; name: string; address: string }>(
    `SELECT COALESCE(cs.npwp, '') AS npwp, COALESCE(c.name, '') AS name, COALESCE(cs.address, '') AS address
       FROM companies c LEFT JOIN company_settings cs ON cs.company_id = c.id
      WHERE c.id = $1`,
    [companyId],
  );
  const a1 = await pph211721a1(db, companyId, y);
  const r = await db.query<{ period: string; employees: number; gross: string; pph21: string }>(
    `SELECT period, count(DISTINCT employee_id)::int AS employees,
            COALESCE(SUM(gross),0) AS gross, COALESCE(SUM(pph21),0) AS pph21
       FROM payrolls
      WHERE company_id = $1 AND period LIKE $2 AND COALESCE(status, 'POSTED') <> 'VOID'
      GROUP BY period ORDER BY period`,
    [companyId, `${y}-%`],
  );
  const byMonth = new Map(r.rows.map((row) => [row.period, row]));
  let totalGross = 0n;
  let totalWithheld = 0n;
  const months = Array.from({ length: 12 }, (_, i) => {
    const period = `${y}-${String(i + 1).padStart(2, "0")}`;
    const row = byMonth.get(period);
    const gross = dec(row?.gross ?? "0");
    const pph21 = dec(row?.pph21 ?? "0");
    totalGross += gross;
    totalWithheld += pph21;
    return { period, employees: row?.employees ?? 0, gross: fmt(gross), pph21: fmt(pph21) };
  });
  const taxAnnual = dec(a1.total.tax_annual);
  return {
    form: "1721",
    year: y,
    company: {
      name: company.rows[0]?.name ?? "",
      npwp: company.rows[0]?.npwp ?? "",
      address: company.rows[0]?.address ?? "",
    },
    months,
    rows: a1.rows,
    total: {
      gross: fmt(totalGross),
      withheld: fmt(totalWithheld),
      tax_annual: fmt(taxAnnual),
      difference: fmt(taxAnnual - totalWithheld),
      employees: a1.rows.length,
    },
  };
}

export async function pph21Form1721Csv(db: Queryable, companyId: string, year?: string) {
  const rep = await pph21Form1721(db, companyId, year);
  const rows: (string | number)[][] = rep.rows.map((row) => [
    rep.year,
    rep.company.npwp,
    rep.company.name,
    row.npwp,
    row.employee_name,
    row.ptkp_status,
    row.months,
    row.gross,
    row.tax_withheld,
    row.tax_annual,
    row.tax_difference,
  ]);
  rows.push([
    rep.year,
    rep.company.npwp,
    rep.company.name,
    "TOTAL",
    `${rep.total.employees} karyawan`,
    "",
    "",
    rep.total.gross,
    rep.total.withheld,
    rep.total.tax_annual,
    rep.total.difference,
  ]);
  return {
    filename: `1721-${rep.year}.csv`,
    header: [
      "Tahun", "NPWP Pemberi Kerja", "Nama Pemberi Kerja", "NPWP", "Nama", "PTKP", "Masa Kerja (Bulan)",
      "Bruto", "PPh 21 Dipotong", "PPh 21 Terutang", "Selisih",
    ],
    rows,
  };
}

// F27: SPT Masa PPh 21 (rekap per karyawan per bulan).
export async function pph21Spt(db: Queryable, companyId: string, month?: string) {
  const m = month && month !== "" ? month : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(m)) throw new LedgerError("month must be YYYY-MM", 400);
  const r = await db.query<{
    employee_id: string; employee_name: string; npwp: string; ptkp_status: string;
    entries: number; kinds: string; gross: string; pph21: string;
    pension_contribution: string; bpjs_health: string; net: string;
  }>(
    `SELECT p.employee_id, e.name AS employee_name, e.npwp, e.ptkp_status,
            count(*)::int AS entries,
            string_agg(DISTINCT p.kind, ',') AS kinds,
            COALESCE(SUM(p.gross),0) AS gross,
            COALESCE(SUM(p.pph21),0) AS pph21,
            COALESCE(SUM(p.pension_contribution),0) AS pension_contribution,
            COALESCE(SUM(p.bpjs_health),0) AS bpjs_health,
            COALESCE(SUM(p.net),0) AS net
       FROM payrolls p
       JOIN employees e ON e.id = p.employee_id
      WHERE p.company_id = $1 AND p.period = $2
        AND COALESCE(p.status, 'POSTED') <> 'VOID'
      GROUP BY p.employee_id, e.name, e.npwp, e.ptkp_status
      ORDER BY e.name`,
    [companyId, m],
  );
  let totalGross = 0n;
  let totalPph = 0n;
  let totalPension = 0n;
  let totalBpjs = 0n;
  let totalNet = 0n;
  const rows = r.rows.map((row) => {
    const gross = dec(row.gross);
    const pph = dec(row.pph21);
    const pn = dec(row.pension_contribution);
    const bp = dec(row.bpjs_health);
    const net = dec(row.net);
    totalGross += gross;
    totalPph += pph;
    totalPension += pn;
    totalBpjs += bp;
    totalNet += net;
    return {
      employee_id: row.employee_id,
      employee_name: row.employee_name,
      npwp: row.npwp,
      ptkp_status: row.ptkp_status,
      entries: row.entries,
      kinds: row.kinds,
      gross: fmt(gross),
      pph21: fmt(pph),
      pension_contribution: fmt(pn),
      bpjs_health: fmt(bp),
      net: fmt(net),
    };
  });
  return {
    month: m,
    rows,
    total: {
      employees: rows.length,
      gross: fmt(totalGross),
      pph21: fmt(totalPph),
      pensionContribution: fmt(totalPension),
      bpjsHealth: fmt(totalBpjs),
      net: fmt(totalNet),
    },
  };
}

export async function pph21SptCsv(db: Queryable, companyId: string, month?: string) {
  const rep = await pph21Spt(db, companyId, month);
  return {
    filename: `spt-pph21-${rep.month}.csv`,
    header: ["Masa Pajak", "Nama", "NPWP", "PTKP", "Jenis", "Jml", "Bruto", "PPh 21", "Iuran Pensiun", "BPJS Kesehatan", "Neto"],
    rows: rep.rows.map((row) => [
      rep.month,
      row.employee_name,
      row.npwp,
      row.ptkp_status,
      row.kinds,
      row.entries,
      row.gross,
      row.pph21,
      row.pension_contribution,
      row.bpjs_health,
      row.net,
    ]),
  };
}

// F27: bukti potong PPh 23 yang kita terbitkan (e-Bupot).
export async function pph23Bupot(db: Queryable, companyId: string, month?: string, branchId?: string) {
  const m = month && month !== "" ? month : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(m)) throw new LedgerError("month must be YYYY-MM", 400);
  const br = parseBranchFilter(branchId);
  const params: unknown[] = [companyId, m];
  let branchCond = "";
  if (br) { params.push(br); branchCond = ` AND w.branch_id = $${params.length}`; }
  const r = await db.query<{
    id: string; number: string; date: string; counterpart_name: string; npwp: string;
    tax_object: string; tax_object_code: string; base_amount: string; rate: string; amount: string;
  }>(
    `SELECT w.id, w.number, w.date, w.counterpart_name, COALESCE(c.npwp, '') AS npwp,
            w.tax_object, w.tax_object_code, w.base_amount, w.rate, w.amount
       FROM pph23_withholdings w
       LEFT JOIN contacts c ON c.id = w.contact_id
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND to_char(w.date, 'YYYY-MM') = $2${branchCond}
      ORDER BY w.date, w.number`,
    params,
  );
  let totalBase = 0n;
  let totalAmount = 0n;
  const rows = r.rows.map((row) => {
    const base = dec(row.base_amount);
    const amount = dec(row.amount);
    totalBase += base;
    totalAmount += amount;
    return {
      id: row.id,
      number: row.number,
      date: String(row.date).slice(0, 10),
      counterpart_name: row.counterpart_name,
      npwp: row.npwp,
      tax_object: row.tax_object,
      tax_object_code: row.tax_object_code ?? "",
      base_amount: fmt(base),
      rate: fmt(dec(row.rate)),
      amount: fmt(amount),
    };
  });
  return { month: m, branchId: br ?? null, rows, total: { baseAmount: fmt(totalBase), amount: fmt(totalAmount) } };
}

export async function pph23BupotCsv(db: Queryable, companyId: string, month?: string, branchId?: string) {
  const rep = await pph23Bupot(db, companyId, month, branchId);
  const [yyyy, mm] = rep.month.split("-");
  return {
    filename: `e-bupot-pph23-${rep.month}.csv`,
    header: ["Masa Pajak", "Tahun Pajak", "Nomor Bukti Potong", "NPWP", "Nama", "Objek Pajak", "Dasar Pemotongan", "Tarif %", "PPh 23"],
    rows: rep.rows.map((row) => [
      mm,
      yyyy,
      row.number,
      row.npwp,
      row.counterpart_name,
      row.tax_object,
      row.base_amount,
      row.rate,
      row.amount,
    ]),
  };
}

// F230: batalkan bukti potong otomatis saat dokumen sumber (faktur) di-void.
export async function voidAutoPph23WithholdingBySource(
  db: Queryable,
  companyId: string,
  sourceType: string,
  sourceId: string,
): Promise<void> {
  await db.query(
    `UPDATE pph23_withholdings SET status = 'VOID'
      WHERE company_id = $1 AND source_type = $2 AND source_id = $3
        AND auto_generated = true AND status = 'POSTED'`,
    [companyId, sourceType, sourceId],
  );
}

// F185: catat bukti potong otomatis dari dokumen sumber (pembayaran pembelian / penerimaan penjualan).
export async function recordAutoPph23Withholding(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  input: {
    date: string;
    type: "WITHHELD" | "RECEIVED";
    counterpartName: string;
    contactId?: string | null;
    taxObject?: string;
    taxObjectCode?: string;
    baseAmount: bigint;
    rate?: bigint | null;
    amount: bigint;
    // F230: bukti potong dari faktur tidak terkait akun bank (nullable sejak migrasi 0135).
    bankAccountId: string | null;
    journalId: string;
    note?: string;
    certificateNumber: string;
    sourceType: string;
    sourceId: string;
  },
): Promise<string> {
  let rate = input.rate ?? null;
  if (rate === null) {
    const t = await db.query<{ rate: string }>(
      `SELECT rate FROM taxes WHERE company_id = $1 AND kind = 'PPH23' AND is_active = true ORDER BY code LIMIT 1`,
      [ctx.companyId],
    );
    rate = t.rows.length ? dec(t.rows[0].rate) : dec("2");
  }
  const number = await nextNumber(db, ctx.companyId, "BP23", "pph23_withholdings", undefined, ctx.userId);
  const id = randomUUID();
  const rawCode = typeof input.taxObjectCode === "string" ? input.taxObjectCode.trim() : "";
  const taxObjectCode = OBJECT_CODE_RE.test(rawCode) ? rawCode : "";
  await db.query(
    `INSERT INTO pph23_withholdings
       (id, company_id, number, date, type, counterpart_name, contact_id, tax_object, tax_object_code,
        base_amount, rate, amount, bank_account_id, journal_id, note,
        certificate_number, source_type, source_id, auto_generated)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,true)`,
    [
      id, ctx.companyId, number, input.date, input.type, input.counterpartName,
      input.contactId ?? null, (input.taxObject || "Jasa").trim() || "Jasa", taxObjectCode,
      fmt(input.baseAmount), fmt(rate), fmt(input.amount), input.bankAccountId, input.journalId,
      input.note ?? "", input.certificateNumber, input.sourceType, input.sourceId,
    ],
  );
  return id;
}
