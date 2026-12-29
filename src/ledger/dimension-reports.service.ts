import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import { optDate } from "./reports.service.js";

export type DimensionType = "branch" | "department" | "project";

const DIMENSION_META: Record<DimensionType, { table: string; column: string }> = {
  branch: { table: "branches", column: "branch_id" },
  department: { table: "departments", column: "department_id" },
  project: { table: "projects", column: "project_id" },
};

const NO_DIMENSION_NAME = "(Tanpa dimensi)";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COGS_EXPR = `(a.code LIKE '51%' OR a.name ILIKE '%harga pokok penjualan%' OR a.name ILIKE '%hpp%')`;

interface PnlAgg { revenue: bigint; cogs: bigint; expenses: bigint }

function addAgg(agg: PnlAgg, revenue: bigint, cogs: bigint, expenses: bigint) {
  agg.revenue += revenue;
  agg.cogs += cogs;
  agg.expenses += expenses;
}

function fmtPnl(a: PnlAgg) {
  return {
    revenue: fmt(a.revenue),
    cogs: fmt(a.cogs),
    expenses: fmt(a.expenses),
    grossProfit: fmt(a.revenue - a.cogs),
    netProfit: fmt(a.revenue - a.cogs - a.expenses),
  };
}

function deltaAgg(cur: PnlAgg, prev: PnlAgg): PnlAgg {
  return {
    revenue: cur.revenue - prev.revenue,
    cogs: cur.cogs - prev.cogs,
    expenses: cur.expenses - prev.expenses,
  };
}

function deltaPct(cur: bigint, prev: bigint): string | null {
  if (prev === 0n) return cur === 0n ? "0.00" : null;
  const pct = (Number(cur - prev) * 100) / Math.abs(Number(prev));
  return (Math.round(pct * 100) / 100).toFixed(2);
}

function fmtComparison(cur: PnlAgg, prev: PnlAgg) {
  const d = deltaAgg(cur, prev);
  const cg = cur.revenue - cur.cogs;
  const pg = prev.revenue - prev.cogs;
  const cn = cg - cur.expenses;
  const pn = pg - prev.expenses;
  const dg = cg - pg;
  const dn = cn - pn;
  return {
    current: fmtPnl(cur),
    previous: fmtPnl(prev),
    delta: fmtPnl(d),
    deltaPct: {
      revenue: deltaPct(cur.revenue, prev.revenue),
      cogs: deltaPct(cur.cogs, prev.cogs),
      expenses: deltaPct(cur.expenses, prev.expenses),
      grossProfit: deltaPct(cg, pg),
      netProfit: deltaPct(cn, pn),
    },
  };
}

function sortDimensionKeys<T extends { dimensionId: string | null; dimensionName: string }>(rows: T[]): T[] {
  return rows.sort((a, b) => {
    if (a.dimensionId === null) return b.dimensionId === null ? 0 : 1;
    if (b.dimensionId === null) return -1;
    return a.dimensionName.localeCompare(b.dimensionName);
  });
}

