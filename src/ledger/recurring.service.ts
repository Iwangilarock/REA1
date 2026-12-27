import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, postJournal } from "../ledger.js";
import { isValidDateStr } from "./terms.js";

export const RECURRING_FREQUENCIES = ["DAILY", "WEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"];
const MAX_RUNS_PER_CALL = 120;

export interface RecurringLine {
  accountId: string;
  debit: string;
  credit: string;
  memo: string;
}

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function addPeriod(date: string, frequency: string, interval: number): string {
  const [y, m, d] = date.split("-").map(Number);
  if (frequency === "DAILY" || frequency === "WEEKLY") {
    const days = (frequency === "DAILY" ? 1 : 7) * interval;
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return dt.toISOString().slice(0, 10);
  }
  const per =
    frequency === "MONTHLY" ? 1 : frequency === "QUARTERLY" ? 3 : frequency === "YEARLY" ? 12 : 0;
  if (per === 0) throw new LedgerError("Invalid frequency", 400);
  const total = y * 12 + (m - 1) + per * interval;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const nd = Math.min(d, lastDay);
  return `${String(ny).padStart(4, "0")}-${String(nm).padStart(2, "0")}-${String(nd).padStart(2, "0")}`;
}

async function normalizeLines(
  db: Queryable,
  companyId: string,
  raw: unknown,
): Promise<RecurringLine[]> {
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new LedgerError("Journal requires at least two lines", 400);
  }
  const accRes = await db.query<{ id: string }>(`SELECT id FROM accounts WHERE company_id = $1`, [companyId]);
  const validIds = new Set(accRes.rows.map((r) => r.id));
  let totalDebit = 0n;
  let totalCredit = 0n;
  const out: RecurringLine[] = [];
  for (const item of raw) {
    const l = (item ?? {}) as Record<string, unknown>;
    const accountId = typeof l.accountId === "string" ? l.accountId : "";
    if (!accountId || !validIds.has(accountId)) throw new LedgerError("Account not found", 400);
    let d: bigint;
    let c: bigint;
    try {
      d = dec((l.debit ?? "0") as string | number | bigint);
      c = dec((l.credit ?? "0") as string | number | bigint);
    } catch {
      throw new LedgerError("Invalid amount", 400);
    }
    if (d < 0n || c < 0n) throw new LedgerError("Invalid amount", 400);
    if (d > 0n && c > 0n) {
      throw new LedgerError("Line cannot have both debit and credit", 400);
    }
    totalDebit += d;
    totalCredit += c;
    out.push({
      accountId,
      debit: fmt(d),
      credit: fmt(c),
      memo: typeof l.memo === "string" ? l.memo : "",
    });
  }
  if (totalDebit !== totalCredit) throw new LedgerError("Journal is not balanced", 400);
  if (totalDebit === 0n) throw new LedgerError("Journal lines cannot be zero", 400);
  return out;
}

interface RecurringRow {
  id: string;
  company_id: string;
  name: string;
  frequency: string;
  interval: number;
  start_date: string | Date;
  end_date: string | Date | null;
  next_date: string | Date;
  last_run_date: string | Date | null;
  memo: string;
  lines: unknown;
  is_active: boolean;
  created_at: string | Date;
  updated_at: string | Date;
}

const ROW_SELECT = `SELECT id, company_id, name, frequency, interval, start_date, end_date, next_date,
         last_run_date, memo, lines, is_active, created_at, updated_at
    FROM recurring_transactions`;

async function getRecurringRow(db: Queryable, companyId: string, id: string): Promise<RecurringRow> {
  const r = await db.query<RecurringRow>(
    `${ROW_SELECT} WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Recurring transaction not found", 404);
  return r.rows[0];
}

async function loadAccountMap(db: Queryable, companyId: string) {
  const r = await db.query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM accounts WHERE company_id = $1`,
    [companyId],
  );
  return new Map(r.rows.map((a) => [a.id, { code: a.code, name: a.name }]));
}

