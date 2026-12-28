// src/ledger/accrual-schedule.service.ts
// F45: template akrual berulang -> generate akrual (auto-jurnal) per periode.
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber } from "../ledger.js";
import { createAccrual } from "./master-data.service.js";

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function isPeriod(v: unknown): v is string {
  return typeof v === "string" && PERIOD_RE.test(v);
}

function currentPeriod(): string {
  return new Date().toISOString().slice(0, 7);
}

function daysInMonth(period: string): number {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function periodDate(period: string, dayOfMonth: number): string {
  const d = Math.min(Math.max(1, dayOfMonth), daysInMonth(period));
  return `${period}-${String(d).padStart(2, "0")}`;
}

function nextPeriod(period: string): string {
  const [y, m] = period.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

interface ScheduleRow {
  id: string;
  company_id: string;
  number: string;
  expense_account_id: string;
  payable_account_id: string;
  amount: string;
  memo: string;
  day_of_month: number;
  start_period: string;
  end_period: string | null;
  is_active: boolean;
  last_generated_period: string | null;
  created_at: string | Date;
  expense_code: string;
  expense_name: string;
  payable_code: string;
  payable_name: string;
}

const SCHEDULE_SELECT = `SELECT s.id, s.company_id, s.number, s.expense_account_id, s.payable_account_id,
       s.amount, s.memo, s.day_of_month, s.start_period, s.end_period, s.is_active,
       s.last_generated_period, s.created_at,
       ea.code AS expense_code, ea.name AS expense_name,
       pa.code AS payable_code, pa.name AS payable_name
  FROM accrual_schedules s
  JOIN accounts ea ON ea.id = s.expense_account_id
  JOIN accounts pa ON pa.id = s.payable_account_id`;

function scheduleJson(r: ScheduleRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    number: r.number,
    expenseAccountId: r.expense_account_id,
    expenseAccountCode: r.expense_code,
    expenseAccountName: r.expense_name,
    payableAccountId: r.payable_account_id,
    payableAccountCode: r.payable_code,
    payableAccountName: r.payable_name,
    amount: r.amount,
    memo: r.memo,
    dayOfMonth: Number(r.day_of_month),
    startPeriod: r.start_period,
    endPeriod: r.end_period,
    isActive: Boolean(r.is_active),
    lastGeneratedPeriod: r.last_generated_period,
    nextPeriod:
      r.last_generated_period === null
        ? r.start_period
        : nextPeriod(r.last_generated_period),
    createdAt: r.created_at,
  };
}

async function getScheduleRow(db: Queryable, companyId: string, id: string): Promise<ScheduleRow> {
  const r = await db.query<ScheduleRow>(`${SCHEDULE_SELECT} WHERE s.id = $1 AND s.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Accrual schedule not found", 404);
  return r.rows[0];
}

export async function createAccrualSchedule(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    expenseAccountId?: string;
    payableAccountId?: string;
    amount?: string | number;
    memo?: string;
    dayOfMonth?: number | string;
    startPeriod?: string;
    endPeriod?: string | null;
  },
) {
  if (!body?.expenseAccountId) throw new LedgerError("expenseAccountId required", 400);
  const exp = await db.query<{ id: string; type: string }>(
    `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
    [body.expenseAccountId, ctx.companyId],
  );
  if (!exp.rows.length || exp.rows[0].type !== "EXPENSE") {
    throw new LedgerError("Expense account must be an EXPENSE account", 400);
  }
  const expenseAccountId = exp.rows[0].id;

  let payableAccountId: string;
  if (body?.payableAccountId === undefined || body?.payableAccountId === null || body?.payableAccountId === "") {
    const def = await db.query<{ id: string; type: string }>(
      `SELECT id, type FROM accounts WHERE company_id = $1 AND code = '2160'`,
      [ctx.companyId],
    );
    if (!def.rows.length) throw new LedgerError("Payable account not found", 400);
    if (def.rows[0].type !== "LIABILITY") {
      throw new LedgerError("Payable account must be a LIABILITY account", 400);
    }
    payableAccountId = def.rows[0].id;
  } else {
    const pay = await db.query<{ id: string; type: string }>(
      `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
      [body.payableAccountId, ctx.companyId],
    );
    if (!pay.rows.length) throw new LedgerError("Payable account not found", 400);
    if (pay.rows[0].type !== "LIABILITY") {
      throw new LedgerError("Payable account must be a LIABILITY account", 400);
    }
    payableAccountId = pay.rows[0].id;
  }

  if (body?.amount === undefined || body?.amount === null || body?.amount === "") {
    throw new LedgerError("amount required", 400);
  }
  const amount = dec(body.amount);
  if (amount <= 0n) throw new LedgerError("amount must be greater than 0", 400);

  if (!isPeriod(body?.startPeriod)) throw new LedgerError("startPeriod must be YYYY-MM", 400);
  const startPeriod = body.startPeriod;
  let endPeriod: string | null = null;
  if (body?.endPeriod !== undefined && body?.endPeriod !== null && body?.endPeriod !== "") {
    if (!isPeriod(body.endPeriod)) throw new LedgerError("endPeriod must be YYYY-MM", 400);
    if (body.endPeriod < startPeriod) {
      throw new LedgerError("endPeriod must be after or equal to startPeriod", 400);
    }
    endPeriod = body.endPeriod;
  }

  const dayRaw = body?.dayOfMonth === undefined || body?.dayOfMonth === null || body?.dayOfMonth === ""
    ? 1
    : Number(body.dayOfMonth);
  if (!Number.isInteger(dayRaw) || dayRaw < 1 || dayRaw > 31) {
    throw new LedgerError("dayOfMonth must be between 1 and 31", 400);
  }

  const memo = typeof body?.memo === "string" ? body.memo : "";
  const number = await nextNumber(db, ctx.companyId, "ACS", "accrual_schedules", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO accrual_schedules
       (id, company_id, number, expense_account_id, payable_account_id, amount, memo,
        day_of_month, start_period, end_period, is_active, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11)`,
    [id, ctx.companyId, number, expenseAccountId, payableAccountId, fmt(amount), memo,
      dayRaw, startPeriod, endPeriod, ctx.userId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "accrual_schedule",
    entityId: id,
    detail: { number, amount: fmt(amount), startPeriod, endPeriod, dayOfMonth: dayRaw },
  });
  return scheduleJson(await getScheduleRow(db, ctx.companyId, id));
}

export async function listAccrualSchedules(db: Queryable, companyId: string) {
  const r = await db.query<ScheduleRow>(
    `${SCHEDULE_SELECT} WHERE s.company_id = $1 ORDER BY s.created_at DESC, s.number DESC`,
    [companyId],
  );
  return { data: r.rows.map(scheduleJson) };
}

export async function updateAccrualSchedule(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    isActive?: boolean;
    amount?: string | number;
    dayOfMonth?: number | string;
    endPeriod?: string | null;
    memo?: string;
  },
) {
  const cur = await getScheduleRow(db, ctx.companyId, id);
  const amount = body?.amount !== undefined && body.amount !== null && body.amount !== ""
    ? dec(body.amount)
    : dec(cur.amount);
  if (amount <= 0n) throw new LedgerError("amount must be greater than 0", 400);
  const dayOfMonth = body?.dayOfMonth !== undefined && body.dayOfMonth !== null && body.dayOfMonth !== ""
    ? Number(body.dayOfMonth)
    : Number(cur.day_of_month);
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
    throw new LedgerError("dayOfMonth must be between 1 and 31", 400);
  }
  let endPeriod = cur.end_period;
  if (body?.endPeriod !== undefined) {
    if (body.endPeriod === null || body.endPeriod === "") {
      endPeriod = null;
    } else {
      if (!isPeriod(body.endPeriod)) throw new LedgerError("endPeriod must be YYYY-MM", 400);
      if (body.endPeriod < cur.start_period) {
        throw new LedgerError("endPeriod must be after or equal to startPeriod", 400);
      }
      endPeriod = body.endPeriod;
    }
  }
  const isActive = body?.isActive !== undefined ? Boolean(body.isActive) : Boolean(cur.is_active);
  const memo = typeof body?.memo === "string" ? body.memo : cur.memo;
  await db.query(
    `UPDATE accrual_schedules
        SET amount = $1, day_of_month = $2, end_period = $3, is_active = $4, memo = $5
      WHERE id = $6 AND company_id = $7`,
    [fmt(amount), dayOfMonth, endPeriod, isActive, memo, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "PUT",
    entity: "accrual_schedule",
    entityId: id,
    detail: { number: cur.number, amount: fmt(amount), dayOfMonth, endPeriod, isActive },
  });
  return scheduleJson(await getScheduleRow(db, ctx.companyId, id));
}

