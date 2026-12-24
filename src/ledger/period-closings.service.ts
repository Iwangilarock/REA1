import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import {
  audit,
  dec,
  fmt,
  getClosedThroughDate,
  LedgerError,
  postJournal,
  type JournalLineInput,
} from "../ledger.js";

function isPeriod(p: string | undefined | null): p is string {
  return !!p && /^\d{4}-(0[1-9]|1[0-2])$/.test(p);
}

function periodRange(period: string): { from: string; to: string } {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, "0")}` };
}

function dateOnly(v: string | Date): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

export async function latestClosedEnd(db: Queryable, companyId: string): Promise<string | null> {
  return getClosedThroughDate(db, companyId);
}

interface ClosingRow {
  id: string;
  period: string;
  journal_id: string;
  net_income: string;
  total_revenue: string;
  total_expense: string;
  memo: string;
  closed_by: string | null;
  closed_at: string | Date;
  journal_number?: string | null;
}

function rowJson(r: ClosingRow) {
  return {
    id: r.id,
    period: r.period,
    netIncome: r.net_income,
    totalRevenue: r.total_revenue,
    totalExpense: r.total_expense,
    journalId: r.journal_id,
    journalNumber: r.journal_number ?? null,
    memo: r.memo,
    closedBy: r.closed_by,
    closedAt: r.closed_at,
  };
}

export async function listPeriodClosings(db: Queryable, companyId: string) {
  const r = await db.query<ClosingRow>(
    `SELECT pc.id, pc.period, pc.journal_id, pc.net_income, pc.total_revenue,
            pc.total_expense, pc.memo, pc.closed_by, pc.closed_at, j.number AS journal_number
       FROM period_closings pc
       LEFT JOIN journals j ON j.id = pc.journal_id
      WHERE pc.company_id = $1
      ORDER BY pc.period DESC`,
    [companyId],
  );
  return { rows: r.rows.map(rowJson) };
}

export async function createPeriodClosing(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { period?: string; memo?: string },
) {
  const period = body?.period;
  if (!isPeriod(period)) throw new LedgerError("Invalid period", 400);

  const latest = await db.query<{ period: string | null }>(
    `SELECT max(period) AS period FROM period_closings WHERE company_id = $1`,
    [ctx.companyId],
  );
  const lastPeriod = latest.rows[0]?.period ?? null;
  if (lastPeriod) {
    if (period === lastPeriod) throw new LedgerError("Period already closed", 409);
    if (period < lastPeriod) throw new LedgerError("Period must be after last closed period", 409);
  }

  const { to: periodEnd } = periodRange(period);

  const balances = await db.query<{ account_id: string; type: string; balance: string }>(
    `SELECT jl.account_id, a.type,
            COALESCE(SUM(jl.debit),0) - COALESCE(SUM(jl.credit),0) AS balance
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND j.date <= $2 AND a.type IN ('REVENUE','EXPENSE')
      GROUP BY jl.account_id, a.type`,
    [ctx.companyId, periodEnd],
  );

  const lines: JournalLineInput[] = [];
  let totalRevenue = 0n;
  let totalExpense = 0n;
  for (const row of balances.rows) {
    const balance = dec(row.balance);
    if (row.type === "REVENUE") totalRevenue += -balance;
    else totalExpense += balance;
    if (balance === 0n) continue;
    if (balance > 0n) lines.push({ accountId: row.account_id, credit: fmt(balance) });
    else lines.push({ accountId: row.account_id, debit: fmt(-balance) });
  }
  const netIncome = totalRevenue - totalExpense;

  if (lines.length === 0) throw new LedgerError("No revenue or expense balances to close", 400);

  const re = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = '3200'
      UNION ALL
     SELECT id FROM accounts WHERE company_id = $1 AND code <> '3200' AND name ILIKE 'Laba Ditahan'
      LIMIT 1`,
    [ctx.companyId],
  );
  const retained = re.rows[0]?.id;
  if (!retained) throw new LedgerError("Retained earnings account not found", 400);

  if (netIncome > 0n) lines.push({ accountId: retained, credit: fmt(netIncome) });
  else if (netIncome < 0n) lines.push({ accountId: retained, debit: fmt(-netIncome) });

  const memo = String(body?.memo ?? "");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: periodEnd,
    memo: memo || `Closing ${period}`,
    source: "CLOSE",
    userId: ctx.userId,
    lines,
    allowClosed: true,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO period_closings
       (id, company_id, period, journal_id, net_income, total_revenue, total_expense, memo, closed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      id, ctx.companyId, period, journal.id,
      fmt(netIncome), fmt(totalRevenue), fmt(totalExpense), memo, ctx.userId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CLOSE",
    entity: "period_closing",
    entityId: id,
    detail: { period, journal: journal.number, netIncome: fmt(netIncome) },
  });

  const row = await db.query<ClosingRow>(
    `SELECT pc.id, pc.period, pc.journal_id, pc.net_income, pc.total_revenue,
            pc.total_expense, pc.memo, pc.closed_by, pc.closed_at, j.number AS journal_number
       FROM period_closings pc
       LEFT JOIN journals j ON j.id = pc.journal_id
      WHERE pc.id = $1 AND pc.company_id = $2`,
    [id, ctx.companyId],
  );
  return rowJson(row.rows[0]);
}

export async function reopenPeriodClosing(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await db.query<{ id: string; period: string; journal_id: string }>(
    `SELECT id, period, journal_id FROM period_closings WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = cur.rows[0];
  if (!row) throw new LedgerError("Period closing not found", 404);

  const latest = await db.query<{ period: string | null }>(
    `SELECT max(period) AS period FROM period_closings WHERE company_id = $1`,
    [ctx.companyId],
  );
  if ((latest.rows[0]?.period ?? null) !== row.period) {
    throw new LedgerError("Only the latest closing can be reopened", 409);
  }

  await db.query(`UPDATE journals SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [
    row.journal_id,
    ctx.companyId,
  ]);
  await db.query(`DELETE FROM period_closings WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "REOPEN",
    entity: "period_closing",
    entityId: id,
    detail: { period: row.period, journalId: row.journal_id },
  });
  return { deleted: true, id, period: row.period, journalId: row.journal_id };
}
