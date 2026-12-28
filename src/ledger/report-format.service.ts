import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { LedgerError, audit } from "../ledger.js";

export const REPORT_TYPES = [
  "trial-balance",
  "balance-sheet",
  "balance-sheet-multi",
  "income-statement",
  "income-statement-multi",
  "net-worth-chart",
  "sales-vs-profit",
  "cash-flow",
  "aging-receivable",
  "sales-by-customer",
  "sales-by-brand",
  "sales-matrix",
  "price-adjustments",
  "purchases-by-supplier",
  "gross-profit-by-category",
  "general-ledger",
  "equity-changes",
  "retained-earnings",
  "period-comparison",
] as const;

const CONFIG_KEYS = ["from", "to", "asOf", "granularity", "rows", "customer", "supplier", "branchId", "departmentId", "projectId", "itemId", "salesCategoryId", "type", "kind", "bankAccountId", "accountId"];

function cleanConfig(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new LedgerError("config must be an object", 400);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!CONFIG_KEYS.includes(k)) continue;
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" && typeof v !== "number") throw new LedgerError(`config.${k} must be a string`, 400);
    out[k] = String(v);
  }
  return out;
}

function row(r: Record<string, unknown>): { id: string; name: string; report: string; config: Record<string, string>; createdAt: string; updatedAt: string } {
  return {
    id: String(r.id),
    name: String(r.name),
    report: String(r.report),
    config: (r.config ?? {}) as Record<string, string>,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? ""),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at ?? ""),
  };
}

export async function listReportFormats(db: Queryable, companyId: string, report?: string) {
  const params: unknown[] = [companyId];
  let where = "company_id = $1";
  if (report) {
    params.push(report);
    where += ` AND report = $${params.length}`;
  }
  const r = await db.query(
    `SELECT id, name, report, config, created_at, updated_at FROM report_formats
      WHERE ${where} ORDER BY report, name`,
    params,
  );
  return { data: r.rows.map(row), available: [...REPORT_TYPES] };
}

export async function getReportFormat(db: Queryable, companyId: string, id: string) {
  const r = await db.query(
    `SELECT id, name, report, config, created_at, updated_at FROM report_formats
      WHERE company_id = $1 AND id = $2`,
    [companyId, id],
  );
  if (r.rows.length === 0) throw new LedgerError("Report format not found", 404);
  return row(r.rows[0]);
}

export async function createReportFormat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name?: unknown; report?: unknown; config?: unknown },
) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  if (name.length > 80) throw new LedgerError("name too long", 400);
  const report = typeof body?.report === "string" ? body.report : "";
  if (!(REPORT_TYPES as readonly string[]).includes(report)) throw new LedgerError(`Unknown report: ${report}`, 400);
  const config = cleanConfig(body?.config);
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO report_formats (id, company_id, name, report, config, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
      [id, ctx.companyId, name, report, JSON.stringify(config), ctx.userId],
    );
  } catch (e: unknown) {
    if ((e as { code?: string }).code === "23505") throw new LedgerError("Nama format sudah dipakai", 409);
    throw e;
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "report_format",
    entityId: id,
    detail: { name, report, config },
  });
  return getReportFormat(db, ctx.companyId, id);
}

export async function updateReportFormat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: unknown; report?: unknown; config?: unknown },
) {
  const cur = await getReportFormat(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : typeof body.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  if (name.length > 80) throw new LedgerError("name too long", 400);
  const report = body?.report === undefined ? cur.report : typeof body.report === "string" ? body.report : "";
  if (!(REPORT_TYPES as readonly string[]).includes(report)) throw new LedgerError(`Unknown report: ${report}`, 400);
  const config = body?.config === undefined ? (cur.config as Record<string, string>) : cleanConfig(body.config);
  try {
    await db.query(
      `UPDATE report_formats SET name = $3, report = $4, config = $5::jsonb, updated_at = now()
        WHERE company_id = $1 AND id = $2`,
      [ctx.companyId, id, name, report, JSON.stringify(config)],
    );
  } catch (e: unknown) {
    if ((e as { code?: string }).code === "23505") throw new LedgerError("Nama format sudah dipakai", 409);
    throw e;
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "report_format",
    entityId: id,
    detail: { name, report, config },
  });
  return getReportFormat(db, ctx.companyId, id);
}

export async function deleteReportFormat(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  await getReportFormat(db, ctx.companyId, id);
  await db.query(`DELETE FROM report_formats WHERE company_id = $1 AND id = $2`, [ctx.companyId, id]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "report_format",
    entityId: id,
  });
  return { deleted: true };
}
