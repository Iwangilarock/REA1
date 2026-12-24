import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError, type AccountType } from "../ledger.js";
import { divAmount } from "./inventory.service.js";

function isValidDate(s: string | undefined): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function requireDate(v: string | undefined, label: string): string {
  if (!v) throw new LedgerError(`${label} required`, 400);
  if (!isValidDate(v)) throw new LedgerError("Invalid date", 400);
  return v;
}

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

export async function agingReceivable(db: Queryable, companyId: string, asOfRaw: string | undefined) {
  if (!asOfRaw) throw new LedgerError("asOf required", 400);
  if (!isValidDate(asOfRaw)) throw new LedgerError("Invalid date", 400);
  const asOf = asOfRaw;

  const r = await db.query<{
    id: string; number: string; customer_name: string; date: string | Date; due_date: string | Date | null;
    total: string; tax_amount: string; paid: string; returned: string; applied: string;
  }>(
    `SELECT si.id, si.number, si.customer_name, si.date, si.due_date, si.total, si.tax_amount,
            COALESCE((SELECT SUM(sr.amount) FROM sales_receipts sr
                       WHERE sr.company_id = si.company_id AND sr.invoice_id = si.id
                         AND sr.status = 'POSTED'), 0) AS paid,
            COALESCE((SELECT SUM(srt.total + srt.tax_amount) FROM sales_returns srt
                       WHERE srt.company_id = si.company_id AND srt.invoice_id = si.id
                         AND srt.status = 'POSTED'), 0) AS returned,
            COALESCE((SELECT SUM(a.amount) FROM down_payment_applications a
                       WHERE a.company_id = si.company_id AND a.invoice_id = si.id
                         AND a.kind = 'SALES' AND a.status = 'POSTED'), 0) AS applied
       FROM sales_invoices si
      WHERE si.company_id = $1 AND si.status IN ('POSTED','PAID') AND si.date <= $2
      ORDER BY si.date, si.number`,
    [companyId, asOf],
  );

  const totals = { current: 0n, d1_30: 0n, d31_60: 0n, d61_90: 0n, over_90: 0n };
  const rows: {
    invoice_id: string; number: string; customer_name: string; date: string; invoice_date: string;
    due_date: string; receivable: string; paid: string; outstanding: string; days: number; bucket: string;
  }[] = [];

  for (const inv of r.rows) {
    const date = inv.date instanceof Date ? inv.date.toISOString().slice(0, 10) : String(inv.date).slice(0, 10);
    const dueDate = inv.due_date
      ? (inv.due_date instanceof Date ? inv.due_date.toISOString().slice(0, 10) : String(inv.due_date).slice(0, 10))
      : date;
    const receivable = dec(inv.total) + dec(inv.tax_amount);
    const paid = dec(inv.paid);
    const outstanding = receivable - paid - dec(inv.returned) - dec(inv.applied);
    if (outstanding <= 0n) continue;
    const days = daysBetween(dueDate, asOf);
    let bucket: string;
    if (days <= 0) { bucket = "CURRENT"; totals.current += outstanding; }
    else if (days <= 30) { bucket = "1_30"; totals.d1_30 += outstanding; }
    else if (days <= 60) { bucket = "31_60"; totals.d31_60 += outstanding; }
    else if (days <= 90) { bucket = "61_90"; totals.d61_90 += outstanding; }
    else { bucket = "OVER_90"; totals.over_90 += outstanding; }
    rows.push({
      invoice_id: inv.id,
      number: inv.number,
      customer_name: inv.customer_name,
      date,
      invoice_date: date,
      due_date: dueDate,
      receivable: fmt(receivable),
      paid: fmt(paid),
      outstanding: fmt(outstanding),
      days,
      bucket,
    });
  }
  rows.sort((a, b) => (b.days - a.days) || a.number.localeCompare(b.number));

  return {
    as_of: asOf,
    totals: {
      current: fmt(totals.current),
      d1_30: fmt(totals.d1_30),
      d31_60: fmt(totals.d31_60),
      d61_90: fmt(totals.d61_90),
      over_90: fmt(totals.over_90),
      total: fmt(totals.current + totals.d1_30 + totals.d31_60 + totals.d61_90 + totals.over_90),
    },
    rows,
  };
}

export async function agingPayable(db: Queryable, companyId: string, asOfRaw: string | undefined) {
  if (!asOfRaw) throw new LedgerError("asOf required", 400);
  if (!isValidDate(asOfRaw)) throw new LedgerError("Invalid date", 400);
  const asOf = asOfRaw;

  const r = await db.query<{
    id: string; number: string; supplier_name: string; date: string | Date; due_date: string | Date | null;
    total: string; tax_amount: string; paid: string; returned: string; applied: string;
  }>(
    `SELECT pi.id, pi.number, pi.supplier_name, pi.date, pi.due_date, pi.total, pi.tax_amount,
            COALESCE((SELECT SUM(pp.amount) FROM purchase_payments pp
                       WHERE pp.company_id = pi.company_id AND pp.invoice_id = pi.id
                         AND pp.status = 'POSTED'), 0) AS paid,
            COALESCE((SELECT SUM(prr.total + prr.tax_amount) FROM purchase_returns prr
                       WHERE prr.company_id = pi.company_id AND prr.invoice_id = pi.id
                         AND prr.status = 'POSTED'), 0) AS returned,
            COALESCE((SELECT SUM(a.amount) FROM down_payment_applications a
                       WHERE a.company_id = pi.company_id AND a.invoice_id = pi.id
                         AND a.kind = 'PURCHASE' AND a.status = 'POSTED'), 0) AS applied
       FROM purchase_invoices pi
      WHERE pi.company_id = $1 AND pi.status IN ('POSTED','PAID') AND pi.date <= $2
      ORDER BY pi.date, pi.number`,
    [companyId, asOf],
  );

  const totals = { current: 0n, d1_30: 0n, d31_60: 0n, d61_90: 0n, over_90: 0n };
  const rows: {
    invoice_id: string; number: string; supplier_name: string; date: string; invoice_date: string;
    due_date: string; payable: string; paid: string; outstanding: string; days: number; bucket: string;
  }[] = [];

  for (const inv of r.rows) {
    const date = inv.date instanceof Date ? inv.date.toISOString().slice(0, 10) : String(inv.date).slice(0, 10);
    const dueDate = inv.due_date
      ? (inv.due_date instanceof Date ? inv.due_date.toISOString().slice(0, 10) : String(inv.due_date).slice(0, 10))
      : date;
    const payable = dec(inv.total) + dec(inv.tax_amount);
    const paid = dec(inv.paid);
    const outstanding = payable - paid - dec(inv.returned) - dec(inv.applied);
    if (outstanding <= 0n) continue;
    const days = daysBetween(dueDate, asOf);
    let bucket: string;
    if (days <= 0) { bucket = "CURRENT"; totals.current += outstanding; }
    else if (days <= 30) { bucket = "1_30"; totals.d1_30 += outstanding; }
    else if (days <= 60) { bucket = "31_60"; totals.d31_60 += outstanding; }
    else if (days <= 90) { bucket = "61_90"; totals.d61_90 += outstanding; }
    else { bucket = "OVER_90"; totals.over_90 += outstanding; }
    rows.push({
      invoice_id: inv.id,
      number: inv.number,
      supplier_name: inv.supplier_name,
      date,
      invoice_date: date,
      due_date: dueDate,
      payable: fmt(payable),
      paid: fmt(paid),
      outstanding: fmt(outstanding),
      days,
      bucket,
    });
  }
  rows.sort((a, b) => (b.days - a.days) || a.number.localeCompare(b.number));

  return {
    as_of: asOf,
    totals: {
      current: fmt(totals.current),
      d1_30: fmt(totals.d1_30),
      d31_60: fmt(totals.d31_60),
      d61_90: fmt(totals.d61_90),
      over_90: fmt(totals.over_90),
      total: fmt(totals.current + totals.d1_30 + totals.d31_60 + totals.d61_90 + totals.over_90),
    },
    rows,
  };
}

