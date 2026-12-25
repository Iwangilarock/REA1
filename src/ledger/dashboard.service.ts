import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError, audit } from "../ledger.js";

export const DASHBOARD_WIDGETS = [
  "cash",
  "receivable",
  "payable",
  "month",
  "stock",
  "lowStock",
  "topCustomers",
  "recentJournals",
  "upcomingEvents",
  "chart",
  "branchProfit",
] as const;

const DEFAULT_WIDGETS: string[] = [...DASHBOARD_WIDGETS];

function validDate(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new LedgerError("Invalid date", 400);
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) throw new LedgerError("Invalid date", 400);
  return raw;
}

function dateIso(v: string | Date): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

export async function getDashboardWidgets(db: Queryable, companyId: string) {
  const r = await db.query<{ dashboard_widgets: unknown }>(
    `SELECT dashboard_widgets FROM company_settings WHERE company_id = $1`,
    [companyId],
  );
  const raw = r.rows[0]?.dashboard_widgets;
  const widgets = Array.isArray(raw) && raw.every((x) => typeof x === "string") ? (raw as string[]) : DEFAULT_WIDGETS;
  return { widgets, available: [...DASHBOARD_WIDGETS] };
}

export async function setDashboardWidgets(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { widgets?: unknown },
) {
  if (!Array.isArray(body?.widgets)) throw new LedgerError("widgets must be an array", 400);
  const widgets: string[] = [];
  for (const w of body.widgets) {
    if (typeof w !== "string") throw new LedgerError("widgets must be strings", 400);
    if (!(DASHBOARD_WIDGETS as readonly string[]).includes(w)) throw new LedgerError(`Unknown widget: ${w}`, 400);
    if (widgets.includes(w)) throw new LedgerError(`Duplicate widget: ${w}`, 400);
    widgets.push(w);
  }
  if (widgets.length === 0) throw new LedgerError("widgets must not be empty", 400);
  const r = await db.query(
    `UPDATE company_settings SET dashboard_widgets = $2::jsonb, updated_at = now()
      WHERE company_id = $1 RETURNING company_id`,
    [ctx.companyId, JSON.stringify(widgets)],
  );
  if (r.rows.length === 0) {
    await db.query(
      `INSERT INTO company_settings (company_id, dashboard_widgets) VALUES ($1, $2::jsonb)`,
      [ctx.companyId, JSON.stringify(widgets)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "dashboard_widgets",
    entityId: ctx.companyId,
    detail: { widgets },
  });
  return { widgets, available: [...DASHBOARD_WIDGETS] };
}

// Grafik bulanan: pendapatan, beban, laba bersih, penjualan, pembelian per bulan dalam 1 tahun.
export async function getDashboardChart(db: Queryable, companyId: string, yearRaw?: string) {
  const year = yearRaw ?? new Date().toISOString().slice(0, 4);
  if (!/^\d{4}$/.test(year)) throw new LedgerError("year must be YYYY", 400);
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;

  const pl = await db.query<{ period: string; revenue: string; expense: string }>(
    `SELECT to_char(j.date, 'YYYY-MM') AS period,
            COALESCE(SUM(CASE WHEN a.type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' THEN jl.debit - jl.credit ELSE 0 END), 0) AS expense
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND j.date >= $2 AND j.date <= $3
        AND a.type IN ('REVENUE','EXPENSE') AND j.source <> 'CLOSE'
      GROUP BY 1`,
    [companyId, from, to],
  );
  const sales = await db.query<{ period: string; total: string }>(
    `SELECT to_char(date, 'YYYY-MM') AS period, COALESCE(SUM(total),0) AS total
       FROM sales_invoices
      WHERE company_id = $1 AND status <> 'VOID' AND date >= $2 AND date <= $3
      GROUP BY 1`,
    [companyId, from, to],
  );
  const purchases = await db.query<{ period: string; total: string }>(
    `SELECT to_char(date, 'YYYY-MM') AS period, COALESCE(SUM(total),0) AS total
       FROM purchase_invoices
      WHERE company_id = $1 AND status <> 'VOID' AND date >= $2 AND date <= $3
      GROUP BY 1`,
    [companyId, from, to],
  );
  const plMap = new Map(pl.rows.map((r) => [r.period, r]));
  const salesMap = new Map(sales.rows.map((r) => [r.period, r]));
  const purchMap = new Map(purchases.rows.map((r) => [r.period, r]));
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const period = `${year}-${String(m).padStart(2, "0")}`;
    const revenue = dec(plMap.get(period)?.revenue ?? "0");
    const expense = dec(plMap.get(period)?.expense ?? "0");
    months.push({
      period,
      month: m,
      revenue: fmt(revenue),
      expense: fmt(expense),
      netProfit: fmt(revenue - expense),
      salesTotal: fmt(dec(salesMap.get(period)?.total ?? "0")),
      purchaseTotal: fmt(dec(purchMap.get(period)?.total ?? "0")),
    });
  }
  let totalRevenue = 0n;
  let totalExpense = 0n;
  let totalSales = 0n;
  let totalPurchases = 0n;
  for (const m of months) {
    totalRevenue += dec(m.revenue);
    totalExpense += dec(m.expense);
    totalSales += dec(m.salesTotal);
    totalPurchases += dec(m.purchaseTotal);
  }
  return {
    year,
    months,
    totals: {
      revenue: fmt(totalRevenue),
      expense: fmt(totalExpense),
      netProfit: fmt(totalRevenue - totalExpense),
      salesTotal: fmt(totalSales),
      purchaseTotal: fmt(totalPurchases),
    },
  };
}

