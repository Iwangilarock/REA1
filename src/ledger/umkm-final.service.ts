import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, postJournal } from "../ledger.js";
import { isValidDateStr } from "./terms.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";
import { umkmFinalTaxReport } from "./reports.service.js";

const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

function cleanPeriod(v: unknown): string {
  const p = typeof v === "string" ? v.trim() : "";
  if (!PERIOD_RE.test(p)) throw new LedgerError("period must be YYYY-MM", 400);
  return p;
}

function monthEnd(period: string): string {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

interface EntryRow {
  id: string;
  period: string;
  type: string;
  amount: string;
  journal_id: string;
  journal_number: string | null;
  journal_date: string | Date | null;
  bank_account_name: string | null;
  expense_account_name: string | null;
  payable_account_name: string | null;
  note: string;
  created_at: string | Date;
}

const SELECT_BASE = `SELECT e.id, e.period, e.type, e.amount, e.journal_id, j.number AS journal_number,
       j.date AS journal_date, ba.name AS bank_account_name,
       ea.name AS expense_account_name, pa.name AS payable_account_name,
       e.note, e.created_at
  FROM umkm_final_tax_journals e
  LEFT JOIN journals j ON j.id = e.journal_id
  LEFT JOIN bank_accounts ba ON ba.id = e.bank_account_id
  LEFT JOIN accounts ea ON ea.id = e.expense_account_id
  LEFT JOIN accounts pa ON pa.id = e.payable_account_id`;

function toJson(r: EntryRow) {
  const d = r.journal_date instanceof Date ? r.journal_date.toISOString().slice(0, 10) : r.journal_date ? String(r.journal_date).slice(0, 10) : null;
  return {
    id: r.id,
    period: r.period,
    type: r.type,
    amount: fmt(dec(r.amount)),
    date: d,
    journalId: r.journal_id,
    journalNumber: r.journal_number ?? null,
    bankAccount: r.bank_account_name ?? null,
    expenseAccount: r.expense_account_name ?? null,
    payableAccount: r.payable_account_name ?? null,
    note: r.note,
    createdAt: r.created_at,
  };
}

async function getEntry(db: Queryable, companyId: string, id: string): Promise<EntryRow> {
  const r = await db.query<EntryRow>(`${SELECT_BASE} WHERE e.id = $1 AND e.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("UMKM final tax entry not found", 404);
  return r.rows[0];
}

export async function listUmkmFinalEntries(db: Queryable, companyId: string, yearRaw?: string) {
  const where = ["e.company_id = $1"];
  const params: unknown[] = [companyId];
  if (yearRaw && yearRaw.trim() !== "") {
    const year = Number(yearRaw.trim());
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new LedgerError("Invalid year", 400);
    params.push(`${year}-`);
    where.push(`e.period LIKE $${params.length} || '%'`);
  }
  const r = await db.query<EntryRow>(`${SELECT_BASE} WHERE ${where.join(" AND ")} ORDER BY e.period, e.type`, params);
  const entries = r.rows.map(toJson);
  const totalAccrued = r.rows.filter((x) => x.type === "ACCRUAL").reduce((s, x) => s + dec(x.amount), 0n);
  const totalPaid = r.rows.filter((x) => x.type === "PAYMENT").reduce((s, x) => s + dec(x.amount), 0n);
  return {
    entries,
    totals: { accrued: fmt(totalAccrued), paid: fmt(totalPaid), outstanding: fmt(totalAccrued - totalPaid) },
  };
}

async function resolveAccount(
  db: Queryable,
  companyId: string,
  idOrNull: string | null | undefined,
  fallbackCode: string,
  expectedType: "EXPENSE" | "LIABILITY",
  label: string,
): Promise<string> {
  if (idOrNull !== undefined && idOrNull !== null && String(idOrNull).trim() !== "") {
    const r = await db.query<{ id: string; type: string }>(
      `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
      [String(idOrNull), companyId],
    );
    if (!r.rows.length) throw new LedgerError(`${label} account not found`, 400);
    if (r.rows[0].type !== expectedType) throw new LedgerError(`${label} account must be ${expectedType}`, 400);
    return r.rows[0].id;
  }
  const r = await db.query<{ id: string; type: string }>(
    `SELECT id, type FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, fallbackCode],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${fallbackCode}`, 404);
  if (r.rows[0].type !== expectedType) throw new LedgerError(`${label} account must be ${expectedType}`, 400);
  return r.rows[0].id;
}