export async function cashFlow(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = requireDate(fromRaw, "from");
  const to = requireDate(toRaw, "to");

  const cash = await db.query<{ account_id: string }>(
    `SELECT DISTINCT account_id FROM bank_accounts WHERE company_id = $1`,
    [companyId],
  );
  const cashIds = cash.rows.map((x) => x.account_id);
  if (!cashIds.length) {
    return {
      from, to, opening: fmt(0n),
      operating: { in: fmt(0n), out: fmt(0n), net: fmt(0n) },
      investing: { in: fmt(0n), out: fmt(0n), net: fmt(0n) },
      financing: { in: fmt(0n), out: fmt(0n), net: fmt(0n) },
      net_change: fmt(0n), closing: fmt(0n),
    };
  }
  const placeholders = cashIds.map((_, i) => `$${i + 2}`).join(",");

  const op = await db.query<{ d: string; c: string }>(
    `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
       FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
      WHERE jl.company_id = $1 AND jl.account_id IN (${placeholders}) AND j.date < $${cashIds.length + 2}`,
    [companyId, ...cashIds, from],
  );
  const opening = dec(op.rows[0].d) - dec(op.rows[0].c);

  const journals = await db.query<{ id: string; number: string }>(
    `SELECT DISTINCT j.id, j.number
       FROM journals j
       JOIN journal_lines jl ON jl.journal_id = j.id
      WHERE j.company_id = $1 AND j.status = 'POSTED'
        AND j.date >= $${cashIds.length + 2} AND j.date <= $${cashIds.length + 3}
        AND jl.account_id IN (${placeholders})
      ORDER BY j.number`,
    [companyId, ...cashIds, from, to],
  );

  const cashSet = new Set(cashIds);
  const bucket = () => ({ in: 0n, out: 0n });
  const operating = bucket();
  const investing = bucket();
  const financing = bucket();

  for (const j of journals.rows) {
    const lines = await db.query<{
      account_id: string; debit: string; credit: string; code: string; type: string;
    }>(
      `SELECT jl.account_id, jl.debit, jl.credit, a.code, a.type
         FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.journal_id = $1 ORDER BY jl.id`,
      [j.id],
    );
    let net = 0n;
    let isInvesting = false;
    let isFinancing = false;
    for (const l of lines.rows) {
      if (cashSet.has(l.account_id)) {
        net += dec(l.debit) - dec(l.credit);
        continue;
      }
      if (l.code.startsWith("15")) isInvesting = true;
      if (
        l.type === "EQUITY" ||
        (l.type === "LIABILITY" && !["2100", "2110", "2150", "2200"].includes(l.code))
      ) {
        isFinancing = true;
      }
    }
    if (net === 0n) continue;
    const target = isInvesting ? investing : isFinancing ? financing : operating;
    if (net > 0n) target.in += net;
    else target.out += -net;
  }

  const pack = (b: { in: bigint; out: bigint }) => ({ in: fmt(b.in), out: fmt(b.out), net: fmt(b.in - b.out) });
  const operatingOut = pack(operating);
  const investingOut = pack(investing);
  const financingOut = pack(financing);
  const totalIn = operating.in + investing.in + financing.in;
  const totalOut = operating.out + investing.out + financing.out;
  const netChange = totalIn - totalOut;

  return {
    from,
    to,
    opening: fmt(opening),
    operating: operatingOut,
    investing: investingOut,
    financing: financingOut,
    net_change: fmt(netChange),
    closing: fmt(opening + netChange),
  };
}

export async function salesByCustomer(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = requireDate(fromRaw, "from");
  const to = requireDate(toRaw, "to");

  const r = await db.query<{
    customer_name: string; invoices: number; gross: string; tax: string;
  }>(
    `SELECT customer_name, count(*)::int AS invoices,
            COALESCE(SUM(total),0) AS gross,
            COALESCE(SUM(tax_amount),0) AS tax
       FROM sales_invoices
      WHERE company_id = $1 AND status IN ('POSTED','PAID')
        AND date BETWEEN $2 AND $3
      GROUP BY customer_name`,
    [companyId, from, to],
  );

  let grand = 0n;
  const rows = r.rows.map((row) => {
    const gross = dec(row.gross);
    const tax = dec(row.tax);
    const total = gross + tax;
    grand += total;
    return {
      customer_name: row.customer_name,
      invoices: Number(row.invoices),
      gross: fmt(gross),
      tax: fmt(tax),
      total: fmt(total),
      _total: total,
    };
  });
  rows.sort((a, b) => (b._total > a._total ? 1 : b._total < a._total ? -1 : 0));
  return {
    from,
    to,
    rows: rows.map(({ _total, ...rest }) => rest),
    grand_total: fmt(grand),
  };
}

export function optDate(v: string | undefined): string | undefined {
  if (v === undefined || v === "") return undefined;
  if (!isValidDate(v)) throw new LedgerError("Invalid date", 400);
  return v;
}

