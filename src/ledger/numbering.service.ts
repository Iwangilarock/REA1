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

const RESET_PERIODS = ["NONE", "YEARLY", "MONTHLY"];
const PREFIX_RE = /^[A-Z0-9]{1,10}$/;

interface NumberingFormatRow {
  id: string;
  company_id: string;
  prefix: string;
  name: string;
  pattern: string;
  reset_period: string;
  is_active: boolean;
  created_at: string | Date;
}

function formatJson(r: NumberingFormatRow) {
  return {
    id: r.id,
    prefix: r.prefix,
    name: r.name,
    pattern: r.pattern,
    resetPeriod: r.reset_period,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

const FORMAT_SELECT = `SELECT id, company_id, prefix, name, pattern, reset_period, is_active, created_at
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

export async function createNumberingFormat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { prefix?: string; name?: string; pattern?: string; resetPeriod?: string },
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

  const dup = await db.query(
    `SELECT 1 FROM numbering_formats WHERE company_id = $1 AND prefix = $2`,
    [ctx.companyId, prefix],
  );
  if (dup.rows.length) throw new LedgerError("Prefix already exists", 409);

  const id = randomUUID();
  await db.query(
    `INSERT INTO numbering_formats (id, company_id, prefix, name, pattern, reset_period, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,true)`,
    [id, ctx.companyId, prefix, name, pattern, resetPeriod],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "numbering_format",
    entityId: id,
    detail: { prefix, pattern, resetPeriod },
  });
  return formatJson(await getFormatRow(db, ctx.companyId, id));
}

export async function updateNumberingFormat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; pattern?: string; resetPeriod?: string; isActive?: boolean },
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

  await db.query(
    `UPDATE numbering_formats
        SET name = $1, pattern = $2, reset_period = $3, is_active = $4
      WHERE id = $5 AND company_id = $6`,
    [name, pattern, resetPeriod, isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "numbering_format",
    entityId: id,
    detail: { prefix: cur.prefix, pattern, resetPeriod, isActive },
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