export async function deleteAccrualSchedule(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getScheduleRow(db, ctx.companyId, id);
  await db.query(`DELETE FROM accrual_schedules WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "accrual_schedule",
    entityId: id,
    detail: { number: cur.number },
  });
  return { deleted: true, id };
}

export async function runAccrualSchedules(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { through?: string } = {},
) {
  const throughRaw = body?.through;
  const through = throughRaw === undefined || throughRaw === null || throughRaw === "" ? currentPeriod() : throughRaw;
  if (!isPeriod(through)) throw new LedgerError("through must be YYYY-MM", 400);

  const schedules = await db.query<ScheduleRow>(
    `${SCHEDULE_SELECT} WHERE s.company_id = $1 AND s.is_active = true ORDER BY s.number`,
    [ctx.companyId],
  );
  const generated: { scheduleNumber: string; period: string; accrualId: string; number: string; journalNumber: string | null; date: string; amount: string }[] = [];
  for (const sc of schedules.rows) {
    let period = sc.last_generated_period === null ? sc.start_period : nextPeriod(sc.last_generated_period);
    while (period <= through && (sc.end_period === null || period <= sc.end_period)) {
      const date = periodDate(period, Number(sc.day_of_month));
      const memo = sc.memo ? `${sc.memo} ${period}` : `Akrual berulang ${sc.number} ${period}`;
      const acc = await createAccrual(db, ctx, {
        date,
        expenseAccountId: sc.expense_account_id,
        payableAccountId: sc.payable_account_id,
        amount: sc.amount,
        memo,
      });
      await db.query(
        `UPDATE accrual_schedules SET last_generated_period = $1 WHERE id = $2 AND company_id = $3`,
        [period, sc.id, ctx.companyId],
      );
      generated.push({
        scheduleNumber: sc.number,
        period,
        accrualId: acc.id,
        number: acc.number,
        journalNumber: acc.journalNumber,
        date,
        amount: acc.amount,
      });
      period = nextPeriod(period);
    }
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "RUN",
    entity: "accrual_schedule",
    detail: { through, generated: generated.length },
  });
  return { through, generated: generated.length, data: generated };
}