// Agenda mendatang: jatuh tempo faktur penjualan/pembelian belum lunas + jadwal akrual berulang.
export async function getDashboardUpcomingEvents(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  daysRaw?: string,
) {
  const asOf = validDate(asOfRaw, new Date().toISOString().slice(0, 10));
  let days = 30;
  if (daysRaw !== undefined && daysRaw !== "") {
    if (!/^\d+$/.test(daysRaw)) throw new LedgerError("days must be a non-negative integer", 400);
    days = Number(daysRaw);
    if (days > 3660) throw new LedgerError("days too large", 400);
  }
  const asOfDate = new Date(`${asOf}T00:00:00Z`);
  const toDate = new Date(asOfDate.getTime() + days * 86400000);
  const to = toDate.toISOString().slice(0, 10);

  const ar = await db.query<{
    id: string; number: string; date: string | Date; due_date: string | Date; customer_name: string; total: string;
  }>(
    `SELECT id, number, date, due_date, customer_name, total
       FROM sales_invoices
      WHERE company_id = $1 AND status = 'POSTED' AND due_date IS NOT NULL
        AND due_date >= $2 AND due_date <= $3
      ORDER BY due_date, number`,
    [companyId, asOf, to],
  );
  const ap = await db.query<{
    id: string; number: string; date: string | Date; due_date: string | Date; supplier_name: string; total: string;
  }>(
    `SELECT id, number, date, due_date, supplier_name, total
       FROM purchase_invoices
      WHERE company_id = $1 AND status = 'POSTED' AND due_date IS NOT NULL
        AND due_date >= $2 AND due_date <= $3
      ORDER BY due_date, number`,
    [companyId, asOf, to],
  );
  const accrual = await db.query<{
    id: string; number: string; memo: string; amount: string; day_of_month: number;
    start_period: string; end_period: string | null; last_generated_period: string | null;
  }>(
    `SELECT id, number, memo, amount, day_of_month, start_period, end_period, last_generated_period
       FROM accrual_schedules
      WHERE company_id = $1 AND is_active = true
      ORDER BY number`,
    [companyId],
  );

  type Ev = {
    type: string;
    id: string;
    number: string;
    partner: string;
    date: string;
    dueDate: string;
    daysLeft: number;
    total: string;
    description: string;
  };
  const events: Ev[] = [];
  const diffDays = (d: string) => Math.round((new Date(`${d}T00:00:00Z`).getTime() - asOfDate.getTime()) / 86400000);

  for (const r of ar.rows) {
    const dueDate = dateIso(r.due_date);
    events.push({
      type: "AR_DUE",
      id: r.id,
      number: r.number,
      partner: r.customer_name,
      date: dateIso(r.date),
      dueDate,
      daysLeft: diffDays(dueDate),
      total: fmt(dec(r.total)),
      description: `Piutang jatuh tempo ${r.number}`,
    });
  }
  for (const r of ap.rows) {
    const dueDate = dateIso(r.due_date);
    events.push({
      type: "AP_DUE",
      id: r.id,
      number: r.number,
      partner: r.supplier_name,
      date: dateIso(r.date),
      dueDate,
      daysLeft: diffDays(dueDate),
      total: fmt(dec(r.total)),
      description: `Utang jatuh tempo ${r.number}`,
    });
  }
  for (const a of accrual.rows) {
    // Jadwal berikutnya = bulan pertama >= periode asOf yang belum digenerate dan masih dalam rentang jadwal.
    const curPeriod = asOf.slice(0, 7);
    let nextPeriod: string | null = a.last_generated_period && a.last_generated_period >= curPeriod
      ? addMonths(a.last_generated_period, 1)
      : curPeriod;
    if (nextPeriod < a.start_period) nextPeriod = a.start_period;
    if (a.end_period && nextPeriod > a.end_period) continue;
    const [y, m] = nextPeriod.split("-").map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const day = Math.min(a.day_of_month, lastDay);
    const dueDate = `${nextPeriod}-${String(day).padStart(2, "0")}`;
    if (dueDate < asOf || dueDate > to) continue;
    events.push({
      type: "ACCRUAL",
      id: a.id,
      number: a.number,
      partner: "",
      date: dueDate,
      dueDate,
      daysLeft: diffDays(dueDate),
      total: fmt(dec(a.amount)),
      description: a.memo || `Jurnal akrual ${a.number}`,
    });
  }
  events.sort((x, y) => (x.dueDate < y.dueDate ? -1 : x.dueDate > y.dueDate ? 1 : x.number.localeCompare(y.number)));
  return { asOf, days, to, count: events.length, events };
}

