import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { isValidDateStr } from "./terms.js";
import { ddmmyyyy, rupiah } from "./epph2126.service.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

export const TAX_PAYMENT_KINDS = [
  "PPH_21",
  "PPH_26",
  "PPH_23",
  "PPH_FINAL",
  "PPN",
  "PPH_15",
  "PPH_22",
  "PPH_24",
  "PPH_4_2",
] as const;

export const TAX_PAYMENT_TYPES = ["SSP", "PBK", "OTHER"] as const;

export const TAX_PAYMENT_LABEL: Record<string, string> = {
  PPH_21: "PPh 21",
  PPH_26: "PPh 26",
  PPH_23: "PPh 23",
  PPH_FINAL: "PPh Final",
  PPN: "PPN",
  PPH_15: "PPh 15",
  PPH_22: "PPh 22",
  PPH_24: "PPh 24",
  PPH_4_2: "PPh 4 ayat 2",
};

const PAYMENT_TYPE_LABEL: Record<string, string> = {
  SSP: "SSP",
  PBK: "Bukti Pemindahbukuan",
  OTHER: "Bukti Pembayaran Lainnya",
};

const TAX_MASTER_KIND: Record<string, string> = {
  PPH_21: "PPH21",
  PPH_26: "PPH26",
  PPH_23: "PPH23",
  PPH_FINAL: "PPH_FINAL",
  PPN: "PPN_IN",
  PPH_15: "PPH_15",
  PPH_22: "PPH_22",
  PPH_24: "PPH_24",
  PPH_4_2: "PPH_4_2",
};

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const SELECT_BASE = `SELECT p.id, p.number, p.date, p.tax_kind, p.period, p.payment_type, p.amount,
       p.ntpn, p.reference, p.bank_account_id, ba.name AS bank_account_name,
       p.journal_id, j.number AS journal_number, p.memo, p.status,
       p.void_journal_id, vj.number AS void_journal_number, p.created_at
  FROM tax_payments p
  LEFT JOIN bank_accounts ba ON ba.id = p.bank_account_id
  LEFT JOIN journals j ON j.id = p.journal_id
  LEFT JOIN journals vj ON vj.id = p.void_journal_id`;

interface Row {
  id: string;
  number: string;
  date: string | Date;
  tax_kind: string;
  period: string;
  payment_type: string;
  amount: string;
  ntpn: string;
  reference: string;
  bank_account_id: string;
  bank_account_name: string | null;
  journal_id: string;
  journal_number: string | null;
  memo: string;
  status: string;
  void_journal_id: string | null;
  void_journal_number: string | null;
  created_at: string | Date;
}

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function toJson(r: Row) {
  return {
    id: r.id,
    number: r.number,
    date: dateOnly(r.date),
    taxKind: r.tax_kind,
    taxKindLabel: TAX_PAYMENT_LABEL[r.tax_kind] ?? r.tax_kind,
    period: r.period,
    paymentType: r.payment_type,
    paymentTypeLabel: PAYMENT_TYPE_LABEL[r.payment_type] ?? r.payment_type,
    amount: fmt(dec(r.amount)),
    ntpn: r.ntpn,
    reference: r.reference,
    bankAccountId: r.bank_account_id,
    bankAccount: r.bank_account_name ?? null,
    journalId: r.journal_id,
    journalNumber: r.journal_number ?? null,
    memo: r.memo,
    status: r.status,
    voidJournalId: r.void_journal_id,
    voidJournalNumber: r.void_journal_number ?? null,
    createdAt: r.created_at,
  };
}

function optionalStr(v: unknown, max = 200): string {
  if (typeof v !== "string") return "";
  const s = v.trim();
  if (s.length > max) throw new LedgerError(`Field too long (max ${max})`, 400);
  return s;
}

async function accountByCode(db: Queryable, companyId: string, code: string): Promise<{ id: string }> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0];
}

async function taxAccountForKind(db: Queryable, companyId: string, taxKind: string): Promise<{ id: string }> {
  const masterKind = TAX_MASTER_KIND[taxKind];
  if (masterKind) {
    const r = await db.query<{ account_id: string | null }>(
      `SELECT account_id FROM taxes
        WHERE company_id = $1 AND kind = $2 AND account_id IS NOT NULL
        ORDER BY is_active DESC, code LIMIT 1`,
      [companyId, masterKind],
    );
    if (r.rows.length && r.rows[0].account_id) return { id: r.rows[0].account_id };
  }
  const pref = await getModulePreferenceValues(db, companyId, "tax");
  return accountByCode(db, companyId, String(pref.pphPayableAccount || "2200"));
}

