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

export function requireDimension(dimension: string | undefined): DimensionType {
  if (dimension === "branch" || dimension === "department" || dimension === "project") return dimension;
  throw new LedgerError("Invalid dimension", 400);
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
