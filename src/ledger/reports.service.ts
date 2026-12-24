import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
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

function optDate(v: string | undefined): string | undefined {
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