function monthList(from: string, to: string): string[] {
  const [fy, fm] = from.slice(0, 7).split("-").map(Number);
  const [ty, tm] = to.slice(0, 7).split("-").map(Number);
  const out: string[] = [];
  let y = fy;
  let m = fm;
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

function cleanDimensionId(v: string | undefined): string | undefined {
  if (v === undefined || v === "") return undefined;
  if (!UUID_RE.test(v)) throw new LedgerError("Invalid dimension id", 400);
  return v;
}

export function requireDimension(dimension: string | undefined): DimensionType {
  if (dimension === "branch" || dimension === "department" || dimension === "project") return dimension;
  throw new LedgerError("Invalid dimension", 400);
}

async function pnlAggByDimension(
  db: Queryable,
  companyId: string,
  dimension: DimensionType,
  from?: string,
  to?: string,
  dimensionId?: string,
): Promise<{ dimensionId: string | null; dimensionName: string; agg: PnlAgg }[]> {
  const meta = DIMENSION_META[dimension];
  const col = meta.column;
  const params: unknown[] = [companyId];
  const cond = [
    "jl.company_id = $1",
    "j.status = 'POSTED'",
    "j.source <> 'CLOSE'",
    "a.type IN ('REVENUE','EXPENSE')",
  ];
  if (from) { params.push(from); cond.push(`j.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`j.date <= $${params.length}`); }
  if (dimensionId) { params.push(dimensionId); cond.push(`jl.${col} = $${params.length}::uuid`); }
  const r = await db.query<{ dim_id: string | null; dim_name: string | null; revenue: string; cogs: string; expenses: string }>(
    `SELECT jl.${col} AS dim_id, m.name AS dim_name,
            COALESCE(SUM(CASE WHEN a.type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND ${COGS_EXPR} THEN jl.debit - jl.credit ELSE 0 END), 0) AS cogs,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND NOT ${COGS_EXPR} THEN jl.debit - jl.credit ELSE 0 END), 0) AS expenses
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       JOIN accounts a ON a.id = jl.account_id
       LEFT JOIN ${meta.table} m ON m.id = jl.${col} AND m.company_id = jl.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY jl.${col}, m.name`,
    params,
  );
  return r.rows.map((row) => ({
    dimensionId: row.dim_id,
    dimensionName: row.dim_id ? (row.dim_name ?? NO_DIMENSION_NAME) : NO_DIMENSION_NAME,
    agg: { revenue: dec(row.revenue), cogs: dec(row.cogs), expenses: dec(row.expenses) },
  }));
}

export async function profitLossByDimension(
  db: Queryable,
  companyId: string,
  dimensionRaw: string | undefined,
  fromRaw?: string,
  toRaw?: string,
) {
  const dimension = requireDimension(dimensionRaw);
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const meta = DIMENSION_META[dimension];
  const col = meta.column;

  const params: unknown[] = [companyId];
  const cond = [
    "jl.company_id = $1",
    "j.status = 'POSTED'",
    "j.source <> 'CLOSE'",
    "a.type IN ('REVENUE','EXPENSE')",
  ];
  if (from) {
    params.push(from);
    cond.push(`j.date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    cond.push(`j.date <= $${params.length}`);
  }

  const cogsExpr = `(a.code LIKE '51%' OR a.name ILIKE '%harga pokok penjualan%' OR a.name ILIKE '%hpp%')`;
  const r = await db.query<{
    dim_id: string | null;
    dim_name: string | null;
    revenue: string;
    cogs: string;
    expenses: string;
  }>(
    `SELECT jl.${col} AS dim_id, m.name AS dim_name,
            COALESCE(SUM(CASE WHEN a.type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND ${cogsExpr} THEN jl.debit - jl.credit ELSE 0 END), 0) AS cogs,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND NOT ${cogsExpr} THEN jl.debit - jl.credit ELSE 0 END), 0) AS expenses
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       JOIN accounts a ON a.id = jl.account_id
       LEFT JOIN ${meta.table} m ON m.id = jl.${col} AND m.company_id = jl.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY jl.${col}, m.name`,
    params,
  );

  let tRevenue = 0n;
  let tCogs = 0n;
  let tExpenses = 0n;
  const rows = r.rows
    .map((row) => {
      const revenue = dec(row.revenue);
      const cogs = dec(row.cogs);
      const expenses = dec(row.expenses);
      tRevenue += revenue;
      tCogs += cogs;
      tExpenses += expenses;
      return {
        dimensionId: row.dim_id,
        dimensionName: row.dim_id ? (row.dim_name ?? NO_DIMENSION_NAME) : NO_DIMENSION_NAME,
        revenue,
        cogs,
        expenses,
      };
    })
    .sort((a, b) => {
      if (a.dimensionId === null) return b.dimensionId === null ? 0 : 1;
      if (b.dimensionId === null) return -1;
      return a.dimensionName.localeCompare(b.dimensionName);
    })
    .map((x) => ({
      dimensionId: x.dimensionId,
      dimensionName: x.dimensionName,
      revenue: fmt(x.revenue),
      cogs: fmt(x.cogs),
      expenses: fmt(x.expenses),
      grossProfit: fmt(x.revenue - x.cogs),
      netProfit: fmt(x.revenue - x.cogs - x.expenses),
    }));

  return {
    dimension,
    from: from ?? null,
    to: to ?? null,
    rows,
    totals: {
      revenue: fmt(tRevenue),
      cogs: fmt(tCogs),
      expenses: fmt(tExpenses),
      grossProfit: fmt(tRevenue - tCogs),
      netProfit: fmt(tRevenue - tCogs - tExpenses),
    },
  };
}

