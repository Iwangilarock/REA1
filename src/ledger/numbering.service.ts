import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import {
  audit,
  LedgerError,
  numberingPeriodKey,
  resolveNumberingPattern,
  validateNumberingPattern,
} from "../ledger.js";
import { isValidDateStr } from "./terms.js";

const RESET_PERIODS = ["NONE", "YEARLY", "MONTHLY", "DAILY"];
const PREFIX_RE = /^[A-Z0-9]{1,10}$/;

interface NumberingFormatRow {
  id: string;
  company_id: string;
  prefix: string;
  name: string;
  pattern: string;
  reset_period: string;
  is_active: boolean;
  allowed_user_ids: unknown;
  created_at: string | Date;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function allowedUsersOf(r: NumberingFormatRow): string[] {
  if (Array.isArray(r.allowed_user_ids)) return r.allowed_user_ids.map(String);
  if (typeof r.allowed_user_ids === "string") {
    try {
      const parsed = JSON.parse(r.allowed_user_ids);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

async function checkAllowedUserIds(db: Queryable, companyId: string, value: unknown): Promise<string[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new LedgerError("Invalid user id", 400);
  const ids: string[] = [];
  for (const raw of value) {
    const id = String(raw ?? "").trim();
    if (!UUID_RE.test(id)) throw new LedgerError("Invalid user id", 400);
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length) {
    const r = await db.query(
      `SELECT user_id FROM memberships WHERE company_id = $1 AND user_id = ANY($2::uuid[])`,
      [companyId, ids],
    );
    if (r.rows.length !== ids.length) throw new LedgerError("User not found", 400);
  }
  return ids;
}

function formatJson(r: NumberingFormatRow) {
  return {
    id: r.id,
    prefix: r.prefix,
    name: r.name,
    pattern: r.pattern,
    resetPeriod: r.reset_period,
    isActive: Boolean(r.is_active),
    allowedUserIds: allowedUsersOf(r),
    createdAt: r.created_at,
  };
}

const FORMAT_SELECT = `SELECT id, company_id, prefix, name, pattern, reset_period, is_active, allowed_user_ids, created_at
  FROM numbering_formats`;

async function getFormatRow(db: Queryable, companyId: string, id: string): Promise<NumberingFormatRow> {
  const r = await db.query<NumberingFormatRow>(
    `${FORMAT_SELECT} WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Numbering format not found", 404);
  return r.rows[0];
}

export async function listNumberingFormats(db: Queryable, companyId: string) {
  const r = await db.query<NumberingFormatRow>(
    `${FORMAT_SELECT} WHERE company_id = $1 ORDER BY prefix`,
    [companyId],
  );
  return { data: r.rows.map(formatJson) };
}

// F107: Counter Per Periode — lihat/atur last_number per periode agar penomoran dapat dilanjutkan.
interface NumberingCounterRow {
  prefix: string;
  period_key: string;
  last_number: number;
  updated_at: string | Date;
}

function counterRefDate(resetPeriod: string, periodKey: string): string {
  if (resetPeriod === "DAILY") return periodKey;
  if (resetPeriod === "MONTHLY") return `${periodKey}-01`;
  if (resetPeriod === "YEARLY") return `${periodKey}-01-01`;
  return new Date().toISOString().slice(0, 10);
}

function validatePeriodKey(resetPeriod: string, periodKey: string): void {
  if (resetPeriod === "NONE") {
    if (periodKey !== "ALL") throw new LedgerError("Invalid period key", 400);
    return;
  }
  if (resetPeriod === "YEARLY") {
    if (!/^\d{4}$/.test(periodKey)) throw new LedgerError("Invalid period key", 400);
    return;
  }
  if (resetPeriod === "DAILY") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(periodKey) || !isValidDateStr(periodKey)) {
      throw new LedgerError("Invalid period key", 400);
    }
    return;
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodKey)) throw new LedgerError("Invalid period key", 400);
}

function counterJson(row: NumberingFormatRow, c: NumberingCounterRow) {
  const resetPeriod = row.reset_period;
  const date = counterRefDate(resetPeriod, c.period_key);
  return {
    prefix: row.prefix,
    periodKey: c.period_key,
    lastNumber: Number(c.last_number),
    nextNumber: resolveNumberingPattern(row.prefix, row.pattern, date, Number(c.last_number) + 1),
    updatedAt: c.updated_at,
  };
}

export async function listNumberingCounters(db: Queryable, companyId: string, id: string) {
  const row = await getFormatRow(db, companyId, id);
  const r = await db.query<NumberingCounterRow>(
    `SELECT prefix, period_key, last_number, updated_at FROM numbering_counters
      WHERE company_id = $1 AND prefix = $2 ORDER BY period_key`,
    [companyId, row.prefix],
  );
  return { format: formatJson(row), data: r.rows.map((c) => counterJson(row, c)) };
}

export async function setNumberingCounter(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { periodKey?: string; date?: string; lastNumber?: number | string },
) {
  const row = await getFormatRow(db, ctx.companyId, id);
  validateNumberingPattern(row.pattern);

  let periodKey = typeof body?.periodKey === "string" ? body.periodKey.trim() : "";
  if (!periodKey) {
    if (typeof body?.date !== "string" || !isValidDateStr(body.date)) {
      throw new LedgerError("periodKey or valid date required", 400);
    }
    periodKey = numberingPeriodKey(row.reset_period, body.date);
  }
  validatePeriodKey(row.reset_period, periodKey);

  const raw = body?.lastNumber;
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") {
    throw new LedgerError("lastNumber required", 400);
  }
  const lastNumber = Number(raw);
  if (!Number.isInteger(lastNumber) || lastNumber < 0 || lastNumber > 2147483647) {
    throw new LedgerError("Invalid lastNumber", 400);
  }

  const prev = await db.query<{ last_number: number }>(
    `SELECT last_number FROM numbering_counters WHERE company_id = $1 AND prefix = $2 AND period_key = $3`,
    [ctx.companyId, row.prefix, periodKey],
  );
  await db.query(
    `INSERT INTO numbering_counters (company_id, prefix, period_key, last_number, updated_at)
     VALUES ($1,$2,$3,$4, now())
     ON CONFLICT (company_id, prefix, period_key)
     DO UPDATE SET last_number = $4, updated_at = now()`,
    [ctx.companyId, row.prefix, periodKey, lastNumber],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "numbering_counter",
    entityId: id,
    detail: { prefix: row.prefix, periodKey, previous: prev.rows[0]?.last_number ?? null, lastNumber },
  });
  const saved = await db.query<NumberingCounterRow>(
    `SELECT prefix, period_key, last_number, updated_at FROM numbering_counters
      WHERE company_id = $1 AND prefix = $2 AND period_key = $3`,
    [ctx.companyId, row.prefix, periodKey],
  );
  return counterJson(row, saved.rows[0]);
}

export async function createNumberingFormat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    prefix?: string;
    name?: string;
    pattern?: string;
    resetPeriod?: string;
    allowedUserIds?: string[];
  },
) {
  const prefix = body?.prefix;
  if (typeof prefix !== "string" || !PREFIX_RE.test(prefix)) {
    throw new LedgerError("Invalid prefix", 400);
  }
  validateNumberingPattern(body?.pattern);
  const pattern = body.pattern as string;
  const resetPeriod = body?.resetPeriod ?? "YEARLY";
  if (typeof resetPeriod !== "string" || !RESET_PERIODS.includes(resetPeriod)) {
    throw new LedgerError("Invalid reset period", 400);
  }
  const name = typeof body?.name === "string" ? body.name : "";
  const allowedUserIds = await checkAllowedUserIds(db, ctx.companyId, body?.allowedUserIds);

  const dup = await db.query(
    `SELECT 1 FROM numbering_formats WHERE company_id = $1 AND prefix = $2`,
    [ctx.companyId, prefix],
  );
  if (dup.rows.length) throw new LedgerError("Prefix already exists", 409);

  const id = randomUUID();
  await db.query(
    `INSERT INTO numbering_formats (id, company_id, prefix, name, pattern, reset_period, is_active, allowed_user_ids)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7::jsonb)`,
    [id, ctx.companyId, prefix, name, pattern, resetPeriod, JSON.stringify(allowedUserIds)],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "numbering_format",
    entityId: id,
    detail: { prefix, pattern, resetPeriod, allowedUserIds },
  });
  return formatJson(await getFormatRow(db, ctx.companyId, id));
}

export async function updateNumberingFormat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    name?: string;
    pattern?: string;
    resetPeriod?: string;
    isActive?: boolean;
    allowedUserIds?: string[];
  },
) {
  const cur = await getFormatRow(db, ctx.companyId, id);
  const name = body?.name !== undefined ? String(body.name) : cur.name;
  let pattern = cur.pattern;
  if (body?.pattern !== undefined) {
    validateNumberingPattern(body.pattern);
    pattern = body.pattern;
  }
  let resetPeriod = cur.reset_period;
  if (body?.resetPeriod !== undefined) {
    if (typeof body.resetPeriod !== "string" || !RESET_PERIODS.includes(body.resetPeriod)) {
      throw new LedgerError("Invalid reset period", 400);
    }
    resetPeriod = body.resetPeriod;
  }
  const isActive = body?.isActive !== undefined ? Boolean(body.isActive) : cur.is_active;
  const allowedUserIds =
    body?.allowedUserIds !== undefined
      ? await checkAllowedUserIds(db, ctx.companyId, body.allowedUserIds)
      : allowedUsersOf(cur);

  await db.query(
    `UPDATE numbering_formats
        SET name = $1, pattern = $2, reset_period = $3, is_active = $4, allowed_user_ids = $5::jsonb
      WHERE id = $6 AND company_id = $7`,
    [name, pattern, resetPeriod, isActive, JSON.stringify(allowedUserIds), id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "numbering_format",
    entityId: id,
    detail: { prefix: cur.prefix, pattern, resetPeriod, isActive, allowedUserIds },
  });
  return formatJson(await getFormatRow(db, ctx.companyId, id));
}

export async function deleteNumberingFormat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getFormatRow(db, ctx.companyId, id);
  await db.query(`DELETE FROM numbering_formats WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "numbering_format",
    entityId: id,
    detail: { prefix: cur.prefix },
  });
  return { deleted: true };
}

export async function previewNumberingFormat(
  db: Queryable,
  companyId: string,
  id: string,
  dateRaw?: string,
) {
  const row = await getFormatRow(db, companyId, id);
  const date = dateRaw ? dateRaw : new Date().toISOString().slice(0, 10);
  if (!isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  validateNumberingPattern(row.pattern);
  const periodKey = numberingPeriodKey(row.reset_period, date);
  const counter = await db.query<{ last_number: number }>(
    `SELECT last_number FROM numbering_counters
      WHERE company_id = $1 AND prefix = $2 AND period_key = $3`,
    [companyId, row.prefix, periodKey],
  );
  const seq = Number(counter.rows[0]?.last_number ?? 0) + 1;
  return {
    pattern: row.pattern,
    preview: resolveNumberingPattern(row.prefix, row.pattern, date, seq),
  };
}