function enrichLines(
  lines: unknown,
  accounts: Map<string, { code: string; name: string }>,
) {
  const arr = Array.isArray(lines) ? lines : [];
  return arr.map((raw: any) => ({
    accountId: raw?.accountId ?? null,
    accountCode: accounts.get(raw?.accountId)?.code ?? null,
    accountName: accounts.get(raw?.accountId)?.name ?? null,
    debit: raw?.debit ?? "0.0000",
    credit: raw?.credit ?? "0.0000",
    memo: raw?.memo ?? "",
  }));
}

function rowJson(r: RecurringRow, accounts: Map<string, { code: string; name: string }>) {
  return {
    id: r.id,
    name: r.name,
    frequency: r.frequency,
    interval: Number(r.interval),
    startDate: dateOnly(r.start_date),
    endDate: dateOnly(r.end_date),
    nextDate: dateOnly(r.next_date),
    lastRunDate: dateOnly(r.last_run_date),
    memo: r.memo,
    lines: enrichLines(r.lines, accounts),
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function listRecurringTransactions(
  db: Queryable,
  companyId: string,
  q: { status?: string; due?: string } = {},
) {
  const where = ["company_id = $1"];
  const params: unknown[] = [companyId];
  if (q.status !== undefined && q.status !== "") {
    if (q.status === "ACTIVE") where.push("is_active = true");
    else if (q.status === "INACTIVE") where.push("is_active = false");
    else throw new LedgerError("Invalid status", 400);
  }
  if (q.due !== undefined && q.due !== "") {
    if (!isValidDateStr(q.due)) throw new LedgerError("Invalid date", 400);
    params.push(q.due);
    where.push(`next_date <= $${params.length}`);
  }
  const r = await db.query<RecurringRow>(
    `${ROW_SELECT} WHERE ${where.join(" AND ")} ORDER BY next_date, created_at, id`,
    params,
  );
  const accounts = await loadAccountMap(db, companyId);
  return { data: r.rows.map((row) => rowJson(row, accounts)) };
}

export async function getRecurringTransaction(db: Queryable, companyId: string, id: string) {
  const row = await getRecurringRow(db, companyId, id);
  const accounts = await loadAccountMap(db, companyId);
  return rowJson(row, accounts);
}

export async function previewDueRecurringTransactions(db: Queryable, companyId: string, asOf = today()) {
  if (!isValidDateStr(asOf)) throw new LedgerError("Invalid date", 400);
  const r = await db.query<RecurringRow>(`${ROW_SELECT} WHERE company_id = $1 AND is_active = true AND next_date <= $2 AND (end_date IS NULL OR next_date <= end_date) ORDER BY next_date, id`, [companyId, asOf]);
  return { asOf, data: r.rows.map((row) => ({ id: row.id, name: row.name, dueDate: dateOnly(row.next_date), frequency: row.frequency, interval: Number(row.interval) })) };
}

export async function createRecurringTransaction(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    name?: string;
    frequency?: string;
    interval?: number;
    startDate?: string;
    endDate?: string | null;
    memo?: string;
    lines?: unknown;
  },
) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("Name required", 400);
  const frequency = body?.frequency;
  if (typeof frequency !== "string" || !RECURRING_FREQUENCIES.includes(frequency)) {
    throw new LedgerError("Invalid frequency", 400);
  }
  const interval = body?.interval === undefined || body?.interval === null ? 1 : body.interval;
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 1) {
    throw new LedgerError("Invalid interval", 400);
  }
  const startDate = body?.startDate;
  if (!isValidDateStr(startDate)) throw new LedgerError("Invalid date", 400);
  let endDate: string | null = null;
  if (body?.endDate !== undefined && body?.endDate !== null && body?.endDate !== "") {
    if (!isValidDateStr(body.endDate)) throw new LedgerError("Invalid date", 400);
    if (body.endDate < startDate) throw new LedgerError("endDate before startDate", 400);
    endDate = body.endDate;
  }
  const lines = await normalizeLines(db, ctx.companyId, body?.lines);
  const memo = typeof body?.memo === "string" ? body.memo : "";

  const id = randomUUID();
  await db.query(
    `INSERT INTO recurring_transactions
       (id, company_id, name, frequency, interval, start_date, end_date, next_date, memo, lines, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true)`,
    [
      id,
      ctx.companyId,
      name,
      frequency,
      interval,
      startDate,
      endDate,
      startDate,
      memo,
      JSON.stringify(lines),
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "recurring_transaction",
    entityId: id,
    detail: { name, frequency, interval },
  });
  return getRecurringTransaction(db, ctx.companyId, id);
}

