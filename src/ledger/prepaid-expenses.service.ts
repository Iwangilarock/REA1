import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { isValidDateStr } from "./terms.js";
import { ddmmyyyy, rupiah } from "./epph2126.service.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

export const PREPAID_KINDS = ["RENT", "RENOVATION"] as const;

export const PREPAID_KIND_LABEL: Record<string, string> = {
  RENT: "Sewa Dibayar Dimuka",
  RENOVATION: "Renovasi/Pembangunan",
};

export const DEFAULT_PREPAID_ACCOUNT: Record<string, string> = { RENT: "1540", RENOVATION: "1550" };
export const DEFAULT_EXPENSE_ACCOUNT: Record<string, string> = { RENT: "6200", RENOVATION: "6320" };

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function monthEndOf(period: string): string {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${period}-${String(last).padStart(2, "0")}`;
}

function addMonths(period: string, n: number): string {
  const [y, m] = period.split("-").map(Number);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  return `${String(ny).padStart(4, "0")}-${String(nm).padStart(2, "0")}`;
}

function monthsDiff(from: string, to: string): number {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

function monthlyAmountOf(total: bigint, months: number): bigint {
  return total / BigInt(months);
}

// Sisa pembulatan masuk ke bulan terakhir supaya total amortisasi tepat = nilai dibayar dimuka.
function amountForSeq(total: bigint, monthly: bigint, months: number, seq: number): bigint {
  if (seq >= months) return total - monthly * BigInt(months - 1);
  return monthly;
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

async function accountById(db: Queryable, companyId: string, id: string): Promise<{ id: string }> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND id = $2`,
    [companyId, id],
  );
  if (!r.rows.length) throw new LedgerError("Account not found", 404);
  return r.rows[0];
}

const SELECT_BASE = `SELECT p.id, p.number, p.kind, p.name, p.start_date, p.months, p.total, p.monthly_amount,
       p.prepaid_account_id, pa.code AS prepaid_account_code, pa.name AS prepaid_account_name,
       p.expense_account_id, ea.code AS expense_account_code, ea.name AS expense_account_name,
       p.bank_account_id, ba.name AS bank_account_name,
       p.journal_id, j.number AS journal_number, p.memo, p.status,
       p.void_journal_id, vj.number AS void_journal_number, p.created_at,
       COALESCE((SELECT SUM(a.amount) FROM prepaid_amortizations a
                  WHERE a.prepaid_id = p.id AND a.status = 'POSTED'), 0) AS amortized_amount
  FROM prepaid_expenses p
  LEFT JOIN accounts pa ON pa.id = p.prepaid_account_id
  LEFT JOIN accounts ea ON ea.id = p.expense_account_id
  LEFT JOIN bank_accounts ba ON ba.id = p.bank_account_id
  LEFT JOIN journals j ON j.id = p.journal_id
  LEFT JOIN journals vj ON vj.id = p.void_journal_id`;

interface Row {
  id: string;
  number: string;
  kind: string;
  name: string;
  start_date: string | Date;
  months: number;
  total: string;
  monthly_amount: string;
  prepaid_account_id: string;
  prepaid_account_code: string | null;
  prepaid_account_name: string | null;
  expense_account_id: string;
  expense_account_code: string | null;
  expense_account_name: string | null;
  bank_account_id: string;
  bank_account_name: string | null;
  journal_id: string;
  journal_number: string | null;
  memo: string;
  status: string;
  void_journal_id: string | null;
  void_journal_number: string | null;
  created_at: string | Date;
  amortized_amount: string;
}

const AMORT_SELECT = `SELECT a.id, a.prepaid_id, p.number AS prepaid_number, p.name AS prepaid_name, p.kind,
       a.period, a.seq, a.date, a.amount, a.journal_id, j.number AS journal_number,
       a.status, a.void_journal_id, vj.number AS void_journal_number, a.created_at
  FROM prepaid_amortizations a
  JOIN prepaid_expenses p ON p.id = a.prepaid_id
  LEFT JOIN journals j ON j.id = a.journal_id
  LEFT JOIN journals vj ON vj.id = a.void_journal_id`;

