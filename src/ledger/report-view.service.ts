import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { LedgerError, audit } from "../ledger.js";

export interface ReportView {
  id: string;
  name: string;
  report: string;
  columns: string[];
  createdAt: string;
  updatedAt: string;
}

function row(r: Record<string, unknown>): ReportView {
  const cols = Array.isArray(r.columns) ? (r.columns as unknown[]).map(String) : [];
  return {
    id: String(r.id),
    name: String(r.name),
    report: String(r.report),
    columns: cols,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? ""),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at ?? ""),
  };
}

function cleanColumns(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new LedgerError("columns must be an array", 400);
  const out: string[] = [];
  for (const c of raw) {
    if (typeof c !== "string" || !c.trim()) throw new LedgerError("columns must contain non-empty strings", 400);
    const label = c.trim();
    if (out.includes(label)) throw new LedgerError(`Duplicate column: ${label}`, 400);
    out.push(label);
  }
  if (out.length > 30) throw new LedgerError("Too many columns (max 30)", 400);
  return out;
}

function cleanReport(raw: unknown): string {
  const report = typeof raw === "string" ? raw.trim() : "";
  if (!report) throw new LedgerError("report required", 400);
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(report)) throw new LedgerError(`Unknown report: ${report}`, 400);
  return report;
}

export async function listReportViews(db: Queryable, companyId: string, report?: string) {
  const params: unknown[] = [companyId];
  let where = "company_id = $1";
  if (report) {
    params.push(report);
    where += ` AND report = $${params.length}`;
  }
  const r = await db.query(
    `SELECT id, name, report, columns, created_at, updated_at FROM report_views
      WHERE ${where} ORDER BY report, name`,
    params,
  );
  return { data: r.rows.map(row) };
}

export async function getReportView(db: Queryable, companyId: string, id: string) {
  const r = await db.query(
    `SELECT id, name, report, columns, created_at, updated_at FROM report_views
      WHERE company_id = $1 AND id = $2`,
    [companyId, id],
  );
  if (r.rows.length === 0) throw new LedgerError("Report view not found", 404);
  return row(r.rows[0]);
}

export async function createReportView(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name?: unknown; report?: unknown; columns?: unknown },
) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  if (name.length > 80) throw new LedgerError("name too long", 400);
  const report = cleanReport(body?.report);
  const columns = cleanColumns(body?.columns);
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO report_views (id, company_id, name, report, columns, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
      [id, ctx.companyId, name, report, JSON.stringify(columns), ctx.userId],
    );
  } catch (e: unknown) {
    if ((e as { code?: string }).code === "23505") throw new LedgerError("Nama view sudah dipakai", 409);
    throw e;
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "report_view",
    entityId: id,
    detail: { name, report, columns },
  });
  return getReportView(db, ctx.companyId, id);
}

export async function updateReportView(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: unknown; report?: unknown; columns?: unknown },
) {
  const cur = await getReportView(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : typeof body.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  if (name.length > 80) throw new LedgerError("name too long", 400);
  const report = body?.report === undefined ? cur.report : cleanReport(body.report);
  const columns = body?.columns === undefined ? cur.columns : cleanColumns(body.columns);
  try {
    await db.query(
      `UPDATE report_views SET name = $3, report = $4, columns = $5::jsonb, updated_at = now()
        WHERE company_id = $1 AND id = $2`,
      [ctx.companyId, id, name, report, JSON.stringify(columns)],
    );
  } catch (e: unknown) {
    if ((e as { code?: string }).code === "23505") throw new LedgerError("Nama view sudah dipakai", 409);
    throw e;
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "report_view",
    entityId: id,
    detail: { name, report, columns },
  });
  return getReportView(db, ctx.companyId, id);
}

export async function deleteReportView(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  await getReportView(db, ctx.companyId, id);
  await db.query(`DELETE FROM report_views WHERE company_id = $1 AND id = $2`, [ctx.companyId, id]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "report_view",
    entityId: id,
  });
  return { deleted: true };
}

/** Pilih & urutkan ulang kolom tabel laporan mengikuti view tersimpan. Kolom tak dikenal → 400. */
export function applyReportView<T extends string | number | null>(
  header: string[],
  rows: T[][],
  columns: string[],
): { header: string[]; rows: T[][] } {
  if (columns.length === 0) return { header, rows };
  const idx = columns.map((c) => {
    const i = header.indexOf(c);
    if (i === -1) throw new LedgerError(`Unknown column in view: ${c}`, 400);
    return i;
  });
  return {
    header: idx.map((i) => header[i]),
    rows: rows.map((r) => idx.map((i) => r[i])),
  };
}