export async function updateRecurringTransaction(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    name?: string;
    frequency?: string;
    interval?: number;
    endDate?: string | null;
    memo?: string;
    lines?: unknown;
    isActive?: boolean;
  },
) {
  const cur = await getRecurringRow(db, ctx.companyId, id);
  let name = cur.name;
  if (body?.name !== undefined) {
    const n = typeof body.name === "string" ? body.name.trim() : "";
    if (!n) throw new LedgerError("Name required", 400);
    name = n;
  }
  let frequency = cur.frequency;
  if (body?.frequency !== undefined) {
    if (typeof body.frequency !== "string" || !RECURRING_FREQUENCIES.includes(body.frequency)) {
      throw new LedgerError("Invalid frequency", 400);
    }
    frequency = body.frequency;
  }
  let interval = Number(cur.interval);
  if (body?.interval !== undefined) {
    if (typeof body.interval !== "number" || !Number.isInteger(body.interval) || body.interval < 1) {
      throw new LedgerError("Invalid interval", 400);
    }
    interval = body.interval;
  }
  const startDate = dateOnly(cur.start_date) as string;
  let endDate = dateOnly(cur.end_date);
  if (body?.endDate !== undefined) {
    if (body.endDate === null || body.endDate === "") {
      endDate = null;
    } else {
      if (!isValidDateStr(body.endDate)) throw new LedgerError("Invalid date", 400);
      if (body.endDate < startDate) throw new LedgerError("endDate before startDate", 400);
      endDate = body.endDate;
    }
  }
  const memo = body?.memo !== undefined ? String(body.memo) : cur.memo;
  const lines = body?.lines !== undefined ? await normalizeLines(db, ctx.companyId, body.lines) : cur.lines;
  const isActive = body?.isActive !== undefined ? Boolean(body.isActive) : Boolean(cur.is_active);

  await db.query(
    `UPDATE recurring_transactions
        SET name = $1, frequency = $2, interval = $3, end_date = $4, memo = $5,
            lines = $6, is_active = $7, updated_at = now()
      WHERE id = $8 AND company_id = $9`,
    [
      name,
      frequency,
      interval,
      endDate,
      memo,
      typeof lines === "string" ? lines : JSON.stringify(lines),
      isActive,
      id,
      ctx.companyId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "recurring_transaction",
    entityId: id,
    detail: { name, frequency, interval, isActive },
  });
  return getRecurringTransaction(db, ctx.companyId, id);
}