interface AmortRow {
  id: string;
  prepaid_id: string;
  prepaid_number: string;
  prepaid_name: string;
  kind: string;
  period: string;
  seq: number;
  date: string | Date;
  amount: string;
  journal_id: string;
  journal_number: string | null;
  status: string;
  void_journal_id: string | null;
  void_journal_number: string | null;
  created_at: string | Date;
}

function toJson(r: Row) {
  const total = dec(r.total);
  const amortized = dec(r.amortized_amount);
  const startDate = dateOnly(r.start_date) ?? "";
  return {
    id: r.id,
    number: r.number,
    kind: r.kind,
    kindLabel: PREPAID_KIND_LABEL[r.kind] ?? r.kind,
    name: r.name,
    startDate,
    endDate: startDate ? monthEndOf(addMonths(startDate.slice(0, 7), r.months - 1)) : "",
    months: r.months,
    total: fmt(total),
    monthlyAmount: fmt(dec(r.monthly_amount)),
    amortizedAmount: fmt(amortized),
    remainingAmount: fmt(total - amortized),
    prepaidAccountId: r.prepaid_account_id,
    prepaidAccountCode: r.prepaid_account_code ?? "",
    prepaidAccountName: r.prepaid_account_name ?? "",
    expenseAccountId: r.expense_account_id,
    expenseAccountCode: r.expense_account_code ?? "",
    expenseAccountName: r.expense_account_name ?? "",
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

function toAmortJson(a: AmortRow) {
  return {
    id: a.id,
    prepaidId: a.prepaid_id,
    prepaidNumber: a.prepaid_number,
    prepaidName: a.prepaid_name,
    kind: a.kind,
    kindLabel: PREPAID_KIND_LABEL[a.kind] ?? a.kind,
    period: a.period,
    seq: a.seq,
    date: dateOnly(a.date),
    amount: fmt(dec(a.amount)),
    journalId: a.journal_id,
    journalNumber: a.journal_number ?? null,
    status: a.status,
    voidJournalId: a.void_journal_id,
    voidJournalNumber: a.void_journal_number ?? null,
    createdAt: a.created_at,
  };
}

async function getRow(db: Queryable, companyId: string, id: string): Promise<Row> {
  const r = await db.query<Row>(`${SELECT_BASE} WHERE p.id = $1 AND p.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Prepaid expense not found", 404);
  return r.rows[0];
}

async function getAmortRow(db: Queryable, companyId: string, id: string): Promise<AmortRow> {
  const r = await db.query<AmortRow>(`${AMORT_SELECT} WHERE a.id = $1 AND a.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Amortization not found", 404);
  return r.rows[0];
}

export async function listPrepaidExpenses(
  db: Queryable,
  companyId: string,
  q: { kind?: string; status?: string } = {},
) {
  const where = ["p.company_id = $1"];
  const params: unknown[] = [companyId];
  if (q.kind) {
    if (!(PREPAID_KINDS as readonly string[]).includes(q.kind)) throw new LedgerError("Invalid prepaid kind", 400);
    params.push(q.kind);
    where.push(`p.kind = $${params.length}`);
  }
  if (q.status) {
    if (q.status !== "ACTIVE" && q.status !== "VOID") throw new LedgerError("Invalid status", 400);
    params.push(q.status);
    where.push(`p.status = $${params.length}`);
  }
  const r = await db.query<Row>(
    `${SELECT_BASE} WHERE ${where.join(" AND ")} ORDER BY p.start_date DESC, p.number DESC`,
    params,
  );
  let total = 0n;
  let remaining = 0n;
  const data = r.rows.map((row) => {
    if (row.status === "ACTIVE") {
      total += dec(row.total);
      remaining += dec(row.total) - dec(row.amortized_amount);
    }
    return toJson(row);
  });
  return { data, totals: { total: fmt(total), remaining: fmt(remaining) } };
}

export async function getPrepaidExpense(db: Queryable, companyId: string, id: string) {
  const row = await getRow(db, companyId, id);
  const item = toJson(row);
  const startPeriod = item.startDate.slice(0, 7);
  const total = dec(row.total);
  const monthly = dec(row.monthly_amount);
  const amorts = await db.query<AmortRow>(
    `${AMORT_SELECT} WHERE a.company_id = $1 AND a.prepaid_id = $2 ORDER BY a.seq, a.created_at`,
    [companyId, id],
  );
  const schedule = [];
  for (let seq = 1; seq <= row.months; seq++) {
    const period = addMonths(startPeriod, seq - 1);
    const rows = amorts.rows.filter((a) => a.period === period);
    const posted = rows.find((a) => a.status === "POSTED");
    const last = rows.find((a) => a.status === "VOID");
    const chosen = posted ?? last ?? null;
    schedule.push({
      seq,
      period,
      date: monthEndOf(period),
      amount: fmt(amountForSeq(total, monthly, row.months, seq)),
      status: posted ? "POSTED" : last ? "VOID" : "PENDING",
      amortizationId: chosen?.id ?? null,
      journalId: chosen?.journal_id ?? null,
      journalNumber: chosen?.journal_number ?? null,
    });
  }
  return { ...item, schedule };
}

export async function createPrepaidExpense(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    kind?: string;
    name?: string;
    startDate?: string;
    months?: string | number;
    total?: string | number;
    prepaidAccountId?: string;
    expenseAccountId?: string;
    bankAccountId?: string;
    memo?: string;
  },
) {
  const kind = body?.kind ? String(body.kind).trim().toUpperCase() : "";
  if (!(PREPAID_KINDS as readonly string[]).includes(kind)) throw new LedgerError("Invalid prepaid kind", 400);

  const startDate = body?.startDate;
  if (!startDate || !isValidDateStr(startDate)) throw new LedgerError("Invalid startDate", 400);

  const months = Number(body?.months);
  if (!Number.isInteger(months) || months < 1 || months > 600) {
    throw new LedgerError("months must be an integer between 1 and 600", 400);
  }

  if (body?.total === undefined || body?.total === null || body?.total === "") {
    throw new LedgerError("total required", 400);
  }
  const total = dec(body.total);
  if (total <= 0n) throw new LedgerError("total must be greater than 0", 400);
  const monthly = monthlyAmountOf(total, months);
  if (monthly <= 0n) throw new LedgerError("total too small for the number of months", 400);

  const nameInput = optionalStr(body?.name, 200);
  const label = PREPAID_KIND_LABEL[kind];
  const name = nameInput || label;

  const expPref = await getModulePreferenceValues(db, ctx.companyId, "expense");
  const defaultPrepaid =
    kind === "RENT" ? String(expPref.prepaidRentAccount || DEFAULT_PREPAID_ACCOUNT.RENT) : String(expPref.prepaidRenovationAccount || DEFAULT_PREPAID_ACCOUNT.RENOVATION);
  const defaultExpense =
    kind === "RENT" ? String(expPref.rentExpenseAccount || DEFAULT_EXPENSE_ACCOUNT.RENT) : String(expPref.renovationExpenseAccount || DEFAULT_EXPENSE_ACCOUNT.RENOVATION);
  const prepaidAccount = body?.prepaidAccountId
    ? await accountById(db, ctx.companyId, String(body.prepaidAccountId))
    : await accountByCode(db, ctx.companyId, defaultPrepaid);
  const expenseAccount = body?.expenseAccountId
    ? await accountById(db, ctx.companyId, String(body.expenseAccountId))
    : await accountByCode(db, ctx.companyId, defaultExpense);

  if (!body?.bankAccountId) throw new LedgerError("Bank account not found", 400);
  const bankRes = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  const bank = bankRes.rows[0];
  if (!bank) throw new LedgerError("Bank account not found", 400);

  const memoInput = optionalStr(body?.memo, 300);
  const number = await nextNumber(db, ctx.companyId, "PBD", "prepaid_expenses", undefined, ctx.userId);
  const memo = memoInput || `${label} ${name} ${months} bulan`;
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: startDate,
    memo,
    source: number,
    userId: ctx.userId,
    lines: [
      { accountId: prepaidAccount.id, debit: fmt(total) },
      { accountId: bank.account_id, credit: fmt(total) },
    ],
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO prepaid_expenses
       (id, company_id, number, kind, name, start_date, months, total, monthly_amount,
        prepaid_account_id, expense_account_id, bank_account_id, journal_id, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      id, ctx.companyId, number, kind, name, startDate, months, fmt(total), fmt(monthly),
      prepaidAccount.id, expenseAccount.id, bank.id, journal.id, memoInput,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "prepaid_expense",
    entityId: id,
    detail: { number, journal: journal.number, kind, months, total: fmt(total), startDate },
  });
  return getPrepaidExpense(db, ctx.companyId, id);
}

export async function voidPrepaidExpense(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getRow(db, ctx.companyId, id);
  if (cur.status === "VOID") throw new LedgerError("Prepaid expense already voided", 409);
  const posted = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM prepaid_amortizations
      WHERE company_id = $1 AND prepaid_id = $2 AND status = 'POSTED'`,
    [ctx.companyId, id],
  );
  if ((posted.rows[0]?.n ?? 0) > 0) {
    throw new LedgerError("Void posted amortizations first", 409);
  }
  const j = await db.query<{ date: string | Date }>(
    `SELECT date FROM journals WHERE id = $1 AND company_id = $2`,
    [cur.journal_id, ctx.companyId],
  );
  const date = j.rows[0] ? dateOnly(j.rows[0].date) ?? undefined : undefined;
  const rev = await reverseJournal(db, ctx.companyId, cur.journal_id, {
    userId: ctx.userId,
    date,
    memo: `Reversal of prepaid expense ${cur.number}`,
  });
  await db.query(
    `UPDATE prepaid_expenses SET status = 'VOID', void_journal_id = $1 WHERE id = $2 AND company_id = $3`,
    [rev.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "prepaid_expense",
    entityId: id,
    detail: { number: cur.number, reversal: rev.number },
  });
  return getPrepaidExpense(db, ctx.companyId, id);
}

export async function runPrepaidAmortization(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { period?: string; date?: string; prepaidIds?: string[] },
) {
  const dateRaw = body?.date ? String(body.date).trim() : "";
  if (dateRaw && !isValidDateStr(dateRaw)) throw new LedgerError("Invalid date", 400);
  const periodRaw = body?.period ? String(body.period).trim() : "";
  const period = periodRaw || (dateRaw ? dateRaw.slice(0, 7) : "");
  if (!MONTH_RE.test(period)) throw new LedgerError("period must be YYYY-MM", 400);
  if (dateRaw && dateRaw.slice(0, 7) !== period) throw new LedgerError("date does not match period", 400);
  const date = dateRaw || monthEndOf(period);

  const params: unknown[] = [ctx.companyId];
  let filter = "";
  if (Array.isArray(body?.prepaidIds) && body.prepaidIds.length) {
    params.push(body.prepaidIds);
    filter = ` AND p.id = ANY($2::uuid[])`;
  }
  const r = await db.query<Row>(
    `${SELECT_BASE} WHERE p.company_id = $1 AND p.status = 'ACTIVE'${filter} ORDER BY p.start_date, p.number`,
    params,
  );

  const rows: ReturnType<typeof toAmortJson>[] = [];
  let sum = 0n;
  for (const row of r.rows) {
    const startPeriod = (dateOnly(row.start_date) ?? "").slice(0, 7);
    const seq = monthsDiff(startPeriod, period) + 1;
    if (seq < 1 || seq > row.months) continue;
    const already = await db.query<{ id: string }>(
      `SELECT id FROM prepaid_amortizations
        WHERE company_id = $1 AND prepaid_id = $2 AND period = $3 AND status = 'POSTED'`,
      [ctx.companyId, row.id, period],
    );
    if (already.rows.length) continue;

    const total = dec(row.total);
    const monthly = dec(row.monthly_amount);
    const amount = amountForSeq(total, monthly, row.months, seq);
    const label = PREPAID_KIND_LABEL[row.kind] ?? row.kind;
    const memo = `Amortisasi ${label} ${row.name} ${period}`;
    const journal = await postJournal(db, {
      companyId: ctx.companyId,
      date,
      memo,
      source: row.number,
      userId: ctx.userId,
      lines: [
        { accountId: row.expense_account_id, debit: fmt(amount) },
        { accountId: row.prepaid_account_id, credit: fmt(amount) },
      ],
    });
    const id = randomUUID();
    await db.query(
      `INSERT INTO prepaid_amortizations
         (id, company_id, prepaid_id, period, seq, date, amount, journal_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, ctx.companyId, row.id, period, seq, date, fmt(amount), journal.id],
    );
    await audit(db, {
      companyId: ctx.companyId,
      userId: ctx.userId,
      action: "POST",
      entity: "prepaid_amortization",
      entityId: id,
      detail: { prepaid: row.number, period, seq, amount: fmt(amount), journal: journal.number },
    });
    sum += amount;
    const ar = await getAmortRow(db, ctx.companyId, id);
    rows.push(toAmortJson(ar));
  }
  return { period, date, count: rows.length, total: fmt(sum), rows };
}