export async function productionCost(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemId?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const params: unknown[] = [companyId];
  const where = ["wo.company_id = $1", "wo.status <> 'VOID'"];
  if (from) { params.push(from); where.push(`wo.date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`wo.date <= $${params.length}`); }
  if (itemId) { params.push(itemId); where.push(`wo.item_id = $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string; status: string; item_code: string; item_name: string;
    qty: string; received_qty: string; variance_amount: string | null;
    material_cost: string; allocated_cost: string; finished_qty: string;
  }>(
    `SELECT wo.id, wo.number, wo.date::text AS date, wo.status, i.code AS item_code, i.name AS item_name,
            wo.qty, wo.received_qty, wo.variance_amount,
            COALESCE((SELECT SUM(mi.total_cost) FROM material_issues mi
                       WHERE mi.company_id = wo.company_id AND mi.wo_id = wo.id AND mi.status = 'POSTED'), 0) AS material_cost,
            COALESCE((SELECT SUM(ca.amount) FROM cost_allocations ca
                       WHERE ca.company_id = wo.company_id AND ca.wo_id = wo.id AND ca.status = 'POSTED'), 0) AS allocated_cost,
            COALESCE((SELECT SUM(fg.qty) FROM finished_goods_receipts fg
                       WHERE fg.company_id = wo.company_id AND fg.wo_id = wo.id AND fg.status = 'POSTED'), 0) AS finished_qty
       FROM work_orders wo
       JOIN items i ON i.id = wo.item_id
      WHERE ${where.join(" AND ")}
      ORDER BY wo.date, wo.number`,
    params,
  );

  let tMaterial = 0n, tAlloc = 0n, tTotal = 0n, tFinished = 0n, tReceived = 0n;
  const rows = r.rows.map((row) => {
    const materialCost = dec(row.material_cost);
    const allocatedCost = dec(row.allocated_cost);
    const totalCost = materialCost + allocatedCost;
    const receivedQty = dec(row.received_qty);
    const finishedQty = dec(row.finished_qty);
    const unitCost = receivedQty > 0n ? divAmount(totalCost, receivedQty) : 0n;
    tMaterial += materialCost;
    tAlloc += allocatedCost;
    tTotal += totalCost;
    tFinished += finishedQty;
    tReceived += receivedQty;
    return {
      woId: row.id,
      number: row.number,
      date: row.date,
      status: row.status,
      itemCode: row.item_code,
      itemName: row.item_name,
      qty: fmt(dec(row.qty)),
      receivedQty: fmt(receivedQty),
      materialCost: fmt(materialCost),
      allocatedCost: fmt(allocatedCost),
      totalCost: fmt(totalCost),
      unitCost: fmt(unitCost),
      finishedQty: fmt(finishedQty),
      varianceAmount: fmt(row.variance_amount ? dec(row.variance_amount) : 0n),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    rows,
    totals: {
      materialCost: fmt(tMaterial),
      allocatedCost: fmt(tAlloc),
      totalCost: fmt(tTotal),
      finishedQty: fmt(tFinished),
      receivedQty: fmt(tReceived),
    },
  };
}

export async function productionSummary(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const params: unknown[] = [companyId];
  const where = ["wo.company_id = $1", "wo.status <> 'VOID'"];
  if (from) { params.push(from); where.push(`wo.date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`wo.date <= $${params.length}`); }
  const r = await db.query<{
    item_id: string; code: string; name: string; wo_count: number;
    qty_planned: string; qty_produced: string;
    material_cost: string; allocated_cost: string;
  }>(
    `SELECT wo.item_id, i.code, i.name, count(*)::int AS wo_count,
            COALESCE(SUM(wo.qty),0) AS qty_planned,
            COALESCE(SUM(COALESCE((SELECT SUM(fg.qty) FROM finished_goods_receipts fg
                                    WHERE fg.company_id = wo.company_id AND fg.wo_id = wo.id AND fg.status = 'POSTED'),0)),0) AS qty_produced,
            COALESCE(SUM(COALESCE((SELECT SUM(mi.total_cost) FROM material_issues mi
                                    WHERE mi.company_id = wo.company_id AND mi.wo_id = wo.id AND mi.status = 'POSTED'),0)),0) AS material_cost,
            COALESCE(SUM(COALESCE((SELECT SUM(ca.amount) FROM cost_allocations ca
                                    WHERE ca.company_id = wo.company_id AND ca.wo_id = wo.id AND ca.status = 'POSTED'),0)),0) AS allocated_cost
       FROM work_orders wo
       JOIN items i ON i.id = wo.item_id
      WHERE ${where.join(" AND ")}
      GROUP BY wo.item_id, i.code, i.name
      ORDER BY i.code`,
    params,
  );

  let tPlanned = 0n, tProduced = 0n, tCost = 0n;
  const rows = r.rows.map((row) => {
    const qtyPlanned = dec(row.qty_planned);
    const qtyProduced = dec(row.qty_produced);
    const totalCost = dec(row.material_cost) + dec(row.allocated_cost);
    const unitCost = qtyProduced > 0n ? divAmount(totalCost, qtyProduced) : 0n;
    tPlanned += qtyPlanned;
    tProduced += qtyProduced;
    tCost += totalCost;
    return {
      itemId: row.item_id,
      code: row.code,
      name: row.name,
      woCount: Number(row.wo_count),
      qtyPlanned: fmt(qtyPlanned),
      qtyProduced: fmt(qtyProduced),
      totalCost: fmt(totalCost),
      unitCost: fmt(unitCost),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    rows,
    totals: {
      qtyPlanned: fmt(tPlanned),
      qtyProduced: fmt(tProduced),
      totalCost: fmt(tCost),
    },
  };
}

export async function assetsByLocation(db: Queryable, companyId: string) {
  const r = await db.query<{
    location: string; id: string; cost: string; accumulated: string;
  }>(
    `SELECT fa.location, fa.id, fa.cost,
            COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED'), 0) AS accumulated
       FROM fixed_assets fa
      WHERE fa.company_id = $1 AND fa.status = 'ACTIVE'
      ORDER BY fa.location, fa.name`,
    [companyId],
  );
  const groups = new Map<string, { count: number; cost: bigint; accum: bigint }>();
  let tCount = 0, tCost = 0n, tAccum = 0n;
  for (const row of r.rows) {
    const cost = dec(row.cost);
    const accum = dec(row.accumulated);
    const g = groups.get(row.location) ?? { count: 0, cost: 0n, accum: 0n };
    g.count += 1;
    g.cost += cost;
    g.accum += accum;
    groups.set(row.location, g);
    tCount += 1;
    tCost += cost;
    tAccum += accum;
  }
  const rows = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([location, g]) => ({
      location,
      count: g.count,
      cost: fmt(g.cost),
      accumulatedDepreciation: fmt(g.accum),
      bookValue: fmt(g.cost - g.accum),
    }));
  return {
    rows,
    totals: {
      count: tCount,
      cost: fmt(tCost),
      accumulatedDepreciation: fmt(tAccum),
      bookValue: fmt(tCost - tAccum),
    },
  };
}

// ponytail: mirror cashFlow classification; keep in sync if rules change
async function loadCashContext(db: Queryable, companyId: string, from: string, to: string) {
  const cash = await db.query<{ account_id: string }>(
    `SELECT DISTINCT account_id FROM bank_accounts WHERE company_id = $1`,
    [companyId],
  );
  const cashIds = cash.rows.map((x) => x.account_id);
  if (!cashIds.length) return null;
  const placeholders = cashIds.map((_, i) => `$${i + 2}`).join(",");
  const op = await db.query<{ d: string; c: string }>(
    `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
       FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
      WHERE jl.company_id = $1 AND jl.account_id IN (${placeholders}) AND j.date < $${cashIds.length + 2}`,
    [companyId, ...cashIds, from],
  );
  const opening = dec(op.rows[0].d) - dec(op.rows[0].c);
  const journals = await db.query<{ id: string; number: string }>(
    `SELECT DISTINCT j.id, j.number
       FROM journals j
       JOIN journal_lines jl ON jl.journal_id = j.id
      WHERE j.company_id = $1 AND j.status = 'POSTED'
        AND j.date >= $${cashIds.length + 2} AND j.date <= $${cashIds.length + 3}
        AND jl.account_id IN (${placeholders})
      ORDER BY j.number`,
    [companyId, ...cashIds, from, to],
  );
  return { cashIds, cashSet: new Set(cashIds), opening, journals: journals.rows };
}

type CashLine = { account_id: string; debit: string; credit: string; code: string; name: string; type: string };

async function journalLines(db: Queryable, journalId: string): Promise<CashLine[]> {
  const r = await db.query<CashLine>(
    `SELECT jl.account_id, jl.debit, jl.credit, a.code, a.name, a.type
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.journal_id = $1 ORDER BY jl.id`,
    [journalId],
  );
  return r.rows;
}

function classifyJournal(lines: CashLine[], cashSet: Set<string>) {
  let net = 0n;
  let isInvesting = false;
  let isFinancing = false;
  const counterparts = new Map<string, { code: string; name: string }>();
  for (const l of lines) {
    if (cashSet.has(l.account_id)) {
      net += dec(l.debit) - dec(l.credit);
      continue;
    }
    counterparts.set(l.account_id, { code: l.code, name: l.name });
    if (l.code.startsWith("15")) isInvesting = true;
    if (
      l.type === "EQUITY" ||
      (l.type === "LIABILITY" && !["2100", "2110", "2150", "2200"].includes(l.code))
    ) {
      isFinancing = true;
    }
  }
  return { net, isInvesting, isFinancing, counterparts };
}

export async function cashFlowDetail(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = requireDate(fromRaw, "from");
  const to = requireDate(toRaw, "to");

  const catEmpty = () => ({ in: 0n, out: 0n, items: new Map<string, { accountCode: string; accountName: string; in: bigint; out: bigint; journals: number }>() });
  const cats = { operating: catEmpty(), investing: catEmpty(), financing: catEmpty() };

  const ctx = await loadCashContext(db, companyId, from, to);
  if (!ctx) {
    return {
      from, to, opening: fmt(0n), closing: fmt(0n), netChange: fmt(0n), accounts: [],
      categories: {
        operating: { in: fmt(0n), out: fmt(0n), net: fmt(0n), items: [] },
        investing: { in: fmt(0n), out: fmt(0n), net: fmt(0n), items: [] },
        financing: { in: fmt(0n), out: fmt(0n), net: fmt(0n), items: [] },
      },
    };
  }

  const accRows = await db.query<{ id: string; name: string; account_id: string; code: string; aname: string }>(
    `SELECT ba.id, ba.name, ba.account_id, a.code, a.name AS aname
       FROM bank_accounts ba JOIN accounts a ON a.id = ba.account_id
      WHERE ba.company_id = $1 ORDER BY a.code, ba.name`,
    [companyId],
  );
  const perAccount = new Map<string, { id: string; name: string; account_id: string; code: string; aname: string; opening: bigint; in: bigint; out: bigint }>();
  for (const ba of accRows.rows) {
    perAccount.set(ba.id, { ...ba, opening: 0n, in: 0n, out: 0n });
  }
  const bankByAccount = new Map<string, string[]>();
  for (const ba of accRows.rows) {
    const list = bankByAccount.get(ba.account_id) ?? [];
    list.push(ba.id);
    bankByAccount.set(ba.account_id, list);
  }
  const cashIdList = [...bankByAccount.keys()];
  if (cashIdList.length) {
    const ph = cashIdList.map((_, i) => `$${i + 2}`).join(",");
    const opens = await db.query<{ account_id: string; d: string; c: string }>(
      `SELECT jl.account_id, COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
        WHERE jl.company_id = $1 AND jl.account_id IN (${ph}) AND j.date < $${cashIdList.length + 2}
        GROUP BY jl.account_id`,
      [companyId, ...cashIdList, from],
    );
    const openMap = new Map(opens.rows.map((r) => [r.account_id, dec(r.d) - dec(r.c)]));
    for (const [accountId, ids] of bankByAccount) {
      const open = openMap.get(accountId) ?? 0n;
      for (const id of ids) {
        const p = perAccount.get(id)!;
        p.opening = open;
      }
    }
  }

  for (const j of ctx.journals) {
    const lines = await journalLines(db, j.id);
    const { net, isInvesting, isFinancing, counterparts } = classifyJournal(lines, ctx.cashSet);
    for (const l of lines) {
      if (!ctx.cashSet.has(l.account_id)) continue;
      const lineNet = dec(l.debit) - dec(l.credit);
      for (const baId of bankByAccount.get(l.account_id) ?? []) {
        const p = perAccount.get(baId)!;
        if (lineNet > 0n) p.in += lineNet;
        else if (lineNet < 0n) p.out += -lineNet;
      }
    }
    if (net === 0n) continue;
    const catKey = isInvesting ? "investing" : isFinancing ? "financing" : "operating";
    const cat = cats[catKey];
    if (net > 0n) cat.in += net;
    else cat.out += -net;
    const single = counterparts.size === 1 ? [...counterparts.values()][0] : null;
    const itemKey = single ? `A:${single.code}:${single.name}` : "MULTI";
    const item = cat.items.get(itemKey) ?? {
      accountCode: single ? single.code : "MULTI",
      accountName: single ? single.name : "Multi akun",
      in: 0n, out: 0n, journals: 0,
    };
    if (net > 0n) item.in += net;
    else item.out += -net;
    item.journals += 1;
    cat.items.set(itemKey, item);
  }

  const packCat = (c: ReturnType<typeof catEmpty>) => ({
    in: fmt(c.in),
    out: fmt(c.out),
    net: fmt(c.in - c.out),
    items: [...c.items.values()]
      .map((i) => ({
        accountCode: i.accountCode,
        accountName: i.accountName,
        in: fmt(i.in),
        out: fmt(i.out),
        net: fmt(i.in - i.out),
        journals: i.journals,
      }))
      .sort((a, b) => (a.accountCode === "MULTI" ? 1 : 0) - (b.accountCode === "MULTI" ? 1 : 0) || b.net.localeCompare(a.net) || a.accountCode.localeCompare(b.accountCode)),
  });

  const categories = {
    operating: packCat(cats.operating),
    investing: packCat(cats.investing),
    financing: packCat(cats.financing),
  };
  const totalIn = cats.operating.in + cats.investing.in + cats.financing.in;
  const totalOut = cats.operating.out + cats.investing.out + cats.financing.out;
  const netChange = totalIn - totalOut;

  const accounts = [...perAccount.values()].map((p) => ({
    bankAccountId: p.id,
    name: p.name,
    accountCode: p.code,
    accountName: p.aname,
    opening: fmt(p.opening),
    in: fmt(p.in),
    out: fmt(p.out),
    net: fmt(p.in - p.out),
    closing: fmt(p.opening + p.in - p.out),
  }));

  return {
    from,
    to,
    opening: fmt(ctx.opening),
    closing: fmt(ctx.opening + netChange),
    netChange: fmt(netChange),
    accounts,
    categories,
  };
}

export async function cashFlowIndirect(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = requireDate(fromRaw, "from");
  const to = requireDate(toRaw, "to");
  const direct = await cashFlow(db, companyId, from, to);
  const opening = dec(direct.opening);
  const netChange = dec(direct.net_change);
  const closing = dec(direct.closing);

  const pl = await db.query<{ type: string; d: string; c: string }>(
    `SELECT a.type, COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND j.date >= $2 AND j.date <= $3 AND a.type IN ('REVENUE','EXPENSE')
        AND j.source <> 'CLOSE'
      GROUP BY a.type`,
    [companyId, from, to],
  );
  let revenue = 0n, expense = 0n;
  for (const r of pl.rows) {
    if (r.type === "REVENUE") revenue += dec(r.c) - dec(r.d);
    else expense += dec(r.d) - dec(r.c);
  }
  const netProfit = revenue - expense;

  const depr = await db.query<{ code: string; name: string; amount: string }>(
    `SELECT a.code, a.name, COALESCE(SUM(jl.debit - jl.credit),0) AS amount
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND j.date >= $2 AND j.date <= $3
        AND a.type = 'EXPENSE' AND j.source <> 'CLOSE'
        AND (a.name ILIKE '%penyusutan%' OR a.name ILIKE '%amortisasi%')
      GROUP BY a.id, a.code, a.name
      ORDER BY a.code`,
    [companyId, from, to],
  );
  const adjustments: { accountCode: string; accountName: string; amount: bigint }[] = [];
  let totalAdjustments = 0n;
  for (const r of depr.rows) {
    const amount = dec(r.amount);
    if (amount === 0n) continue;
    adjustments.push({ accountCode: r.code, accountName: r.name, amount });
    totalAdjustments += amount;
  }

  const wcCand = await db.query<{ id: string; code: string; name: string; type: string }>(
    `SELECT id, code, name, type FROM accounts
      WHERE company_id = $1
        AND ((type = 'ASSET' AND (code LIKE '12%' OR code LIKE '13%')) OR (type = 'LIABILITY' AND code LIKE '21%'))
      ORDER BY code`,
    [companyId],
  );
  const wcIds = wcCand.rows.map((r) => r.id);
  const wcBal = { begin: new Map<string, bigint>(), end: new Map<string, bigint>() };
  if (wcIds.length) {
    const ph = wcIds.map((_, i) => `$${i + 2}`).join(",");
    const begin = await db.query<{ account_id: string; d: string; c: string }>(
      `SELECT jl.account_id, COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
        WHERE jl.company_id = $1 AND jl.account_id IN (${ph}) AND j.date < $${wcIds.length + 2}
        GROUP BY jl.account_id`,
      [companyId, ...wcIds, from],
    );
    const end = await db.query<{ account_id: string; d: string; c: string }>(
      `SELECT jl.account_id, COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
        WHERE jl.company_id = $1 AND jl.account_id IN (${ph}) AND j.date <= $${wcIds.length + 2}
        GROUP BY jl.account_id`,
      [companyId, ...wcIds, to],
    );
    for (const r of begin.rows) wcBal.begin.set(r.account_id, dec(r.d) - dec(r.c));
    for (const r of end.rows) wcBal.end.set(r.account_id, dec(r.d) - dec(r.c));
  }
  const workingCapital: { accountCode: string; accountName: string; amount: bigint }[] = [];
  let totalWorkingCapital = 0n;
  for (const a of wcCand.rows) {
    const delta = (wcBal.end.get(a.id) ?? 0n) - (wcBal.begin.get(a.id) ?? 0n);
    if (delta === 0n) continue;
    const amount = -delta;
    workingCapital.push({ accountCode: a.code, accountName: a.name, amount });
    totalWorkingCapital += amount;
  }

  const invNet = dec(direct.investing.net);
  const finNet = dec(direct.financing.net);
  let operatingCash = netProfit + totalAdjustments + totalWorkingCapital;
  let netChangeCheck = operatingCash + invNet + finNet;
  if (netChangeCheck !== netChange) {
    const residual = netChange - netChangeCheck;
    adjustments.push({ accountCode: "OTHER", accountName: "Lain-lain", amount: residual });
    totalAdjustments += residual;
    operatingCash += residual;
    netChangeCheck = netChange;
  }

  return {
    from,
    to,
    opening: fmt(opening),
    closing: fmt(closing),
    netChange: fmt(netChange),
    netProfit: fmt(netProfit),
    adjustments: adjustments.map((a) => ({ accountCode: a.accountCode, accountName: a.accountName, amount: fmt(a.amount) })),
    totalAdjustments: fmt(totalAdjustments),
    workingCapital: workingCapital.map((w) => ({ accountCode: w.accountCode, accountName: w.accountName, amount: fmt(w.amount) })),
    totalWorkingCapital: fmt(totalWorkingCapital),
    operatingCash: fmt(operatingCash),
    investing: direct.investing,
    financing: direct.financing,
    netChangeCheck: fmt(netChangeCheck),
  };
}

function pct2(part: bigint, base: bigint): string | null {
  if (base === 0n) return null;
  const neg = (part < 0n) !== (base < 0n);
  const a = part < 0n ? -part : part;
  const b = base < 0n ? -base : base;
  const hundredths = (a * 10000n) / b;
  const int = hundredths / 100n;
  const frac = (hundredths % 100n).toString().padStart(2, "0");
  return `${neg ? "-" : ""}${int}.${frac}`;
}

export async function cogsReport(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = requireDate(fromRaw, "from");
  const to = requireDate(toRaw, "to");

  const invBal = async (cond: string, params: unknown[]) => {
    const r = await db.query<{ d: string; c: string }>(
      `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
         FROM journal_lines jl
         JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
         JOIN accounts a ON a.id = jl.account_id
        WHERE jl.company_id = $1 AND a.type = 'ASSET' AND a.code LIKE '13%' AND ${cond}`,
      params,
    );
    return dec(r.rows[0].d) - dec(r.rows[0].c);
  };
  const openingInventory = await invBal("j.date < $2", [companyId, from]);
  const closingInventory = await invBal("j.date <= $2", [companyId, to]);
  const purchasesRow = await db.query<{ d: string }>(
    `SELECT COALESCE(SUM(jl.debit),0) AS d
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND a.type = 'ASSET' AND a.code LIKE '13%' AND j.date >= $2 AND j.date <= $3`,
    [companyId, from, to],
  );
  const purchases = dec(purchasesRow.rows[0].d);

  const cogsAcc = await db.query<{ code: string; name: string; amount: string }>(
    `SELECT a.code, a.name, COALESCE(SUM(jl.debit - jl.credit),0) AS amount
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND a.type = 'EXPENSE' AND j.source <> 'CLOSE'
        AND (a.code LIKE '51%' OR a.name ILIKE '%harga pokok penjualan%' OR a.name ILIKE '%hpp%')
        AND j.date >= $2 AND j.date <= $3
      GROUP BY a.id, a.code, a.name
      ORDER BY a.code`,
    [companyId, from, to],
  );
  let cogs = 0n;
  for (const r of cogsAcc.rows) cogs += dec(r.amount);
  const cogsFormula = openingInventory + purchases - closingInventory;
  const adjustments = cogs - cogsFormula;

  const rev = await db.query<{ d: string; c: string }>(
    `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND a.type = 'REVENUE' AND j.source <> 'CLOSE' AND j.date >= $2 AND j.date <= $3`,
    [companyId, from, to],
  );
  const revenue = dec(rev.rows[0].c) - dec(rev.rows[0].d);
  const grossProfit = revenue - cogs;

  let actualUsage: string | null = null;
  try {
    const u = await db.query<{ total: string }>(
      `SELECT COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE amount END),0) AS total
         FROM item_movements
        WHERE company_id = $1 AND type = 'OUT' AND date >= $2 AND date <= $3`,
      [companyId, from, to],
    );
    actualUsage = fmt(dec(u.rows[0]?.total ?? "0"));
  } catch {
    actualUsage = null;
  }

  return {
    from,
    to,
    openingInventory: fmt(openingInventory),
    purchases: fmt(purchases),
    closingInventory: fmt(closingInventory),
    cogs: fmt(cogs),
    cogsFormula: fmt(cogsFormula),
    adjustments: fmt(adjustments),
    revenue: fmt(revenue),
    grossProfit: fmt(grossProfit),
    grossMarginPct: pct2(grossProfit, revenue),
    actualUsage,
  };
}

export async function grossProfitByItem(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = requireDate(fromRaw, "from");
  const to = requireDate(toRaw, "to");

  const revRows = await db.query<{ item_id: string; code: string; name: string; qty: string; revenue: string }>(
    `SELECT sol.item_id, i.code, i.name,
            COALESCE(SUM(dl.qty),0) AS qty,
            COALESCE(SUM(dl.amount),0) AS revenue
       FROM deliveries d
       JOIN delivery_lines dl ON dl.delivery_id = d.id AND dl.company_id = d.company_id
       JOIN sales_order_lines sol ON sol.id = dl.so_line_id AND sol.company_id = d.company_id
       JOIN items i ON i.id = sol.item_id AND i.company_id = d.company_id
      WHERE d.company_id = $1 AND d.status = 'POSTED'
        AND d.date >= $2 AND d.date <= $3
      GROUP BY sol.item_id, i.code, i.name`,
    [companyId, from, to],
  );
  const cogsRows = await db.query<{ item_id: string; cogs: string }>(
    `SELECT m.item_id,
            COALESCE(SUM(CASE WHEN m.amount < 0 THEN -m.amount ELSE m.amount END),0) AS cogs
       FROM item_movements m
       JOIN deliveries d ON d.id = m.ref_id AND d.company_id = m.company_id
      WHERE m.company_id = $1 AND m.type = 'OUT' AND m.ref_type = 'DO'
        AND d.status = 'POSTED' AND d.date >= $2 AND d.date <= $3
      GROUP BY m.item_id`,
    [companyId, from, to],
  );
  const cogsMap = new Map(cogsRows.rows.map((r) => [r.item_id, dec(r.cogs)]));

  let tQty = 0n, tRev = 0n, tCogs = 0n;
  const rows = revRows.rows.map((r) => {
    const qty = dec(r.qty);
    const revenue = dec(r.revenue);
    const cogs = cogsMap.get(r.item_id) ?? 0n;
    const grossProfit = revenue - cogs;
    tQty += qty;
    tRev += revenue;
    tCogs += cogs;
    return {
      itemId: r.item_id,
      code: r.code,
      name: r.name,
      qtySold: fmt(qty),
      revenue: fmt(revenue),
      cogs: fmt(cogs),
      grossProfit: fmt(grossProfit),
      grossMarginPct: pct2(grossProfit, revenue),
    };
  });
  rows.sort((a, b) => a.code.localeCompare(b.code));
  return {
    from,
    to,
    rows,
    totals: {
      qtySold: fmt(tQty),
      revenue: fmt(tRev),
      cogs: fmt(tCogs),
      grossProfit: fmt(tRev - tCogs),
    },
  };
}

export interface DimensionFilters {
  branchId?: string;
  departmentId?: string;
  projectId?: string;
}

export function dimensionFiltersFromQuery(q: {
  branchId?: string;
  departmentId?: string;
  projectId?: string;
}): DimensionFilters {
  return { branchId: q.branchId, departmentId: q.departmentId, projectId: q.projectId };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadAccountSums(
  db: Queryable,
  companyId: string,
  from?: string,
  to?: string,
  excludeClose = false,
  filters?: DimensionFilters,
) {
  const params: unknown[] = [companyId];
  const cond = ["jl.company_id = $1"];
  if (excludeClose) cond.push(`j.source <> 'CLOSE'`);
  if (from) { params.push(from); cond.push(`j.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`j.date <= $${params.length}`); }
  const dims: [string, string | undefined][] = [
    ["jl.branch_id", filters?.branchId],
    ["jl.department_id", filters?.departmentId],
    ["jl.project_id", filters?.projectId],
  ];
  for (const [col, val] of dims) {
    if (val !== undefined && val !== "") {
      if (!UUID_RE.test(val)) throw new LedgerError("Invalid dimension filter", 400);
      params.push(val);
      cond.push(`${col} = $${params.length}`);
    }
  }
  const accounts = await db.query<{ id: string; code: string; name: string; type: AccountType; normal: string }>(
    `SELECT id, code, name, type, normal FROM accounts WHERE company_id = $1 ORDER BY code`,
    [companyId],
  );
  const sums = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT jl.account_id,
            COALESCE(SUM(jl.debit),0) AS debit,
            COALESCE(SUM(jl.credit),0) AS credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
      WHERE ${cond.join(" AND ")}
      GROUP BY jl.account_id`,
    params,
  );
  const sumMap = new Map(sums.rows.map((s) => [s.account_id, s]));
  let totalDebit = 0n;
  let totalCredit = 0n;
  const lines = accounts.rows.map((a) => {
    const s = sumMap.get(a.id);
    const d = s ? dec(s.debit) : 0n;
    const c = s ? dec(s.credit) : 0n;
    const balance = d - c;
    totalDebit += balance > 0n ? balance : 0n;
    totalCredit += balance < 0n ? -balance : 0n;
    return {
      accountId: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      debit: fmt(d),
      credit: fmt(c),
      balance: fmt(balance),
    };
  });
  return { lines, totalDebit, totalCredit };
}

export async function trialBalance(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  filters?: DimensionFilters,
) {
  const asOf = optDate(asOfRaw);
  const { lines, totalDebit, totalCredit } = await loadAccountSums(
    db,
    companyId,
    undefined,
    asOf,
    false,
    filters,
  );
  return {
    asOf: asOf ?? null,
    lines,
    totalDebit: fmt(totalDebit),
    totalCredit: fmt(totalCredit),
    balanced: totalDebit === totalCredit,
  };
}

export async function balanceSheet(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  filters?: DimensionFilters,
) {
  const asOf = optDate(asOfRaw);
  const { lines } = await loadAccountSums(db, companyId, undefined, asOf, false, filters);
  const pick = (t: AccountType) => lines.filter((l) => l.type === t);
  const sumType = (t: AccountType) => pick(t).reduce((acc, l) => acc + dec(l.balance), 0n);
  const assets = sumType("ASSET");
  const liabilities = -sumType("LIABILITY");
  const equity = -sumType("EQUITY");
  const netIncome = -sumType("REVENUE") - sumType("EXPENSE");
  return {
    asOf: asOf ?? null,
    assets: fmt(assets),
    liabilities: fmt(liabilities),
    equity: fmt(equity),
    retainedEarnings: fmt(netIncome),
    totalLiabilitiesEquity: fmt(liabilities + equity + netIncome),
    balanced: assets === liabilities + equity + netIncome,
    lines: {
      ASSET: pick("ASSET"),
      LIABILITY: pick("LIABILITY"),
      EQUITY: pick("EQUITY"),
    },
  };
}

export async function incomeStatement(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  filters?: DimensionFilters,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const { lines } = await loadAccountSums(db, companyId, from, to, true, filters);
  const revenue = lines
    .filter((l) => l.type === "REVENUE")
    .reduce((acc, l) => acc - dec(l.balance), 0n);
  const expense = lines
    .filter((l) => l.type === "EXPENSE")
    .reduce((acc, l) => acc + dec(l.balance), 0n);
  return {
    from: from ?? null,
    to: to ?? null,
    revenue: fmt(revenue),
    expense: fmt(expense),
    netIncome: fmt(revenue - expense),
    lines: {
      REVENUE: lines.filter((l) => l.type === "REVENUE"),
      EXPENSE: lines.filter((l) => l.type === "EXPENSE"),
    },
  };
}

// -------------------------------------------------- Multi-period reports

export type ReportGranularity = "month" | "quarter" | "year";

export interface PeriodColumn {
  key: string;
  label: string;
  from: string;
  to: string;
}

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function requireGranularity(v?: string): ReportGranularity {
  if (v === undefined || v === "") return "month";
  if (v === "month" || v === "quarter" || v === "year") return v;
  throw new LedgerError("Invalid granularity", 400);
}

export function requireRange(fromRaw?: string, toRaw?: string): { from: string; to: string } {
  const from = requireDate(fromRaw, "from");
  const to = requireDate(toRaw, "to");
  if (from > to) throw new LedgerError("from must be before or equal to to", 400);
  return { from, to };
}

function lastDayOfMonth(y: number, m: number): string {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
}

export function buildPeriodColumns(from: string, to: string, granularity: ReportGranularity): PeriodColumn[] {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  const columns: PeriodColumn[] = [];

  if (granularity === "month") {
    let y = fy;
    let m = fm;
    while (y < ty || (y === ty && m <= tm)) {
      const start = `${y}-${String(m).padStart(2, "0")}-01`;
      const end = lastDayOfMonth(y, m);
      columns.push({
        key: `${y}-${String(m).padStart(2, "0")}`,
        label: `${MONTH_SHORT[m - 1]} ${y}`,
        from: start < from ? from : start,
        to: end > to ? to : end,
      });
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return columns;
  }

  if (granularity === "quarter") {
    let y = fy;
    let q = Math.floor((fm - 1) / 3) + 1;
    const tq = Math.floor((tm - 1) / 3) + 1;
    while (y < ty || (y === ty && q <= tq)) {
      const sm = (q - 1) * 3 + 1;
      const em = sm + 2;
      const start = `${y}-${String(sm).padStart(2, "0")}-01`;
      const end = lastDayOfMonth(y, em);
      columns.push({
        key: `${y}-Q${q}`,
        label: `Q${q} ${y}`,
        from: start < from ? from : start,
        to: end > to ? to : end,
      });
      q += 1;
      if (q > 4) {
        q = 1;
        y += 1;
      }
    }
    return columns;
  }

  for (let y = fy; y <= ty; y++) {
    const start = `${y}-01-01`;
    const end = `${y}-12-31`;
    columns.push({
      key: `${y}`,
      label: `${y}`,
      from: start < from ? from : start,
      to: end > to ? to : end,
    });
  }
  return columns;
}

function emptyValues(columns: PeriodColumn[]): Record<string, bigint> {
  const values: Record<string, bigint> = {};
  for (const c of columns) values[c.key] = 0n;
  return values;
}

function formatValues(columns: PeriodColumn[], values: Record<string, bigint>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of columns) out[c.key] = fmt(values[c.key] ?? 0n);
  return out;
}

function sumValues(columns: PeriodColumn[], values: Record<string, bigint>): bigint {
  let total = 0n;
  for (const c of columns) total += values[c.key] ?? 0n;
  return total;
}

export async function incomeStatementMulti(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  granularityRaw?: string,
  filters?: DimensionFilters,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const granularity = requireGranularity(granularityRaw);
  const columns = buildPeriodColumns(from, to, granularity);

  type LineAcc = { type: "REVENUE" | "EXPENSE"; accountId: string; code: string; name: string; values: Record<string, bigint> };
  const lineMap = new Map<string, LineAcc>();
  const revValues = emptyValues(columns);
  const expValues = emptyValues(columns);
  const netValues = emptyValues(columns);

  for (const col of columns) {
    const single = await incomeStatement(db, companyId, col.from, col.to, filters);
    revValues[col.key] = dec(single.revenue);
    expValues[col.key] = dec(single.expense);
    netValues[col.key] = dec(single.netIncome);
    for (const type of ["REVENUE", "EXPENSE"] as const) {
      for (const l of single.lines[type]) {
        const mapKey = `${type}:${l.accountId}`;
        let acc = lineMap.get(mapKey);
        if (!acc) {
          acc = { type, accountId: l.accountId, code: l.code, name: l.name, values: emptyValues(columns) };
          lineMap.set(mapKey, acc);
        }
        acc.values[col.key] = dec(l.balance);
      }
    }
  }

  const ordered = [...lineMap.values()].sort((a, b) => {
    if (a.type !== b.type) return a.type === "REVENUE" ? -1 : 1;
    return a.code.localeCompare(b.code);
  });
  const lines = ordered
    .filter((l) => columns.some((c) => (l.values[c.key] ?? 0n) !== 0n))
    .map((l) => ({
      type: l.type,
      accountId: l.accountId,
      code: l.code,
      name: l.name,
      values: formatValues(columns, l.values),
      total: fmt(sumValues(columns, l.values)),
    }));

  const pack = (values: Record<string, bigint>) => ({
    values: formatValues(columns, values),
    total: fmt(sumValues(columns, values)),
  });

  return {
    from,
    to,
    granularity,
    columns,
    lines,
    totals: {
      revenue: pack(revValues),
      expense: pack(expValues),
      netIncome: pack(netValues),
    },
  };
}

export async function balanceSheetMulti(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  granularityRaw?: string,
  filters?: DimensionFilters,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const granularity = requireGranularity(granularityRaw);
  const columns = buildPeriodColumns(from, to, granularity);

  type SectionType = "ASSET" | "LIABILITY" | "EQUITY";
  type LineAcc = { accountId: string; code: string; name: string; values: Record<string, bigint> };
  const sectionLines: Record<SectionType, Map<string, LineAcc>> = {
    ASSET: new Map(),
    LIABILITY: new Map(),
    EQUITY: new Map(),
  };
  const totalsAcc = {
    assets: emptyValues(columns),
    liabilities: emptyValues(columns),
    equity: emptyValues(columns),
    retainedEarnings: emptyValues(columns),
    totalLiabilitiesEquity: emptyValues(columns),
    netWorth: emptyValues(columns),
  };

  for (const col of columns) {
    const bs = await balanceSheet(db, companyId, col.to, filters);
    totalsAcc.assets[col.key] = dec(bs.assets);
    totalsAcc.liabilities[col.key] = dec(bs.liabilities);
    totalsAcc.equity[col.key] = dec(bs.equity);
    totalsAcc.retainedEarnings[col.key] = dec(bs.retainedEarnings);
    totalsAcc.totalLiabilitiesEquity[col.key] = dec(bs.totalLiabilitiesEquity);
    totalsAcc.netWorth[col.key] = dec(bs.assets) - dec(bs.liabilities);
    for (const type of ["ASSET", "LIABILITY", "EQUITY"] as const) {
      for (const l of bs.lines[type]) {
        let acc = sectionLines[type].get(l.accountId);
        if (!acc) {
          acc = { accountId: l.accountId, code: l.code, name: l.name, values: emptyValues(columns) };
          sectionLines[type].set(l.accountId, acc);
        }
        acc.values[col.key] = dec(l.balance);
      }
    }
  }

  const sectionOut = (type: SectionType) => {
    const lines = [...sectionLines[type].values()]
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((l) => ({
        accountId: l.accountId,
        code: l.code,
        name: l.name,
        values: formatValues(columns, l.values),
      }));
    return {
      lines,
      totals: { values: formatValues(columns, totalsAcc[type === "ASSET" ? "assets" : type === "LIABILITY" ? "liabilities" : "equity"]) },
    };
  };

  const pack = (values: Record<string, bigint>) => ({ values: formatValues(columns, values) });

  return {
    from,
    to,
    granularity,
    columns: columns.map((c) => ({ key: c.key, label: c.label, asOf: c.to })),
    sections: {
      ASSET: sectionOut("ASSET"),
      LIABILITY: sectionOut("LIABILITY"),
      EQUITY: sectionOut("EQUITY"),
    },
    totals: {
      assets: pack(totalsAcc.assets),
      liabilities: pack(totalsAcc.liabilities),
      equity: pack(totalsAcc.equity),
      retainedEarnings: pack(totalsAcc.retainedEarnings),
      totalLiabilitiesEquity: pack(totalsAcc.totalLiabilitiesEquity),
      netWorth: pack(totalsAcc.netWorth),
    },
  };
}

export async function chartReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  granularityRaw?: string,
  filters?: DimensionFilters,
) {
  const inc = await incomeStatementMulti(db, companyId, fromRaw, toRaw, granularityRaw, filters);
  const bs = await balanceSheetMulti(db, companyId, fromRaw, toRaw, granularityRaw, filters);
  const keys = inc.columns.map((c) => c.key);
  return {
    labels: inc.columns.map((c) => c.label),
    keys,
    series: {
      revenue: keys.map((k) => inc.totals.revenue.values[k]),
      expense: keys.map((k) => inc.totals.expense.values[k]),
      netIncome: keys.map((k) => inc.totals.netIncome.values[k]),
      netWorth: keys.map((k) => bs.totals.netWorth.values[k]),
    },
  };
}