export async function runRecurringTransaction(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string } = {},
) {
  const row = await getRecurringRow(db, ctx.companyId, id);
  if (!row.is_active) throw new LedgerError("Recurring transaction is inactive", 409);
  const nextDate = dateOnly(row.next_date) as string;
  const endDate = dateOnly(row.end_date);
  let date = nextDate;
  if (body?.date !== undefined && body?.date !== null && body?.date !== "") {
    if (!isValidDateStr(body.date)) throw new LedgerError("Invalid date", 400);
    date = body.date;
  }
  if (date < nextDate) throw new LedgerError("Date before next scheduled date", 400);
  if (endDate && date > endDate) throw new LedgerError("Recurring transaction has ended", 409);
  const dup = await db.query(
    `SELECT 1 FROM recurring_runs WHERE recurring_id = $1 AND run_date = $2`,
    [id, date],
  );
  if (dup.rows.length) {
    throw new LedgerError("Recurring transaction already run for this date", 409);
  }

  const storedLines = (Array.isArray(row.lines) ? row.lines : []) as RecurringLine[];
  const memo = row.memo && row.memo.trim() ? row.memo : `Transaksi berulang: ${row.name}`;
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: "REC",
    userId: ctx.userId,
    lines: storedLines.map((l) => ({
      accountId: l.accountId,
      debit: l.debit,
      credit: l.credit,
    })),
  });

  const runId = randomUUID();
  await db.query(
    `INSERT INTO recurring_runs (id, company_id, recurring_id, run_date, journal_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [runId, ctx.companyId, id, date, journal.id],
  );
  const nextDateAfter = addPeriod(date, row.frequency, Number(row.interval));
  const ended = endDate !== null && nextDateAfter > endDate;
  await db.query(
    `UPDATE recurring_transactions
        SET last_run_date = $1, next_date = $2, is_active = $3, updated_at = now()
      WHERE id = $4 AND company_id = $5`,
    [date, nextDateAfter, ended ? false : true, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "recurring_run",
    entityId: runId,
    detail: { recurringId: id, name: row.name, date, journal: journal.number },
  });
  const accounts = await loadAccountMap(db, ctx.companyId);
  return {
    recurringId: row.id,
    name: row.name,
    date,
    journalId: journal.id,
    journalNumber: journal.number,
    nextDate: nextDateAfter,
    lines: enrichLines(storedLines, accounts),
    status: "POSTED",
  };
}

export async function runDueRecurringTransactions(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { asOf?: string } = {},
) {
  let asOf = today();
  if (body?.asOf !== undefined && body?.asOf !== null && body?.asOf !== "") {
    if (!isValidDateStr(body.asOf)) throw new LedgerError("Invalid date", 400);
    asOf = body.asOf;
  }
  const due = await db.query<{ id: string }>(
    `SELECT id FROM recurring_transactions
      WHERE company_id = $1 AND is_active = true AND next_date <= $2
      ORDER BY next_date, id`,
    [ctx.companyId, asOf],
  );
  const processed: {
    recurringId: string;
    name: string;
    date: string;
    status: "POSTED" | "ERROR";
    journalNumber?: string;
    message?: string;
  }[] = [];
  for (const r of due.rows) {
    let runs = 0;
    while (runs < MAX_RUNS_PER_CALL) {
      const cur = await db.query<RecurringRow>(
        `${ROW_SELECT} WHERE id = $1 AND company_id = $2`,
        [r.id, ctx.companyId],
      );
      const row = cur.rows[0];
      if (!row || !row.is_active) break;
      const nd = dateOnly(row.next_date) as string;
      if (nd > asOf) break;
      try {
        const res = await runRecurringTransaction(db, ctx, row.id, { date: nd });
        processed.push({
          recurringId: row.id,
          name: row.name,
          date: nd,
          status: "POSTED",
          journalNumber: res.journalNumber,
        });
        runs++;
      } catch (err) {
        processed.push({
          recurringId: row.id,
          name: row.name,
          date: nd,
          status: "ERROR",
          message: err instanceof Error ? err.message : String(err),
        });
        break;
      }
    }
  }
  return { asOf, processed, count: processed.length };
}

export async function deleteRecurringTransaction(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await getRecurringRow(db, ctx.companyId, id);
  await db.query(`DELETE FROM recurring_runs WHERE recurring_id = $1 AND company_id = $2`, [
    id,
    ctx.companyId,
  ]);
  await db.query(`DELETE FROM recurring_transactions WHERE id = $1 AND company_id = $2`, [
    id,
    ctx.companyId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "recurring_transaction",
    entityId: id,
    detail: { name: row.name },
  });
  return { deleted: true };
}