export async function listPrepaidAmortizations(
  db: Queryable,
  companyId: string,
  q: { period?: string; prepaidId?: string; status?: string } = {},
) {
  const where = ["a.company_id = $1"];
  const params: unknown[] = [companyId];
  if (q.period) {
    if (!MONTH_RE.test(q.period)) throw new LedgerError("period must be YYYY-MM", 400);
    params.push(q.period);
    where.push(`a.period = $${params.length}`);
  }
  if (q.prepaidId) {
    params.push(q.prepaidId);
    where.push(`a.prepaid_id = $${params.length}`);
  }
  if (q.status) {
    if (q.status !== "POSTED" && q.status !== "VOID") throw new LedgerError("Invalid status", 400);
    params.push(q.status);
    where.push(`a.status = $${params.length}`);
  }
  const r = await db.query<AmortRow>(
    `${AMORT_SELECT} WHERE ${where.join(" AND ")} ORDER BY a.period DESC, a.date DESC, p.number, a.seq`,
    params,
  );
  let total = 0n;
  const data = r.rows.map((row) => {
    if (row.status === "POSTED") total += dec(row.amount);
    return toAmortJson(row);
  });
  return { data, total: { amount: fmt(total) } };
}

export async function voidPrepaidAmortization(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getAmortRow(db, ctx.companyId, id);
  if (cur.status === "VOID") throw new LedgerError("Amortization already voided", 409);
  const j = await db.query<{ date: string | Date }>(
    `SELECT date FROM journals WHERE id = $1 AND company_id = $2`,
    [cur.journal_id, ctx.companyId],
  );
  const date = j.rows[0] ? dateOnly(j.rows[0].date) ?? undefined : undefined;
  const rev = await reverseJournal(db, ctx.companyId, cur.journal_id, {
    userId: ctx.userId,
    date,
    memo: `Reversal of amortization ${cur.prepaid_number} ${cur.period}`,
  });
  await db.query(
    `UPDATE prepaid_amortizations SET status = 'VOID', void_journal_id = $1 WHERE id = $2 AND company_id = $3`,
    [rev.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "prepaid_amortization",
    entityId: id,
    detail: { prepaid: cur.prepaid_number, period: cur.period, reversal: rev.number },
  });
  return toAmortJson(await getAmortRow(db, ctx.companyId, id));
}

