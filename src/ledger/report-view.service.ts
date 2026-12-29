import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { LedgerError, audit } from "../ledger.js";

export type ReportFilterOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "between";
export type ReportFiltersMatch = "all" | "any";
export interface ReportFilter {
  column: string;
  op: ReportFilterOp;
  value: string;
  value2?: string;
}
export const REPORT_FILTER_OPS: ReportFilterOp[] = ["eq", "neq", "gt", "gte", "lt", "lte", "contains", "between"];

export interface ReportView {
  id: string;
  name: string;
  report: string;
  columns: string[];
  sortColumn: string | null;
  sortDir: "asc" | "desc";
  filters: ReportFilter[];
  filtersMatch: ReportFiltersMatch;
  createdAt: string;
  updatedAt: string;
}

function row(r: Record<string, unknown>): ReportView {
  const cols = Array.isArray(r.columns) ? (r.columns as unknown[]).map(String) : [];
  const filters: ReportFilter[] = Array.isArray(r.filters)
    ? (r.filters as Record<string, unknown>[]).map((f) => {
        const out: ReportFilter = {
          column: String(f.column ?? ""),
          op: String(f.op ?? "eq") as ReportFilterOp,
          value: String(f.value ?? ""),
        };
        if (out.op === "between" && f.value2 != null) out.value2 = String(f.value2);
        return out;
      })
    : [];
  return {
    id: String(r.id),
    name: String(r.name),
    report: String(r.report),
    columns: cols,
    sortColumn: r.sort_column == null ? null : String(r.sort_column),
    sortDir: r.sort_dir === "desc" ? "desc" : "asc",
    filters,
    filtersMatch: r.filters_match === "any" ? "any" : "all",
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? ""),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at ?? ""),
  };
}

function cleanFiltersMatch(raw: unknown): ReportFiltersMatch {
  if (raw === undefined || raw === null || raw === "") return "all";
  const s = String(raw).trim().toLowerCase();
  if (s !== "all" && s !== "any") throw new LedgerError("filtersMatch must be all or any", 400);
  return s;
}

function toDateValue(v: string): number | null {
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  return null;
}

/** Bandingkan dua nilai sebagai angka, tanggal (ISO / DD-MM-YYYY), atau teks. */
function compareValues(a: string, b: string): number {
  const na = toNumber(a);
  const nb = toNumber(b);
  if (na !== null && nb !== null) return na < nb ? -1 : na > nb ? 1 : 0;
  const da = toDateValue(a);
  const dbv = toDateValue(b);
  if (da !== null && dbv !== null) return da < dbv ? -1 : da > dbv ? 1 : 0;
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function cleanSortDir(raw: unknown): "asc" | "desc" {
  if (raw === undefined || raw === null || raw === "") return "asc";
  const s = String(raw).trim().toLowerCase();
  if (s !== "asc" && s !== "desc") throw new LedgerError("sortDir must be asc or desc", 400);
  return s;
}

function cleanSortColumn(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new LedgerError("sortColumn must be a string", 400);
  const s = raw.trim();
  return s ? s : null;
}

function cleanFilters(raw: unknown): ReportFilter[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new LedgerError("filters must be an array", 400);
  if (raw.length > 10) throw new LedgerError("Too many filters (max 10)", 400);
  return raw.map((f) => {
    const o = (f ?? {}) as Record<string, unknown>;
    const column = typeof o.column === "string" ? o.column.trim() : "";
    if (!column) throw new LedgerError("Filter column required", 400);
    const op = String(o.op ?? "eq") as ReportFilterOp;
    if (!REPORT_FILTER_OPS.includes(op)) throw new LedgerError(`Unknown filter op: ${op}`, 400);
    if (op === "between") {
      let v1 = o.value === undefined || o.value === null ? "" : String(o.value).trim();
      let v2 = o.value2 === undefined || o.value2 === null ? "" : String(o.value2).trim();
      if (!v2 && v1.includes("..")) {
        const [a, b] = v1.split("..");
        v1 = (a ?? "").trim();
        v2 = (b ?? "").trim();
      }
      if (!v1 || !v2) throw new LedgerError("Filter between requires value and value2", 400);
      if (compareValues(v1, v2) > 0) throw new LedgerError("Invalid between range: value must be <= value2", 400);
      return { column, op, value: v1, value2: v2 };
    }
    if (o.value === undefined || o.value === null) throw new LedgerError("Filter value required", 400);
    return { column, op, value: String(o.value) };
  });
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
    `SELECT id, name, report, columns, sort_column, sort_dir, filters, filters_match, created_at, updated_at FROM report_views
      WHERE ${where} ORDER BY report, name`,
    params,
  );
  return { data: r.rows.map(row) };
}

export async function getReportView(db: Queryable, companyId: string, id: string) {
  const r = await db.query(
    `SELECT id, name, report, columns, sort_column, sort_dir, filters, filters_match, created_at, updated_at FROM report_views
      WHERE company_id = $1 AND id = $2`,
    [companyId, id],
  );
  if (r.rows.length === 0) throw new LedgerError("Report view not found", 404);
  return row(r.rows[0]);
}