export async function accrueUmkmFinalTax(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    period?: string;
    year?: string | number;
    date?: string;
    expenseAccountId?: string | null;
    payableAccountId?: string | null;
    note?: string;
  },
) {
  const period = cleanPeriod(body?.period);
  const year = Number(period.slice(0, 4));
  if (body?.date !== undefined && body?.date !== null && body?.date !== "" && !isValidDateStr(body.date)) {
    throw new LedgerError("Invalid date", 400);
  }
  const report = await umkmFinalTaxReport(db, ctx.companyId, String(year));
  const month = report.months.find((m) => m.month === period);
  const amount = dec(month?.pphFinal ?? "0");
  if (amount <= 0n) throw new LedgerError(`No PPh Final UMKM due for ${period}`, 400);

  const dup = await db.query(
    `SELECT 1 FROM umkm_final_tax_journals WHERE company_id = $1 AND period = $2 AND type = 'ACCRUAL'`,
    [ctx.companyId, period],
  );
  if (dup.rows.length) throw new LedgerError(`Accrual already posted for ${period}`, 409);

  const pref = await getModulePreferenceValues(db, ctx.companyId, "tax");
  const expenseAccountId = await resolveAccount(
    db,
    ctx.companyId,
    body?.expenseAccountId,
    String(pref.umkmExpenseAccount || "6900"),
    "EXPENSE",
    "Expense",
  );
  const payableAccountId = await resolveAccount(
    db,
    ctx.companyId,
    body?.payableAccountId,
    String(pref.umkmPayableAccount || pref.pphPayableAccount || "2200"),
    "LIABILITY",
    "Payable",
  );
  const date = body?.date ? String(body.date) : monthEnd(period);
  const note = typeof body?.note === "string" ? body.note : "";
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: `Akrual PPh Final UMKM 0,5% ${period}`,
    source: "UMKM-ACCRUAL",
    userId: ctx.userId,
    lines: [
      { accountId: expenseAccountId, debit: fmt(amount) },
      { accountId: payableAccountId, credit: fmt(amount) },
    ],
  });
  const ins = await db.query<{ id: string }>(
    `INSERT INTO umkm_final_tax_journals
       (company_id, period, type, amount, journal_id, expense_account_id, payable_account_id, note, created_by)
     VALUES ($1,$2,'ACCRUAL',$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.companyId, period, fmt(amount), journal.id, expenseAccountId, payableAccountId, note, ctx.userId],
  );
  const id = ins.rows[0].id;
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "umkm_final_tax_journal",
    entityId: id,
    detail: { period, type: "ACCRUAL", amount: fmt(amount), journal: journal.number },
  });
  return toJson(await getEntry(db, ctx.companyId, id));
}

export async function payUmkmFinalTax(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { period?: string; date?: string; bankAccountId?: string; note?: string },
) {
  const period = cleanPeriod(body?.period);
  if (body?.date !== undefined && body?.date !== null && body?.date !== "" && !isValidDateStr(body.date)) {
    throw new LedgerError("Invalid date", 400);
  }
  if (!body?.bankAccountId) throw new LedgerError("Bank account not found", 400);
  const bankRes = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  if (!bankRes.rows.length) throw new LedgerError("Bank account not found", 400);
  const bank = bankRes.rows[0];

  const acc = await db.query<{ amount: string; payable_account_id: string | null }>(
    `SELECT amount, payable_account_id FROM umkm_final_tax_journals
      WHERE company_id = $1 AND period = $2 AND type = 'ACCRUAL'`,
    [ctx.companyId, period],
  );
  if (!acc.rows.length) throw new LedgerError(`Accrual not found for ${period}`, 404);
  const dup = await db.query(
    `SELECT 1 FROM umkm_final_tax_journals WHERE company_id = $1 AND period = $2 AND type = 'PAYMENT'`,
    [ctx.companyId, period],
  );
  if (dup.rows.length) throw new LedgerError(`Payment already posted for ${period}`, 409);

  const amount = dec(acc.rows[0].amount);
  const pref = await getModulePreferenceValues(db, ctx.companyId, "tax");
  const payableAccountId = await resolveAccount(
    db,
    ctx.companyId,
    acc.rows[0].payable_account_id,
    String(pref.umkmPayableAccount || pref.pphPayableAccount || "2200"),
    "LIABILITY",
    "Payable",
  );
  const date = body?.date ? String(body.date) : today();
  const note = typeof body?.note === "string" ? body.note : "";
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: `Setor PPh Final UMKM 0,5% ${period}`,
    source: "UMKM-PAYMENT",
    userId: ctx.userId,
    lines: [
      { accountId: payableAccountId, debit: fmt(amount) },
      { accountId: bank.account_id, credit: fmt(amount) },
    ],
  });
  const ins = await db.query<{ id: string }>(
    `INSERT INTO umkm_final_tax_journals
       (company_id, period, type, amount, journal_id, payable_account_id, bank_account_id, note, created_by)
     VALUES ($1,$2,'PAYMENT',$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.companyId, period, fmt(amount), journal.id, payableAccountId, bank.id, note, ctx.userId],
  );
  const id = ins.rows[0].id;
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "umkm_final_tax_journal",
    entityId: id,
    detail: { period, type: "PAYMENT", amount: fmt(amount), journal: journal.number },
  });
  return toJson(await getEntry(db, ctx.companyId, id));
}