async function getRow(db: Queryable, companyId: string, id: string): Promise<Row> {
  const r = await db.query<Row>(`${SELECT_BASE} WHERE p.id = $1 AND p.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Tax payment not found", 404);
  return r.rows[0];
}

export async function listTaxPayments(
  db: Queryable,
  companyId: string,
  q: { period?: string; kind?: string; status?: string } = {},
) {
  const where = ["p.company_id = $1"];
  const params: unknown[] = [companyId];
  if (q.period) {
    if (!MONTH_RE.test(q.period)) throw new LedgerError("period must be YYYY-MM", 400);
    params.push(q.period);
    where.push(`p.period = $${params.length}`);
  }
  if (q.kind) {
    if (!(TAX_PAYMENT_KINDS as readonly string[]).includes(q.kind)) throw new LedgerError("Invalid tax kind", 400);
    params.push(q.kind);
    where.push(`p.tax_kind = $${params.length}`);
  }
  if (q.status) {
    if (q.status !== "POSTED" && q.status !== "VOID") throw new LedgerError("Invalid status", 400);
    params.push(q.status);
    where.push(`p.status = $${params.length}`);
  }
  const r = await db.query<Row>(
    `${SELECT_BASE} WHERE ${where.join(" AND ")} ORDER BY p.date DESC, p.number DESC`,
    params,
  );
  let total = 0n;
  const data = r.rows.map((row) => {
    if (row.status === "POSTED") total += dec(row.amount);
    return toJson(row);
  });
  return { data, total: { amount: fmt(total) } };
}

export async function getTaxPayment(db: Queryable, companyId: string, id: string) {
  return toJson(await getRow(db, companyId, id));
}

export async function createTaxPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    taxKind?: string;
    period?: string;
    paymentType?: string;
    amount?: string | number;
    ntpn?: string;
    reference?: string;
    bankAccountId?: string;
    memo?: string;
  },
) {
  const date = body?.date;
  if (!date || !isValidDateStr(date)) throw new LedgerError("Invalid date", 400);

  const taxKind = body?.taxKind ? String(body.taxKind) : "";
  if (!(TAX_PAYMENT_KINDS as readonly string[]).includes(taxKind)) throw new LedgerError("Invalid tax kind", 400);

  const period = body?.period ? String(body.period).trim() : date.slice(0, 7);
  if (!MONTH_RE.test(period)) throw new LedgerError("period must be YYYY-MM", 400);

  const paymentType = body?.paymentType ? String(body.paymentType) : "SSP";
  if (!(TAX_PAYMENT_TYPES as readonly string[]).includes(paymentType)) {
    throw new LedgerError("Invalid payment type", 400);
  }

  if (body?.amount === undefined || body?.amount === null || body?.amount === "") {
    throw new LedgerError("amount required", 400);
  }
  const amount = dec(body.amount);
  if (amount <= 0n) throw new LedgerError("amount must be greater than 0", 400);

  if (!body?.bankAccountId) throw new LedgerError("Bank account not found", 400);
  const bankRes = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  const bank = bankRes.rows[0];
  if (!bank) throw new LedgerError("Bank account not found", 400);

  const taxAccount = await taxAccountForKind(db, ctx.companyId, taxKind);
  const ntpn = optionalStr(body?.ntpn, 30);
  const reference = optionalStr(body?.reference, 60);
  const memoInput = optionalStr(body?.memo, 300);
  const label = TAX_PAYMENT_LABEL[taxKind] ?? taxKind;
  const memo = memoInput || `Setoran ${label} masa ${period}${ntpn ? ` NTPN ${ntpn}` : ""}`;

  const number = await nextNumber(db, ctx.companyId, "SSP", "tax_payments", undefined, ctx.userId);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: number,
    userId: ctx.userId,
    lines: [
      { accountId: taxAccount.id, debit: fmt(amount) },
      { accountId: bank.account_id, credit: fmt(amount) },
    ],
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO tax_payments
       (id, company_id, number, date, tax_kind, period, payment_type, amount,
        ntpn, reference, bank_account_id, journal_id, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id, ctx.companyId, number, date, taxKind, period, paymentType, fmt(amount),
      ntpn, reference, bank.id, journal.id, memoInput,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "tax_payment",
    entityId: id,
    detail: { number, journal: journal.number, taxKind, period, paymentType, amount: fmt(amount), ntpn },
  });
  return toJson(await getRow(db, ctx.companyId, id));
}

export async function voidTaxPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getRow(db, ctx.companyId, id);
  if (cur.status === "VOID") throw new LedgerError("Tax payment already voided", 409);
  const j = await db.query<{ date: string | Date }>(
    `SELECT date FROM journals WHERE id = $1 AND company_id = $2`,
    [cur.journal_id, ctx.companyId],
  );
  const date = j.rows[0] ? dateOnly(j.rows[0].date) ?? undefined : undefined;
  const rev = await reverseJournal(db, ctx.companyId, cur.journal_id, {
    userId: ctx.userId,
    date,
    memo: `Reversal of tax payment ${cur.number}`,
  });
  await db.query(
    `UPDATE tax_payments SET status = 'VOID', void_journal_id = $1 WHERE id = $2 AND company_id = $3`,
    [rev.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "tax_payment",
    entityId: id,
    detail: { number: cur.number, reversal: rev.number },
  });
  return toJson(await getRow(db, ctx.companyId, id));
}

export const TAX_PAYMENT_1721IV_HEADER = [
  "No",
  "Nomor SSP/PBK",
  "Jenis Bukti Pembayaran",
  "NPWP/NTPN",
  "Tanggal Pembayaran",
  "Masa Pajak",
  "Jenis Pajak",
  "Jumlah Bayar",
  "Bank",
  "No Jurnal",
  "Keterangan",
];

// Formulir 1721-IV: daftar SSP/bukti pemindahbukuan/bukti pembayaran lainnya
// untuk PPh 21/26 pada masa pajak tertentu.
export async function taxPayments1721iv(db: Queryable, companyId: string, month: string) {
  if (!MONTH_RE.test(month || "")) throw new LedgerError("month must be YYYY-MM", 400);
  const r = await db.query<Row>(
    `${SELECT_BASE}
      WHERE p.company_id = $1 AND p.status = 'POSTED'
        AND p.period = $2 AND p.tax_kind IN ('PPH_21','PPH_26')
      ORDER BY p.date, p.number`,
    [companyId, month],
  );
  let amount = 0n;
  let pph21 = 0n;
  let pph26 = 0n;
  const rows = r.rows.map((row, idx) => {
    const a = dec(row.amount);
    amount += a;
    if (row.tax_kind === "PPH_21") pph21 += a;
    else pph26 += a;
    return {
      no: idx + 1,
      id: row.id,
      number: row.number,
      paymentType: row.payment_type,
      paymentTypeLabel: PAYMENT_TYPE_LABEL[row.payment_type] ?? row.payment_type,
      reference: row.reference,
      ntpn: row.ntpn,
      date: dateOnly(row.date) ?? "",
      period: row.period,
      taxKind: row.tax_kind,
      taxKindLabel: TAX_PAYMENT_LABEL[row.tax_kind] ?? row.tax_kind,
      amount: fmt(a),
      bankAccount: row.bank_account_name ?? "",
      journalNumber: row.journal_number ?? "",
      memo: row.memo,
    };
  });
  return {
    form: "1721-IV",
    month,
    rows,
    totals: { count: rows.length, amount: fmt(amount), pph21: fmt(pph21), pph26: fmt(pph26) },
  };
}

export async function taxPayments1721ivCsv(db: Queryable, companyId: string, month: string) {
  const rep = await taxPayments1721iv(db, companyId, month);
  const rows: string[][] = rep.rows.map((x) => [
    String(x.no),
    x.number,
    x.paymentType,
    x.ntpn,
    ddmmyyyy(x.date),
    x.period,
    x.taxKindLabel,
    rupiah(x.amount),
    x.bankAccount,
    x.journalNumber,
    x.memo,
  ]);
  rows.push([
    "",
    "",
    "",
    "",
    "",
    "",
    "Jumlah",
    rupiah(rep.totals.amount),
    "",
    "",
    `${rep.totals.count} bukti setoran`,
  ]);
  return { filename: `form-1721-iv-${rep.month}.csv`, header: TAX_PAYMENT_1721IV_HEADER, rows };
}