export async function createReportView(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name?: unknown; report?: unknown; columns?: unknown; sortColumn?: unknown; sortDir?: unknown; filters?: unknown; filtersMatch?: unknown },
) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  if (name.length > 80) throw new LedgerError("name too long", 400);
  const report = cleanReport(body?.report);
  const columns = cleanColumns(body?.columns);
  const sortColumn = cleanSortColumn(body?.sortColumn);
  const sortDir = cleanSortDir(body?.sortDir);
  const filters = cleanFilters(body?.filters);
  const filtersMatch = cleanFiltersMatch(body?.filtersMatch);
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO report_views (id, company_id, name, report, columns, sort_column, sort_dir, filters, filters_match, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb,$9,$10)`,
      [id, ctx.companyId, name, report, JSON.stringify(columns), sortColumn, sortDir, JSON.stringify(filters), filtersMatch, ctx.userId],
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
  body: { name?: unknown; report?: unknown; columns?: unknown; sortColumn?: unknown; sortDir?: unknown; filters?: unknown; filtersMatch?: unknown },
) {
  const cur = await getReportView(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : typeof body.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  if (name.length > 80) throw new LedgerError("name too long", 400);
  const report = body?.report === undefined ? cur.report : cleanReport(body.report);
  const columns = body?.columns === undefined ? cur.columns : cleanColumns(body.columns);
  const sortColumn = body?.sortColumn === undefined ? cur.sortColumn : cleanSortColumn(body.sortColumn);
  const sortDir = body?.sortDir === undefined ? cur.sortDir : cleanSortDir(body.sortDir);
  const filters = body?.filters === undefined ? cur.filters : cleanFilters(body.filters);
  const filtersMatch = body?.filtersMatch === undefined ? cur.filtersMatch : cleanFiltersMatch(body.filtersMatch);
  try {
    await db.query(
      `UPDATE report_views SET name = $3, report = $4, columns = $5::jsonb, sort_column = $6, sort_dir = $7,
              filters = $8::jsonb, filters_match = $9, updated_at = now()
        WHERE company_id = $1 AND id = $2`,
      [ctx.companyId, id, name, report, JSON.stringify(columns), sortColumn, sortDir, JSON.stringify(filters), filtersMatch],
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

function toNumber(v: string | number | null): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function matchFilter(cell: string | number | null, f: ReportFilter): boolean {
  const s = cell === null ? "" : String(cell);
  const target = f.value.trim();
  const a = toNumber(cell);
  const b = toNumber(target);
  if (f.op === "contains") return s.toLowerCase().includes(target.toLowerCase());
  if (f.op === "between") {
    if (!s.trim()) return false;
    return compareValues(s, f.value) >= 0 && compareValues(s, f.value2 ?? "") <= 0;
  }
  if (a !== null && b !== null) {
    if (f.op === "eq") return a === b;
    if (f.op === "neq") return a !== b;
    if (f.op === "gt") return a > b;
    if (f.op === "gte") return a >= b;
    if (f.op === "lt") return a < b;
    return a <= b;
  }
  const cmp = s.localeCompare(f.value, undefined, { numeric: true, sensitivity: "base" });
  if (f.op === "eq") return cmp === 0;
  if (f.op === "neq") return cmp !== 0;
  if (f.op === "gt") return cmp > 0;
  if (f.op === "gte") return cmp >= 0;
  if (f.op === "lt") return cmp < 0;
  return cmp <= 0;
}

/** Terapkan view lengkap: filter baris → sortir → pilih/urutkan kolom. */
export function applyReportViewRules<T extends string | number | null>(
  header: string[],
  rows: T[][],
  rules: { columns?: string[]; sortColumn?: string | null; sortDir?: "asc" | "desc"; filters?: ReportFilter[]; filtersMatch?: ReportFiltersMatch },
): { header: string[]; rows: T[][] } {
  let out = rows;
  const filters = rules.filters ?? [];
  if (filters.length) {
    const fidx = filters.map((f) => {
      const i = header.indexOf(f.column);
      if (i === -1) throw new LedgerError(`Unknown column in view: ${f.column}`, 400);
      return i;
    });
    const any = rules.filtersMatch === "any";
    out = out.filter((r) => (any ? filters.some((f, k) => matchFilter(r[fidx[k]], f)) : filters.every((f, k) => matchFilter(r[fidx[k]], f))));
  }
  if (rules.sortColumn) {
    const si = header.indexOf(rules.sortColumn);
    if (si === -1) throw new LedgerError(`Unknown column in view: ${rules.sortColumn}`, 400);
    const dir = rules.sortDir === "desc" ? -1 : 1;
    out = [...out].sort((x, y) => {
      const a = x[si];
      const b = y[si];
      const na = toNumber(a);
      const nb = toNumber(b);
      if (na !== null && nb !== null) return (na - nb) * dir;
      return String(a ?? "").localeCompare(String(b ?? ""), undefined, { numeric: true, sensitivity: "base" }) * dir;
    });
  }
  return applyReportView(header, out, rules.columns ?? []);
}