export const PREPAID_REPORT_HEADER = [
  "Masa",
  "No",
  "Nama",
  "Jenis",
  "Tanggal Mulai",
  "Bulan",
  "Total Dibayar",
  "Saldo Awal",
  "Penambahan",
  "Amortisasi",
  "Saldo Akhir",
];

// Mutasi biaya dibayar dimuka per masa pajak: saldo awal + penambahan - amortisasi = saldo akhir.
export async function prepaidExpensesReport(db: Queryable, companyId: string, period: string) {
  if (!MONTH_RE.test(period || "")) throw new LedgerError("period must be YYYY-MM", 400);
  const list = await db.query<Row>(
    `${SELECT_BASE} WHERE p.company_id = $1 AND p.status = 'ACTIVE' ORDER BY p.start_date, p.number`,
    [companyId],
  );
  const amorts = await db.query<{ prepaid_id: string; period: string; amount: string }>(
    `SELECT a.prepaid_id, a.period, SUM(a.amount) AS amount
       FROM prepaid_amortizations a
      WHERE a.company_id = $1 AND a.status = 'POSTED' AND a.period <= $2
      GROUP BY a.prepaid_id, a.period`,
    [companyId, period],
  );

  let opening = 0n;
  let addition = 0n;
  let amortization = 0n;
  let closing = 0n;
  const rows: {
    number: string;
    name: string;
    kind: string;
    kindLabel: string;
    startDate: string;
    months: number;
    total: string;
    opening: string;
    addition: string;
    amortization: string;
    closing: string;
  }[] = [];
  for (const row of list.rows) {
    const startDate = dateOnly(row.start_date) ?? "";
    const startPeriod = startDate.slice(0, 7);
    const total = dec(row.total);
    const mine = amorts.rows.filter((a) => a.prepaid_id === row.id);
    const before = mine.filter((a) => a.period < period).reduce((s, a) => s + dec(a.amount), 0n);
    const inPeriod = mine.filter((a) => a.period === period).reduce((s, a) => s + dec(a.amount), 0n);
    const open = startPeriod < period ? total - before : 0n;
    const add = startPeriod === period ? total : 0n;
    const close = open + add - inPeriod;
    if (open === 0n && add === 0n && inPeriod === 0n && close === 0n) continue;
    opening += open;
    addition += add;
    amortization += inPeriod;
    closing += close;
    rows.push({
      number: row.number,
      name: row.name,
      kind: row.kind,
      kindLabel: PREPAID_KIND_LABEL[row.kind] ?? row.kind,
      startDate,
      months: row.months,
      total: fmt(total),
      opening: fmt(open),
      addition: fmt(add),
      amortization: fmt(inPeriod),
      closing: fmt(close),
    });
  }
  const detail = await listPrepaidAmortizations(db, companyId, { period, status: "POSTED" });
  return {
    period,
    rows,
    totals: {
      count: rows.length,
      opening: fmt(opening),
      addition: fmt(addition),
      amortization: fmt(amortization),
      closing: fmt(closing),
    },
    amortizations: detail.data,
  };
}

export async function prepaidExpensesReportCsv(db: Queryable, companyId: string, period: string) {
  const rep = await prepaidExpensesReport(db, companyId, period);
  const rows: string[][] = rep.rows.map((x) => [
    rep.period,
    x.number,
    x.name,
    x.kindLabel,
    ddmmyyyy(x.startDate),
    String(x.months),
    rupiah(x.total),
    rupiah(x.opening),
    rupiah(x.addition),
    rupiah(x.amortization),
    rupiah(x.closing),
  ]);
  rows.push([
    rep.period,
    "",
    "Jumlah",
    "",
    "",
    "",
    "",
    rupiah(rep.totals.opening),
    rupiah(rep.totals.addition),
    rupiah(rep.totals.amortization),
    rupiah(rep.totals.closing),
  ]);
  return { filename: `prepaid-expenses-${rep.period}.csv`, header: PREPAID_REPORT_HEADER, rows };
}