export async function balanceByDimension(
  db: Queryable,
  companyId: string,
  dimensionRaw: string | undefined,
  fromRaw?: string,
  toRaw?: string,
  includeOpening = false,
) {
  const dimension = requireDimension(dimensionRaw);
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const meta = DIMENSION_META[dimension];
  const col = meta.column;

  const params: unknown[] = [companyId];
  const cond = ["jl.company_id = $1", "j.status = 'POSTED'"];
  if (from) {
    params.push(from);
    cond.push(`j.date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    cond.push(`j.date <= $${params.length}`);
  }

  const r = await db.query<{
    dim_id: string | null;
    dim_name: string | null;
    total_debit: string;
    total_credit: string;
  }>(
    `SELECT jl.${col} AS dim_id, m.name AS dim_name,
            COALESCE(SUM(jl.debit), 0) AS total_debit,
            COALESCE(SUM(jl.credit), 0) AS total_credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       LEFT JOIN ${meta.table} m ON m.id = jl.${col} AND m.company_id = jl.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY jl.${col}, m.name`,
    params,
  );

  let tDebit = 0n;
  let tCredit = 0n;
  const rowsFound = r.rows.map((row) => {
    const totalDebit = dec(row.total_debit);
    const totalCredit = dec(row.total_credit);
    tDebit += totalDebit;
    tCredit += totalCredit;
    return {
      dimensionId: row.dim_id,
      dimensionName: row.dim_id ? (row.dim_name ?? NO_DIMENSION_NAME) : NO_DIMENSION_NAME,
      totalDebit,
      totalCredit,
    };
  });

  if (!includeOpening) {
    const rows = rowsFound
      .sort((a, b) => {
        if (a.dimensionId === null) return b.dimensionId === null ? 0 : 1;
        if (b.dimensionId === null) return -1;
        return a.dimensionName.localeCompare(b.dimensionName);
      })
      .map((x) => ({
        dimensionId: x.dimensionId,
        dimensionName: x.dimensionName,
        totalDebit: fmt(x.totalDebit),
        totalCredit: fmt(x.totalCredit),
        net: fmt(x.totalDebit - x.totalCredit),
      }));

    return {
      dimension,
      from: from ?? null,
      to: to ?? null,
      rows,
      totals: {
        totalDebit: fmt(tDebit),
        totalCredit: fmt(tCredit),
        net: fmt(tDebit - tCredit),
      },
    };
  }

  const openings = await db.query<{
    dimension_id: string;
    dim_name: string | null;
    debit: string;
    credit: string;
  }>(
    `SELECT o.dimension_id, m.name AS dim_name,
            COALESCE(SUM(o.debit), 0) AS debit,
            COALESCE(SUM(o.credit), 0) AS credit
       FROM dimension_opening_balances o
       LEFT JOIN ${meta.table} m ON m.id = o.dimension_id AND m.company_id = o.company_id
      WHERE o.company_id = $1 AND o.dimension_type = $2
      GROUP BY o.dimension_id, m.name`,
    [companyId, dimension],
  );
  const openingMap = new Map<string, { debit: bigint; credit: bigint; name: string | null }>();
  for (const o of openings.rows) {
    openingMap.set(o.dimension_id, {
      debit: dec(o.debit),
      credit: dec(o.credit),
      name: o.dim_name,
    });
  }
  const merged = new Map<string, { dimensionId: string | null; dimensionName: string; totalDebit: bigint; totalCredit: bigint }>();
  for (const x of rowsFound) {
    merged.set(x.dimensionId ?? "__none__", x);
  }
  for (const [id, o] of openingMap) {
    if (!merged.has(id)) {
      merged.set(id, {
        dimensionId: id,
        dimensionName: o.name ?? NO_DIMENSION_NAME,
        totalDebit: 0n,
        totalCredit: 0n,
      });
    }
  }

  let tOpeningDebit = 0n;
  let tOpeningCredit = 0n;
  for (const o of openingMap.values()) {
    tOpeningDebit += o.debit;
    tOpeningCredit += o.credit;
  }
  const rows = [...merged.values()]
    .sort((a, b) => {
      if (a.dimensionId === null) return b.dimensionId === null ? 0 : 1;
      if (b.dimensionId === null) return -1;
      return a.dimensionName.localeCompare(b.dimensionName);
    })
    .map((x) => {
      const o = x.dimensionId ? openingMap.get(x.dimensionId) : undefined;
      const openingDebit = o?.debit ?? 0n;
      const openingCredit = o?.credit ?? 0n;
      return {
        dimensionId: x.dimensionId,
        dimensionName: x.dimensionName,
        openingDebit: fmt(openingDebit),
        openingCredit: fmt(openingCredit),
        openingNet: fmt(openingDebit - openingCredit),
        totalDebit: fmt(x.totalDebit),
        totalCredit: fmt(x.totalCredit),
        net: fmt(x.totalDebit - x.totalCredit),
        closingNet: fmt(openingDebit - openingCredit + x.totalDebit - x.totalCredit),
      };
    });

  return {
    dimension,
    from: from ?? null,
    to: to ?? null,
    rows,
    totals: {
      openingDebit: fmt(tOpeningDebit),
      openingCredit: fmt(tOpeningCredit),
      openingNet: fmt(tOpeningDebit - tOpeningCredit),
      totalDebit: fmt(tDebit),
      totalCredit: fmt(tCredit),
      net: fmt(tDebit - tCredit),
      closingNet: fmt(tOpeningDebit - tOpeningCredit + tDebit - tCredit),
    },
  };
}

export async function profitLossByDimensionTrend(
  db: Queryable,
  companyId: string,
  dimensionRaw: string | undefined,
  fromRaw?: string,
  toRaw?: string,
  dimensionIdRaw?: string,
) {
  const dimension = requireDimension(dimensionRaw);
  const dimensionId = cleanDimensionId(dimensionIdRaw);
  const to = optDate(toRaw) ?? new Date().toISOString().slice(0, 10);
  let from = optDate(fromRaw);
  if (!from) {
    const [ty, tm] = to.slice(0, 7).split("-").map(Number);
    let y = ty;
    let m = tm - 11;
    while (m <= 0) { m += 12; y -= 1; }
    from = `${y}-${String(m).padStart(2, "0")}-01`;
  }
  if (from > to) throw new LedgerError("from must be <= to", 400);
  const months = monthList(from, to);
  if (months.length > 60) throw new LedgerError("Range too large (max 60 months)", 400);

  const meta = DIMENSION_META[dimension];
  const col = meta.column;
  const params: unknown[] = [companyId, from, to];
  const cond = [
    "jl.company_id = $1",
    "j.status = 'POSTED'",
    "j.source <> 'CLOSE'",
    "a.type IN ('REVENUE','EXPENSE')",
    "j.date >= $2",
    "j.date <= $3",
  ];
  if (dimensionId) { params.push(dimensionId); cond.push(`jl.${col} = $${params.length}::uuid`); }
  const r = await db.query<{
    month: string; dim_id: string | null; dim_name: string | null;
    revenue: string; cogs: string; expenses: string;
  }>(
    `SELECT to_char(j.date, 'YYYY-MM') AS month, jl.${col} AS dim_id, m.name AS dim_name,
            COALESCE(SUM(CASE WHEN a.type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND ${COGS_EXPR} THEN jl.debit - jl.credit ELSE 0 END), 0) AS cogs,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND NOT ${COGS_EXPR} THEN jl.debit - jl.credit ELSE 0 END), 0) AS expenses
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       JOIN accounts a ON a.id = jl.account_id
       LEFT JOIN ${meta.table} m ON m.id = jl.${col} AND m.company_id = jl.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY to_char(j.date, 'YYYY-MM'), jl.${col}, m.name`,
    params,
  );

  const dimMap = new Map<string, { dimensionId: string | null; dimensionName: string; byMonth: Map<string, PnlAgg>; totals: PnlAgg }>();
  const monthTotals = new Map<string, PnlAgg>();
  const grand: PnlAgg = { revenue: 0n, cogs: 0n, expenses: 0n };
  for (const row of r.rows) {
    const key = row.dim_id ?? "__none__";
    let dim = dimMap.get(key);
    if (!dim) {
      dim = {
        dimensionId: row.dim_id,
        dimensionName: row.dim_id ? (row.dim_name ?? NO_DIMENSION_NAME) : NO_DIMENSION_NAME,
        byMonth: new Map(),
        totals: { revenue: 0n, cogs: 0n, expenses: 0n },
      };
      dimMap.set(key, dim);
    }
    const revenue = dec(row.revenue);
    const cogs = dec(row.cogs);
    const expenses = dec(row.expenses);
    let cell = dim.byMonth.get(row.month);
    if (!cell) { cell = { revenue: 0n, cogs: 0n, expenses: 0n }; dim.byMonth.set(row.month, cell); }
    addAgg(cell, revenue, cogs, expenses);
    addAgg(dim.totals, revenue, cogs, expenses);
    let mt = monthTotals.get(row.month);
    if (!mt) { mt = { revenue: 0n, cogs: 0n, expenses: 0n }; monthTotals.set(row.month, mt); }
    addAgg(mt, revenue, cogs, expenses);
    addAgg(grand, revenue, cogs, expenses);
  }

  const rows = sortDimensionKeys([...dimMap.values()]).map((d) => ({
    dimensionId: d.dimensionId,
    dimensionName: d.dimensionName,
    months: months.map((month) => {
      const cell = d.byMonth.get(month) ?? { revenue: 0n, cogs: 0n, expenses: 0n };
      return { month, ...fmtPnl(cell) };
    }),
    totals: fmtPnl(d.totals),
  }));

  const series = months.map((month) => {
    const cell = monthTotals.get(month) ?? { revenue: 0n, cogs: 0n, expenses: 0n };
    return { month, ...fmtPnl(cell) };
  });

  return {
    dimension,
    from,
    to,
    months,
    rows,
    series,
    totals: fmtPnl(grand),
  };
}

export async function profitLossByDimensionComparison(
  db: Queryable,
  companyId: string,
  dimensionRaw: string | undefined,
  fromRaw?: string,
  toRaw?: string,
  compareFromRaw?: string,
  compareToRaw?: string,
) {
  const dimension = requireDimension(dimensionRaw);
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (!from || !to) throw new LedgerError("from and to are required", 400);
  if (from > to) throw new LedgerError("from must be <= to", 400);
  const cf = optDate(compareFromRaw);
  const ct = optDate(compareToRaw);
  if ((cf && !ct) || (!cf && ct)) throw new LedgerError("compareFrom and compareTo must be provided together", 400);
  let compareFrom: string;
  let compareTo: string;
  if (cf && ct) {
    if (cf > ct) throw new LedgerError("compareFrom must be <= compareTo", 400);
    compareFrom = cf;
    compareTo = ct;
  } else {
    const span = daysBetween(from, to);
    compareTo = shiftDate(from, -1);
    compareFrom = shiftDate(compareTo, -span);
  }

  const current = await pnlAggByDimension(db, companyId, dimension, from, to);
  const previous = await pnlAggByDimension(db, companyId, dimension, compareFrom, compareTo);

  const merged = new Map<string, { dimensionId: string | null; dimensionName: string; cur: PnlAgg; prev: PnlAgg }>();
  const empty = (): PnlAgg => ({ revenue: 0n, cogs: 0n, expenses: 0n });
  for (const x of current) {
    const key = x.dimensionId ?? "__none__";
    merged.set(key, { dimensionId: x.dimensionId, dimensionName: x.dimensionName, cur: x.agg, prev: empty() });
  }
  for (const x of previous) {
    const key = x.dimensionId ?? "__none__";
    const hit = merged.get(key);
    if (hit) hit.prev = x.agg;
    else merged.set(key, { dimensionId: x.dimensionId, dimensionName: x.dimensionName, cur: empty(), prev: x.agg });
  }

  const totalCur = empty();
  const totalPrev = empty();
  for (const x of merged.values()) {
    addAgg(totalCur, x.cur.revenue, x.cur.cogs, x.cur.expenses);
    addAgg(totalPrev, x.prev.revenue, x.prev.cogs, x.prev.expenses);
  }

  const rows = sortDimensionKeys([...merged.values()]).map((x) => ({
    dimensionId: x.dimensionId,
    dimensionName: x.dimensionName,
    ...fmtComparison(x.cur, x.prev),
  }));

  return {
    dimension,
    from,
    to,
    compareFrom,
    compareTo,
    rows,
    totals: fmtComparison(totalCur, totalPrev),
  };
}