function addMonths(period: string, n: number): string {
  const [y, m] = period.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

// Laba per cabang (dimensi branch_id pada baris jurnal).
export async function getDashboardBranchProfit(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const today = new Date().toISOString().slice(0, 10);
  const from = validDate(fromRaw, `${today.slice(0, 7)}-01`);
  const to = validDate(toRaw, today);
  if (from > to) throw new LedgerError("from must be <= to", 400);

  const r = await db.query<{
    branch_id: string | null; name: string | null; revenue: string; expense: string;
  }>(
    `SELECT jl.branch_id,
            b.name,
            COALESCE(SUM(CASE WHEN a.type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' THEN jl.debit - jl.credit ELSE 0 END), 0) AS expense
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
       LEFT JOIN branches b ON b.id = jl.branch_id AND b.company_id = jl.company_id
      WHERE jl.company_id = $1 AND j.date >= $2 AND j.date <= $3
        AND a.type IN ('REVENUE','EXPENSE') AND j.source <> 'CLOSE'
      GROUP BY jl.branch_id, b.name
      ORDER BY b.name NULLS LAST`,
    [companyId, from, to],
  );
  let totalRevenue = 0n;
  let totalExpense = 0n;
  const rows = r.rows.map((x) => {
    const revenue = dec(x.revenue);
    const expense = dec(x.expense);
    totalRevenue += revenue;
    totalExpense += expense;
    return {
      branchId: x.branch_id,
      name: x.branch_id ? (x.name ?? "(cabang dihapus)") : "Tanpa Cabang",
      revenue: fmt(revenue),
      expense: fmt(expense),
      profit: fmt(revenue - expense),
    };
  });
  return {
    from,
    to,
    rows,
    totals: {
      revenue: fmt(totalRevenue),
      expense: fmt(totalExpense),
      profit: fmt(totalRevenue - totalExpense),
    },
  };
}
