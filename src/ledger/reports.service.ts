import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError, type AccountType } from "../ledger.js";
import { divAmount, mulAmount } from "./inventory.service.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";
import { addDaysUtc } from "./terms.js";
import { latestRate } from "./multicurrency.service.js";

function isValidDate(s: string | undefined): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function requireDate(v: string | undefined, label: string): string {
  if (!v) throw new LedgerError(`${label} required`, 400);
  if (!isValidDate(v)) throw new LedgerError("Invalid date", 400);
  return v;
}

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

type AgingConfig = {
  base: "INVOICE_DATE" | "DUE_DATE";
  days: number;
  bounds: number[];
  buckets: string[];
};

async function agingConfig(db: Queryable, companyId: string): Promise<AgingConfig> {
  const p = await getModulePreferenceValues(db, companyId, "general");
  const base = String(p.agingBase) === "INVOICE_DATE" ? "INVOICE_DATE" : "DUE_DATE";
  const raw = Number(p.defaultReceivableAgingDays);
  const days = Number.isInteger(raw) && raw >= 1 ? raw : 30;
  // F168: rentang umur kustom (mis. "14,30,60,90"); nilai tidak menaik diabaikan → default.
  let bounds = [days, days * 2, days * 3];
  const rawRanges = String(p.agingRanges ?? "").trim();
  if (rawRanges) {
    const parsed = rawRanges.split(",").map((x) => Number(x.trim()));
    if (parsed.length && parsed.every((n, i) => Number.isInteger(n) && n >= 1 && (i === 0 || n > parsed[i - 1]))) {
      bounds = parsed;
    }
  }
  const buckets: string[] = [];
  let prev = 1;
  for (const b of bounds) {
    buckets.push(`${prev}_${b}`);
    prev = b + 1;
  }
  buckets.push(`OVER_${bounds[bounds.length - 1]}`);
  return { base, days, bounds, buckets };
}

function agingBucket(days: number, cfg: AgingConfig): string {
  if (days <= 0) return "CURRENT";
  for (let i = 0; i < cfg.bounds.length; i++) {
    if (days <= cfg.bounds[i]) return cfg.buckets[i];
  }
  return cfg.buckets[cfg.buckets.length - 1];
}

function agingTotalKey(bucket: string): string {
  return bucket === "CURRENT" ? "current" : bucket.startsWith("OVER_") ? `over_${bucket.slice(5)}` : `d${bucket}`;
}

function agingResult(cfg: AgingConfig, sums: Record<string, bigint>) {
  const out: Record<string, string> = {};
  let total = 0n;
  for (const k of ["CURRENT", ...cfg.buckets]) {
    out[agingTotalKey(k)] = fmt(sums[k]);
    total += sums[k];
  }
  out.total = fmt(total);
  return { aging_base: cfg.base, bucket_days: cfg.days, buckets: cfg.buckets, totals: out };
}

export async function agingReceivable(db: Queryable, companyId: string, asOfRaw: string | undefined) {
  if (!asOfRaw) throw new LedgerError("asOf required", 400);
  if (!isValidDate(asOfRaw)) throw new LedgerError("Invalid date", 400);
  const asOf = asOfRaw;
  const cfg = await agingConfig(db, companyId);

  const r = await db.query<{
    id: string; number: string; customer_name: string; date: string | Date; due_date: string | Date | null;
    total: string; tax_amount: string; withholding_amount: string; paid: string; returned: string; applied: string;
  }>(
    `SELECT si.id, si.number, si.customer_name, si.date, si.due_date, si.total, si.tax_amount, si.withholding_amount,
            COALESCE((SELECT SUM(CASE WHEN sr.currency_code = 'IDR' AND sr.base_amount = 0 AND sr.base_withholding = 0
                                       THEN sr.amount ELSE sr.base_amount + sr.base_withholding END)
                        FROM sales_receipts sr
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

  const sums: Record<string, bigint> = { CURRENT: 0n };
  for (const b of cfg.buckets) sums[b] = 0n;
  const rows: {
    invoice_id: string; number: string; customer_name: string; date: string; invoice_date: string;
    due_date: string; receivable: string; paid: string; outstanding: string; days: number; bucket: string;
  }[] = [];

  for (const inv of r.rows) {
    const date = inv.date instanceof Date ? inv.date.toISOString().slice(0, 10) : String(inv.date).slice(0, 10);
    const dueDate = inv.due_date
      ? (inv.due_date instanceof Date ? inv.due_date.toISOString().slice(0, 10) : String(inv.due_date).slice(0, 10))
      : date;
    const receivable = dec(inv.total) + dec(inv.tax_amount) - dec(inv.withholding_amount);
    const paid = dec(inv.paid);
    const outstanding = receivable - paid - dec(inv.returned) - dec(inv.applied);
    if (outstanding <= 0n) continue;
    const days = daysBetween(cfg.base === "DUE_DATE" ? dueDate : date, asOf);
    const bucket = agingBucket(days, cfg);
    sums[bucket] += outstanding;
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
    ...agingResult(cfg, sums),
    rows,
  };
}

export async function agingPayable(db: Queryable, companyId: string, asOfRaw: string | undefined) {
  if (!asOfRaw) throw new LedgerError("asOf required", 400);
  if (!isValidDate(asOfRaw)) throw new LedgerError("Invalid date", 400);
  const asOf = asOfRaw;
  const cfg = await agingConfig(db, companyId);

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

  const sums: Record<string, bigint> = { CURRENT: 0n };
  for (const b of cfg.buckets) sums[b] = 0n;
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
    const days = daysBetween(cfg.base === "DUE_DATE" ? dueDate : date, asOf);
    const bucket = agingBucket(days, cfg);
    sums[bucket] += outstanding;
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
    ...agingResult(cfg, sums),
    rows,
  };
}

export async function agingChart(db: Queryable, companyId: string, kindRaw: string | undefined, asOfRaw: string | undefined) {
  const kind = String(kindRaw).toUpperCase() === "PAYABLE" ? "PAYABLE" : "RECEIVABLE";
  const base = kind === "PAYABLE"
    ? await agingPayable(db, companyId, asOfRaw)
    : await agingReceivable(db, companyId, asOfRaw);
  const bucketKeys = ["CURRENT", ...(base.buckets || [])];
  const labelFor = (k: string) =>
    k === "CURRENT" ? "Belum Jatuh Tempo" : k.startsWith("OVER_") ? `>${k.slice(5)}` : k.replace("_", "-");

  const total = dec(base.totals.total);
  const rows = base.rows as (typeof base.rows[number] & { [k: string]: unknown })[];
  const partyNames = new Map<string, bigint>();
  const bucketsOut = bucketKeys.map((k) => {
    const amount = dec(base.totals[agingTotalKey(k)]);
    const invoices = rows.filter((r) => r.bucket === k).length;
    return {
      key: agingTotalKey(k),
      bucket: k,
      label: labelFor(k),
      amount: fmt(amount),
      invoices,
      percent: fmt(divAmount(amount * 100n, total)),
    };
  });

  for (const r of rows) {
    const name = String(kind === "PAYABLE" ? (r as any).supplier_name : (r as any).customer_name);
    const cur = partyNames.get(name) ?? 0n;
    partyNames.set(name, cur + dec(String((r as any).outstanding)));
  }
  const parties = [...partyNames.entries()].map(([name, amt]) => {
    const bucketMap: Record<string, bigint> = {};
    for (const k of bucketKeys) bucketMap[k] = 0n;
    for (const r of rows) {
      const rn = String(kind === "PAYABLE" ? (r as any).supplier_name : (r as any).customer_name);
      if (rn !== name) continue;
      const k = String((r as any).bucket);
      if (bucketMap[k] !== undefined) bucketMap[k] += dec(String((r as any).outstanding));
    }
    const bOut: Record<string, string> = {};
    for (const k of bucketKeys) bOut[agingTotalKey(k)] = fmt(bucketMap[k]);
    return {
      name,
      total: fmt(amt),
      percent: fmt(divAmount(amt * 100n, total)),
      buckets: bOut,
      invoices: rows.filter((r) => String(kind === "PAYABLE" ? (r as any).supplier_name : (r as any).customer_name) === name).length,
    };
  });
  parties.sort((x, y) => dec(y.total) > dec(x.total) ? 1 : dec(y.total) < dec(x.total) ? -1 : x.name.localeCompare(y.name));

  return {
    kind,
    as_of: base.as_of,
    aging_base: base.aging_base,
    bucket_days: base.bucket_days,
    buckets: bucketsOut,
    parties,
    totals: base.totals,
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

export async function assetsByCategoryReport(db: Queryable, companyId: string, yearInput?: string) {
  const year = yearInput && yearInput !== "" ? Number(yearInput) : new Date().getUTCFullYear();
  if (!Number.isInteger(year) || year < 1900 || year > 9999) throw new LedgerError("Invalid year", 400);
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const r = await db.query<{
    category_id: string; category_name: string; asset_type: string; id: string;
    cost: string; accumulated: string; year_depreciation: string;
  }>(
    `SELECT COALESCE(c.id::text, '') AS category_id,
            COALESCE(c.name, 'Tanpa Kategori') AS category_name,
            COALESCE(c.asset_type, 'TANGIBLE') AS asset_type,
            fa.id, fa.cost,
            COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED' AND dr.date <= $3::date), 0) AS accumulated,
            COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED' AND dr.date BETWEEN $2::date AND $3::date), 0) AS year_depreciation
       FROM fixed_assets fa
       LEFT JOIN asset_categories c ON c.id = fa.category_id
      WHERE fa.company_id = $1 AND fa.status <> 'VOID'
      ORDER BY category_name, fa.name`,
    [companyId, yearStart, yearEnd],
  );
  type Bucket = { key: string; label: string; assetType: string; count: number; cost: bigint; accum: bigint; yearDep: bigint };
  const groups = new Map<string, Bucket>();
  let tCount = 0, tCost = 0n, tAccum = 0n, tYear = 0n;
  for (const row of r.rows) {
    const cost = dec(row.cost);
    const accum = dec(row.accumulated);
    const ydep = dec(row.year_depreciation);
    const key = `${row.category_id}|${row.category_name}`;
    const g = groups.get(key) ?? { key, label: row.category_name, assetType: row.asset_type, count: 0, cost: 0n, accum: 0n, yearDep: 0n };
    g.count += 1;
    g.cost += cost;
    g.accum += accum;
    g.yearDep += ydep;
    groups.set(key, g);
    tCount += 1;
    tCost += cost;
    tAccum += accum;
    tYear += ydep;
  }
  const pct = (part: bigint) => (tCost === 0n ? "0.00" : ((Number(part) / Number(tCost)) * 100).toFixed(2));
  const rows = [...groups.values()]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((g) => ({
      categoryId: g.key.split("|")[0] || null,
      categoryName: g.label,
      assetType: g.assetType,
      assetCount: g.count,
      cost: fmt(g.cost),
      percent: pct(g.cost),
      accumulatedDepreciation: fmt(g.accum),
      bookValue: fmt(g.cost - g.accum),
      yearDepreciation: fmt(g.yearDep),
    }));
  return {
    year,
    rows,
    totals: {
      assets: tCount,
      cost: fmt(tCost),
      accumulatedDepreciation: fmt(tAccum),
      bookValue: fmt(tCost - tAccum),
      yearDepreciation: fmt(tYear),
    },
  };
}

export async function fixedAssetChangesReport(
  db: Queryable,
  companyId: string,
  assetId?: string,
  fromInput?: string,
  toInput?: string,
) {
  const from = fromInput && fromInput !== "" ? fromInput : undefined;
  const to = toInput && toInput !== "" ? toInput : undefined;
  if (from && !isValidDate(from)) throw new LedgerError("Invalid date", 400);
  if (to && !isValidDate(to)) throw new LedgerError("Invalid date", 400);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);

  const params: unknown[] = [companyId];
  let assetFilter = "";
  if (assetId && assetId !== "") {
    params.push(assetId);
    assetFilter = ` AND fa.id = $${params.length}`;
  }
  const assetsQ = await db.query<{
    id: string; number: string; name: string; acquisition_date: string | Date;
    cost: string; disposal_date: string | Date | null; disposal_proceeds: string | null;
    category_name: string | null;
  }>(
    `SELECT fa.id, fa.number, fa.name, fa.acquisition_date, fa.cost, fa.disposal_date, fa.disposal_proceeds,
            c.name AS category_name
       FROM fixed_assets fa
       LEFT JOIN asset_categories c ON c.id = fa.category_id
      WHERE fa.company_id = $1 AND fa.status <> 'VOID'${assetFilter}
      ORDER BY fa.number`,
    params,
  );
  if (assetId && assetId !== "" && assetsQ.rows.length === 0) {
    throw new LedgerError("Fixed asset not found", 404);
  }
  const assetIds = assetsQ.rows.map((a) => a.id);
  if (assetIds.length === 0) {
    return { from: from ?? null, to: to ?? null, assetId: assetId || null, rows: [], byAsset: [], totals: { assets: 0, events: 0, acquisition: "0.0000", adjustments: "0.0000", depreciation: "0.0000", closingBookValue: "0.0000" } };
  }

  const adjQ = await db.query<{ asset_id: string; date: string | Date; amount: string; memo: string }>(
    `SELECT asset_id, date, amount, memo FROM fixed_asset_adjustments
      WHERE company_id = $1 AND asset_id = ANY($2::uuid[]) ORDER BY date, created_at`,
    [companyId, assetIds],
  );
  const movQ = await db.query<{ asset_id: string; date: string | Date; from_location: string; to_location: string; memo: string }>(
    `SELECT asset_id, date, from_location, to_location, memo FROM asset_movements
      WHERE company_id = $1 AND asset_id = ANY($2::uuid[]) ORDER BY date, created_at`,
    [companyId, assetIds],
  );
  const depQ = await db.query<{ asset_id: string; date: string | Date; number: string; amount: string }>(
    `SELECT l.asset_id, dr.date, dr.number, l.amount
       FROM depreciation_run_lines l JOIN depreciation_runs dr ON dr.id = l.run_id
      WHERE l.company_id = $1 AND dr.status = 'POSTED' AND l.asset_id = ANY($2::uuid[])
      ORDER BY dr.date, dr.number`,
    [companyId, assetIds],
  );

  const dstr = (v: string | Date) => (typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10));
  type Ev = { date: string; type: string; description: string; amount: bigint; order: number; bookValue: bigint };
  const eventsByAsset = new Map<string, Ev[]>();
  const push = (id: string, ev: Ev) => {
    const list = eventsByAsset.get(id) ?? [];
    list.push(ev);
    eventsByAsset.set(id, list);
  };
  const adjByAsset = new Map<string, bigint>();
  for (const x of adjQ.rows) {
    adjByAsset.set(x.asset_id, (adjByAsset.get(x.asset_id) ?? 0n) + dec(x.amount));
  }
  for (const a of assetsQ.rows) {
    // fixed_assets.cost ikut bertambah oleh penyesuaian; perolehan = cost kini - total penyesuaian
    const originalCost = dec(a.cost) - (adjByAsset.get(a.id) ?? 0n);
    push(a.id, { date: dstr(a.acquisition_date), type: "PEROLEHAN", description: "Perolehan", amount: originalCost, order: 0, bookValue: 0n });
  }
  for (const x of adjQ.rows) {
    push(x.asset_id, { date: dstr(x.date), type: "PENYESUAIAN", description: x.memo || "Penyesuaian nilai", amount: dec(x.amount), order: 2, bookValue: 0n });
  }
  for (const x of movQ.rows) {
    push(x.asset_id, { date: dstr(x.date), type: "PINDAH", description: `${x.from_location || "-"} → ${x.to_location || "-"}${x.memo ? ` (${x.memo})` : ""}`, amount: 0n, order: 3, bookValue: 0n });
  }
  for (const x of depQ.rows) {
    push(x.asset_id, { date: dstr(x.date), type: "PENYUSUTAN", description: `Penyusutan ${x.number}`, amount: -dec(x.amount), order: 1, bookValue: 0n });
  }
  for (const a of assetsQ.rows) {
    if (a.disposal_date) {
      const proceeds = a.disposal_proceeds ? dec(a.disposal_proceeds) : 0n;
      push(a.id, { date: dstr(a.disposal_date), type: "DISPOSISI", description: proceeds !== 0n ? `Disposisi, hasil ${fmt(proceeds)}` : "Disposisi", amount: 0n, order: 9, bookValue: 0n });
    }
  }

  const rows: Array<Record<string, unknown>> = [];
  const byAsset: Array<Record<string, unknown>> = [];
  let tAcq = 0n, tAdj = 0n, tDep = 0n, tClose = 0n, tEvents = 0;
  for (const a of assetsQ.rows) {
    const list = (eventsByAsset.get(a.id) ?? []).sort((x, y) => x.date.localeCompare(y.date) || x.order - y.order);
    let running = 0n;
    let opening = 0n;
    let acquisition = 0n, adjustments = 0n, depreciation = 0n;
    let count = 0;
    for (const ev of list) {
      if (ev.type === "DISPOSISI") ev.amount = -running;
      running += ev.amount;
      ev.bookValue = running;
      if (from && ev.date < from) opening = running;
      if (ev.type === "PEROLEHAN") acquisition += ev.amount;
      if (ev.type === "PENYESUAIAN") adjustments += ev.amount;
      if (ev.type === "PENYUSUTAN") depreciation += ev.amount;
      const inRange = (!from || ev.date >= from) && (!to || ev.date <= to);
      if (!inRange) continue;
      count += 1;
      rows.push({
        assetId: a.id,
        assetNumber: a.number,
        assetName: a.name,
        categoryName: a.category_name ?? "Tanpa Kategori",
        date: ev.date,
        type: ev.type,
        description: ev.description,
        amount: fmt(ev.amount),
        bookValue: fmt(ev.bookValue),
      });
    }
    if (count > 0) {
      byAsset.push({
        assetId: a.id,
        assetNumber: a.number,
        assetName: a.name,
        categoryName: a.category_name ?? "Tanpa Kategori",
        openingBookValue: fmt(opening),
        closingBookValue: fmt(running),
        acquisition: fmt(acquisition),
        adjustments: fmt(adjustments),
        depreciation: fmt(depreciation),
        eventCount: count,
      });
    }
    tAcq += acquisition;
    tAdj += adjustments;
    tDep += depreciation;
    tClose += running;
    tEvents += count;
  }
  rows.sort((x, y) => String(x.date).localeCompare(String(y.date)) || String(x.assetNumber).localeCompare(String(y.assetNumber)));
  return {
    from: from ?? null,
    to: to ?? null,
    assetId: assetId && assetId !== "" ? assetId : null,
    rows,
    byAsset,
    totals: {
      assets: byAsset.length,
      events: tEvents,
      acquisition: fmt(tAcq),
      adjustments: fmt(tAdj),
      depreciation: fmt(tDep),
      closingBookValue: fmt(tClose),
    },
  };
}

export async function fixedAssetJournalReport(
  db: Queryable,
  companyId: string,
  assetId?: string,
  fromInput?: string,
  toInput?: string,
) {
  const from = fromInput && fromInput !== "" ? fromInput : undefined;
  const to = toInput && toInput !== "" ? toInput : undefined;
  if (from && !isValidDate(from)) throw new LedgerError("Invalid date", 400);
  if (to && !isValidDate(to)) throw new LedgerError("Invalid date", 400);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);

  const assetFilter = assetId && assetId !== "" ? assetId : null;
  if (assetFilter) {
    const a = await db.query(`SELECT 1 FROM fixed_assets WHERE id = $1 AND company_id = $2`, [assetFilter, companyId]);
    if (!a.rows.length) throw new LedgerError("Fixed asset not found", 404);
  }

  const r = await db.query<{
    journal_id: string; number: string; date: string | Date; memo: string; journal_status: string;
    asset_id: string; asset_number: string; asset_name: string; kind: string;
  }>(
    `WITH src AS (
       SELECT fa.journal_id AS journal_id, fa.id AS asset_id, 'PEROLEHAN' AS kind
         FROM fixed_assets fa
        WHERE fa.company_id = $1 AND fa.status <> 'VOID' AND fa.journal_id IS NOT NULL
       UNION ALL
       SELECT adj.journal_id, adj.asset_id, 'PENYESUAIAN'
         FROM fixed_asset_adjustments adj
        WHERE adj.company_id = $1 AND adj.journal_id IS NOT NULL
       UNION ALL
       SELECT dr.journal_id, l.asset_id, 'PENYUSUTAN'
         FROM depreciation_run_lines l
         JOIN depreciation_runs dr ON dr.id = l.run_id AND dr.status = 'POSTED'
        WHERE l.company_id = $1 AND dr.journal_id IS NOT NULL
       UNION ALL
       SELECT fa.disposal_journal_id, fa.id, 'DISPOSISI'
         FROM fixed_assets fa
        WHERE fa.company_id = $1 AND fa.disposal_journal_id IS NOT NULL
     )
     SELECT s.kind, s.asset_id, fa.number AS asset_number, fa.name AS asset_name,
            j.id AS journal_id, j.number, j.date, j.memo, j.status AS journal_status
       FROM src s
       JOIN journals j ON j.id = s.journal_id
       JOIN fixed_assets fa ON fa.id = s.asset_id
      WHERE ($2::uuid IS NULL OR s.asset_id = $2::uuid)
        AND ($3::date IS NULL OR j.date >= $3::date)
        AND ($4::date IS NULL OR j.date <= $4::date)
      ORDER BY j.date, j.number, fa.number`,
    [companyId, assetFilter, from ?? null, to ?? null],
  );

  const journalIds = [...new Set(r.rows.map((x) => x.journal_id))];
  const totalsQ = journalIds.length
    ? await db.query<{ journal_id: string; debit: string; credit: string; lines: number }>(
        `SELECT journal_id, COALESCE(SUM(debit),0) AS debit, COALESCE(SUM(credit),0) AS credit, COUNT(*)::int AS lines
           FROM journal_lines WHERE company_id = $1 AND journal_id = ANY($2::uuid[])
          GROUP BY journal_id`,
        [companyId, journalIds],
      )
    : { rows: [] as { journal_id: string; debit: string; credit: string; lines: number }[] };
  const lineByJournal = new Map(totalsQ.rows.map((x) => [x.journal_id, x]));

  const dstr = (v: string | Date) => (typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10));
  type AssetRef = { id: string; number: string; name: string };
  type Row = {
    journalId: string; journalNumber: string; date: string; kind: string; memo: string;
    status: string; assets: AssetRef[]; assetNumber: string; assetCount: number;
    debit: string; credit: string; lines: number;
  };
  const byJournal = new Map<string, Row & { _seen: Set<string> }>();
  for (const x of r.rows) {
    const existing = byJournal.get(x.journal_id);
    if (!existing) {
      const agg = lineByJournal.get(x.journal_id);
      byJournal.set(x.journal_id, {
        journalId: x.journal_id,
        journalNumber: x.number,
        date: dstr(x.date),
        kind: x.kind,
        memo: x.memo ?? "",
        status: x.journal_status,
        assets: [{ id: x.asset_id, number: x.asset_number, name: x.asset_name }],
        assetNumber: x.asset_number,
        assetCount: 1,
        debit: fmt(dec(agg?.debit ?? "0")),
        credit: fmt(dec(agg?.credit ?? "0")),
        lines: agg?.lines ?? 0,
        _seen: new Set([x.asset_id]),
      });
    } else if (!existing._seen.has(x.asset_id)) {
      existing._seen.add(x.asset_id);
      existing.assets.push({ id: x.asset_id, number: x.asset_number, name: x.asset_name });
      existing.assetNumber = existing.assets.map((a) => a.number).join(", ");
      existing.assetCount = existing.assets.length;
    }
  }
  const rows: Row[] = [...byJournal.values()].map((x) => {
    const { _seen: _ignored, ...row } = x;
    return row;
  });
  const byKind: Record<string, number> = { PEROLEHAN: 0, PENYESUAIAN: 0, PENYUSUTAN: 0, DISPOSISI: 0 };
  let tDebit = 0n, tCredit = 0n, tLines = 0;
  for (const row of rows) {
    byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    tDebit += dec(row.debit);
    tCredit += dec(row.credit);
    tLines += row.lines;
  }
  return {
    from: from ?? null,
    to: to ?? null,
    assetId: assetFilter,
    rows,
    totals: {
      journals: rows.length,
      lines: tLines,
      debit: fmt(tDebit),
      credit: fmt(tCredit),
      byKind,
    },
  };
}

export async function fixedAssetDetailReport(db: Queryable, companyId: string, asOf?: string) {
  if (asOf !== undefined && asOf !== "" && !isValidDate(asOf)) throw new LedgerError("Invalid asOf", 400);
  const asOfDate = asOf && asOf !== "" ? asOf : null;
  const r = await db.query<{
    id: string; number: string; name: string; location: string; acquisition_date: string | Date;
    cost: string; salvage_value: string; useful_life_months: number; method: string;
    months_depreciated: number; status: string; category_name: string | null;
    adjustment_total: string; accumulated: string; journal_number: string | null;
  }>(
    `SELECT fa.id, fa.number, fa.name, fa.location, fa.acquisition_date, fa.cost, fa.salvage_value,
            fa.useful_life_months, fa.method, fa.months_depreciated, fa.status,
            c.name AS category_name,
            COALESCE((SELECT SUM(adj.amount) FROM fixed_asset_adjustments adj
                       WHERE adj.asset_id = fa.id AND adj.company_id = fa.company_id), 0) AS adjustment_total,
            COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED'
                         AND ($2::date IS NULL OR dr.date <= $2::date)), 0) AS accumulated,
            j.number AS journal_number
       FROM fixed_assets fa
       LEFT JOIN asset_categories c ON c.id = fa.category_id
       LEFT JOIN journals j ON j.id = fa.journal_id
      WHERE fa.company_id = $1 AND fa.status <> 'VOID'
        AND ($2::date IS NULL OR fa.acquisition_date <= $2::date)
      ORDER BY fa.acquisition_date, fa.number`,
    [companyId, asOfDate],
  );
  let tInitial = 0n, tAdjust = 0n, tTotal = 0n, tAccum = 0n;
  const rows = r.rows.map((row) => {
    const totalCost = dec(row.cost);
    const adjustment = dec(row.adjustment_total);
    const initial = totalCost - adjustment;
    const accum = dec(row.accumulated);
    tInitial += initial;
    tAdjust += adjustment;
    tTotal += totalCost;
    tAccum += accum;
    return {
      id: row.id,
      number: row.number,
      name: row.name,
      categoryName: row.category_name ?? "",
      location: row.location ?? "",
      acquisitionDate: row.acquisition_date instanceof Date
        ? row.acquisition_date.toISOString().slice(0, 10)
        : String(row.acquisition_date).slice(0, 10),
      method: row.method,
      usefulLifeMonths: row.useful_life_months,
      monthsDepreciated: row.months_depreciated,
      journalNumber: row.journal_number ?? null,
      initialCost: fmt(initial),
      adjustmentTotal: fmt(adjustment),
      totalCost: fmt(totalCost),
      salvageValue: fmt(dec(row.salvage_value)),
      accumulatedDepreciation: fmt(accum),
      bookValue: fmt(totalCost - accum),
      status: row.status,
      components: [
        { label: "Harga Perolehan", amount: fmt(initial) },
        { label: "Penyesuaian Biaya", amount: fmt(adjustment) },
      ],
    };
  });
  return {
    asOf: asOfDate,
    rows,
    totals: {
      assets: rows.length,
      initialCost: fmt(tInitial),
      adjustmentTotal: fmt(tAdjust),
      totalCost: fmt(tTotal),
      accumulatedDepreciation: fmt(tAccum),
      bookValue: fmt(tTotal - tAccum),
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

export function pct2(part: bigint, base: bigint): string | null {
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


// -------------------------------------------------- F25.3 advanced reports

export type ReportDateFormat = "YYYY-MM-DD" | "DD/MM/YYYY";

export function normalizeDateFormat(v: string | undefined): ReportDateFormat {
  return v === "DD/MM/YYYY" ? "DD/MM/YYYY" : "YYYY-MM-DD";
}

export async function getReportDateFormat(db: Queryable, companyId: string): Promise<ReportDateFormat> {
  const r = await db.query<{ date_format: string }>(
    `SELECT date_format FROM company_settings WHERE company_id = $1`,
    [companyId],
  );
  return normalizeDateFormat(r.rows[0]?.date_format);
}

export function formatReportDate(v: string | Date | null | undefined, f: ReportDateFormat): string {
  if (v === null || v === undefined || v === "") return "";
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return String(v);
  if (f === "DD/MM/YYYY") return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
  return s;
}

export async function purchasesBySupplier(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const r = await db.query<{ supplier_name: string; invoices: string; total: string; tax_amount: string }>(
    `SELECT supplier_name, COUNT(*) AS invoices,
            COALESCE(SUM(total),0) AS total,
            COALESCE(SUM(tax_amount),0) AS tax_amount
       FROM purchase_invoices
      WHERE company_id = $1 AND status IN ('POSTED','PAID')
        AND date >= $2 AND date <= $3
      GROUP BY supplier_name
      ORDER BY total DESC, supplier_name`,
    [companyId, from, to],
  );
  let tInv = 0, tTotal = 0n, tTax = 0n;
  const rows = r.rows.map((x) => {
    const total = dec(x.total);
    const tax = dec(x.tax_amount);
    tInv += Number(x.invoices);
    tTotal += total;
    tTax += tax;
    return {
      supplier: x.supplier_name,
      invoices: Number(x.invoices),
      total: fmt(total),
      tax: fmt(tax),
      grandTotal: fmt(total + tax),
    };
  });
  return {
    from,
    to,
    dateFormat,
    rows,
    totals: { invoices: tInv, total: fmt(tTotal), tax: fmt(tTax), grandTotal: fmt(tTotal + tTax) },
  };
}

export async function grossProfitByCategory(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const revRows = await db.query<{ category_id: string | null; category_name: string | null; qty: string; revenue: string }>(
    `SELECT i.category_id, c.name AS category_name,
            COALESCE(SUM(dl.qty),0) AS qty,
            COALESCE(SUM(dl.amount),0) AS revenue
       FROM deliveries d
       JOIN delivery_lines dl ON dl.delivery_id = d.id AND dl.company_id = d.company_id
       JOIN sales_order_lines sol ON sol.id = dl.so_line_id AND sol.company_id = d.company_id
       JOIN items i ON i.id = sol.item_id AND i.company_id = d.company_id
       LEFT JOIN master_categories c ON c.id = i.category_id AND c.company_id = i.company_id
      WHERE d.company_id = $1 AND d.status = 'POSTED'
        AND d.date >= $2 AND d.date <= $3
      GROUP BY i.category_id, c.name`,
    [companyId, from, to],
  );
  const cogsRows = await db.query<{ category_id: string | null; cogs: string }>(
    `SELECT i.category_id,
            COALESCE(SUM(CASE WHEN m.amount < 0 THEN -m.amount ELSE m.amount END),0) AS cogs
       FROM item_movements m
       JOIN items i ON i.id = m.item_id AND i.company_id = m.company_id
       JOIN deliveries d ON d.id = m.ref_id AND d.company_id = m.company_id
      WHERE m.company_id = $1 AND m.type = 'OUT' AND m.ref_type = 'DO'
        AND d.status = 'POSTED' AND d.date >= $2 AND d.date <= $3
      GROUP BY i.category_id`,
    [companyId, from, to],
  );
  const cogsMap = new Map<string, bigint>();
  for (const x of cogsRows.rows) cogsMap.set(x.category_id ?? "", dec(x.cogs));
  const map = new Map<string, { categoryId: string | null; categoryName: string; qty: bigint; revenue: bigint }>();
  for (const x of revRows.rows) {
    const key = x.category_id ?? "";
    const cur = map.get(key) ?? { categoryId: x.category_id, categoryName: x.category_name ?? "Tanpa Kategori", qty: 0n, revenue: 0n };
    cur.qty += dec(x.qty);
    cur.revenue += dec(x.revenue);
    map.set(key, cur);
  }
  for (const [key, cogs] of cogsMap) {
    if (!map.has(key)) map.set(key, { categoryId: key || null, categoryName: "Tanpa Kategori", qty: 0n, revenue: 0n });
    if (cogs === 0n) continue;
  }
  let tQty = 0n, tRev = 0n, tCogs = 0n;
  const rows = [...map.entries()].map(([key, v]) => {
    const cogs = cogsMap.get(key) ?? 0n;
    const gp = v.revenue - cogs;
    tQty += v.qty;
    tRev += v.revenue;
    tCogs += cogs;
    return {
      categoryId: v.categoryId,
      categoryName: v.categoryName,
      qtySold: fmt(v.qty),
      revenue: fmt(v.revenue),
      cogs: fmt(cogs),
      grossProfit: fmt(gp),
      grossMarginPct: pct2(gp, v.revenue),
    };
  });
  rows.sort((a, b) => a.categoryName.localeCompare(b.categoryName));
  return {
    from,
    to,
    dateFormat,
    rows,
    totals: { qtySold: fmt(tQty), revenue: fmt(tRev), cogs: fmt(tCogs), grossProfit: fmt(tRev - tCogs) },
  };
}

// F122: Penjualan per Merek — kuantitas/pendapatan dari surat jalan POSTED, HPP dari mutasi stok keluar DO.
export async function salesByBrand(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const revRows = await db.query<{
    brand_key: string; brand_id: string | null; brand_name: string; qty: string; revenue: string;
  }>(
    `SELECT COALESCE(i.brand_id::text, NULLIF(btrim(i.brand),''), '') AS brand_key,
            i.brand_id,
            COALESCE(b.name, NULLIF(btrim(i.brand),''), 'Tanpa Merek') AS brand_name,
            COALESCE(SUM(dl.qty),0) AS qty,
            COALESCE(SUM(dl.amount),0) AS revenue
       FROM deliveries d
       JOIN delivery_lines dl ON dl.delivery_id = d.id AND dl.company_id = d.company_id
       JOIN sales_order_lines sol ON sol.id = dl.so_line_id AND sol.company_id = d.company_id
       JOIN items i ON i.id = sol.item_id AND i.company_id = d.company_id
       LEFT JOIN brands b ON b.id = i.brand_id AND b.company_id = i.company_id
      WHERE d.company_id = $1 AND d.status = 'POSTED'
        AND d.date >= $2 AND d.date <= $3
      GROUP BY COALESCE(i.brand_id::text, NULLIF(btrim(i.brand),''), ''), i.brand_id,
               COALESCE(b.name, NULLIF(btrim(i.brand),''), 'Tanpa Merek')`,
    [companyId, from, to],
  );
  const cogsRows = await db.query<{ brand_key: string; cogs: string }>(
    `SELECT COALESCE(i.brand_id::text, NULLIF(btrim(i.brand),''), '') AS brand_key,
            COALESCE(SUM(CASE WHEN m.amount < 0 THEN -m.amount ELSE m.amount END),0) AS cogs
       FROM item_movements m
       JOIN items i ON i.id = m.item_id AND i.company_id = m.company_id
       JOIN deliveries d ON d.id = m.ref_id AND d.company_id = m.company_id
      WHERE m.company_id = $1 AND m.type = 'OUT' AND m.ref_type = 'DO'
        AND d.status = 'POSTED' AND d.date >= $2 AND d.date <= $3
      GROUP BY COALESCE(i.brand_id::text, NULLIF(btrim(i.brand),''), '')`,
    [companyId, from, to],
  );
  const cogsMap = new Map<string, bigint>();
  for (const x of cogsRows.rows) cogsMap.set(x.brand_key, dec(x.cogs));
  const map = new Map<string, { brandId: string | null; brandName: string; qty: bigint; revenue: bigint }>();
  for (const x of revRows.rows) {
    const cur = map.get(x.brand_key) ?? { brandId: x.brand_id, brandName: x.brand_name, qty: 0n, revenue: 0n };
    cur.qty += dec(x.qty);
    cur.revenue += dec(x.revenue);
    cur.brandName = x.brand_name;
    map.set(x.brand_key, cur);
  }
  for (const [key, cogs] of cogsMap) {
    if (cogs === 0n || map.has(key)) continue;
    map.set(key, { brandId: null, brandName: "Tanpa Merek", qty: 0n, revenue: 0n });
  }
  let tQty = 0n, tRev = 0n, tCogs = 0n;
  const rows = [...map.entries()].map(([key, v]) => {
    const cogs = cogsMap.get(key) ?? 0n;
    tQty += v.qty;
    tRev += v.revenue;
    tCogs += cogs;
    return { v, cogs };
  }).map(({ v, cogs }) => ({
    brandId: v.brandId,
    brandName: v.brandName,
    qtySold: fmt(v.qty),
    revenue: fmt(v.revenue),
    cogs: fmt(cogs),
    grossProfit: fmt(v.revenue - cogs),
    grossMarginPct: pct2(v.revenue - cogs, v.revenue),
    sharePct: pct2(v.revenue, tRev),
    _revenue: v.revenue,
  }));
  rows.sort((a, b) => (b._revenue > a._revenue ? 1 : b._revenue < a._revenue ? -1 : a.brandName.localeCompare(b.brandName)));
  return {
    from,
    to,
    dateFormat,
    rows: rows.map(({ _revenue, ...rest }) => rest),
    totals: {
      qtySold: fmt(tQty),
      revenue: fmt(tRev),
      cogs: fmt(tCogs),
      grossProfit: fmt(tRev - tCogs),
      grossMarginPct: pct2(tRev - tCogs, tRev),
    },
  };
}

type SalesMatrixRows = "item" | "customer" | "warehouse" | "branch" | "salesperson";

function parseMatrixRows(v: string | undefined): SalesMatrixRows {
  if (v === undefined || v === "" || v === "item") return "item";
  if (v === "customer") return "customer";
  if (v === "warehouse") return "warehouse";
  if (v === "branch") return "branch";
  if (v === "salesperson") return "salesperson";
  throw new LedgerError("rows must be item, customer, warehouse, branch, or salesperson", 400);
}

export async function salesMatrix(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  rowsRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const rowDimension = parseMatrixRows(rowsRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const r = await db.query<{
    item_key: string; item_label: string; customer_key: string; customer_label: string;
    warehouse_key: string; warehouse_label: string;
    branch_key: string; branch_label: string;
    salesperson_key: string; salesperson_label: string;
    qty: string; amount: string;
  }>(
    `SELECT COALESCE(sol.item_id::text, '') AS item_key,
            COALESCE(NULLIF(btrim(i.name),''), NULLIF(btrim(sol.description),''), 'Tanpa Barang') AS item_label,
            COALESCE(so.contact_id::text, lower(btrim(so.customer_name))) AS customer_key,
            COALESCE(NULLIF(btrim(c.name),''), NULLIF(btrim(so.customer_name),''), 'Tanpa Pelanggan') AS customer_label,
            COALESCE(dl.warehouse_id::text, '') AS warehouse_key,
            COALESCE(NULLIF(btrim(wh.name),''), 'Tanpa Gudang') AS warehouse_label,
            COALESCE(wh.branch_id::text, '') AS branch_key,
            COALESCE(NULLIF(btrim(br.name),''), 'Tanpa Cabang') AS branch_label,
            COALESCE(so.salesperson_id::text, '') AS salesperson_key,
            COALESCE(NULLIF(btrim(sp.name),''), 'Tanpa Penjual') AS salesperson_label,
            COALESCE(SUM(dl.qty),0) AS qty,
            COALESCE(SUM(dl.amount),0) AS amount
       FROM deliveries d
       JOIN delivery_lines dl ON dl.delivery_id = d.id AND dl.company_id = d.company_id
       JOIN sales_order_lines sol ON sol.id = dl.so_line_id AND sol.company_id = d.company_id
       JOIN sales_orders so ON so.id = d.so_id AND so.company_id = d.company_id
       LEFT JOIN items i ON i.id = sol.item_id AND i.company_id = d.company_id
       LEFT JOIN contacts c ON c.id = so.contact_id AND c.company_id = d.company_id
       LEFT JOIN warehouses wh ON wh.id = dl.warehouse_id AND wh.company_id = d.company_id
       LEFT JOIN branches br ON br.id = wh.branch_id AND br.company_id = d.company_id
       LEFT JOIN salespersons sp ON sp.id = so.salesperson_id AND sp.company_id = d.company_id
      WHERE d.company_id = $1 AND d.status = 'POSTED' AND d.date >= $2 AND d.date <= $3
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`,
    [companyId, from, to],
  );
  type Agg = { key: string; label: string; qty: bigint; amount: bigint };
  const rowAgg = new Map<string, Agg>();
  const colAgg = new Map<string, Agg>();
  const cells = new Map<string, { qty: bigint; amount: bigint }>();
  const bump = (m: Map<string, Agg>, key: string, label: string, qty: bigint, amount: bigint) => {
    const cur = m.get(key) ?? { key, label, qty: 0n, amount: 0n };
    cur.qty += qty;
    cur.amount += amount;
    m.set(key, cur);
  };
  for (const x of r.rows) {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    const rowKey = rowDimension === "customer" ? x.customer_key : x.item_key;
    const rowLabel = rowDimension === "customer" ? x.customer_label : x.item_label;
    const colKey =
      rowDimension === "customer"
        ? x.item_key
        : rowDimension === "warehouse"
          ? x.warehouse_key
          : rowDimension === "branch"
            ? x.branch_key
            : rowDimension === "salesperson"
              ? x.salesperson_key
              : x.customer_key;
    const colLabel =
      rowDimension === "customer"
        ? x.item_label
        : rowDimension === "warehouse"
          ? x.warehouse_label
          : rowDimension === "branch"
            ? x.branch_label
            : rowDimension === "salesperson"
              ? x.salesperson_label
              : x.customer_label;
    bump(rowAgg, rowKey, rowLabel, qty, amount);
    bump(colAgg, colKey, colLabel, qty, amount);
    const ck = `${rowKey}\u0000${colKey}`;
    const cell = cells.get(ck) ?? { qty: 0n, amount: 0n };
    cell.qty += qty;
    cell.amount += amount;
    cells.set(ck, cell);
  }
  const byAmount = (a: Agg, b: Agg) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : a.label.localeCompare(b.label));
  const rowList = [...rowAgg.values()].sort(byAmount);
  const colList = [...colAgg.values()].sort(byAmount);
  let totalQty = 0n;
  let totalAmount = 0n;
  for (const v of rowAgg.values()) {
    totalQty += v.qty;
    totalAmount += v.amount;
  }
  return {
    from,
    to,
    dateFormat,
    rowDimension,
    columns: colList.map((c) => ({
      key: c.key,
      label: c.label,
      qty: fmt(c.qty),
      amount: fmt(c.amount),
      sharePct: pct2(c.amount, totalAmount),
    })),
    rows: rowList.map((rw) => {
      const cellOut: Record<string, { qty: string; amount: string }> = {};
      for (const c of colList) {
        const cell = cells.get(`${rw.key}\u0000${c.key}`);
        if (cell) cellOut[c.key] = { qty: fmt(cell.qty), amount: fmt(cell.amount) };
      }
      return {
        key: rw.key,
        label: rw.label,
        qty: fmt(rw.qty),
        amount: fmt(rw.amount),
        sharePct: pct2(rw.amount, totalAmount),
        cells: cellOut,
      };
    }),
    totals: { qty: fmt(totalQty), amount: fmt(totalAmount) },
  };
}

export async function priceAdjustmentReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemId?: string,
  salesCategoryId?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const item = itemId && itemId !== "" ? itemId : "";
  const cat = salesCategoryId && salesCategoryId !== "" ? salesCategoryId : "";
  if (item && !UUID_RE.test(item)) throw new LedgerError("Invalid itemId", 400);
  if (cat && !UUID_RE.test(cat)) throw new LedgerError("Invalid salesCategoryId", 400);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId, from, to];
  const where = ["pa.company_id = $1", "pa.date >= $2", "pa.date <= $3"];
  if (item) {
    params.push(item);
    where.push(`pal.item_id = $${params.length}`);
  }
  if (cat) {
    params.push(cat);
    where.push(`pa.sales_category_id = $${params.length}`);
  }
  const r = await db.query<{
    adjustment_id: string;
    number: string;
    date: string | Date;
    memo: string | null;
    sales_category_id: string;
    category_code: string;
    category_name: string;
    item_id: string;
    item_code: string;
    item_name: string;
    base_price: string;
    new_price: string | null;
    discount_percent: string;
  }>(
    `SELECT pa.id AS adjustment_id, pa.number, pa.date, pa.memo,
            pa.sales_category_id, sc.code AS category_code, sc.name AS category_name,
            pal.item_id, i.code AS item_code, i.name AS item_name,
            COALESCE(i.selling_price, 0) AS base_price,
            pal.new_price, pal.discount_percent
       FROM price_adjustment_lines pal
       JOIN price_adjustments pa ON pa.id = pal.adjustment_id AND pa.company_id = pal.company_id
       JOIN sales_categories sc ON sc.id = pa.sales_category_id AND sc.company_id = pa.company_id
       JOIN items i ON i.id = pal.item_id AND i.company_id = pal.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY pa.date DESC, pa.number DESC, i.code ASC`,
    params,
  );
  const lines = r.rows.map((x) => {
    const basePrice = dec(x.base_price);
    const newPrice = x.new_price === null ? null : dec(x.new_price);
    const discountPercent = dec(x.discount_percent);
    const unitPrice = newPrice === null ? basePrice : newPrice;
    const effectivePrice = (unitPrice * (1000000n - discountPercent) + 500000n) / 1000000n;
    const priceChange = newPrice === null ? 0n : newPrice - basePrice;
    return {
      adjustmentId: x.adjustment_id,
      number: x.number,
      date: formatReportDate(x.date, dateFormat),
      memo: x.memo ?? "",
      salesCategoryId: x.sales_category_id,
      salesCategoryCode: x.category_code ?? "",
      salesCategoryName: x.category_name ?? "",
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? "",
      basePrice,
      newPrice,
      discountPercent,
      effectivePrice,
      priceChange,
      priceChangePct: newPrice === null ? null : pct2(priceChange, basePrice),
    };
  });
  type ItemAgg = {
    itemId: string;
    itemCode: string;
    itemName: string;
    basePrice: bigint;
    adjustmentCount: number;
    latestNumber: string;
    latestDate: string;
    latestNewPrice: bigint | null;
    latestDiscountPercent: bigint;
    latestEffectivePrice: bigint;
    minEffectivePrice: bigint;
    maxEffectivePrice: bigint;
  };
  const itemMap = new Map<string, ItemAgg>();
  type CatAgg = {
    salesCategoryId: string;
    categoryCode: string;
    categoryName: string;
    adjustments: Set<string>;
    items: Set<string>;
    lineCount: number;
    discountSum: bigint;
  };
  const catMap = new Map<string, CatAgg>();
  const adjustmentIds = new Set<string>();
  for (const l of lines) {
    adjustmentIds.add(l.adjustmentId);
    const curItem = itemMap.get(l.itemId);
    if (!curItem) {
      itemMap.set(l.itemId, {
        itemId: l.itemId,
        itemCode: l.itemCode,
        itemName: l.itemName,
        basePrice: l.basePrice,
        adjustmentCount: 1,
        latestNumber: l.number,
        latestDate: l.date,
        latestNewPrice: l.newPrice,
        latestDiscountPercent: l.discountPercent,
        latestEffectivePrice: l.effectivePrice,
        minEffectivePrice: l.effectivePrice,
        maxEffectivePrice: l.effectivePrice,
      });
    } else {
      curItem.adjustmentCount += 1;
      if (l.effectivePrice < curItem.minEffectivePrice) curItem.minEffectivePrice = l.effectivePrice;
      if (l.effectivePrice > curItem.maxEffectivePrice) curItem.maxEffectivePrice = l.effectivePrice;
    }
    const curCat = catMap.get(l.salesCategoryId);
    if (!curCat) {
      catMap.set(l.salesCategoryId, {
        salesCategoryId: l.salesCategoryId,
        categoryCode: l.salesCategoryCode,
        categoryName: l.salesCategoryName,
        adjustments: new Set([l.adjustmentId]),
        items: new Set([l.itemId]),
        lineCount: 1,
        discountSum: l.discountPercent,
      });
    } else {
      curCat.adjustments.add(l.adjustmentId);
      curCat.items.add(l.itemId);
      curCat.lineCount += 1;
      curCat.discountSum += l.discountPercent;
    }
  }
  const byItem = [...itemMap.values()]
    .map((x) => ({
      itemId: x.itemId,
      itemCode: x.itemCode,
      itemName: x.itemName,
      basePrice: fmt(x.basePrice),
      adjustmentCount: x.adjustmentCount,
      latestNumber: x.latestNumber,
      latestDate: x.latestDate,
      latestNewPrice: x.latestNewPrice === null ? null : fmt(x.latestNewPrice),
      latestDiscountPercent: fmt(x.latestDiscountPercent),
      latestEffectivePrice: fmt(x.latestEffectivePrice),
      minEffectivePrice: fmt(x.minEffectivePrice),
      maxEffectivePrice: fmt(x.maxEffectivePrice),
    }))
    .sort((a, b) => a.itemCode.localeCompare(b.itemCode));
  const byCategory = [...catMap.values()]
    .map((x) => ({
      salesCategoryId: x.salesCategoryId,
      salesCategoryCode: x.categoryCode,
      salesCategoryName: x.categoryName,
      adjustmentCount: x.adjustments.size,
      itemCount: x.items.size,
      lineCount: x.lineCount,
      avgDiscountPercent: pct2(x.discountSum, BigInt(x.lineCount) * 1000000n),
    }))
    .sort((a, b) => b.lineCount - a.lineCount || a.salesCategoryName.localeCompare(b.salesCategoryName));
  const discountSum = lines.reduce((acc, l) => acc + l.discountPercent, 0n);
  return {
    from,
    to,
    dateFormat,
    rows: lines.map((l) => ({
      adjustmentId: l.adjustmentId,
      number: l.number,
      date: l.date,
      memo: l.memo,
      salesCategoryId: l.salesCategoryId,
      salesCategoryCode: l.salesCategoryCode,
      salesCategoryName: l.salesCategoryName,
      itemId: l.itemId,
      itemCode: l.itemCode,
      itemName: l.itemName,
      basePrice: fmt(l.basePrice),
      newPrice: l.newPrice === null ? null : fmt(l.newPrice),
      discountPercent: fmt(l.discountPercent),
      effectivePrice: fmt(l.effectivePrice),
      priceChange: fmt(l.priceChange),
      priceChangePct: l.priceChangePct,
    })),
    byItem,
    byCategory,
    totals: {
      lineCount: lines.length,
      adjustmentCount: adjustmentIds.size,
      itemCount: itemMap.size,
      categoryCount: catMap.size,
      avgDiscountPercent: lines.length === 0 ? null : pct2(discountSum, BigInt(lines.length) * 1000000n),
    },
  };
}

export async function profitAfterTax(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const inc = await incomeStatement(db, companyId, from, to);
  const taxLines = inc.lines.EXPENSE.filter((l) => /pajak|pph|ppn|tax/i.test(`${l.name} ${l.code}`));
  const taxExpense = taxLines.reduce((acc, l) => acc + dec(l.balance), 0n);
  const netIncome = dec(inc.netIncome);
  return {
    from,
    to,
    dateFormat,
    revenue: inc.revenue,
    expense: inc.expense,
    profitBeforeTax: fmt(netIncome + taxExpense),
    taxExpense: fmt(taxExpense),
    profitAfterTax: inc.netIncome,
    taxLines: taxLines.map((l) => ({ accountId: l.accountId, code: l.code, name: l.name, amount: l.balance })),
  };
}

export async function unprocessedSalesOrders(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["so.company_id = $1", "so.status IN ('DRAFT','CONFIRMED')"];
  if (from) { params.push(from); cond.push(`so.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`so.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; customer_name: string; status: string; total: string;
    ordered_qty: string; delivered_qty: string;
  }>(
    `SELECT so.id, so.number, so.date, so.customer_name, so.status, so.total,
            COALESCE((SELECT SUM(sol.qty) FROM sales_order_lines sol WHERE sol.so_id = so.id),0) AS ordered_qty,
            COALESCE((SELECT SUM(dl.qty) FROM delivery_lines dl
                         JOIN deliveries d ON d.id = dl.delivery_id AND d.status = 'POSTED'
                        WHERE d.so_id = so.id),0) AS delivered_qty
       FROM sales_orders so
      WHERE ${cond.join(" AND ")}
        AND NOT EXISTS (
          SELECT 1 FROM sales_invoices si
           WHERE si.so_id = so.id AND si.status IN ('POSTED','PAID')
        )
      ORDER BY so.date, so.number`,
    params,
  );
  let tOrdered = 0n, tDelivered = 0n, tRemaining = 0n;
  const rows = r.rows.map((x) => {
    const ordered = dec(x.ordered_qty);
    const delivered = dec(x.delivered_qty);
    const remaining = ordered > delivered ? ordered - delivered : 0n;
    tOrdered += ordered;
    tDelivered += delivered;
    tRemaining += remaining;
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      status: x.status,
      total: x.total,
      orderedQty: fmt(ordered),
      deliveredQty: fmt(delivered),
      remainingQty: fmt(remaining),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      orders: rows.length,
      orderedQty: fmt(tOrdered),
      deliveredQty: fmt(tDelivered),
      remainingQty: fmt(tRemaining),
    },
  };
}

export async function unprocessedDeliveryQty(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["so.company_id = $1", "so.status IN ('DRAFT','CONFIRMED')"];
  if (from) { params.push(from); cond.push(`so.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`so.date <= $${params.length}`); }
  const r = await db.query<{
    so_id: string; so_number: string; so_date: string | Date; customer_name: string; so_line_id: string;
    item_id: string | null; item_code: string | null; item_name: string | null;
    description: string; ordered_qty: string; delivered_qty: string;
  }>(
    `SELECT so.id AS so_id, so.number AS so_number, so.date AS so_date, so.customer_name,
            sol.id AS so_line_id, sol.item_id, i.code AS item_code, i.name AS item_name,
            sol.description, sol.qty AS ordered_qty,
            COALESCE((
              SELECT SUM(dl.qty) FROM delivery_lines dl
                JOIN deliveries d ON d.id = dl.delivery_id AND d.status = 'POSTED'
               WHERE dl.so_line_id = sol.id
            ),0) AS delivered_qty
       FROM sales_orders so
       JOIN sales_order_lines sol ON sol.so_id = so.id AND sol.company_id = so.company_id
       LEFT JOIN items i ON i.id = sol.item_id AND i.company_id = so.company_id
      WHERE ${cond.join(" AND ")}
        AND NOT EXISTS (
          SELECT 1 FROM sales_invoices si
           WHERE si.so_id = so.id AND si.status IN ('POSTED','PAID')
        )
      ORDER BY so.date, so.number, sol.id`,
    params,
  );
  let tOrdered = 0n, tDelivered = 0n, tRemaining = 0n;
  const rows = [];
  for (const x of r.rows) {
    const ordered = dec(x.ordered_qty);
    const delivered = dec(x.delivered_qty);
    const remaining = ordered > delivered ? ordered - delivered : 0n;
    if (remaining <= 0n) continue;
    tOrdered += ordered;
    tDelivered += delivered;
    tRemaining += remaining;
    const d = x.so_date instanceof Date ? x.so_date.toISOString().slice(0, 10) : String(x.so_date).slice(0, 10);
    rows.push({
      soId: x.so_id,
      soNumber: x.so_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      soLineId: x.so_line_id,
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      orderedQty: fmt(ordered),
      deliveredQty: fmt(delivered),
      remainingQty: fmt(remaining),
    });
  }
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      lines: rows.length,
      orderedQty: fmt(tOrdered),
      deliveredQty: fmt(tDelivered),
      remainingQty: fmt(tRemaining),
    },
  };
}

export async function unprocessedPurchaseOrders(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["po.company_id = $1", "po.status IN ('DRAFT','CONFIRMED')"];
  if (from) { params.push(from); cond.push(`po.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`po.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; supplier_name: string; status: string; total: string;
    ordered_qty: string; received_qty: string;
  }>(
    `SELECT po.id, po.number, po.date, po.supplier_name, po.status, po.total,
            COALESCE((SELECT SUM(pol.qty) FROM purchase_order_lines pol WHERE pol.po_id = po.id),0) AS ordered_qty,
            COALESCE((SELECT SUM(grl.qty) FROM goods_receipt_lines grl
                         JOIN goods_receipts gr ON gr.id = grl.receipt_id AND gr.status = 'POSTED'
                        WHERE gr.po_id = po.id),0) AS received_qty
       FROM purchase_orders po
      WHERE ${cond.join(" AND ")}
        AND NOT EXISTS (
          SELECT 1 FROM purchase_invoices pi
           WHERE pi.po_id = po.id AND pi.status IN ('POSTED','PAID')
        )
      ORDER BY po.date, po.number`,
    params,
  );
  let tOrdered = 0n, tReceived = 0n, tRemaining = 0n;
  const rows = r.rows.map((x) => {
    const ordered = dec(x.ordered_qty);
    const received = dec(x.received_qty);
    const remaining = ordered > received ? ordered - received : 0n;
    tOrdered += ordered;
    tReceived += received;
    tRemaining += remaining;
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      supplier: x.supplier_name,
      status: x.status,
      total: x.total,
      orderedQty: fmt(ordered),
      receivedQty: fmt(received),
      remainingQty: fmt(remaining),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      orders: rows.length,
      orderedQty: fmt(tOrdered),
      receivedQty: fmt(tReceived),
      remainingQty: fmt(tRemaining),
    },
  };
}

export async function unprocessedPurchaseQty(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["po.company_id = $1", "po.status IN ('DRAFT','CONFIRMED')"];
  if (from) { params.push(from); cond.push(`po.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`po.date <= $${params.length}`); }
  const r = await db.query<{
    po_id: string; po_number: string; po_date: string | Date; supplier_name: string; po_line_id: string;
    item_id: string | null; item_code: string | null; item_name: string | null;
    description: string; ordered_qty: string; received_qty: string;
  }>(
    `SELECT po.id AS po_id, po.number AS po_number, po.date AS po_date, po.supplier_name,
            pol.id AS po_line_id, pol.item_id, i.code AS item_code, i.name AS item_name,
            pol.description, pol.qty AS ordered_qty,
            COALESCE((
              SELECT SUM(grl.qty) FROM goods_receipt_lines grl
                JOIN goods_receipts gr ON gr.id = grl.receipt_id AND gr.status = 'POSTED'
               WHERE grl.po_line_id = pol.id
            ),0) AS received_qty
       FROM purchase_orders po
       JOIN purchase_order_lines pol ON pol.po_id = po.id AND pol.company_id = po.company_id
       LEFT JOIN items i ON i.id = pol.item_id AND i.company_id = po.company_id
      WHERE ${cond.join(" AND ")}
        AND NOT EXISTS (
          SELECT 1 FROM purchase_invoices pi
           WHERE pi.po_id = po.id AND pi.status IN ('POSTED','PAID')
        )
      ORDER BY po.date, po.number, pol.id`,
    params,
  );
  let tOrdered = 0n, tReceived = 0n, tRemaining = 0n;
  const rows = [];
  for (const x of r.rows) {
    const ordered = dec(x.ordered_qty);
    const received = dec(x.received_qty);
    const remaining = ordered > received ? ordered - received : 0n;
    if (remaining <= 0n) continue;
    tOrdered += ordered;
    tReceived += received;
    tRemaining += remaining;
    const d = x.po_date instanceof Date ? x.po_date.toISOString().slice(0, 10) : String(x.po_date).slice(0, 10);
    rows.push({
      poId: x.po_id,
      poNumber: x.po_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      supplier: x.supplier_name,
      poLineId: x.po_line_id,
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      orderedQty: fmt(ordered),
      receivedQty: fmt(received),
      remainingQty: fmt(remaining),
    });
  }
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      lines: rows.length,
      orderedQty: fmt(tOrdered),
      receivedQty: fmt(tReceived),
      remainingQty: fmt(tRemaining),
    },
  };
}

// -------------------------------------------------- F127 Daftar & Rincian Penerimaan Barang
export async function goodsReceiptsReport(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["gr.company_id = $1"];
  if (from) { params.push(from); cond.push(`gr.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`gr.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; po_id: string; po_number: string | null;
    supplier_name: string | null; status: string; memo: string; total: string;
    received_qty: string; line_count: string;
  }>(
    `SELECT gr.id, gr.number, gr.date, gr.po_id, po.number AS po_number, po.supplier_name,
            gr.status, gr.memo, gr.total,
            COALESCE((SELECT SUM(grl.qty) FROM goods_receipt_lines grl WHERE grl.receipt_id = gr.id),0) AS received_qty,
            COALESCE((SELECT COUNT(*) FROM goods_receipt_lines grl WHERE grl.receipt_id = gr.id),0) AS line_count
       FROM goods_receipts gr
       LEFT JOIN purchase_orders po ON po.id = gr.po_id AND po.company_id = gr.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY gr.date, gr.number`,
    params,
  );
  let tQty = 0n, tTotal = 0n, tLines = 0;
  const rows = r.rows.map((x) => {
    const qty = dec(x.received_qty);
    const total = dec(x.total);
    tQty += qty;
    tTotal += total;
    tLines += Number(x.line_count);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      poId: x.po_id,
      poNumber: x.po_number ?? "",
      supplier: x.supplier_name ?? "",
      status: x.status,
      memo: x.memo,
      lineCount: Number(x.line_count),
      receivedQty: fmt(qty),
      total: fmt(total),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { receipts: rows.length, lines: tLines, receivedQty: fmt(tQty), total: fmt(tTotal) },
  };
}

export async function goodsReceiptsDetail(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["gr.company_id = $1"];
  if (from) { params.push(from); cond.push(`gr.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`gr.date <= $${params.length}`); }
  const r = await db.query<{
    receipt_id: string; receipt_number: string; date: string | Date; status: string;
    po_number: string | null; supplier_name: string | null; line_id: string; po_line_id: string;
    item_id: string | null; item_code: string | null; item_name: string | null; description: string;
    qty: string; unit_price: string; amount: string;
  }>(
    `SELECT gr.id AS receipt_id, gr.number AS receipt_number, gr.date, gr.status,
            po.number AS po_number, po.supplier_name,
            grl.id AS line_id, grl.po_line_id, pol.item_id,
            i.code AS item_code, i.name AS item_name,
            grl.description, grl.qty, grl.unit_price, grl.amount
       FROM goods_receipts gr
       JOIN goods_receipt_lines grl ON grl.receipt_id = gr.id AND grl.company_id = gr.company_id
       LEFT JOIN purchase_orders po ON po.id = gr.po_id AND po.company_id = gr.company_id
       LEFT JOIN purchase_order_lines pol ON pol.id = grl.po_line_id AND pol.company_id = gr.company_id
       LEFT JOIN items i ON i.id = pol.item_id AND i.company_id = gr.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY gr.date, gr.number, grl.id`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const receiptIds = new Set<string>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty;
    tAmount += amount;
    receiptIds.add(x.receipt_id);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      receiptId: x.receipt_id,
      receiptNumber: x.receipt_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      poNumber: x.po_number ?? "",
      supplier: x.supplier_name ?? "",
      status: x.status,
      lineId: x.line_id,
      poLineId: x.po_line_id,
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { receipts: receiptIds.size, lines: rows.length, qty: fmt(tQty), amount: fmt(tAmount) },
  };
}

// -------------------------------------------------- F128 Daftar & Rincian Faktur Penjualan
export async function salesInvoicesReport(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["si.company_id = $1"];
  if (from) { params.push(from); cond.push(`si.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`si.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; customer_name: string; status: string;
    so_number: string | null; salesperson_name: string | null; due_date: string | Date | null;
    currency_code: string; total: string; discount_amount: string; gift_voucher_amount: string;
    tax_amount: string; withholding_amount: string; line_count: string; memo: string;
  }>(
    `SELECT si.id, si.number, si.date, si.customer_name, si.status,
            so.number AS so_number, sp.name AS salesperson_name, si.due_date,
            si.currency_code, si.total, si.discount_amount, si.gift_voucher_amount,
            si.tax_amount, si.withholding_amount, si.memo,
            COALESCE((SELECT COUNT(*) FROM sales_invoice_lines sil WHERE sil.invoice_id = si.id),0) AS line_count
       FROM sales_invoices si
       LEFT JOIN sales_orders so ON so.id = si.so_id AND so.company_id = si.company_id
       LEFT JOIN salespersons sp ON sp.id = si.salesperson_id AND sp.company_id = si.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY si.date, si.number`,
    params,
  );
  let tSubtotal = 0n, tDiscount = 0n, tVoucher = 0n, tTax = 0n, tWithholding = 0n, tTotal = 0n, tLines = 0;
  const rows = r.rows.map((x) => {
    const subtotal = dec(x.total);
    const discount = dec(x.discount_amount);
    const voucher = dec(x.gift_voucher_amount);
    const tax = dec(x.tax_amount);
    const withholding = dec(x.withholding_amount);
    const grand = subtotal + tax - withholding;
    tSubtotal += subtotal; tDiscount += discount; tVoucher += voucher;
    tTax += tax; tWithholding += withholding; tTotal += grand;
    tLines += Number(x.line_count);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    const due = x.due_date
      ? (x.due_date instanceof Date ? x.due_date.toISOString().slice(0, 10) : String(x.due_date).slice(0, 10))
      : "";
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      status: x.status,
      soNumber: x.so_number ?? "",
      salesperson: x.salesperson_name ?? "",
      dueDate: due,
      dueDateDisplay: due ? formatReportDate(due, dateFormat) : "",
      currencyCode: x.currency_code || "IDR",
      lineCount: Number(x.line_count),
      discount: fmt(discount),
      giftVoucher: fmt(voucher),
      subtotal: fmt(subtotal),
      tax: fmt(tax),
      withholding: fmt(withholding),
      total: fmt(grand),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      invoices: rows.length,
      lines: tLines,
      discount: fmt(tDiscount),
      giftVoucher: fmt(tVoucher),
      subtotal: fmt(tSubtotal),
      tax: fmt(tTax),
      withholding: fmt(tWithholding),
      total: fmt(tTotal),
    },
  };
}

export async function salesInvoicesDetail(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["si.company_id = $1"];
  if (from) { params.push(from); cond.push(`si.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`si.date <= $${params.length}`); }
  const r = await db.query<{
    invoice_id: string; invoice_number: string; date: string | Date; customer_name: string;
    status: string; line_id: string; item_id: string | null; item_code: string | null;
    item_name: string | null; description: string; qty: string; unit_price: string;
    discount: string; amount: string;
  }>(
    `SELECT si.id AS invoice_id, si.number AS invoice_number, si.date, si.customer_name, si.status,
            sil.id AS line_id, sil.item_id, i.code AS item_code, i.name AS item_name,
            sil.description, sil.qty, sil.unit_price, sil.discount, sil.amount
       FROM sales_invoices si
       JOIN sales_invoice_lines sil ON sil.invoice_id = si.id AND sil.company_id = si.company_id
       LEFT JOIN items i ON i.id = sil.item_id AND i.company_id = si.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY si.date, si.number, sil.id`,
    params,
  );
  let tQty = 0n, tDiscount = 0n, tAmount = 0n;
  const invoiceIds = new Set<string>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const discount = dec(x.discount);
    const amount = dec(x.amount);
    tQty += qty; tDiscount += discount; tAmount += amount;
    invoiceIds.add(x.invoice_id);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      invoiceId: x.invoice_id,
      invoiceNumber: x.invoice_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      status: x.status,
      lineId: x.line_id,
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      discount: fmt(discount),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      invoices: invoiceIds.size,
      lines: rows.length,
      qty: fmt(tQty),
      discount: fmt(tDiscount),
      amount: fmt(tAmount),
    },
  };
}

// -------------------------------------------------- F129 Daftar & Rincian Faktur Pembelian
export async function purchaseInvoicesReport(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["pi.company_id = $1"];
  if (from) { params.push(from); cond.push(`pi.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`pi.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; supplier_name: string; status: string;
    po_number: string | null; due_date: string | Date | null; kind: string;
    total: string; tax_amount: string; extra_cost_total: string; rounding_amount: string;
    memo: string; line_count: string;
  }>(
    `SELECT pi.id, pi.number, pi.date, pi.supplier_name, pi.status,
            po.number AS po_number, pi.due_date, pi.kind,
            pi.total, pi.tax_amount, pi.extra_cost_total, pi.rounding_amount, pi.memo,
            COALESCE((SELECT COUNT(*) FROM purchase_invoice_lines pil WHERE pil.invoice_id = pi.id),0) AS line_count
       FROM purchase_invoices pi
       LEFT JOIN purchase_orders po ON po.id = pi.po_id AND po.company_id = pi.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY pi.date, pi.number`,
    params,
  );
  let tSubtotal = 0n, tTax = 0n, tTotal = 0n, tExtra = 0n, tRounding = 0n, tLines = 0;
  const rows = r.rows.map((x) => {
    const subtotal = dec(x.total);
    const tax = dec(x.tax_amount);
    const grand = subtotal + tax;
    const extra = dec(x.extra_cost_total);
    const rounding = dec(x.rounding_amount);
    tSubtotal += subtotal; tTax += tax; tTotal += grand;
    tExtra += extra; tRounding += rounding; tLines += Number(x.line_count);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    const due = x.due_date
      ? (x.due_date instanceof Date ? x.due_date.toISOString().slice(0, 10) : String(x.due_date).slice(0, 10))
      : "";
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      supplier: x.supplier_name,
      status: x.status,
      poNumber: x.po_number ?? "",
      dueDate: due,
      dueDateDisplay: due ? formatReportDate(due, dateFormat) : "",
      kind: x.kind,
      lineCount: Number(x.line_count),
      extraCost: fmt(extra),
      rounding: fmt(rounding),
      subtotal: fmt(subtotal),
      tax: fmt(tax),
      total: fmt(grand),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      invoices: rows.length,
      lines: tLines,
      extraCost: fmt(tExtra),
      rounding: fmt(tRounding),
      subtotal: fmt(tSubtotal),
      tax: fmt(tTax),
      total: fmt(tTotal),
    },
  };
}

export async function purchaseInvoicesDetail(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["pi.company_id = $1"];
  if (from) { params.push(from); cond.push(`pi.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`pi.date <= $${params.length}`); }
  const r = await db.query<{
    invoice_id: string; invoice_number: string; date: string | Date; supplier_name: string;
    status: string; kind: string; line_id: string; item_id: string | null; item_code: string | null;
    item_name: string | null; description: string; account_code: string | null; account_name: string | null;
    qty: string; unit_price: string; amount: string;
  }>(
    `SELECT pi.id AS invoice_id, pi.number AS invoice_number, pi.date, pi.supplier_name, pi.status, pi.kind,
            pil.id AS line_id, pil.item_id, i.code AS item_code, i.name AS item_name,
            pil.description, a.code AS account_code, a.name AS account_name,
            pil.qty, pil.unit_price, pil.amount
       FROM purchase_invoices pi
       JOIN purchase_invoice_lines pil ON pil.invoice_id = pi.id AND pil.company_id = pi.company_id
       LEFT JOIN items i ON i.id = pil.item_id AND i.company_id = pi.company_id
       LEFT JOIN accounts a ON a.id = pil.account_id AND a.company_id = pi.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY pi.date, pi.number, pil.id`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const invoiceIds = new Set<string>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount;
    invoiceIds.add(x.invoice_id);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      invoiceId: x.invoice_id,
      invoiceNumber: x.invoice_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      supplier: x.supplier_name,
      status: x.status,
      kind: x.kind,
      lineId: x.line_id,
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      accountCode: x.account_code ?? "",
      accountName: x.account_name ?? "",
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      invoices: invoiceIds.size,
      lines: rows.length,
      qty: fmt(tQty),
      amount: fmt(tAmount),
    },
  };
}

// -------------------------------------------------- F130 Pembelian per Pemasok / Barang / Biaya
function docDate(d: string | Date): string {
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

export async function purchasesBySupplierDetail(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  supplier?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["pi.company_id = $1", "pi.status IN ('POSTED','PAID')"];
  if (from) { params.push(from); cond.push(`pi.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`pi.date <= $${params.length}`); }
  if (supplier && supplier.trim()) {
    params.push(`%${supplier.trim()}%`);
    cond.push(`pi.supplier_name ILIKE $${params.length}`);
  }
  const r = await db.query<{
    invoice_id: string; invoice_number: string; date: string | Date; supplier_name: string;
    status: string; po_number: string | null; line_id: string; item_id: string | null;
    item_code: string | null; item_name: string | null; description: string;
    account_code: string | null; account_name: string | null;
    qty: string; unit_price: string; amount: string;
  }>(
    `SELECT pi.id AS invoice_id, pi.number AS invoice_number, pi.date, pi.supplier_name, pi.status,
            po.number AS po_number, pil.id AS line_id, pil.item_id,
            i.code AS item_code, i.name AS item_name, pil.description,
            a.code AS account_code, a.name AS account_name,
            pil.qty, pil.unit_price, pil.amount
       FROM purchase_invoices pi
       JOIN purchase_invoice_lines pil ON pil.invoice_id = pi.id AND pil.company_id = pi.company_id
       LEFT JOIN purchase_orders po ON po.id = pi.po_id AND po.company_id = pi.company_id
       LEFT JOIN items i ON i.id = pil.item_id AND i.company_id = pi.company_id
       LEFT JOIN accounts a ON a.id = pil.account_id AND a.company_id = pi.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY pi.supplier_name, pi.date, pi.number, pil.id`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const suppliers = new Set<string>();
  const invoiceIds = new Set<string>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount;
    suppliers.add(x.supplier_name);
    invoiceIds.add(x.invoice_id);
    const d = docDate(x.date);
    return {
      supplier: x.supplier_name,
      invoiceId: x.invoice_id,
      invoiceNumber: x.invoice_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      status: x.status,
      poNumber: x.po_number ?? "",
      lineId: x.line_id,
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      accountCode: x.account_code ?? "",
      accountName: x.account_name ?? "",
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      suppliers: suppliers.size,
      invoices: invoiceIds.size,
      lines: rows.length,
      qty: fmt(tQty),
      amount: fmt(tAmount),
    },
  };
}

export async function purchasesByItem(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemId?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["pi.company_id = $1", "pi.status IN ('POSTED','PAID')"];
  if (from) { params.push(from); cond.push(`pi.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`pi.date <= $${params.length}`); }
  if (itemId) { params.push(itemId); cond.push(`pil.item_id = $${params.length}`); }
  const r = await db.query<{
    item_id: string | null; item_code: string | null; item_name: string | null;
    description: string | null; invoices: string; lines: string; qty: string; amount: string;
  }>(
    `SELECT pil.item_id, i.code AS item_code, i.name AS item_name,
            CASE WHEN pil.item_id IS NULL THEN pil.description ELSE NULL END AS description,
            COUNT(DISTINCT pi.id) AS invoices, COUNT(*) AS lines,
            COALESCE(SUM(pil.qty),0) AS qty,
            COALESCE(SUM(pil.amount),0) AS amount
       FROM purchase_invoices pi
       JOIN purchase_invoice_lines pil ON pil.invoice_id = pi.id AND pil.company_id = pi.company_id
       LEFT JOIN items i ON i.id = pil.item_id AND i.company_id = pi.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY pil.item_id, i.code, i.name, (CASE WHEN pil.item_id IS NULL THEN pil.description ELSE NULL END)
      ORDER BY amount DESC, i.code NULLS LAST, description`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount;
    return {
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description ?? "",
      invoices: Number(x.invoices),
      lines: Number(x.lines),
      qty: fmt(qty),
      unitPrice: fmt(qty === 0n ? 0n : divAmount(amount, qty)),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { items: rows.length, qty: fmt(tQty), amount: fmt(tAmount) },
  };
}

// F137: Perubahan Harga Beli per Barang — riwayat harga beli per item dengan selisih vs harga sebelumnya.
export async function purchasePriceHistory(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemId?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["pi.company_id = $1", "pi.status IN ('POSTED','PAID')", "pil.item_id IS NOT NULL"];
  if (to) { params.push(to); cond.push(`pi.date <= $${params.length}`); }
  if (itemId) { params.push(itemId); cond.push(`pil.item_id = $${params.length}`); }
  const r = await db.query<{
    item_id: string; item_code: string; item_name: string; invoice_number: string;
    date: string | Date; supplier_name: string; qty: string; unit_price: string;
  }>(
    `SELECT pil.item_id, i.code AS item_code, i.name AS item_name,
            pi.number AS invoice_number, pi.date, pi.supplier_name,
            pil.qty, pil.unit_price
       FROM purchase_invoices pi
       JOIN purchase_invoice_lines pil ON pil.invoice_id = pi.id AND pil.company_id = pi.company_id
       JOIN items i ON i.id = pil.item_id AND i.company_id = pi.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY i.code, i.name, pi.date, pi.number, pil.id`,
    params,
  );
  const last = new Map<string, bigint>();
  const items = new Set<string>();
  const rows: Array<{
    itemId: string; itemCode: string; itemName: string; date: string; dateDisplay: string;
    invoiceNumber: string; supplier: string; qty: string; unitPrice: string;
    previousPrice: string | null; priceChange: string | null; changePercent: string | null;
    isChanged: boolean;
  }> = [];
  let changed = 0, increased = 0, decreased = 0;
  for (const x of r.rows) {
    const price = dec(x.unit_price);
    const prev = last.get(x.item_id);
    last.set(x.item_id, price);
    const d = docDate(x.date);
    if (from && d < from) continue;
    const change = prev === undefined ? null : price - prev;
    const isChanged = change !== null && change !== 0n;
    if (isChanged) { changed++; if (change! > 0n) increased++; else decreased++; }
    items.add(x.item_id);
    rows.push({
      itemId: x.item_id,
      itemCode: x.item_code,
      itemName: x.item_name,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      invoiceNumber: x.invoice_number,
      supplier: x.supplier_name,
      qty: fmt(dec(x.qty)),
      unitPrice: fmt(price),
      previousPrice: prev === undefined ? null : fmt(prev),
      priceChange: change === null ? null : fmt(change),
      changePercent: change === null ? null : pct2(change, prev as bigint),
      isChanged,
    });
  }
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { items: items.size, lines: rows.length, changedLines: changed, increased, decreased },
  };
}

export async function purchasesByExpense(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["pi.company_id = $1", "pi.status IN ('POSTED','PAID')", "pil.account_id IS NOT NULL"];
  if (from) { params.push(from); cond.push(`pi.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`pi.date <= $${params.length}`); }
  const r = await db.query<{
    account_id: string | null; account_code: string | null; account_name: string | null;
    invoices: string; lines: string; qty: string; amount: string;
  }>(
    `SELECT pil.account_id, a.code AS account_code, a.name AS account_name,
            COUNT(DISTINCT pi.id) AS invoices, COUNT(*) AS lines,
            COALESCE(SUM(pil.qty),0) AS qty,
            COALESCE(SUM(pil.amount),0) AS amount
       FROM purchase_invoices pi
       JOIN purchase_invoice_lines pil ON pil.invoice_id = pi.id AND pil.company_id = pi.company_id
       LEFT JOIN accounts a ON a.id = pil.account_id AND a.company_id = pi.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY pil.account_id, a.code, a.name
      ORDER BY amount DESC, a.code`,
    params,
  );
  let tQty = 0n, tAmount = 0n, tLines = 0;
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount; tLines += Number(x.lines);
    return {
      accountId: x.account_id,
      accountCode: x.account_code ?? "",
      accountName: x.account_name ?? "Tanpa Akun",
      invoices: Number(x.invoices),
      lines: Number(x.lines),
      qty: fmt(qty),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { accounts: rows.length, lines: tLines, qty: fmt(tQty), amount: fmt(tAmount) },
  };
}

export async function projectProfitLoss(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["jl.company_id = $1", "jl.project_id IS NOT NULL"];
  if (from) { params.push(from); cond.push(`j.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`j.date <= $${params.length}`); }
  const sums = await db.query<{ project_id: string; revenue: string; expense: string }>(
    `SELECT jl.project_id,
            COALESCE(SUM(CASE WHEN a.type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END),0) AS revenue,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' THEN jl.debit - jl.credit ELSE 0 END),0) AS expense
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED' AND j.source <> 'CLOSE'
       JOIN accounts a ON a.id = jl.account_id
      WHERE ${cond.join(" AND ")}
      GROUP BY jl.project_id`,
    params,
  );
  const sumMap = new Map(sums.rows.map((x) => [x.project_id, { revenue: dec(x.revenue), expense: dec(x.expense) }]));
  const projects = await db.query<{
    id: string; name: string; contract_no: string; customer_name: string;
    start_date: string | Date | null; end_date: string | Date | null; is_active: boolean;
  }>(
    `SELECT id, name, contract_no, customer_name, start_date, end_date, is_active
       FROM projects WHERE company_id = $1 ORDER BY name`,
    [companyId],
  );
  let tRev = 0n, tExp = 0n;
  const rows = projects.rows.map((p) => {
    const v = sumMap.get(p.id) ?? { revenue: 0n, expense: 0n };
    const profit = v.revenue - v.expense;
    tRev += v.revenue;
    tExp += v.expense;
    return {
      projectId: p.id,
      name: p.name,
      contractNo: p.contract_no,
      customer: p.customer_name,
      startDate: p.start_date
        ? (p.start_date instanceof Date ? p.start_date.toISOString().slice(0, 10) : String(p.start_date).slice(0, 10))
        : null,
      startDateDisplay: formatReportDate(p.start_date, dateFormat),
      endDate: p.end_date
        ? (p.end_date instanceof Date ? p.end_date.toISOString().slice(0, 10) : String(p.end_date).slice(0, 10))
        : null,
      endDateDisplay: formatReportDate(p.end_date, dateFormat),
      isActive: Boolean(p.is_active),
      revenue: fmt(v.revenue),
      expense: fmt(v.expense),
      profit: fmt(profit),
      marginPct: pct2(profit, v.revenue),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { projects: rows.length, revenue: fmt(tRev), expense: fmt(tExp), profit: fmt(tRev - tExp) },
  };
}

// -------------------------------------------------- F53 laporan
export async function netWorthChart(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  granularityRaw?: string,
  filters?: DimensionFilters,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const granularity = requireGranularity(granularityRaw);
  const bs = await balanceSheetMulti(db, companyId, from, to, granularity, filters);
  let prevNet: bigint | null = null;
  let maxAbs = 0n;
  const points = bs.columns.map((c) => {
    const assets = dec(bs.totals.assets.values[c.key] ?? "0");
    const liabilities = dec(bs.totals.liabilities.values[c.key] ?? "0");
    const netWorth = assets - liabilities;
    const delta = prevNet === null ? netWorth : netWorth - prevNet;
    prevNet = netWorth;
    const abs = netWorth < 0n ? -netWorth : netWorth;
    if (abs > maxAbs) maxAbs = abs;
    return {
      key: c.key,
      label: c.label,
      asOf: c.asOf,
      assets: fmt(assets),
      liabilities: fmt(liabilities),
      netWorth: fmt(netWorth),
      delta: fmt(delta),
    };
  });
  const latest = points.length ? points[points.length - 1] : null;
  return {
    from,
    to,
    granularity,
    columns: bs.columns,
    points,
    maxAbs: fmt(maxAbs),
    latest,
  };
}

export async function salesVsProfit(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const inc = await incomeStatement(db, companyId, from, to);
  const inv = await db.query<{ invoices: string; subtotal: string; tax: string; total: string }>(
    `SELECT COUNT(*) AS invoices,
            COALESCE(SUM(total - tax_amount),0) AS subtotal,
            COALESCE(SUM(tax_amount),0) AS tax,
            COALESCE(SUM(total),0) AS total
       FROM sales_invoices
      WHERE company_id = $1 AND status <> 'VOID' AND date >= $2 AND date <= $3`,
    [companyId, from, to],
  );
  const ret = await db.query<{ returns: string; subtotal: string; tax: string; total: string }>(
    `SELECT COUNT(*) AS returns,
            COALESCE(SUM(total - tax_amount),0) AS subtotal,
            COALESCE(SUM(tax_amount),0) AS tax,
            COALESCE(SUM(total),0) AS total
       FROM sales_returns
      WHERE company_id = $1 AND status <> 'VOID' AND date >= $2 AND date <= $3`,
    [companyId, from, to],
  );
  const i = inv.rows[0];
  const r = ret.rows[0];
  const invSubtotal = dec(i?.subtotal ?? "0");
  const invTax = dec(i?.tax ?? "0");
  const invTotal = dec(i?.total ?? "0");
  const retSubtotal = dec(r?.subtotal ?? "0");
  const retTax = dec(r?.tax ?? "0");
  const retTotal = dec(r?.total ?? "0");
  const netSales = invSubtotal - retSubtotal;
  const revenue = dec(inc.revenue);
  const expense = dec(inc.expense);
  const netIncome = dec(inc.netIncome);
  const salesVsProfit = revenue - netIncome;
  const invoiceVsLedger = netSales - revenue;
  return {
    from,
    to,
    invoices: { count: Number(i?.invoices ?? 0), subtotal: fmt(invSubtotal), tax: fmt(invTax), total: fmt(invTotal) },
    returns: { count: Number(r?.returns ?? 0), subtotal: fmt(retSubtotal), tax: fmt(retTax), total: fmt(retTotal) },
    netSales: fmt(netSales),
    revenue: fmt(revenue),
    expense: fmt(expense),
    netIncome: fmt(netIncome),
    salesVsProfit: fmt(salesVsProfit),
    invoiceVsLedger: fmt(invoiceVsLedger),
    marginPct: pct2(netIncome, revenue),
    balanced: salesVsProfit === expense,
  };
}

// -------------------------------------------- F131 Daftar & Rincian Perintah Pembayaran
export async function paymentOrdersReport(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["po.company_id = $1"];
  if (from) { params.push(from); cond.push(`po.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`po.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; supplier_name: string; status: string;
    bank_name: string | null; memo: string; line_count: string; total: string | null;
  }>(
    `SELECT po.id, po.number, po.date, po.supplier_name, po.status,
            ba.name AS bank_name, po.memo,
            (SELECT COUNT(*) FROM payment_order_lines pol WHERE pol.payment_order_id = po.id AND pol.company_id = po.company_id) AS line_count,
            (SELECT COALESCE(SUM(pol.amount),0) FROM payment_order_lines pol WHERE pol.payment_order_id = po.id AND pol.company_id = po.company_id) AS total
       FROM payment_orders po
       LEFT JOIN bank_accounts ba ON ba.id = po.bank_account_id AND ba.company_id = po.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY po.date, po.number`,
    params,
  );
  let tTotal = 0n, tLines = 0;
  const rows = r.rows.map((x) => {
    const total = dec(x.total ?? "0");
    tTotal += total;
    tLines += Number(x.line_count);
    const d = docDate(x.date);
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      supplierName: x.supplier_name,
      status: x.status,
      bankAccount: x.bank_name ?? "",
      lineCount: Number(x.line_count),
      total: fmt(total),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { orders: rows.length, lines: tLines, total: fmt(tTotal) },
  };
}

export async function paymentOrdersDetail(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["po.company_id = $1"];
  if (from) { params.push(from); cond.push(`po.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`po.date <= $${params.length}`); }
  const r = await db.query<{
    order_id: string; order_number: string; date: string | Date; supplier_name: string; status: string;
    line_id: string; invoice_id: string; invoice_number: string | null; invoice_date: string | Date | null;
    amount: string; memo: string;
  }>(
    `SELECT po.id AS order_id, po.number AS order_number, po.date, po.supplier_name, po.status,
            pol.id AS line_id, pol.purchase_invoice_id AS invoice_id, pi.number AS invoice_number,
            pi.date AS invoice_date, pol.amount, po.memo
       FROM payment_orders po
       JOIN payment_order_lines pol ON pol.payment_order_id = po.id AND pol.company_id = po.company_id
       LEFT JOIN purchase_invoices pi ON pi.id = pol.purchase_invoice_id AND pi.company_id = po.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY po.date, po.number, pol.id`,
    params,
  );
  let tAmount = 0n;
  const orderIds = new Set<string>();
  const rows = r.rows.map((x) => {
    const amount = dec(x.amount);
    tAmount += amount;
    orderIds.add(x.order_id);
    const d = docDate(x.date);
    const invDate = x.invoice_date ? docDate(x.invoice_date) : "";
    return {
      orderId: x.order_id,
      orderNumber: x.order_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      supplierName: x.supplier_name,
      status: x.status,
      lineId: x.line_id,
      invoiceId: x.invoice_id,
      invoiceNumber: x.invoice_number ?? "",
      invoiceDate: invDate,
      invoiceDateDisplay: invDate ? formatReportDate(invDate, dateFormat) : "",
      amount: fmt(amount),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { orders: orderIds.size, lines: rows.length, amount: fmt(tAmount) },
  };
}

// -------------------------------------------- F132 Daftar & Rincian Pesanan Penjualan
export async function salesOrdersReport(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["so.company_id = $1"];
  if (from) { params.push(from); cond.push(`so.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`so.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; customer_name: string; status: string;
    salesperson_name: string | null; delivery_term_name: string | null; fob: string; memo: string;
    discount_amount: string; total: string; line_count: string; lines_total: string; delivered_total: string;
  }>(
    `SELECT so.id, so.number, so.date, so.customer_name, so.status,
            sp.name AS salesperson_name, dt.name AS delivery_term_name, so.fob, so.memo,
            so.discount_amount, so.total,
            (SELECT COUNT(*) FROM sales_order_lines sol WHERE sol.so_id = so.id AND sol.company_id = so.company_id) AS line_count,
            (SELECT COALESCE(SUM(sol.amount),0) FROM sales_order_lines sol WHERE sol.so_id = so.id AND sol.company_id = so.company_id) AS lines_total,
            (SELECT COALESCE(SUM(d.total),0) FROM deliveries d WHERE d.so_id = so.id AND d.company_id = so.company_id AND d.status = 'POSTED') AS delivered_total
       FROM sales_orders so
       LEFT JOIN salespersons sp ON sp.id = so.salesperson_id AND sp.company_id = so.company_id
       LEFT JOIN delivery_terms dt ON dt.id = so.delivery_term_id AND dt.company_id = so.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY so.date, so.number`,
    params,
  );
  let tDiscount = 0n, tSubtotal = 0n, tTotal = 0n, tDelivered = 0n, tLines = 0;
  const rows = r.rows.map((x) => {
    const discount = dec(x.discount_amount);
    const subtotal = dec(x.lines_total);
    const total = dec(x.total);
    const delivered = dec(x.delivered_total);
    tDiscount += discount; tSubtotal += subtotal; tTotal += total; tDelivered += delivered;
    tLines += Number(x.line_count);
    const d = docDate(x.date);
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      status: x.status,
      salesperson: x.salesperson_name ?? "",
      deliveryTerm: x.delivery_term_name ?? "",
      fob: x.fob ?? "",
      lineCount: Number(x.line_count),
      discount: fmt(discount),
      subtotal: fmt(subtotal),
      total: fmt(total),
      deliveredTotal: fmt(delivered),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      orders: rows.length,
      lines: tLines,
      discount: fmt(tDiscount),
      subtotal: fmt(tSubtotal),
      total: fmt(tTotal),
      deliveredTotal: fmt(tDelivered),
    },
  };
}

export async function salesOrdersDetail(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["so.company_id = $1"];
  if (from) { params.push(from); cond.push(`so.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`so.date <= $${params.length}`); }
  const r = await db.query<{
    order_id: string; order_number: string; date: string | Date; customer_name: string; status: string;
    line_id: string; item_id: string | null; item_code: string | null; item_name: string | null;
    description: string; qty: string; unit_price: string; discount: string; amount: string; delivered_qty: string;
  }>(
    `SELECT so.id AS order_id, so.number AS order_number, so.date, so.customer_name, so.status,
            sol.id AS line_id, sol.item_id, i.code AS item_code, i.name AS item_name,
            sol.description, sol.qty, sol.unit_price, sol.discount, sol.amount,
            (SELECT COALESCE(SUM(dl.qty),0) FROM delivery_lines dl
               JOIN deliveries d ON d.id = dl.delivery_id AND d.company_id = dl.company_id
              WHERE dl.so_line_id = sol.id AND dl.company_id = so.company_id AND d.status = 'POSTED') AS delivered_qty
       FROM sales_orders so
       JOIN sales_order_lines sol ON sol.so_id = so.id AND sol.company_id = so.company_id
       LEFT JOIN items i ON i.id = sol.item_id AND i.company_id = so.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY so.date, so.number, sol.id`,
    params,
  );
  let tQty = 0n, tDelivered = 0n, tDiscount = 0n, tAmount = 0n;
  const orderIds = new Set<string>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const deliveredQty = dec(x.delivered_qty);
    const discount = dec(x.discount);
    const amount = dec(x.amount);
    tQty += qty; tDelivered += deliveredQty; tDiscount += discount; tAmount += amount;
    orderIds.add(x.order_id);
    const d = docDate(x.date);
    return {
      orderId: x.order_id,
      orderNumber: x.order_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      status: x.status,
      lineId: x.line_id,
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      qty: fmt(qty),
      deliveredQty: fmt(deliveredQty),
      unitPrice: fmt(dec(x.unit_price)),
      discount: fmt(discount),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      orders: orderIds.size,
      lines: rows.length,
      qty: fmt(tQty),
      deliveredQty: fmt(tDelivered),
      discount: fmt(tDiscount),
      amount: fmt(tAmount),
    },
  };
}

// -------------------------------------------- F133 Daftar, Rincian & per Barang Retur Pembelian
export async function purchaseReturnsReport(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["r.company_id = $1"];
  if (from) { params.push(from); cond.push(`r.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`r.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; supplier_name: string; status: string;
    invoice_number: string | null; ref_no: string; total: string; tax_amount: string;
    exchange_total: string; settlement_type: string; settlement_amount: string; memo: string; line_count: string;
  }>(
    `SELECT r.id, r.number, r.date, r.supplier_name, r.status, i.number AS invoice_number,
            r.ref_no, r.total, r.tax_amount, r.exchange_total, r.settlement_type, r.settlement_amount, r.memo,
            (SELECT COUNT(*) FROM purchase_return_lines l WHERE l.return_id = r.id AND l.company_id = r.company_id) AS line_count
       FROM purchase_returns r
       LEFT JOIN purchase_invoices i ON i.id = r.invoice_id AND i.company_id = r.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY r.date, r.number`,
    params,
  );
  let tTotal = 0n, tTax = 0n, tLines = 0;
  const rows = r.rows.map((x) => {
    const total = dec(x.total);
    const tax = dec(x.tax_amount);
    tTotal += total; tTax += tax; tLines += Number(x.line_count);
    const d = docDate(x.date);
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      invoiceNumber: x.invoice_number ?? "",
      supplierName: x.supplier_name,
      status: x.status,
      refNo: x.ref_no,
      lineCount: Number(x.line_count),
      total: fmt(total),
      taxAmount: fmt(tax),
      exchangeTotal: fmt(dec(x.exchange_total)),
      settlementType: x.settlement_type,
      settlementAmount: fmt(dec(x.settlement_amount)),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { returns: rows.length, lines: tLines, total: fmt(tTotal), taxAmount: fmt(tTax) },
  };
}

export async function purchaseReturnsDetail(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["r.company_id = $1"];
  if (from) { params.push(from); cond.push(`r.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`r.date <= $${params.length}`); }
  const r = await db.query<{
    return_id: string; return_number: string; date: string | Date; supplier_name: string; status: string;
    invoice_number: string | null; line_id: string; description: string; account_id: string | null;
    account_code: string | null; account_name: string | null; qty: string; unit_price: string; amount: string;
  }>(
    `SELECT r.id AS return_id, r.number AS return_number, r.date, r.supplier_name, r.status,
            i.number AS invoice_number, l.id AS line_id, l.description, l.account_id,
            a.code AS account_code, a.name AS account_name, l.qty, l.unit_price, l.amount
       FROM purchase_returns r
       JOIN purchase_return_lines l ON l.return_id = r.id AND l.company_id = r.company_id
       LEFT JOIN purchase_invoices i ON i.id = r.invoice_id AND i.company_id = r.company_id
       LEFT JOIN accounts a ON a.id = l.account_id AND a.company_id = r.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY r.date, r.number, l.id`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const returnIds = new Set<string>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount;
    returnIds.add(x.return_id);
    const d = docDate(x.date);
    return {
      returnId: x.return_id,
      returnNumber: x.return_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      invoiceNumber: x.invoice_number ?? "",
      supplierName: x.supplier_name,
      status: x.status,
      lineId: x.line_id,
      description: x.description,
      accountId: x.account_id,
      accountCode: x.account_code ?? "",
      accountName: x.account_name ?? "",
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: { returns: returnIds.size, lines: rows.length, qty: fmt(tQty), amount: fmt(tAmount) },
  };
}

export async function purchaseReturnsByItem(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const params: unknown[] = [companyId];
  const cond = ["r.company_id = $1", "r.status = 'POSTED'"];
  if (from) { params.push(from); cond.push(`r.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`r.date <= $${params.length}`); }
  const r = await db.query<{
    description: string; returns: string; lines: string; qty: string; amount: string; account_code: string | null; account_name: string | null;
  }>(
    `SELECT l.description, COUNT(DISTINCT r.id) AS returns, COUNT(*) AS lines,
            COALESCE(SUM(l.qty),0) AS qty, COALESCE(SUM(l.amount),0) AS amount,
            MAX(a.code) AS account_code, MAX(a.name) AS account_name
       FROM purchase_returns r
       JOIN purchase_return_lines l ON l.return_id = r.id AND l.company_id = r.company_id
       LEFT JOIN accounts a ON a.id = l.account_id AND a.company_id = r.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY l.description
      ORDER BY COALESCE(SUM(l.amount),0) DESC, l.description`,
    params,
  );
  let tQty = 0n, tAmount = 0n, tLines = 0;
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount; tLines += Number(x.lines);
    return {
      description: x.description,
      accountCode: x.account_code ?? "",
      accountName: x.account_name ?? "",
      returns: Number(x.returns),
      lines: Number(x.lines),
      qty: fmt(qty),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    rows,
    totals: { items: rows.length, lines: tLines, qty: fmt(tQty), amount: fmt(tAmount) },
  };
}

export async function installmentScheduleReport(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  customer?: string,
) {
  const asOf = asOfRaw ?? new Date().toISOString().slice(0, 10);
  if (!isValidDate(asOf)) throw new LedgerError("Invalid date", 400);
  const cust = customer?.trim() || null;
  const r = await db.query<{
    id: string; number: string; customer_name: string; date: string | Date; due_date: string | Date | null;
    total: string; tax_amount: string; withholding_amount: string; term_name: string;
    paid: string; returned: string; applied: string;
    installment_no: number | null; percent: string | null; inst_days: number | null;
  }>(
    `SELECT si.id, si.number, si.customer_name, si.date, si.due_date, si.total, si.tax_amount, si.withholding_amount,
            pt.name AS term_name,
            COALESCE((SELECT SUM(CASE WHEN sr.currency_code = 'IDR' AND sr.base_amount = 0 AND sr.base_withholding = 0
                                       THEN sr.amount ELSE sr.base_amount + sr.base_withholding END)
                        FROM sales_receipts sr
                       WHERE sr.company_id = si.company_id AND sr.invoice_id = si.id
                         AND sr.status = 'POSTED'), 0) AS paid,
            COALESCE((SELECT SUM(srt.total + srt.tax_amount) FROM sales_returns srt
                       WHERE srt.company_id = si.company_id AND srt.invoice_id = si.id
                         AND srt.status = 'POSTED'), 0) AS returned,
            COALESCE((SELECT SUM(a.amount) FROM down_payment_applications a
                       WHERE a.company_id = si.company_id AND a.invoice_id = si.id
                         AND a.kind = 'SALES' AND a.status = 'POSTED'), 0) AS applied,
            pti.installment_no, pti.percent, pti.days AS inst_days
       FROM sales_invoices si
       JOIN payment_terms pt ON pt.id = si.payment_term_id AND pt.company_id = si.company_id
       LEFT JOIN payment_term_installments pti ON pti.payment_term_id = pt.id
      WHERE si.company_id = $1 AND si.status IN ('POSTED','PAID') AND si.date <= $2
        AND ($3::text IS NULL OR si.customer_name ILIKE $3)
      ORDER BY si.date, si.number, pti.installment_no`,
    [companyId, asOf, cust],
  );

  const invs = new Map<string, typeof r.rows>();
  for (const x of r.rows) {
    const list = invs.get(x.id) ?? [];
    list.push(x);
    invs.set(x.id, list);
  }

  let tAmount = 0n, tPaid = 0n, tOut = 0n, tOverdue = 0n, overdueCount = 0, instCount = 0;
  const rows: {
    number: string; invoiceDate: string; customer: string; term: string;
    installmentNo: number; percent: string; days: number; dueDate: string;
    amount: string; paid: string; outstanding: string; status: string;
  }[] = [];

  for (const list of invs.values()) {
    const inv = list[0];
    const date = inv.date instanceof Date ? inv.date.toISOString().slice(0, 10) : String(inv.date).slice(0, 10);
    const receivable = dec(inv.total) + dec(inv.tax_amount) - dec(inv.withholding_amount);
    if (receivable <= 0n) continue;
    let credit = dec(inv.paid) + dec(inv.returned) + dec(inv.applied);

    const parts = list.filter((x) => x.installment_no !== null);
    const normalized = parts.length
      ? parts.map((x) => ({
          no: Number(x.installment_no),
          pct: dec(x.percent ?? "0"),
          days: Number(x.inst_days ?? 0),
        }))
      : [{
          no: 1,
          pct: dec("100"),
          days: inv.due_date
            ? daysBetween(date, inv.due_date instanceof Date ? inv.due_date.toISOString().slice(0, 10) : String(inv.due_date).slice(0, 10))
            : 0,
        }];

    let allocated = 0n;
    for (let i = 0; i < normalized.length; i += 1) {
      const p = normalized[i];
      const gross = i === normalized.length - 1
        ? receivable - allocated
        : (receivable * p.pct) / (100n * 10000n);
      allocated += gross;
      const pay = credit >= gross ? gross : credit;
      credit -= pay;
      const outstanding = gross - pay;
      const dueDate = addDaysUtc(date, p.days);
      const status = outstanding <= 0n ? "LUNAS" : dueDate < asOf ? "JATUH TEMPO" : "BELUM";
      if (status === "JATUH TEMPO") { overdueCount += 1; tOverdue += outstanding; }
      tAmount += gross; tPaid += pay; tOut += outstanding;
      instCount += 1;
      rows.push({
        number: inv.number,
        invoiceDate: date,
        customer: inv.customer_name,
        term: inv.term_name,
        installmentNo: p.no,
        percent: fmt(p.pct),
        days: p.days,
        dueDate,
        amount: fmt(gross),
        paid: fmt(pay),
        outstanding: fmt(outstanding),
        status,
      });
    }
  }

  return {
    asOf,
    customer: cust,
    rows,
    totals: {
      invoiceCount: invs.size,
      installmentCount: instCount,
      overdueCount,
      amount: fmt(tAmount),
      paid: fmt(tPaid),
      outstanding: fmt(tOut),
      overdueAmount: fmt(tOverdue),
    },
  };
}

export async function pph23PaymentReport(
  db: Queryable,
  companyId: string,
  monthRaw?: string,
  typeRaw?: string,
) {
  const month = monthRaw && monthRaw !== "" ? monthRaw : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
  const type = (typeRaw && typeRaw !== "" ? typeRaw : "PURCHASE").toUpperCase();
  if (type !== "PURCHASE" && type !== "SALES") throw new LedgerError("type must be PURCHASE or SALES", 400);
  const wt = type === "PURCHASE" ? "WITHHELD" : "RECEIVED";
  const r = await db.query<{
    number: string; date: string | Date; counterpart_name: string; npwp: string;
    tax_object: string; base_amount: string; rate: string; amount: string;
  }>(
    `SELECT w.number, w.date, w.counterpart_name, COALESCE(c.npwp, '') AS npwp,
            w.tax_object, w.base_amount, w.rate, w.amount
       FROM pph23_withholdings w
       LEFT JOIN contacts c ON c.id = w.contact_id
      WHERE w.company_id = $1 AND w.type = $2 AND w.status = 'POSTED'
        AND to_char(w.date, 'YYYY-MM') = $3
      ORDER BY w.date, w.number`,
    [companyId, wt, month],
  );
  let tBase = 0n, tAmount = 0n;
  const rows = r.rows.map((x) => {
    const base = dec(x.base_amount);
    const amount = dec(x.amount);
    tBase += base; tAmount += amount;
    return {
      number: x.number,
      date: x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10),
      counterpartName: x.counterpart_name,
      npwp: x.npwp,
      taxObject: x.tax_object,
      baseAmount: fmt(base),
      rate: fmt(dec(x.rate)),
      amount: fmt(amount),
    };
  });
  // PENJUALAN: PPh dipotong & disetor pelanggan. PEMBELIAN: setoran kita sendiri lewat tax_payments (SSP).
  let deposited = tAmount;
  if (type === "PURCHASE") {
    const p = await db.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount),0) AS total FROM tax_payments
        WHERE company_id = $1 AND tax_kind = 'PPH_23' AND period = $2 AND status = 'POSTED'`,
      [companyId, month],
    );
    deposited = dec(p.rows[0]?.total ?? "0");
  }
  const outstanding = type === "PURCHASE" && tAmount > deposited ? tAmount - deposited : 0n;
  return {
    month,
    type,
    label: type === "PURCHASE" ? "Pembayaran PPh Pembelian" : "Pembayaran PPh Penjualan",
    rows,
    totals: {
      count: rows.length,
      baseAmount: fmt(tBase),
      amount: fmt(tAmount),
      deposited: fmt(deposited),
      outstanding: fmt(outstanding),
      status: outstanding > 0n ? "KURANG SETOR" : type === "SALES" ? "DIPOTONG PELANGGAN" : "LUNAS",
    },
  };
}

// -------------------------------------------------- F142 Laporan Permintaan Barang
const PRQ_STATUSES = ["DRAFT", "CONFIRMED", "PROCESSED", "VOID"];

function prqStatus(v: string | undefined): string | undefined {
  if (v === undefined || v === "") return undefined;
  if (!PRQ_STATUSES.includes(v)) throw new LedgerError("Invalid status", 400);
  return v;
}

export async function purchaseRequisitionsReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  statusRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const status = prqStatus(statusRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["pr.company_id = $1"];
  if (from) { params.push(from); cond.push(`pr.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`pr.date <= $${params.length}`); }
  if (status) { params.push(status); cond.push(`pr.status = $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; requestor: string;
    needed_date: string | Date | null; status: string; po_number: string | null;
    total: string; memo: string; line_count: string;
  }>(
    `SELECT pr.id, pr.number, pr.date, pr.requestor, pr.needed_date, pr.status,
            po.number AS po_number, pr.total, pr.memo,
            COALESCE((SELECT COUNT(*) FROM purchase_requisition_lines l WHERE l.requisition_id = pr.id), 0) AS line_count
       FROM purchase_requisitions pr
       LEFT JOIN purchase_orders po ON po.id = pr.po_id AND po.company_id = pr.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY pr.date, pr.number`,
    params,
  );
  let tTotal = 0n;
  const rows = r.rows.map((x) => {
    const total = dec(x.total);
    tTotal += total;
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    const nd = x.needed_date
      ? (x.needed_date instanceof Date ? x.needed_date.toISOString().slice(0, 10) : String(x.needed_date).slice(0, 10))
      : "";
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      requestor: x.requestor,
      neededDate: nd,
      status: x.status,
      poNumber: x.po_number ?? "",
      lineCount: Number(x.line_count),
      total: fmt(total),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    status: status ?? null,
    dateFormat,
    rows,
    totals: { requisitions: rows.length, total: fmt(tTotal) },
  };
}

export async function purchaseRequisitionsDetail(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  statusRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const status = prqStatus(statusRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["pr.company_id = $1"];
  if (from) { params.push(from); cond.push(`pr.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`pr.date <= $${params.length}`); }
  if (status) { params.push(status); cond.push(`pr.status = $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; requestor: string; status: string;
    po_number: string | null; line_id: string; item_id: string | null;
    item_code: string | null; item_name: string | null; description: string;
    qty: string; unit_price: string; amount: string;
  }>(
    `SELECT pr.id, pr.number, pr.date, pr.requestor, pr.status,
            po.number AS po_number, l.id AS line_id, l.item_id,
            i.code AS item_code, i.name AS item_name,
            l.description, l.qty, l.unit_price, l.amount
       FROM purchase_requisitions pr
       JOIN purchase_requisition_lines l ON l.requisition_id = pr.id AND l.company_id = pr.company_id
       LEFT JOIN purchase_orders po ON po.id = pr.po_id AND po.company_id = pr.company_id
       LEFT JOIN items i ON i.id = l.item_id AND i.company_id = pr.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY pr.date, pr.number, l.description, l.id`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const ids = new Set<string>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty;
    tAmount += amount;
    ids.add(x.id);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      requisitionId: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      requestor: x.requestor,
      status: x.status,
      poNumber: x.po_number ?? "",
      lineId: x.line_id,
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    status: status ?? null,
    dateFormat,
    rows,
    totals: { requisitions: ids.size, lines: rows.length, qty: fmt(tQty), amount: fmt(tAmount) },
  };
}

export async function purchaseRequisitionsUnprocessed(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const params: unknown[] = [companyId];
  const cond = ["pr.company_id = $1", "pr.status IN ('DRAFT','CONFIRMED')"];
  if (from) { params.push(from); cond.push(`pr.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`pr.date <= $${params.length}`); }
  const r = await db.query<{
    item_id: string | null; item_code: string | null; item_name: string | null;
    description: string; requisitions: string; qty: string; amount: string;
  }>(
    `SELECT l.item_id, i.code AS item_code, i.name AS item_name, l.description,
            COUNT(DISTINCT pr.id) AS requisitions,
            COALESCE(SUM(l.qty), 0) AS qty,
            COALESCE(SUM(l.amount), 0) AS amount
       FROM purchase_requisitions pr
       JOIN purchase_requisition_lines l ON l.requisition_id = pr.id AND l.company_id = pr.company_id
       LEFT JOIN items i ON i.id = l.item_id AND i.company_id = pr.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY l.item_id, i.code, i.name, l.description
      ORDER BY i.code NULLS LAST, l.description`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty;
    tAmount += amount;
    return {
      itemId: x.item_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      requisitions: Number(x.requisitions),
      qty: fmt(qty),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    rows,
    totals: { items: rows.length, qty: fmt(tQty), amount: fmt(tAmount) },
  };
}
// -------------------------------------------------- F143 Laporan Penawaran & Pesanan Penjualan Belum Proses
function ymdStr(v: string | Date): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

export async function salesUnprocessedDocuments(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  customerRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const customer = customerRaw && customerRaw.trim() ? customerRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  let fromIdx = 0, toIdx = 0, custIdx = 0;
  if (from) { params.push(from); fromIdx = params.length; }
  if (to) { params.push(to); toIdx = params.length; }
  if (customer) { params.push(customer); custIdx = params.length; }
  const condFor = (alias: string) => {
    const c = [`${alias}.company_id = $1`];
    if (fromIdx) c.push(`${alias}.date >= $${fromIdx}`);
    if (toIdx) c.push(`${alias}.date <= $${toIdx}`);
    if (custIdx) c.push(`${alias}.customer_name = $${custIdx}`);
    return c.join(" AND ");
  };
  const r = await db.query<{
    doc_type: string; id: string; number: string; date: string | Date; customer: string;
    status: string; total: string; memo: string; date2: string | Date | null; line_count: string;
  }>(
    `SELECT 'QUOTATION' AS doc_type, q.id, q.number, q.date, q.customer_name AS customer, q.status, q.total, q.memo,
            q.valid_until AS date2,
            COALESCE((SELECT COUNT(*) FROM quotation_lines l WHERE l.quotation_id = q.id), 0) AS line_count
       FROM quotations q
      WHERE ${condFor("q")} AND q.status IN ('DRAFT','ACCEPTED')
     UNION ALL
     SELECT 'SALES_ORDER' AS doc_type, so.id, so.number, so.date, so.customer_name AS customer, so.status, so.total, so.memo,
            NULL::date AS date2,
            COALESCE((SELECT COUNT(*) FROM sales_order_lines l WHERE l.so_id = so.id), 0) AS line_count
       FROM sales_orders so
      WHERE ${condFor("so")} AND so.status IN ('DRAFT','CONFIRMED')
        AND NOT EXISTS (SELECT 1 FROM sales_invoices si
                         WHERE si.so_id = so.id AND si.company_id = so.company_id AND si.status <> 'VOID')
      ORDER BY date, number`,
    params,
  );
  let tQuote = 0n, tOrder = 0n;
  let qCount = 0, oCount = 0;
  const rows = r.rows.map((x) => {
    const total = dec(x.total);
    if (x.doc_type === "QUOTATION") { tQuote += total; qCount++; } else { tOrder += total; oCount++; }
    const d = ymdStr(x.date);
    return {
      docType: x.doc_type,
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer,
      status: x.status,
      lineCount: Number(x.line_count),
      total: fmt(total),
      memo: x.memo,
      validUntil: x.date2 ? ymdStr(x.date2) : "",
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    customer: customer ?? null,
    dateFormat,
    rows,
    totals: {
      documents: rows.length,
      quotations: qCount,
      quotationTotal: fmt(tQuote),
      orders: oCount,
      orderTotal: fmt(tOrder),
      total: fmt(tQuote + tOrder),
    },
  };
}

export async function salesUnprocessedByCustomer(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  let fromIdx = 0, toIdx = 0;
  if (from) { params.push(from); fromIdx = params.length; }
  if (to) { params.push(to); toIdx = params.length; }
  const condFor = (alias: string) => {
    const c = [`${alias}.company_id = $1`];
    if (fromIdx) c.push(`${alias}.date >= $${fromIdx}`);
    if (toIdx) c.push(`${alias}.date <= $${toIdx}`);
    return c.join(" AND ");
  };
  const q = await db.query<{ customer: string; cnt: string; total: string }>(
    `SELECT q.customer_name AS customer, COUNT(*) AS cnt, COALESCE(SUM(q.total), 0) AS total
       FROM quotations q
      WHERE ${condFor("q")} AND q.status IN ('DRAFT','ACCEPTED')
      GROUP BY q.customer_name`,
    params,
  );
  const o = await db.query<{ customer: string; cnt: string; total: string }>(
    `SELECT so.customer_name AS customer, COUNT(*) AS cnt, COALESCE(SUM(so.total), 0) AS total
       FROM sales_orders so
      WHERE ${condFor("so")} AND so.status IN ('DRAFT','CONFIRMED')
        AND NOT EXISTS (SELECT 1 FROM sales_invoices si
                         WHERE si.so_id = so.id AND si.company_id = so.company_id AND si.status <> 'VOID')
      GROUP BY so.customer_name`,
    params,
  );
  const map = new Map<string, { quotationCount: number; quotationTotal: bigint; orderCount: number; orderTotal: bigint }>();
  const slot = (name: string) => {
    let m = map.get(name);
    if (!m) { m = { quotationCount: 0, quotationTotal: 0n, orderCount: 0, orderTotal: 0n }; map.set(name, m); }
    return m;
  };
  for (const x of q.rows) {
    const m = slot(x.customer);
    m.quotationCount = Number(x.cnt);
    m.quotationTotal = dec(x.total);
  }
  for (const x of o.rows) {
    const m = slot(x.customer);
    m.orderCount = Number(x.cnt);
    m.orderTotal = dec(x.total);
  }
  let tQ = 0n, tO = 0n;
  const rows = [...map.entries()]
    .map(([customer, m]) => {
      tQ += m.quotationTotal;
      tO += m.orderTotal;
      return {
        customer,
        quotationCount: m.quotationCount,
        quotationTotal: fmt(m.quotationTotal),
        orderCount: m.orderCount,
        orderTotal: fmt(m.orderTotal),
        total: fmt(m.quotationTotal + m.orderTotal),
      };
    })
    .sort((a, b) => a.customer.localeCompare(b.customer));
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    totals: {
      customers: rows.length,
      quotationTotal: fmt(tQ),
      orderTotal: fmt(tO),
      total: fmt(tQ + tO),
    },
  };
}

export async function salesUnprocessedByItem(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const params: unknown[] = [companyId];
  let fromIdx = 0, toIdx = 0;
  if (from) { params.push(from); fromIdx = params.length; }
  if (to) { params.push(to); toIdx = params.length; }
  const condFor = (alias: string) => {
    const c = [`${alias}.company_id = $1`];
    if (fromIdx) c.push(`${alias}.date >= $${fromIdx}`);
    if (toIdx) c.push(`${alias}.date <= $${toIdx}`);
    return c.join(" AND ");
  };
  const r = await db.query<{
    doc_type: string; item_id: string | null; item_code: string | null; item_name: string | null;
    description: string; qty: string; amount: string;
  }>(
    `SELECT 'QUOTATION' AS doc_type, l.item_id, i.code AS item_code, i.name AS item_name,
            l.description, l.qty, l.amount
       FROM quotations q
       JOIN quotation_lines l ON l.quotation_id = q.id AND l.company_id = q.company_id
       LEFT JOIN items i ON i.id = l.item_id AND i.company_id = q.company_id
      WHERE ${condFor("q")} AND q.status IN ('DRAFT','ACCEPTED')
     UNION ALL
     SELECT 'SALES_ORDER' AS doc_type, l.item_id, i.code AS item_code, i.name AS item_name,
            l.description, l.qty, l.amount
       FROM sales_orders so
       JOIN sales_order_lines l ON l.so_id = so.id AND l.company_id = so.company_id
       LEFT JOIN items i ON i.id = l.item_id AND i.company_id = so.company_id
      WHERE ${condFor("so")} AND so.status IN ('DRAFT','CONFIRMED')
        AND NOT EXISTS (SELECT 1 FROM sales_invoices si
                         WHERE si.so_id = so.id AND si.company_id = so.company_id AND si.status <> 'VOID')
      ORDER BY item_code NULLS LAST, description`,
    params,
  );
  type Bucket = {
    itemId: string | null; itemCode: string; itemName: string; description: string;
    qQty: bigint; qAmt: bigint; oQty: bigint; oAmt: bigint;
  };
  const map = new Map<string, Bucket>();
  for (const x of r.rows) {
    const key = `${x.item_id ?? ""}|${x.item_code ?? ""}|${x.description}`;
    let b = map.get(key);
    if (!b) {
      b = {
        itemId: x.item_id,
        itemCode: x.item_code ?? "",
        itemName: x.item_name ?? x.description,
        description: x.description,
        qQty: 0n, qAmt: 0n, oQty: 0n, oAmt: 0n,
      };
      map.set(key, b);
    }
    if (x.doc_type === "QUOTATION") { b.qQty += dec(x.qty); b.qAmt += dec(x.amount); }
    else { b.oQty += dec(x.qty); b.oAmt += dec(x.amount); }
  }
  let tQty = 0n, tAmt = 0n;
  const rows = [...map.values()]
    .sort((a, b) => (a.itemCode || "\uffff").localeCompare(b.itemCode || "\uffff") || a.description.localeCompare(b.description))
    .map((b) => {
      const totalQty = b.qQty + b.oQty;
      const totalAmt = b.qAmt + b.oAmt;
      tQty += totalQty;
      tAmt += totalAmt;
      return {
        itemId: b.itemId,
        itemCode: b.itemCode,
        itemName: b.itemName,
        description: b.description,
        quotationQty: fmt(b.qQty),
        quotationAmount: fmt(b.qAmt),
        orderQty: fmt(b.oQty),
        orderAmount: fmt(b.oAmt),
        totalQty: fmt(totalQty),
        totalAmount: fmt(totalAmt),
      };
    });
  return {
    from: from ?? null,
    to: to ?? null,
    rows,
    totals: { items: rows.length, qty: fmt(tQty), amount: fmt(tAmt) },
  };
}

export async function salesProcessHistory(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  customerRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const customer = customerRaw && customerRaw.trim() ? customerRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  let fromIdx = 0, toIdx = 0, custIdx = 0;
  if (from) { params.push(from); fromIdx = params.length; }
  if (to) { params.push(to); toIdx = params.length; }
  if (customer) { params.push(customer); custIdx = params.length; }
  const condFor = (alias: string) => {
    const c = [`${alias}.company_id = $1`];
    if (fromIdx) c.push(`${alias}.date >= $${fromIdx}`);
    if (toIdx) c.push(`${alias}.date <= $${toIdx}`);
    if (custIdx) c.push(`${alias}.customer_name = $${custIdx}`);
    return c.join(" AND ");
  };
  const so = await db.query<{
    id: string; number: string; date: string | Date; customer_name: string; status: string; total: string;
    quotation_number: string | null; quotation_date: string | Date | null; quotation_status: string | null;
    delivery_count: string; last_delivery: string | Date | null;
    invoice_count: string; invoice_number: string | null; invoice_date: string | Date | null;
  }>(
    `SELECT so.id, so.number, so.date, so.customer_name, so.status, so.total,
            q.number AS quotation_number, q.date AS quotation_date, q.status AS quotation_status,
            (SELECT COUNT(*) FROM deliveries d
              WHERE d.so_id = so.id AND d.company_id = so.company_id AND d.status = 'POSTED') AS delivery_count,
            (SELECT MAX(d.date) FROM deliveries d
              WHERE d.so_id = so.id AND d.company_id = so.company_id AND d.status = 'POSTED') AS last_delivery,
            (SELECT COUNT(*) FROM sales_invoices si
              WHERE si.so_id = so.id AND si.company_id = so.company_id AND si.status <> 'VOID') AS invoice_count,
            (SELECT si.number FROM sales_invoices si
              WHERE si.so_id = so.id AND si.company_id = so.company_id AND si.status <> 'VOID'
              ORDER BY si.date, si.number LIMIT 1) AS invoice_number,
            (SELECT MAX(si.date) FROM sales_invoices si
              WHERE si.so_id = so.id AND si.company_id = so.company_id AND si.status <> 'VOID') AS invoice_date
       FROM sales_orders so
       LEFT JOIN LATERAL (
         SELECT q2.number, q2.date, q2.status FROM quotations q2
          WHERE q2.so_id = so.id AND q2.company_id = so.company_id
          ORDER BY q2.date DESC, q2.number DESC LIMIT 1
       ) q ON TRUE
      WHERE ${condFor("so")}
      ORDER BY so.date, so.number`,
    params,
  );
  const quotes = await db.query<{
    id: string; number: string; date: string | Date; customer_name: string; status: string; total: string;
    valid_until: string | Date | null;
  }>(
    `SELECT q.id, q.number, q.date, q.customer_name, q.status, q.total, q.valid_until
       FROM quotations q
      WHERE ${condFor("q")} AND q.status IN ('DRAFT','ACCEPTED') AND q.so_id IS NULL
      ORDER BY q.date, q.number`,
    params,
  );
  const rows = [
    ...so.rows.map((x) => {
      const dCount = Number(x.delivery_count);
      const iCount = Number(x.invoice_count);
      const stage = iCount > 0 ? "DIFAKTURKAN" : dCount > 0 ? "DIKIRIM" : "PESANAN";
      const d = ymdStr(x.date);
      return {
        docType: "SALES_ORDER",
        id: x.id,
        number: x.number,
        date: d,
        dateDisplay: formatReportDate(d, dateFormat),
        customer: x.customer_name,
        status: x.status,
        stage,
        total: fmt(dec(x.total)),
        quotationNumber: x.quotation_number ?? "",
        quotationDate: x.quotation_date ? ymdStr(x.quotation_date) : "",
        quotationStatus: x.quotation_status ?? "",
        deliveryCount: dCount,
        lastDeliveryDate: x.last_delivery ? ymdStr(x.last_delivery) : "",
        invoiceCount: iCount,
        invoiceNumber: x.invoice_number ?? "",
        invoiceDate: x.invoice_date ? ymdStr(x.invoice_date) : "",
      };
    }),
    ...quotes.rows.map((x) => {
      const d = ymdStr(x.date);
      return {
        docType: "QUOTATION",
        id: x.id,
        number: x.number,
        date: d,
        dateDisplay: formatReportDate(d, dateFormat),
        customer: x.customer_name,
        status: x.status,
        stage: "PENAWARAN",
        total: fmt(dec(x.total)),
        quotationNumber: x.number,
        quotationDate: d,
        quotationStatus: x.status,
        deliveryCount: 0,
        lastDeliveryDate: "",
        invoiceCount: 0,
        invoiceNumber: "",
        invoiceDate: "",
      };
    }),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  return {
    from: from ?? null,
    to: to ?? null,
    customer: customer ?? null,
    dateFormat,
    rows,
    totals: {
      documents: rows.length,
      quotations: quotes.rows.length,
      orders: so.rows.length,
      invoiced: rows.filter((x) => x.invoiceCount > 0).length,
      delivered: rows.filter((x) => x.deliveryCount > 0 && x.invoiceCount === 0).length,
    },
  };
}

// F144: Laporan Barang Grup — komponen penyusun barang paket/bundling.
export async function itemBundlesReport(db: Queryable, companyId: string, itemId?: string) {
  if (itemId) {
    const chk = await db.query(`SELECT 1 FROM items WHERE id = $1 AND company_id = $2`, [itemId, companyId]);
    if (!chk.rows.length) throw new LedgerError("Item not found", 404);
  }
  const params: unknown[] = [companyId];
  let where = `b.company_id = $1`;
  if (itemId) {
    params.push(itemId);
    where += ` AND b.item_id = $2`;
  }
  const r = await db.query<{
    bundle_item_id: string;
    bundle_code: string;
    bundle_name: string;
    bundle_unit: string;
    bundle_price: string;
    component_item_id: string;
    component_code: string;
    component_name: string;
    component_unit: string;
    component_price: string;
    component_last_cost: string;
    qty: string;
    description: string;
  }>(
    `SELECT b.item_id AS bundle_item_id, bi.code AS bundle_code, bi.name AS bundle_name,
            bi.unit AS bundle_unit, bi.selling_price AS bundle_price,
            b.component_item_id, ci.code AS component_code, ci.name AS component_name,
            ci.unit AS component_unit, ci.selling_price AS component_price,
            COALESCE(ci.last_purchase_price, 0) AS component_last_cost,
            b.qty, b.description
       FROM item_bundles b
       JOIN items bi ON bi.id = b.item_id AND bi.company_id = b.company_id
       JOIN items ci ON ci.id = b.component_item_id AND ci.company_id = b.company_id
      WHERE ${where}
      ORDER BY bi.code, ci.code`,
    params,
  );

  const perBundle = new Map<
    string,
    { bundleCode: string; bundleName: string; bundlePrice: bigint; componentValue: bigint; componentCost: bigint; components: number }
  >();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const componentPrice = dec(x.component_price);
    const componentAmount = mulAmount(qty, componentPrice);
    const lastCost = dec(x.component_last_cost);
    const costAmount = mulAmount(qty, lastCost);
    const cur = perBundle.get(x.bundle_item_id) ?? {
      bundleCode: x.bundle_code,
      bundleName: x.bundle_name,
      bundlePrice: dec(x.bundle_price),
      componentValue: 0n,
      componentCost: 0n,
      components: 0,
    };
    cur.componentValue += componentAmount;
    cur.componentCost += costAmount;
    cur.components += 1;
    perBundle.set(x.bundle_item_id, cur);
    return {
      bundleItemId: x.bundle_item_id,
      bundleCode: x.bundle_code,
      bundleName: x.bundle_name,
      bundleUnit: x.bundle_unit,
      bundlePrice: fmt(dec(x.bundle_price)),
      componentItemId: x.component_item_id,
      componentCode: x.component_code,
      componentName: x.component_name,
      componentUnit: x.component_unit,
      qty: fmt(qty),
      componentPrice: fmt(componentPrice),
      componentAmount: fmt(componentAmount),
      componentLastCost: fmt(lastCost),
      componentCostAmount: fmt(costAmount),
      description: x.description,
    };
  });

  const bundles = [...perBundle.values()].map((b) => ({
    bundleCode: b.bundleCode,
    bundleName: b.bundleName,
    bundlePrice: fmt(b.bundlePrice),
    componentValue: fmt(b.componentValue),
    componentLastCost: fmt(b.componentCost),
    marginPrice: fmt(b.bundlePrice - b.componentValue),
    componentCount: b.components,
  }));
  const totals = {
    bundles: perBundle.size,
    components: rows.length,
    bundleValue: fmt([...perBundle.values()].reduce((s, b) => s + b.bundlePrice, 0n)),
    componentValue: fmt([...perBundle.values()].reduce((s, b) => s + b.componentValue, 0n)),
    componentLastCost: fmt([...perBundle.values()].reduce((s, b) => s + b.componentCost, 0n)),
  };
  return { itemId: itemId ?? null, rows, bundles, totals };
}

export async function salesDetailByCustomer(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  customerRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const customer = customerRaw && customerRaw.trim() ? customerRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["si.company_id = $1", "si.status IN ('POSTED','PAID')"];
  if (from) { params.push(from); cond.push(`si.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`si.date <= $${params.length}`); }
  if (customer) { params.push(customer); cond.push(`si.customer_name = $${params.length}`); }
  const r = await db.query<{
    invoice_id: string; invoice_number: string; date: string | Date; customer_name: string;
    item_code: string | null; item_name: string | null; description: string;
    qty: string; unit_price: string; discount: string; amount: string;
  }>(
    `SELECT si.id AS invoice_id, si.number AS invoice_number, si.date, si.customer_name,
            i.code AS item_code, i.name AS item_name, sil.description,
            sil.qty, sil.unit_price, sil.discount, sil.amount
       FROM sales_invoices si
       JOIN sales_invoice_lines sil ON sil.invoice_id = si.id AND sil.company_id = si.company_id
       LEFT JOIN items i ON i.id = sil.item_id AND i.company_id = si.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY si.customer_name, si.date, si.number, sil.id`,
    params,
  );
  let tQty = 0n, tDiscount = 0n, tAmount = 0n;
  const invoiceIds = new Set<string>();
  type Agg = { invoices: Set<string>; lines: number; qty: bigint; discount: bigint; amount: bigint };
  const perCustomer = new Map<string, Agg>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty), discount = dec(x.discount), amount = dec(x.amount);
    tQty += qty; tDiscount += discount; tAmount += amount;
    invoiceIds.add(x.invoice_id);
    const cur = perCustomer.get(x.customer_name) ?? { invoices: new Set<string>(), lines: 0, qty: 0n, discount: 0n, amount: 0n };
    cur.invoices.add(x.invoice_id); cur.lines += 1; cur.qty += qty; cur.discount += discount; cur.amount += amount;
    perCustomer.set(x.customer_name, cur);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      invoiceId: x.invoice_id,
      invoiceNumber: x.invoice_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      discount: fmt(discount),
      amount: fmt(amount),
    };
  });
  const byCustomer = [...perCustomer.entries()].map(([name, v]) => ({
    customer: name,
    invoices: v.invoices.size,
    lines: v.lines,
    qty: fmt(v.qty),
    discount: fmt(v.discount),
    amount: fmt(v.amount),
    percent: pct2(v.amount, tAmount),
  })).sort((a, b) => {
    const av = dec(a.amount), bv = dec(b.amount);
    return bv > av ? 1 : bv < av ? -1 : a.customer.localeCompare(b.customer);
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    byCustomer,
    totals: {
      customers: byCustomer.length,
      invoices: invoiceIds.size,
      lines: rows.length,
      qty: fmt(tQty),
      discount: fmt(tDiscount),
      amount: fmt(tAmount),
    },
  };
}

export async function salesDetailByItem(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemIdRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const itemId = itemIdRaw && itemIdRaw.trim() ? itemIdRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["si.company_id = $1", "si.status IN ('POSTED','PAID')"];
  if (from) { params.push(from); cond.push(`si.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`si.date <= $${params.length}`); }
  if (itemId) { params.push(itemId); cond.push(`sil.item_id = $${params.length}`); }
  const r = await db.query<{
    invoice_id: string; invoice_number: string; date: string | Date; customer_name: string;
    item_code: string | null; item_name: string | null; description: string;
    qty: string; unit_price: string; discount: string; amount: string;
  }>(
    `SELECT si.id AS invoice_id, si.number AS invoice_number, si.date, si.customer_name,
            i.code AS item_code, i.name AS item_name, sil.description,
            sil.qty, sil.unit_price, sil.discount, sil.amount
       FROM sales_invoices si
       JOIN sales_invoice_lines sil ON sil.invoice_id = si.id AND sil.company_id = si.company_id
       LEFT JOIN items i ON i.id = sil.item_id AND i.company_id = si.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY COALESCE(i.code, ''), COALESCE(i.name, sil.description), si.date, si.number, sil.id`,
    params,
  );
  let tQty = 0n, tDiscount = 0n, tAmount = 0n;
  const invoiceIds = new Set<string>();
  type Agg = { invoices: Set<string>; lines: number; qty: bigint; discount: bigint; amount: bigint };
  const perItem = new Map<string, Agg>();
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty), discount = dec(x.discount), amount = dec(x.amount);
    tQty += qty; tDiscount += discount; tAmount += amount;
    invoiceIds.add(x.invoice_id);
    const code = x.item_code ?? "";
    const name = x.item_name ?? x.description;
    const key = `${code}\u0000${name}`;
    const cur = perItem.get(key) ?? { invoices: new Set<string>(), lines: 0, qty: 0n, discount: 0n, amount: 0n };
    cur.invoices.add(x.invoice_id); cur.lines += 1; cur.qty += qty; cur.discount += discount; cur.amount += amount;
    perItem.set(key, cur);
    const d = x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10);
    return {
      invoiceId: x.invoice_id,
      invoiceNumber: x.invoice_number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      itemCode: code,
      itemName: name,
      description: x.description,
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      discount: fmt(discount),
      amount: fmt(amount),
    };
  });
  const byItem = [...perItem.entries()].map(([key, v]) => {
    const [code, name] = key.split("\u0000");
    return {
      itemCode: code,
      itemName: name,
      invoices: v.invoices.size,
      lines: v.lines,
      qty: fmt(v.qty),
      discount: fmt(v.discount),
      amount: fmt(v.amount),
      percent: pct2(v.amount, tAmount),
    };
  }).sort((a, b) => {
    const av = dec(a.amount), bv = dec(b.amount);
    return bv > av ? 1 : bv < av ? -1 : a.itemCode.localeCompare(b.itemCode);
  });
  return {
    from: from ?? null,
    to: to ?? null,
    dateFormat,
    rows,
    byItem,
    totals: {
      items: byItem.length,
      invoices: invoiceIds.size,
      lines: rows.length,
      qty: fmt(tQty),
      discount: fmt(tDiscount),
      amount: fmt(tAmount),
    },
  };
}

export async function salesShare(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  groupByRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const groupBy = (groupByRaw ?? "customer").trim().toLowerCase();
  if (groupBy !== "customer" && groupBy !== "item") {
    throw new LedgerError("groupBy must be customer or item", 400);
  }
  const params: unknown[] = [companyId];
  const cond = ["si.company_id = $1", "si.status IN ('POSTED','PAID')"];
  if (from) { params.push(from); cond.push(`si.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`si.date <= $${params.length}`); }
  const r = await db.query<{
    name: string; code: string | null; invoice_id: string; qty: string; amount: string;
  }>(
    `SELECT ${groupBy === "item"
      ? "COALESCE(i.name, sil.description)"
      : "si.customer_name"} AS name,
            ${groupBy === "item" ? "COALESCE(i.code, '')" : "''"} AS code,
            si.id AS invoice_id, sil.qty, sil.amount
       FROM sales_invoices si
       JOIN sales_invoice_lines sil ON sil.invoice_id = si.id AND sil.company_id = si.company_id
       LEFT JOIN items i ON i.id = sil.item_id AND i.company_id = si.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY name`,
    params,
  );
  type Agg = { code: string; invoices: Set<string>; qty: bigint; amount: bigint };
  const per = new Map<string, Agg>();
  let tQty = 0n, tAmount = 0n;
  const allInvoices = new Set<string>();
  for (const x of r.rows) {
    const qty = dec(x.qty), amount = dec(x.amount);
    tQty += qty; tAmount += amount;
    allInvoices.add(x.invoice_id);
    const key = `${x.code}\u0000${x.name}`;
    const cur = per.get(key) ?? { code: x.code ?? "", invoices: new Set<string>(), qty: 0n, amount: 0n };
    cur.invoices.add(x.invoice_id); cur.qty += qty; cur.amount += amount;
    per.set(key, cur);
  }
  const sorted = [...per.entries()].map(([key, v]) => ({
    name: key.split("\u0000")[1], code: v.code, invoices: v.invoices.size,
    qty: fmt(v.qty), amount: fmt(v.amount), percent: pct2(v.amount, tAmount),
  })).sort((a, b) => {
    const av = dec(a.amount), bv = dec(b.amount);
    return bv > av ? 1 : bv < av ? -1 : a.name.localeCompare(b.name);
  });
  let run = 0n;
  const rows = sorted.map((x, idx) => {
    run += dec(x.amount);
    return {
      rank: idx + 1,
      name: x.name,
      itemCode: groupBy === "item" ? x.code : "",
      invoices: x.invoices,
      qty: x.qty,
      amount: x.amount,
      percent: x.percent,
      cumulative: pct2(run, tAmount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    groupBy,
    rows,
    totals: {
      groups: rows.length,
      invoices: allInvoices.size,
      qty: fmt(tQty),
      amount: fmt(tAmount),
    },
  };
}

export async function salesMonthlyChart(
  db: Queryable,
  companyId: string,
  yearRaw?: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  let year = yearRaw && yearRaw.trim() ? yearRaw.trim() : undefined;
  if (year && !/^\d{4}$/.test(year)) throw new LedgerError("Invalid year", 400);
  if (!year) {
    const cur = await db.query<{ y: string }>("SELECT EXTRACT(YEAR FROM CURRENT_DATE)::text AS y");
    year = cur.rows[0]?.y ?? String(new Date().getUTCFullYear());
  }
  const params: unknown[] = [companyId];
  const cond = ["si.company_id = $1", "si.status IN ('POSTED','PAID')"];
  if (from) { params.push(from); cond.push(`si.date >= $${params.length}`); }
  else { params.push(`${year}-01-01`); cond.push(`si.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`si.date <= $${params.length}`); }
  else { params.push(`${year}-12-31`); cond.push(`si.date <= $${params.length}`); }
  const r = await db.query<{ month: string; invoice_id: string; qty: string; amount: string }>(
    `SELECT to_char(si.date, 'YYYY-MM') AS month, si.id AS invoice_id, sil.qty, sil.amount
       FROM sales_invoices si
       JOIN sales_invoice_lines sil ON sil.invoice_id = si.id AND sil.company_id = si.company_id
      WHERE ${cond.join(" AND ")}`,
    params,
  );
  type Agg = { invoices: Set<string>; qty: bigint; amount: bigint };
  const per = new Map<string, Agg>();
  let tQty = 0n, tAmount = 0n;
  const allInvoices = new Set<string>();
  for (const x of r.rows) {
    const qty = dec(x.qty), amount = dec(x.amount);
    tQty += qty; tAmount += amount; allInvoices.add(x.invoice_id);
    const cur = per.get(x.month) ?? { invoices: new Set<string>(), qty: 0n, amount: 0n };
    cur.invoices.add(x.invoice_id); cur.qty += qty; cur.amount += amount;
    per.set(x.month, cur);
  }
  const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const y = Number(year);
  const months = MONTHS.map((label, i) => {
    const key = `${year}-${String(i + 1).padStart(2, "0")}`;
    const v = per.get(key) ?? { invoices: new Set<string>(), qty: 0n, amount: 0n };
    return {
      month: key, label: `${label} ${year}`,
      invoices: v.invoices.size, qty: fmt(v.qty), amount: fmt(v.amount),
      percent: pct2(v.amount, tAmount),
    };
  });
  return {
    year: String(y),
    from: from ?? `${year}-01-01`,
    to: to ?? `${year}-12-31`,
    months,
    totals: { invoices: allInvoices.size, qty: fmt(tQty), amount: fmt(tAmount) },
  };
}

// F154: Laporan Laba/Rugi Selisih Kurs Terealisasi & Tidak Terealisasi.
// Terealisasi: selisih kurs penerimaan faktur penjualan valas terhadap kurs faktur (FIFO per faktur).
// Tidak terealisasi: selisih kurs saldo akun valas (fx_accounts) terhadap kurs pada tanggal asOf.
export async function fxGainLossReport(
  db: Queryable,
  companyId: string,
  fromInput?: string,
  toInput?: string,
  asOfInput?: string,
  currencyInput?: string,
) {
  const from = fromInput && fromInput !== "" ? fromInput : undefined;
  const to = toInput && toInput !== "" ? toInput : undefined;
  const asOf = asOfInput && asOfInput !== "" ? asOfInput : new Date().toISOString().slice(0, 10);
  if (from && !isValidDate(from)) throw new LedgerError("Invalid date", 400);
  if (to && !isValidDate(to)) throw new LedgerError("Invalid date", 400);
  if (!isValidDate(asOf)) throw new LedgerError("Invalid date", 400);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const currency = currencyInput && currencyInput.trim() !== "" ? currencyInput.trim().toUpperCase() : undefined;

  // --- Realized: alokasikan penerimaan valas ke sisa piutang faktur valas (FIFO), urut kronologis.
  const rParams: unknown[] = [companyId];
  let rSql = `SELECT sr.id, sr.number, sr.date::text AS date, sr.currency_code, sr.exchange_rate AS receipt_rate,
                     sr.amount, sr.withholding_amount, sr.invoice_id,
                     si.number AS invoice_number, si.exchange_rate AS invoice_rate,
                     si.foreign_total, si.foreign_tax_amount, si.foreign_withholding_amount
                FROM sales_receipts sr
                JOIN sales_invoices si ON si.id = sr.invoice_id
               WHERE sr.company_id = $1 AND sr.status = 'POSTED' AND si.status <> 'VOID'
                 AND sr.currency_code <> 'IDR' AND si.currency_code = sr.currency_code`;
  if (currency) { rParams.push(currency); rSql += ` AND sr.currency_code = $${rParams.length}`; }
  rSql += ` ORDER BY sr.date, sr.created_at, sr.number`;
  const recQ = await db.query<{
    id: string; number: string; date: string; currency_code: string; receipt_rate: string;
    amount: string; withholding_amount: string; invoice_id: string; invoice_number: string;
    invoice_rate: string; foreign_total: string; foreign_tax_amount: string; foreign_withholding_amount: string;
  }>(rSql, rParams);

  type FxRow = {
    kind: string; date: string; document: string; reference: string; currency: string;
    foreignAmount: string; initialRate: string; finalRate: string;
    baseAmount: string; revaluedAmount: string; gainLoss: string;
  };
  const realizedRows: FxRow[] = [];
  const remaining = new Map<string, bigint>();
  const invRate = new Map<string, bigint>();
  for (const r of recQ.rows) {
    if (!remaining.has(r.invoice_id)) {
      remaining.set(
        r.invoice_id,
        dec(r.foreign_total) + dec(r.foreign_tax_amount) - dec(r.foreign_withholding_amount),
      );
      invRate.set(r.invoice_id, dec(r.invoice_rate));
    }
    const rem = remaining.get(r.invoice_id) ?? 0n;
    const settled = dec(r.amount) + dec(r.withholding_amount);
    const applied = rem <= 0n ? 0n : settled > rem ? rem : settled;
    remaining.set(r.invoice_id, rem - applied);
    if (applied <= 0n) continue;
    const date = String(r.date).slice(0, 10);
    if ((from && date < from) || (to && date > to)) continue;
    const ir = invRate.get(r.invoice_id) ?? 0n;
    const rr = dec(r.receipt_rate);
    const baseAtInvoice = mulAmount(applied, ir);
    const baseAtReceipt = mulAmount(applied, rr);
    realizedRows.push({
      kind: "TEREALISASI", date, document: r.number, reference: r.invoice_number,
      currency: r.currency_code, foreignAmount: fmt(applied),
      initialRate: fmt(ir), finalRate: fmt(rr),
      baseAmount: fmt(baseAtInvoice), revaluedAmount: fmt(baseAtReceipt),
      gainLoss: fmt(baseAtReceipt - baseAtInvoice),
    });
  }

  // --- Unrealized: revaluasi saldo akun valas pada kurs asOf.
  const uParams: unknown[] = [companyId];
  let uSql = `SELECT fa.id, fa.currency_code, ba.name AS bank_name
                FROM fx_accounts fa JOIN bank_accounts ba ON ba.id = fa.bank_account_id
               WHERE fa.company_id = $1`;
  if (currency) { uParams.push(currency); uSql += ` AND fa.currency_code = $${uParams.length}`; }
  uSql += ` ORDER BY fa.currency_code, ba.name`;
  const acctQ = await db.query<{ id: string; currency_code: string; bank_name: string }>(uSql, uParams);
  const unrealizedRows: FxRow[] = [];
  for (const a of acctQ.rows) {
    const agg = await db.query<{ qty: string; book: string }>(
      `SELECT
         COALESCE((SELECT SUM(CASE WHEN type = 'IN' THEN qty ELSE -qty END)
                     FROM fx_transactions
                    WHERE company_id = $1 AND fx_account_id = $2 AND status = 'POSTED'),0) AS qty,
         COALESCE((SELECT SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END)
                     FROM fx_transactions
                    WHERE company_id = $1 AND fx_account_id = $2 AND status = 'POSTED'),0)
         + COALESCE((SELECT SUM(l.diff)
                       FROM fx_revaluation_lines l
                       JOIN fx_revaluations rv ON rv.id = l.revaluation_id
                      WHERE l.company_id = $1 AND l.fx_account_id = $2 AND rv.status = 'POSTED'
                        AND rv.date <= $3),0) AS book`,
      [companyId, a.id, asOf],
    );
    const qty = dec(agg.rows[0]?.qty ?? "0");
    const book = dec(agg.rows[0]?.book ?? "0");
    if (qty === 0n && book === 0n) continue;
    const rate = await latestRate(db, companyId, a.currency_code, asOf);
    const revalued = mulAmount(qty, rate);
    const diff = revalued - book;
    unrealizedRows.push({
      kind: "TIDAK TEREALISASI", date: asOf, document: "", reference: a.bank_name,
      currency: a.currency_code, foreignAmount: fmt(qty),
      initialRate: "", finalRate: fmt(rate),
      baseAmount: fmt(book), revaluedAmount: fmt(revalued),
      gainLoss: fmt(diff),
    });
  }

  let rGain = 0n, rLoss = 0n;
  for (const x of realizedRows) {
    const d = dec(x.gainLoss);
    if (d > 0n) rGain += d; else if (d < 0n) rLoss += -d;
  }
  let uGain = 0n, uLoss = 0n;
  for (const x of unrealizedRows) {
    const d = dec(x.gainLoss);
    if (d > 0n) uGain += d; else if (d < 0n) uLoss += -d;
  }

  return {
    from: from ?? null,
    to: to ?? null,
    asOf,
    currency: currency ?? null,
    rows: [...realizedRows, ...unrealizedRows],
    realized: {
      rows: realizedRows,
      totals: { receipts: realizedRows.length, gain: fmt(rGain), loss: fmt(rLoss), net: fmt(rGain - rLoss) },
    },
    unrealized: {
      rows: unrealizedRows,
      totals: { accounts: unrealizedRows.length, gain: fmt(uGain), loss: fmt(uLoss), net: fmt(uGain - uLoss) },
    },
    totals: {
      realizedGain: fmt(rGain), realizedLoss: fmt(rLoss), realizedNet: fmt(rGain - rLoss),
      unrealizedGain: fmt(uGain), unrealizedLoss: fmt(uLoss), unrealizedNet: fmt(uGain - uLoss),
      net: fmt(rGain - rLoss + uGain - uLoss),
    },
  };
}

// F155: Laporan Check In per Karyawan (tenaga penjual) — riwayat kunjungan sales_checkins.
export async function salesCheckinsReport(
  db: Queryable,
  companyId: string,
  fromInput?: string,
  toInput?: string,
  salesInput?: string,
) {
  const from = fromInput && fromInput !== "" ? fromInput : undefined;
  const to = toInput && toInput !== "" ? toInput : undefined;
  if (from && !isValidDate(from)) throw new LedgerError("Invalid date", 400);
  if (to && !isValidDate(to)) throw new LedgerError("Invalid date", 400);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const sales = salesInput && salesInput.trim() !== "" ? salesInput.trim() : undefined;

  const params: unknown[] = [companyId];
  let sql = `SELECT sc.id, sc.sales_id, sc.sales_name, sc.customer_id, sc.customer_name,
                    sc.branch, sc.contact_name, sc.note, sc.checked_at::text AS checked_at,
                    COALESCE(tx.cnt, 0) AS tx_count, COALESCE(tx.total, 0) AS tx_amount
               FROM sales_checkins sc
               LEFT JOIN (SELECT checkin_id, COUNT(*) AS cnt, SUM(amount) AS total
                            FROM checkin_transactions WHERE company_id = $1 GROUP BY checkin_id) tx
                 ON tx.checkin_id = sc.id
              WHERE sc.company_id = $1`;
  if (from) { params.push(from); sql += ` AND sc.checked_at >= $${params.length}::date`; }
  if (to) { params.push(to); sql += ` AND sc.checked_at < ($${params.length}::date + interval '1 day')`; }
  if (sales) {
    params.push(sales);
    const p1 = params.length;
    params.push(`%${sales}%`);
    const p2 = params.length;
    sql += ` AND (sc.sales_name ILIKE $${p2} OR sc.sales_id::text = $${p1})`;
  }
  sql += ` ORDER BY sc.sales_name, sc.checked_at, sc.id`;
  const q = await db.query<{
    id: string; sales_id: string | null; sales_name: string; customer_id: string | null;
    customer_name: string; branch: string; contact_name: string; note: string;
    checked_at: string; tx_count: number | string; tx_amount: string;
  }>(sql, params);

  const rows = q.rows.map((r) => ({
    salesName: r.sales_name,
    checkedAt: r.checked_at,
    customerName: r.customer_name,
    branch: r.branch,
    contactName: r.contact_name,
    transactions: Number(r.tx_count),
    amount: fmt(dec(r.tx_amount)),
    note: r.note,
  }));

  type Agg = {
    salesId: string | null; salesName: string; checkins: number;
    customers: Set<string>; transactions: number; amount: bigint;
    firstCheckin: string; lastCheckin: string;
  };
  const byKey = new Map<string, Agg>();
  for (const r of q.rows) {
    const key = r.sales_id ?? `name:${r.sales_name}`;
    let a = byKey.get(key);
    const at = String(r.checked_at).slice(0, 19).replace(" ", "T");
    if (!a) {
      a = { salesId: r.sales_id, salesName: r.sales_name, checkins: 0, customers: new Set(), transactions: 0, amount: 0n, firstCheckin: at, lastCheckin: at };
      byKey.set(key, a);
    }
    a.checkins += 1;
    a.customers.add(r.customer_id ?? `name:${r.customer_name}`);
    a.transactions += Number(r.tx_count);
    a.amount += dec(r.tx_amount);
    if (at < a.firstCheckin) a.firstCheckin = at;
    if (at > a.lastCheckin) a.lastCheckin = at;
  }
  const bySales = [...byKey.values()]
    .map((a) => ({
      salesId: a.salesId, salesName: a.salesName, checkins: a.checkins,
      customers: a.customers.size, transactions: a.transactions, amount: fmt(a.amount),
      firstCheckin: a.firstCheckin, lastCheckin: a.lastCheckin,
    }))
    .sort((a, b) => b.checkins - a.checkins || a.salesName.localeCompare(b.salesName));

  const allCustomers = new Set<string>();
  for (const r of q.rows) allCustomers.add(r.customer_id ?? `name:${r.customer_name}`);
  const totalCheckins = q.rows.length;
  const totalTx = q.rows.reduce((s, r) => s + Number(r.tx_count), 0);
  const totalAmount = q.rows.reduce((s, r) => s + dec(r.tx_amount), 0n);

  return {
    from: from ?? null,
    to: to ?? null,
    sales: sales ?? null,
    rows,
    bySales,
    totals: {
      employees: bySales.length,
      checkins: totalCheckins,
      customers: allCustomers.size,
      transactions: totalTx,
      amount: fmt(totalAmount),
    },
  };
}

// F160: Laporan Daftar / Rincian Pengiriman Pesanan & Status Pengiriman Pesanan
export async function deliveryOrdersReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  customerRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const customer = customerRaw && customerRaw.trim() !== "" ? customerRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["d.company_id = $1"];
  if (from) { params.push(from); cond.push(`d.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`d.date <= $${params.length}`); }
  if (customer) { params.push(customer); cond.push(`so.customer_name ILIKE '%' || $${params.length} || '%'`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; so_number: string | null; customer_name: string | null;
    delivery_term_name: string | null; status: string; memo: string; total: string;
    line_count: string; qty_total: string;
  }>(
    `SELECT d.id, d.number, d.date, so.number AS so_number, so.customer_name,
            dt.name AS delivery_term_name, d.status, d.memo, d.total,
            (SELECT COUNT(*) FROM delivery_lines dl WHERE dl.delivery_id = d.id AND dl.company_id = d.company_id) AS line_count,
            (SELECT COALESCE(SUM(dl.qty),0) FROM delivery_lines dl WHERE dl.delivery_id = d.id AND dl.company_id = d.company_id) AS qty_total
       FROM deliveries d
       LEFT JOIN sales_orders so ON so.id = d.so_id AND so.company_id = d.company_id
       LEFT JOIN delivery_terms dt ON dt.id = so.delivery_term_id AND dt.company_id = so.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY d.date, d.number`,
    params,
  );
  let tQty = 0n, tTotal = 0n, tLines = 0, tPosted = 0, tVoid = 0;
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty_total);
    const total = dec(x.total);
    tQty += qty; tTotal += total; tLines += Number(x.line_count);
    if (x.status === "VOID") tVoid += 1; else tPosted += 1;
    const d = docDate(x.date);
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      soNumber: x.so_number ?? "",
      customer: x.customer_name ?? "",
      deliveryTerm: x.delivery_term_name ?? "",
      status: x.status,
      lineCount: Number(x.line_count),
      qty: fmt(qty),
      total: fmt(total),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    customer: customer ?? null,
    dateFormat,
    rows,
    totals: {
      deliveries: rows.length,
      posted: tPosted,
      void: tVoid,
      lines: tLines,
      qty: fmt(tQty),
      total: fmt(tTotal),
    },
  };
}

export async function deliveryOrdersDetailReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  customerRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const customer = customerRaw && customerRaw.trim() !== "" ? customerRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["d.company_id = $1"];
  if (from) { params.push(from); cond.push(`d.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`d.date <= $${params.length}`); }
  if (customer) { params.push(customer); cond.push(`so.customer_name ILIKE '%' || $${params.length} || '%'`); }
  const r = await db.query<{
    delivery_id: string; number: string; date: string | Date; so_number: string | null; customer_name: string | null;
    status: string; line_id: string; item_code: string | null; item_name: string | null;
    description: string; qty: string; unit_price: string; amount: string;
  }>(
    `SELECT d.id AS delivery_id, d.number, d.date, so.number AS so_number, so.customer_name, d.status,
            dl.id AS line_id, i.code AS item_code, i.name AS item_name,
            dl.description, dl.qty, dl.unit_price, dl.amount
       FROM deliveries d
       JOIN delivery_lines dl ON dl.delivery_id = d.id AND dl.company_id = d.company_id
       LEFT JOIN sales_orders so ON so.id = d.so_id AND so.company_id = d.company_id
       LEFT JOIN sales_order_lines sol ON sol.id = dl.so_line_id AND sol.company_id = d.company_id
       LEFT JOIN items i ON i.id = sol.item_id AND i.company_id = d.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY d.date, d.number, dl.id`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount;
    const d = docDate(x.date);
    return {
      deliveryId: x.delivery_id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      soNumber: x.so_number ?? "",
      customer: x.customer_name ?? "",
      status: x.status,
      lineId: x.line_id,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? x.description,
      description: x.description,
      qty: fmt(qty),
      unitPrice: fmt(dec(x.unit_price)),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    customer: customer ?? null,
    dateFormat,
    rows,
    totals: {
      lines: rows.length,
      deliveries: new Set(rows.map((x) => x.deliveryId)).size,
      qty: fmt(tQty),
      amount: fmt(tAmount),
    },
  };
}

export async function deliveryStatusReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  customerRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const customer = customerRaw && customerRaw.trim() !== "" ? customerRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["so.company_id = $1", "so.status <> 'VOID'"];
  if (from) { params.push(from); cond.push(`so.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`so.date <= $${params.length}`); }
  if (customer) { params.push(customer); cond.push(`so.customer_name ILIKE '%' || $${params.length} || '%'`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; customer_name: string; status: string;
    ordered_qty: string; delivered_qty: string; delivery_count: string; last_delivery_date: string | Date | null;
    invoice_number: string | null;
  }>(
    `SELECT so.id, so.number, so.date, so.customer_name, so.status,
            COALESCE((SELECT SUM(sol.qty) FROM sales_order_lines sol WHERE sol.so_id = so.id AND sol.company_id = so.company_id),0) AS ordered_qty,
            COALESCE((SELECT SUM(dl.qty) FROM delivery_lines dl
                        JOIN deliveries d ON d.id = dl.delivery_id AND d.company_id = dl.company_id
                       WHERE dl.so_line_id IN (SELECT id FROM sales_order_lines s2 WHERE s2.so_id = so.id AND s2.company_id = so.company_id)
                         AND dl.company_id = so.company_id AND d.status = 'POSTED'),0) AS delivered_qty,
            (SELECT COUNT(*) FROM deliveries d WHERE d.so_id = so.id AND d.company_id = so.company_id AND d.status = 'POSTED') AS delivery_count,
            (SELECT MAX(d.date) FROM deliveries d WHERE d.so_id = so.id AND d.company_id = so.company_id AND d.status = 'POSTED') AS last_delivery_date,
            (SELECT si.number FROM sales_invoices si WHERE si.so_id = so.id AND si.company_id = so.company_id AND si.status <> 'VOID'
              ORDER BY si.date DESC, si.number DESC LIMIT 1) AS invoice_number
       FROM sales_orders so
      WHERE ${cond.join(" AND ")}
      ORDER BY so.date, so.number`,
    params,
  );
  let tOrdered = 0n, tDelivered = 0n, tRemaining = 0n;
  const counts = { BELUM: 0, SEBAGIAN: 0, PENUH: 0 };
  const rows = r.rows.map((x) => {
    const ordered = dec(x.ordered_qty);
    const delivered = dec(x.delivered_qty);
    const remaining = ordered - delivered > 0n ? ordered - delivered : 0n;
    const shipStatus = ordered <= 0n || delivered <= 0n ? "BELUM" : delivered >= ordered ? "PENUH" : "SEBAGIAN";
    counts[shipStatus] += 1;
    tOrdered += ordered; tDelivered += delivered; tRemaining += remaining;
    const d = docDate(x.date);
    const last = x.last_delivery_date ? docDate(x.last_delivery_date) : "";
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name,
      status: x.status,
      orderedQty: fmt(ordered),
      deliveredQty: fmt(delivered),
      remainingQty: fmt(remaining),
      deliveryStatus: shipStatus,
      deliveryCount: Number(x.delivery_count),
      lastDeliveryDate: last,
      lastDeliveryDateDisplay: last ? formatReportDate(last, dateFormat) : "",
      invoiceNumber: x.invoice_number ?? "",
      invoiceStatus: x.invoice_number ? "DIFAKTURKAN" : "BELUM",
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    customer: customer ?? null,
    dateFormat,
    rows,
    totals: {
      orders: rows.length,
      belum: counts.BELUM,
      sebagian: counts.SEBAGIAN,
      penuh: counts.PENUH,
      orderedQty: fmt(tOrdered),
      deliveredQty: fmt(tDelivered),
      remainingQty: fmt(tRemaining),
    },
  };
}

// -------------------------------------------------- F161 Laporan per Tenaga Penjual
export async function salesBySalespersonReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  salespersonRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const salesperson = salespersonRaw && salespersonRaw.trim() !== "" ? salespersonRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const spFilter = (params: unknown[]) => {
    if (!salesperson) return "";
    params.push(salesperson);
    const p1 = params.length;
    params.push(`%${salesperson}%`);
    const p2 = params.length;
    return ` AND (sp.name ILIKE $${p2} OR si.salesperson_id::text = $${p1})`;
  };

  const invParams: unknown[] = [companyId];
  let invCond = "si.company_id = $1 AND si.status <> 'VOID'";
  if (from) { invParams.push(from); invCond += ` AND si.date >= $${invParams.length}`; }
  if (to) { invParams.push(to); invCond += ` AND si.date <= $${invParams.length}`; }
  invCond += spFilter(invParams);

  const inv = await db.query<{
    id: string; number: string; date: string | Date; customer_name: string; status: string;
    salesperson_id: string | null; salesperson_name: string | null; total: string;
    discount_amount: string; tax_amount: string; withholding_amount: string; memo: string; qty: string;
  }>(
    `SELECT si.id, si.number, si.date, si.customer_name, si.status,
            sp.id AS salesperson_id, sp.name AS salesperson_name,
            si.total, si.discount_amount, si.tax_amount, si.withholding_amount, si.memo,
            COALESCE((SELECT SUM(sil.qty) FROM sales_invoice_lines sil WHERE sil.invoice_id = si.id),0) AS qty
       FROM sales_invoices si
       LEFT JOIN salespersons sp ON sp.id = si.salesperson_id AND sp.company_id = si.company_id
      WHERE ${invCond}
      ORDER BY sp.name NULLS LAST, si.date, si.number`,
    invParams,
  );

  const retParams: unknown[] = [companyId];
  let retCond = "sr.company_id = $1 AND sr.status <> 'VOID'";
  if (from) { retParams.push(from); retCond += ` AND sr.date >= $${retParams.length}`; }
  if (to) { retParams.push(to); retCond += ` AND sr.date <= $${retParams.length}`; }
  retCond += spFilter(retParams);
  const ret = await db.query<{
    id: string; number: string; date: string | Date; customer_name: string;
    total: string; tax_amount: string;
    salesperson_id: string | null; salesperson_name: string | null;
  }>(
    `SELECT sr.id, sr.number, sr.date, sr.customer_name, sr.total, sr.tax_amount,
            sp.id AS salesperson_id, sp.name AS salesperson_name
       FROM sales_returns sr
       JOIN sales_invoices si ON si.id = sr.invoice_id AND si.company_id = sr.company_id
       LEFT JOIN salespersons sp ON sp.id = si.salesperson_id AND sp.company_id = si.company_id
      WHERE ${retCond}
      ORDER BY sp.name NULLS LAST, sr.date, sr.number`,
    retParams,
  );

  const item = await db.query<{
    salesperson_id: string | null; salesperson_name: string | null;
    item_code: string | null; item_name: string | null; description: string;
    qty: string; amount: string;
  }>(
    `SELECT sp.id AS salesperson_id, sp.name AS salesperson_name,
            i.code AS item_code, i.name AS item_name, sil.description,
            COALESCE(SUM(sil.qty),0) AS qty, COALESCE(SUM(sil.amount),0) AS amount
       FROM sales_invoice_lines sil
       JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
       LEFT JOIN items i ON i.id = sil.item_id AND i.company_id = sil.company_id
       LEFT JOIN salespersons sp ON sp.id = si.salesperson_id AND sp.company_id = si.company_id
      WHERE ${invCond}
      GROUP BY sp.id, sp.name, i.code, i.name, sil.description
      ORDER BY sp.name NULLS LAST, amount DESC`,
    invParams,
  );

  const day = (d: string | Date) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
  const spKey = (id: string | null, name: string | null) => id ?? `name:${name ?? ""}`;
  const spLabel = (name: string | null) => name ?? "Tanpa Penjual";

  type Agg = {
    salespersonId: string | null; salesperson: string; invoices: number; qty: bigint;
    subtotal: bigint; discount: bigint; tax: bigint; withholding: bigint; total: bigint;
    returns: bigint; returnsTax: bigint;
  };
  const map = new Map<string, Agg>();
  const ensure = (id: string | null, name: string | null): Agg => {
    const key = spKey(id, name);
    let a = map.get(key);
    if (!a) {
      a = { salespersonId: id, salesperson: spLabel(name), invoices: 0, qty: 0n, subtotal: 0n, discount: 0n, tax: 0n, withholding: 0n, total: 0n, returns: 0n, returnsTax: 0n };
      map.set(key, a);
    }
    return a;
  };

  let tQty = 0n, tSub = 0n, tDisc = 0n, tTax = 0n, tWh = 0n, tTotal = 0n;
  const rows = inv.rows.map((x) => {
    const subtotal = dec(x.total), discount = dec(x.discount_amount), tax = dec(x.tax_amount),
      withholding = dec(x.withholding_amount), qty = dec(x.qty);
    const grand = subtotal + tax - withholding;
    tQty += qty; tSub += subtotal; tDisc += discount; tTax += tax; tWh += withholding; tTotal += grand;
    const a = ensure(x.salesperson_id, x.salesperson_name);
    a.invoices += 1; a.qty += qty; a.subtotal += subtotal; a.discount += discount;
    a.tax += tax; a.withholding += withholding; a.total += grand;
    const d = day(x.date);
    return {
      number: x.number, date: d, dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name, status: x.status, salesperson: spLabel(x.salesperson_name),
      qty: fmt(qty), subtotal: fmt(subtotal), discount: fmt(discount), tax: fmt(tax),
      withholding: fmt(withholding), total: fmt(grand), memo: x.memo,
    };
  });

  let tRet = 0n, tRetTax = 0n;
  const returns = ret.rows.map((x) => {
    const total = dec(x.total), tax = dec(x.tax_amount);
    tRet += total; tRetTax += tax;
    const a = ensure(x.salesperson_id, x.salesperson_name);
    a.returns += total; a.returnsTax += tax;
    const d = day(x.date);
    return {
      number: x.number, date: d, dateDisplay: formatReportDate(d, dateFormat),
      customer: x.customer_name, salesperson: spLabel(x.salesperson_name),
      total: fmt(total), tax: fmt(tax),
    };
  });

  const byItem = item.rows.map((x) => ({
    salesperson: spLabel(x.salesperson_name),
    itemCode: x.item_code ?? "", itemName: x.item_name ?? x.description,
    qty: fmt(dec(x.qty)), amount: fmt(dec(x.amount)),
  }));

  const bySalesperson = [...map.values()]
    .map((a) => ({
      salespersonId: a.salespersonId, salesperson: a.salesperson, invoices: a.invoices,
      qty: fmt(a.qty), subtotal: fmt(a.subtotal), discount: fmt(a.discount), tax: fmt(a.tax),
      withholding: fmt(a.withholding), total: fmt(a.total),
      returns: fmt(a.returns), returnsTax: fmt(a.returnsTax), net: fmt(a.total - a.returns),
    }))
    .sort((a, b) => dec(b.total) > dec(a.total) ? 1 : dec(b.total) < dec(a.total) ? -1 : a.salesperson.localeCompare(b.salesperson));

  return {
    from: from ?? null,
    to: to ?? null,
    salesperson: salesperson ?? null,
    dateFormat,
    rows,
    returns,
    byItem,
    bySalesperson,
    totals: {
      salespersons: bySalesperson.length,
      invoices: rows.length,
      returns: returns.length,
      qty: fmt(tQty),
      subtotal: fmt(tSub),
      discount: fmt(tDisc),
      tax: fmt(tTax),
      withholding: fmt(tWh),
      total: fmt(tTotal),
      returnsTotal: fmt(tRet),
      returnsTax: fmt(tRetTax),
      net: fmt(tTotal - tRet),
    },
  };
}

// F162: Laporan Pemeriksaan (rekonsiliasi) — akun persediaan vs nilai barang,
// akun pembelian belum tertagih (GRNI), dan pemindahan barang antar gudang.

const dayStr = (d: string | Date) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

async function accountNormalBalance(
  db: Queryable,
  companyId: string,
  code: string,
  asOf: string,
  side: "DEBIT" | "CREDIT",
): Promise<{ code: string; name: string; exists: boolean; balance: bigint }> {
  const a = await db.query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  const row = a.rows[0];
  if (!row) return { code, name: "", exists: false, balance: 0n };
  const expr = side === "DEBIT" ? "jl.debit - jl.credit" : "jl.credit - jl.debit";
  const r = await db.query<{ balance: string }>(
    `SELECT COALESCE(SUM(${expr}), 0) AS balance
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
      WHERE jl.company_id = $1 AND jl.account_id = $2 AND j.status = 'POSTED' AND j.date <= $3`,
    [companyId, row.id, asOf],
  );
  return { code: row.code, name: row.name, exists: true, balance: dec(r.rows[0]?.balance ?? "0") };
}

export async function inventoryAccountCheck(db: Queryable, companyId: string, asOfRaw?: string) {
  const asOf = optDate(asOfRaw) ?? new Date().toISOString().slice(0, 10);
  const pref = await getModulePreferenceValues(db, companyId, "inventory");
  const code = String(pref.inventoryAccount || "1300");
  const acc = await accountNormalBalance(db, companyId, code, asOf, "DEBIT");

  const items = await db.query<{
    code: string; name: string; unit: string; qty: string; value: string;
  }>(
    `SELECT i.code, i.name, i.unit,
            COALESCE(SUM(CASE WHEN im.type = 'OUT' THEN -im.qty ELSE im.qty END), 0) AS qty,
            COALESCE(SUM(CASE WHEN im.type = 'OUT' THEN -im.amount ELSE im.amount END), 0) AS value
       FROM items i
       LEFT JOIN item_movements im
         ON im.item_id = i.id AND im.company_id = i.company_id AND im.date <= $2
      WHERE i.company_id = $1
      GROUP BY i.id, i.code, i.name, i.unit
      ORDER BY i.code`,
    [companyId, asOf],
  );

  let totalQty = 0n, totalValue = 0n;
  const rows = items.rows
    .map((x) => ({ itemCode: x.code, itemName: x.name, unit: x.unit, qty: dec(x.qty), value: dec(x.value) }))
    .filter((x) => x.qty !== 0n || x.value !== 0n)
    .map((x) => {
      totalQty += x.qty; totalValue += x.value;
      return { itemCode: x.itemCode, itemName: x.itemName, unit: x.unit, qty: fmt(x.qty), value: fmt(x.value) };
    });

  const difference = acc.balance - totalValue;
  return {
    asOf,
    account: { code: acc.code, name: acc.name, exists: acc.exists, balance: fmt(acc.balance) },
    rows,
    totals: {
      items: rows.length,
      qty: fmt(totalQty),
      itemValue: fmt(totalValue),
      accountBalance: fmt(acc.balance),
      difference: fmt(difference),
      balanced: difference === 0n,
    },
  };
}

export async function unbilledPurchaseCheck(db: Queryable, companyId: string, asOfRaw?: string) {
  const asOf = optDate(asOfRaw) ?? new Date().toISOString().slice(0, 10);
  const pref = await getModulePreferenceValues(db, companyId, "purchase");
  const code = String(pref.accruedPurchaseAccount || "2150");
  const acc = await accountNormalBalance(db, companyId, code, asOf, "CREDIT");

  const pos = await db.query<{
    id: string; number: string; supplier_name: string; received: string; invoiced: string;
  }>(
    `WITH gr AS (
       SELECT po_id, SUM(total) AS total
         FROM goods_receipts
        WHERE company_id = $1 AND status = 'POSTED' AND date <= $2
        GROUP BY po_id
     ),
     pi AS (
       SELECT pi.po_id,
              SUM((SELECT COALESCE(SUM(g2.total), 0)
                     FROM goods_receipts g2
                    WHERE g2.company_id = pi.company_id AND g2.po_id = pi.po_id
                      AND g2.status = 'POSTED' AND g2.created_at <= pi.created_at)) AS expected_debit
         FROM purchase_invoices pi
        WHERE pi.company_id = $1 AND pi.po_id IS NOT NULL
          AND pi.status <> 'VOID' AND pi.date <= $2
        GROUP BY pi.po_id
     )
     SELECT po.id, po.number, po.supplier_name,
            COALESCE(gr.total, 0) AS received, COALESCE(pi.expected_debit, 0) AS invoiced
       FROM purchase_orders po
       LEFT JOIN gr ON gr.po_id = po.id
       LEFT JOIN pi ON pi.po_id = po.id
      WHERE po.company_id = $1
      ORDER BY po.number`,
    [companyId, asOf],
  );

  let tReceived = 0n, tInvoiced = 0n;
  const rows = pos.rows
    .map((x) => ({ id: x.id, number: x.number, supplier: x.supplier_name, received: dec(x.received), invoiced: dec(x.invoiced) }))
    .filter((x) => x.received !== 0n || x.invoiced !== 0n)
    .map((x) => {
      const unbilled = x.received - x.invoiced;
      tReceived += x.received; tInvoiced += x.invoiced;
      return {
        poNumber: x.number, supplier: x.supplier,
        received: fmt(x.received), invoiced: fmt(x.invoiced), unbilled: fmt(unbilled),
      };
    });

  const unbilledTotal = tReceived - tInvoiced;
  const difference = acc.balance - unbilledTotal;
  return {
    asOf,
    account: { code: acc.code, name: acc.name, exists: acc.exists, balance: fmt(acc.balance) },
    rows,
    totals: {
      purchaseOrders: rows.length,
      received: fmt(tReceived),
      invoiced: fmt(tInvoiced),
      unbilled: fmt(unbilledTotal),
      accountBalance: fmt(acc.balance),
      difference: fmt(difference),
      balanced: difference === 0n,
    },
  };
}

export async function itemTransferCheck(db: Queryable, companyId: string, asOfRaw?: string) {
  const asOf = optDate(asOfRaw) ?? new Date().toISOString().slice(0, 10);
  const r = await db.query<{
    number: string; date: string | Date; status: string; item_code: string; item_name: string;
    from_name: string; to_name: string; qty: string; amount: string;
    qty_out: string; qty_in: string; amt_out: string; amt_in: string;
  }>(
    `SELECT t.number, t.date, t.status, i.code AS item_code, i.name AS item_name,
            fw.name AS from_name, tw.name AS to_name, t.qty, t.amount,
            COALESCE((SELECT SUM(CASE WHEN m.type = 'OUT' THEN m.qty WHEN m.type = 'IN' THEN -m.qty ELSE 0 END)
                        FROM item_movements m
                       WHERE m.company_id = t.company_id AND m.ref_id = t.id
                         AND m.ref_type IN ('TRF', 'TRFVOID') AND m.warehouse_id = t.from_warehouse_id), 0) AS qty_out,
            COALESCE((SELECT SUM(CASE WHEN m.type = 'IN' THEN m.qty WHEN m.type = 'OUT' THEN -m.qty ELSE 0 END)
                        FROM item_movements m
                       WHERE m.company_id = t.company_id AND m.ref_id = t.id
                         AND m.ref_type IN ('TRF', 'TRFVOID') AND m.warehouse_id = t.to_warehouse_id), 0) AS qty_in,
            COALESCE((SELECT SUM(CASE WHEN m.type = 'OUT' THEN m.amount WHEN m.type = 'IN' THEN -m.amount ELSE 0 END)
                        FROM item_movements m
                       WHERE m.company_id = t.company_id AND m.ref_id = t.id
                         AND m.ref_type IN ('TRF', 'TRFVOID') AND m.warehouse_id = t.from_warehouse_id), 0) AS amt_out,
            COALESCE((SELECT SUM(CASE WHEN m.type = 'IN' THEN m.amount WHEN m.type = 'OUT' THEN -m.amount ELSE 0 END)
                        FROM item_movements m
                       WHERE m.company_id = t.company_id AND m.ref_id = t.id
                         AND m.ref_type IN ('TRF', 'TRFVOID') AND m.warehouse_id = t.to_warehouse_id), 0) AS amt_in
       FROM item_transfers t
       JOIN items i ON i.id = t.item_id
       JOIN warehouses fw ON fw.id = t.from_warehouse_id
       JOIN warehouses tw ON tw.id = t.to_warehouse_id
      WHERE t.company_id = $1 AND t.date <= $2
      ORDER BY t.date, t.number`,
    [companyId, asOf],
  );

  let tDocQty = 0n, tOut = 0n, tIn = 0n, tAmtOut = 0n, tAmtIn = 0n;
  const rows = r.rows.map((x) => {
    const docQty = x.status === "POSTED" ? dec(x.qty) : 0n;
    const qtyOut = dec(x.qty_out), qtyIn = dec(x.qty_in);
    const amtOut = dec(x.amt_out), amtIn = dec(x.amt_in);
    tDocQty += docQty; tOut += qtyOut; tIn += qtyIn; tAmtOut += amtOut; tAmtIn += amtIn;
    return {
      number: x.number, date: dayStr(x.date), status: x.status,
      itemCode: x.item_code, itemName: x.item_name,
      fromWarehouse: x.from_name, toWarehouse: x.to_name,
      qtyDoc: fmt(docQty), qtyOut: fmt(qtyOut), qtyIn: fmt(qtyIn),
      diffQty: fmt(qtyOut - qtyIn), diffValue: fmt(amtOut - amtIn),
      matched: qtyOut === qtyIn && amtOut === amtIn,
    };
  });

  const diffQty = tOut - tIn;
  return {
    asOf,
    rows,
    totals: {
      transfers: rows.length,
      qtyDoc: fmt(tDocQty),
      qtyOut: fmt(tOut),
      qtyIn: fmt(tIn),
      diffQty: fmt(diffQty),
      diffValue: fmt(tAmtOut - tAmtIn),
      matched: diffQty === 0n && tAmtOut === tAmtIn,
    },
  };
}

// -------------------------------------------------- F164 Laporan Piutang per Tenaga Penjual
// Faktur belum lunas, umur piutang, dan rincian umur piutang per penjual (asOf).
export async function receivableBySalespersonReport(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  salespersonRaw?: string,
) {
  if (!asOfRaw) throw new LedgerError("asOf required", 400);
  if (!isValidDate(asOfRaw)) throw new LedgerError("Invalid date", 400);
  const asOf = asOfRaw;
  const cfg = await agingConfig(db, companyId);
  const dateFormat = await getReportDateFormat(db, companyId);
  const salesperson = salespersonRaw && salespersonRaw.trim() !== "" ? salespersonRaw.trim() : undefined;

  const params: unknown[] = [companyId, asOf];
  let cond = "si.company_id = $1 AND si.status IN ('POSTED','PAID') AND si.date <= $2";
  if (salesperson) {
    params.push(salesperson, `%${salesperson}%`);
    cond += ` AND (si.salesperson_id::text = $${params.length - 1} OR sp.name ILIKE $${params.length})`;
  }

  const r = await db.query<{
    id: string; number: string; date: string | Date; due_date: string | Date | null;
    customer_name: string; status: string;
    salesperson_id: string | null; salesperson_name: string | null;
    total: string; tax_amount: string; withholding_amount: string;
    paid: string; returned: string; applied: string;
  }>(
    `SELECT si.id, si.number, si.date, si.due_date, si.customer_name, si.status,
            sp.id AS salesperson_id, sp.name AS salesperson_name,
            si.total, si.tax_amount, si.withholding_amount,
            COALESCE((SELECT SUM(CASE WHEN sr.currency_code = 'IDR' AND sr.base_amount = 0 AND sr.base_withholding = 0
                                       THEN sr.amount ELSE sr.base_amount + sr.base_withholding END)
                        FROM sales_receipts sr
                       WHERE sr.company_id = si.company_id AND sr.invoice_id = si.id
                         AND sr.status = 'POSTED'), 0) AS paid,
            COALESCE((SELECT SUM(srt.total + srt.tax_amount) FROM sales_returns srt
                       WHERE srt.company_id = si.company_id AND srt.invoice_id = si.id
                         AND srt.status = 'POSTED'), 0) AS returned,
            COALESCE((SELECT SUM(a.amount) FROM down_payment_applications a
                       WHERE a.company_id = si.company_id AND a.invoice_id = si.id
                         AND a.kind = 'SALES' AND a.status = 'POSTED'), 0) AS applied
       FROM sales_invoices si
       LEFT JOIN salespersons sp ON sp.id = si.salesperson_id AND sp.company_id = si.company_id
      WHERE ${cond}
      ORDER BY sp.name NULLS LAST, si.date, si.number`,
    params,
  );

  const emptyBuckets = () => {
    const m = new Map<string, bigint>();
    m.set("CURRENT", 0n);
    for (const b of cfg.buckets) m.set(b, 0n);
    return m;
  };
  const bucketsJson = (m: Map<string, bigint>) => {
    const out: Record<string, string> = {};
    let total = 0n;
    for (const [k, v] of m) { out[agingTotalKey(k)] = fmt(v); total += v; }
    out.total = fmt(total);
    return out;
  };

  const overall = emptyBuckets();
  type Agg = {
    salespersonId: string | null; salesperson: string; invoices: number;
    receivable: bigint; paid: bigint; outstanding: bigint; oldestDays: number;
    buckets: Map<string, bigint>;
  };
  const map = new Map<string, Agg>();
  const spLabel = (name: string | null) => name ?? "Tanpa Penjual";
  const spKey = (id: string | null, name: string | null) => id ?? `name:${name ?? ""}`;

  let tRec = 0n, tPaid = 0n, tOut = 0n;
  const rows: {
    salesperson: string; number: string; date: string; dateDisplay: string; dueDate: string;
    customer: string; status: string; receivable: string; paid: string; returned: string; applied: string;
    outstanding: string; days: number; bucket: string;
  }[] = [];

  for (const x of r.rows) {
    const date = dayStr(x.date);
    const dueDate = x.due_date ? dayStr(x.due_date) : date;
    const receivable = dec(x.total) + dec(x.tax_amount) - dec(x.withholding_amount);
    const paid = dec(x.paid);
    const returned = dec(x.returned), applied = dec(x.applied);
    const outstanding = receivable - paid - returned - applied;
    if (outstanding <= 0n) continue;
    const days = daysBetween(cfg.base === "DUE_DATE" ? dueDate : date, asOf);
    const bucket = agingBucket(days, cfg);
    overall.set(bucket, (overall.get(bucket) ?? 0n) + outstanding);
    tRec += receivable; tPaid += paid; tOut += outstanding;

    const key = spKey(x.salesperson_id, x.salesperson_name);
    let a = map.get(key);
    if (!a) {
      a = {
        salespersonId: x.salesperson_id, salesperson: spLabel(x.salesperson_name), invoices: 0,
        receivable: 0n, paid: 0n, outstanding: 0n, oldestDays: 0, buckets: emptyBuckets(),
      };
      map.set(key, a);
    }
    a.invoices += 1; a.receivable += receivable; a.paid += paid; a.outstanding += outstanding;
    if (days > a.oldestDays) a.oldestDays = days;
    a.buckets.set(bucket, (a.buckets.get(bucket) ?? 0n) + outstanding);

    rows.push({
      salesperson: spLabel(x.salesperson_name), number: x.number, date, dateDisplay: formatReportDate(date, dateFormat),
      dueDate, customer: x.customer_name, status: x.status,
      receivable: fmt(receivable), paid: fmt(paid), returned: fmt(returned), applied: fmt(applied),
      outstanding: fmt(outstanding), days, bucket,
    });
  }

  rows.sort((a, b) => a.salesperson.localeCompare(b.salesperson) || (b.days - a.days) || a.number.localeCompare(b.number));

  const bySalesperson = [...map.values()]
    .map((a) => ({
      salespersonId: a.salespersonId, salesperson: a.salesperson, invoices: a.invoices,
      receivable: fmt(a.receivable), paid: fmt(a.paid), outstanding: fmt(a.outstanding),
      oldestDays: a.oldestDays, aging: bucketsJson(a.buckets),
    }))
    .sort((a, b) => (dec(b.outstanding) > dec(a.outstanding) ? 1 : dec(b.outstanding) < dec(a.outstanding) ? -1 : a.salesperson.localeCompare(b.salesperson)));

  return {
    asOf,
    agingBase: cfg.base,
    bucketDays: cfg.days,
    dateFormat,
    salesperson: salesperson ?? null,
    rows,
    bySalesperson,
    aging: bucketsJson(overall),
    totals: {
      salespersons: bySalesperson.length,
      invoices: rows.length,
      receivable: fmt(tRec),
      paid: fmt(tPaid),
      outstanding: fmt(tOut),
    },
  };
}

// F166: Histori Proses Pembelian — rantai Permintaan → Pesanan → Penerimaan → Faktur → Pembayaran.
export async function purchaseProcessHistory(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  supplierRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const supplier = supplierRaw && supplierRaw.trim() ? supplierRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  let fromIdx = 0, toIdx = 0, supIdx = 0;
  if (from) { params.push(from); fromIdx = params.length; }
  if (to) { params.push(to); toIdx = params.length; }
  if (supplier) { params.push(`%${supplier}%`); supIdx = params.length; }
  const condFor = (alias: string, dateCol = "date") => {
    const c = [`${alias}.company_id = $1`];
    if (fromIdx) c.push(`${alias}.${dateCol} >= $${fromIdx}`);
    if (toIdx) c.push(`${alias}.${dateCol} <= $${toIdx}`);
    if (supIdx) c.push(`${alias}.supplier_name ILIKE $${supIdx}`);
    return c.join(" AND ");
  };
  const po = await db.query<{
    id: string; number: string; date: string | Date; supplier_name: string; status: string; total: string;
    req_number: string | null; req_date: string | Date | null; req_status: string | null;
    receipt_count: string; last_receipt: string | Date | null;
    invoice_count: string; invoice_number: string | null; invoice_date: string | Date | null;
    payment_count: string; last_payment: string | Date | null; paid_amount: string;
  }>(
    `SELECT po.id, po.number, po.date, po.supplier_name, po.status, po.total,
            r.number AS req_number, r.date AS req_date, r.status AS req_status,
            (SELECT COUNT(*) FROM goods_receipts g
              WHERE g.po_id = po.id AND g.company_id = po.company_id AND g.status = 'POSTED') AS receipt_count,
            (SELECT MAX(g.date) FROM goods_receipts g
              WHERE g.po_id = po.id AND g.company_id = po.company_id AND g.status = 'POSTED') AS last_receipt,
            (SELECT COUNT(*) FROM purchase_invoices pi
              WHERE pi.po_id = po.id AND pi.company_id = po.company_id AND pi.status <> 'VOID') AS invoice_count,
            (SELECT pi.number FROM purchase_invoices pi
              WHERE pi.po_id = po.id AND pi.company_id = po.company_id AND pi.status <> 'VOID'
              ORDER BY pi.date, pi.number LIMIT 1) AS invoice_number,
            (SELECT MAX(pi.date) FROM purchase_invoices pi
              WHERE pi.po_id = po.id AND pi.company_id = po.company_id AND pi.status <> 'VOID') AS invoice_date,
            (SELECT COUNT(*) FROM purchase_payments pp
               JOIN purchase_invoices pi2 ON pi2.id = pp.invoice_id AND pi2.company_id = pp.company_id
              WHERE pi2.po_id = po.id AND pi2.company_id = po.company_id
                AND pi2.status <> 'VOID' AND pp.status = 'POSTED') AS payment_count,
            (SELECT MAX(pp.date) FROM purchase_payments pp
               JOIN purchase_invoices pi2 ON pi2.id = pp.invoice_id AND pi2.company_id = pp.company_id
              WHERE pi2.po_id = po.id AND pi2.company_id = po.company_id
                AND pi2.status <> 'VOID' AND pp.status = 'POSTED') AS last_payment,
            (SELECT COALESCE(SUM(pp.amount), 0) FROM purchase_payments pp
               JOIN purchase_invoices pi2 ON pi2.id = pp.invoice_id AND pi2.company_id = pp.company_id
              WHERE pi2.po_id = po.id AND pi2.company_id = po.company_id
                AND pi2.status <> 'VOID' AND pp.status = 'POSTED') AS paid_amount
       FROM purchase_orders po
       LEFT JOIN LATERAL (
         SELECT r2.number, r2.date, r2.status FROM purchase_requisitions r2
          WHERE r2.po_id = po.id AND r2.company_id = po.company_id
          ORDER BY r2.date DESC, r2.number DESC LIMIT 1
       ) r ON TRUE
      WHERE ${condFor("po")}
      ORDER BY po.date, po.number`,
    params,
  );
  // Permintaan tanpa PO tidak punya pemasok: lewati baris ini bila filter pemasok aktif.
  const reqParams: unknown[] = [companyId];
  let rFromIdx = 0, rToIdx = 0;
  if (from) { reqParams.push(from); rFromIdx = reqParams.length; }
  if (to) { reqParams.push(to); rToIdx = reqParams.length; }
  const reqConds = [`r.company_id = $1`, `r.po_id IS NULL`, `r.status IN ('DRAFT','CONFIRMED')`];
  if (rFromIdx) reqConds.push(`r.date >= $${rFromIdx}`);
  if (rToIdx) reqConds.push(`r.date <= $${rToIdx}`);
  const reqs = supplier
    ? { rows: [] as { id: string; number: string; date: string | Date; requestor: string; status: string; total: string }[] }
    : await db.query<{
        id: string; number: string; date: string | Date; requestor: string; status: string; total: string;
      }>(
        `SELECT r.id, r.number, r.date, r.requestor, r.status, r.total
           FROM purchase_requisitions r
          WHERE ${reqConds.join(" AND ")}
          ORDER BY r.date, r.number`,
        reqParams,
      );
  const rows = [
    ...po.rows.map((x) => {
      const rCount = Number(x.receipt_count);
      const iCount = Number(x.invoice_count);
      const pCount = Number(x.payment_count);
      const stage = pCount > 0 ? "DIBAYAR" : iCount > 0 ? "DIFAKTURKAN" : rCount > 0 ? "DITERIMA" : "PESANAN";
      const d = ymdStr(x.date);
      return {
        docType: "PURCHASE_ORDER",
        id: x.id,
        number: x.number,
        date: d,
        dateDisplay: formatReportDate(d, dateFormat),
        supplier: x.supplier_name,
        status: x.status,
        stage,
        total: fmt(dec(x.total)),
        requisitionNumber: x.req_number ?? "",
        requisitionDate: x.req_date ? ymdStr(x.req_date) : "",
        requisitionStatus: x.req_status ?? "",
        receiptCount: rCount,
        lastReceiptDate: x.last_receipt ? ymdStr(x.last_receipt) : "",
        invoiceCount: iCount,
        invoiceNumber: x.invoice_number ?? "",
        invoiceDate: x.invoice_date ? ymdStr(x.invoice_date) : "",
        paymentCount: pCount,
        lastPaymentDate: x.last_payment ? ymdStr(x.last_payment) : "",
        paidAmount: fmt(dec(x.paid_amount)),
      };
    }),
    ...reqs.rows.map((x) => {
      const d = ymdStr(x.date);
      return {
        docType: "PURCHASE_REQUISITION",
        id: x.id,
        number: x.number,
        date: d,
        dateDisplay: formatReportDate(d, dateFormat),
        supplier: "",
        status: x.status,
        stage: "PERMINTAAN",
        total: fmt(dec(x.total)),
        requisitionNumber: x.number,
        requisitionDate: d,
        requisitionStatus: x.status,
        receiptCount: 0,
        lastReceiptDate: "",
        invoiceCount: 0,
        invoiceNumber: "",
        invoiceDate: "",
        paymentCount: 0,
        lastPaymentDate: "",
        paidAmount: "0.0000",
      };
    }),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  return {
    from: from ?? null,
    to: to ?? null,
    supplier: supplier ?? null,
    dateFormat,
    rows,
    totals: {
      documents: rows.length,
      requisitions: reqs.rows.length,
      orders: po.rows.length,
      received: rows.filter((x) => x.receiptCount > 0).length,
      invoiced: rows.filter((x) => x.invoiceCount > 0).length,
      paid: rows.filter((x) => x.paymentCount > 0).length,
    },
  };
}

// -------------------------------------------------- F169 Laporan Pemindahan Barang (Ringkasan & Rincian)
export async function itemTransfersReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  warehouseRaw?: string,
  itemRaw?: string,
  statusRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const status = statusRaw && statusRaw.trim() !== "" ? statusRaw.trim().toUpperCase() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["t.company_id = $1"];
  if (from) { params.push(from); cond.push(`t.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`t.date <= $${params.length}`); }
  if (warehouse) {
    params.push(`%${warehouse}%`);
    const i = params.length;
    cond.push(`(fw.name ILIKE $${i} OR tw.name ILIKE $${i})`);
  }
  if (item) {
    params.push(`%${item}%`);
    const i = params.length;
    cond.push(`(i.code ILIKE $${i} OR i.name ILIKE $${i})`);
  }
  if (status) { params.push(status); cond.push(`t.status = $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string | Date; item_code: string; item_name: string;
    from_name: string; to_name: string; qty: string; unit_cost: string; amount: string;
    status: string; memo: string; qty_in: string;
  }>(
    `SELECT t.id, t.number, t.date, i.code AS item_code, i.name AS item_name,
            fw.name AS from_name, tw.name AS to_name,
            t.qty, t.unit_cost, t.amount, t.status, t.memo,
            COALESCE((SELECT SUM(CASE WHEN m.type = 'IN' THEN m.qty WHEN m.type = 'OUT' THEN -m.qty ELSE 0 END)
                        FROM item_movements m
                       WHERE m.company_id = t.company_id AND m.ref_id = t.id
                         AND m.ref_type IN ('TRF', 'TRFVOID') AND m.warehouse_id = t.to_warehouse_id), 0) AS qty_in
       FROM item_transfers t
       JOIN items i ON i.id = t.item_id AND i.company_id = t.company_id
       JOIN warehouses fw ON fw.id = t.from_warehouse_id AND fw.company_id = t.company_id
       JOIN warehouses tw ON tw.id = t.to_warehouse_id AND tw.company_id = t.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY t.date, t.number`,
    params,
  );
  let tDocQty = 0n, tReceived = 0n, tValue = 0n, tPosted = 0, tVoid = 0, tPenuh = 0, tSebagian = 0, tBelum = 0;
  const rows = r.rows.map((x) => {
    const qtyDoc = dec(x.qty);
    const qtyIn = dec(x.qty_in);
    const amount = dec(x.amount);
    let reception: string;
    if (x.status === "VOID") { reception = "VOID"; tVoid += 1; }
    else {
      tPosted += 1;
      tDocQty += qtyDoc;
      tReceived += qtyIn;
      tValue += amount;
      if (qtyIn >= qtyDoc && qtyDoc > 0n) { reception = "PENUH"; tPenuh += 1; }
      else if (qtyIn > 0n) { reception = "SEBAGIAN"; tSebagian += 1; }
      else { reception = "BELUM"; tBelum += 1; }
    }
    const d = docDate(x.date);
    return {
      id: x.id,
      number: x.number,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      itemCode: x.item_code,
      itemName: x.item_name,
      fromWarehouse: x.from_name,
      toWarehouse: x.to_name,
      qty: fmt(qtyDoc),
      qtyReceived: fmt(qtyIn),
      unitCost: fmt(dec(x.unit_cost)),
      amount: fmt(amount),
      status: x.status,
      reception,
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    warehouse: warehouse ?? null,
    item: item ?? null,
    status: status ?? null,
    dateFormat,
    rows,
    totals: {
      transfers: rows.length,
      posted: tPosted,
      void: tVoid,
      qty: fmt(tDocQty),
      qtyReceived: fmt(tReceived),
      amount: fmt(tValue),
      penuh: tPenuh,
      sebagian: tSebagian,
      belum: tBelum,
    },
  };
}

export async function itemTransfersDetailReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemRaw?: string,
  warehouseRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["t.company_id = $1", "t.status = 'POSTED'"];
  if (from) { params.push(from); cond.push(`t.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`t.date <= $${params.length}`); }
  if (item) {
    params.push(`%${item}%`);
    const i = params.length;
    cond.push(`(i.code ILIKE $${i} OR i.name ILIKE $${i})`);
  }
  if (warehouse) {
    params.push(`%${warehouse}%`);
    const i = params.length;
    cond.push(`(fw.name ILIKE $${i} OR tw.name ILIKE $${i})`);
  }
  const r = await db.query<{
    item_code: string; item_name: string; from_name: string; to_name: string;
    docs: string; qty_doc: string; qty_in: string; amount: string; last_date: string | Date;
  }>(
    `SELECT i.code AS item_code, i.name AS item_name, fw.name AS from_name, tw.name AS to_name,
            COUNT(*) AS docs,
            SUM(t.qty) AS qty_doc,
            SUM(COALESCE((SELECT SUM(CASE WHEN m.type = 'IN' THEN m.qty WHEN m.type = 'OUT' THEN -m.qty ELSE 0 END)
                            FROM item_movements m
                           WHERE m.company_id = t.company_id AND m.ref_id = t.id
                             AND m.ref_type IN ('TRF', 'TRFVOID') AND m.warehouse_id = t.to_warehouse_id), 0)) AS qty_in,
            SUM(t.amount) AS amount,
            MAX(t.date) AS last_date
       FROM item_transfers t
       JOIN items i ON i.id = t.item_id AND i.company_id = t.company_id
       JOIN warehouses fw ON fw.id = t.from_warehouse_id AND fw.company_id = t.company_id
       JOIN warehouses tw ON tw.id = t.to_warehouse_id AND tw.company_id = t.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY i.code, i.name, fw.name, tw.name
      ORDER BY i.code, fw.name, tw.name`,
    params,
  );
  let tQty = 0n, tReceived = 0n, tAmount = 0n, tDocs = 0, tPenuh = 0, tSebagian = 0, tBelum = 0;
  const rows = r.rows.map((x) => {
    const qtyDoc = dec(x.qty_doc);
    const qtyIn = dec(x.qty_in);
    const amount = dec(x.amount);
    const docs = Number(x.docs);
    tDocs += docs; tQty += qtyDoc; tReceived += qtyIn; tAmount += amount;
    let reception: string;
    if (qtyDoc > 0n && qtyIn >= qtyDoc) { reception = "PENUH"; tPenuh += 1; }
    else if (qtyIn > 0n) { reception = "SEBAGIAN"; tSebagian += 1; }
    else { reception = "BELUM"; tBelum += 1; }
    const d = docDate(x.last_date);
    return {
      itemCode: x.item_code,
      itemName: x.item_name,
      fromWarehouse: x.from_name,
      toWarehouse: x.to_name,
      documents: docs,
      qty: fmt(qtyDoc),
      qtyReceived: fmt(qtyIn),
      unitCost: qtyDoc > 0n ? fmt(divAmount(amount, qtyDoc)) : "0.0000",
      amount: fmt(amount),
      reception,
      lastDate: d,
      lastDateDisplay: formatReportDate(d, dateFormat),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    item: item ?? null,
    warehouse: warehouse ?? null,
    dateFormat,
    rows,
    totals: {
      pairs: rows.length,
      documents: tDocs,
      qty: fmt(tQty),
      qtyReceived: fmt(tReceived),
      amount: fmt(tAmount),
      penuh: tPenuh,
      sebagian: tSebagian,
      belum: tBelum,
    },
  };
}

// F171: Laporan Penyesuaian Stok Barang (Daftar & Rincian)
export async function stockAdjustmentsReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  warehouseRaw?: string,
  itemRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["m.company_id = $1", "m.type = 'ADJUSTMENT'"];
  if (from) { params.push(from); cond.push(`m.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`m.date <= $${params.length}`); }
  if (warehouse) {
    params.push(`%${warehouse}%`);
    cond.push(`w.name ILIKE $${params.length}`);
  }
  if (item) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item)) {
      params.push(item);
      cond.push(`m.item_id = $${params.length}::uuid`);
    } else {
      params.push(`%${item}%`);
      const k = params.length;
      cond.push(`(i.code ILIKE $${k} OR i.name ILIKE $${k})`);
    }
  }
  const r = await db.query<{
    id: string; date: string | Date; item_code: string; item_name: string; warehouse_name: string;
    qty: string; unit_cost: string; amount: string; memo: string; journal_number: string | null;
  }>(
    `SELECT m.id, m.date, i.code AS item_code, i.name AS item_name, w.name AS warehouse_name,
            m.qty, m.unit_cost, m.amount, m.memo, j.number AS journal_number
       FROM item_movements m
       JOIN items i ON i.id = m.item_id AND i.company_id = m.company_id
       JOIN warehouses w ON w.id = m.warehouse_id AND w.company_id = m.company_id
       LEFT JOIN journals j ON j.id = m.journal_id AND j.company_id = m.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY m.date, i.code, m.created_at, m.id`,
    params,
  );
  let tIn = 0n, tOut = 0n, tAmount = 0n, tInAmount = 0n, tOutAmount = 0n;
  const rows = r.rows.map((x, idx) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    const d = docDate(x.date);
    const dir = qty > 0n ? "IN" : "OUT";
    if (qty > 0n) { tIn += qty; tInAmount += amount; }
    else { tOut += -qty; tOutAmount += -amount; }
    tAmount += amount;
    return {
      lineNo: idx + 1,
      date: d,
      dateDisplay: formatReportDate(d, dateFormat),
      itemCode: x.item_code,
      itemName: x.item_name,
      warehouse: x.warehouse_name,
      direction: dir,
      qty: fmt(qty),
      qtyChange: fmt(qty > 0n ? qty : -qty),
      unitCost: fmt(amount === 0n ? dec(x.unit_cost) : divAmount(amount, qty)),
      amount: fmt(amount),
      journalNumber: x.journal_number ?? "",
      memo: x.memo ?? "",
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    warehouse: warehouse ?? null,
    item: item ?? null,
    dateFormat,
    rows,
    totals: {
      adjustments: rows.length,
      qtyIn: fmt(tIn),
      qtyOut: fmt(tOut),
      qtyNet: fmt(tIn - tOut),
      amountIn: fmt(tInAmount),
      amountOut: fmt(tOutAmount),
      amount: fmt(tAmount),
    },
  };
}

export async function stockAdjustmentsDetailReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemRaw?: string,
  warehouseRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond = ["m.company_id = $1", "m.type = 'ADJUSTMENT'"];
  if (from) { params.push(from); cond.push(`m.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`m.date <= $${params.length}`); }
  if (item) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item)) {
      params.push(item);
      cond.push(`m.item_id = $${params.length}::uuid`);
    } else {
      params.push(`%${item}%`);
      const i = params.length;
      cond.push(`(i.code ILIKE $${i} OR i.name ILIKE $${i})`);
    }
  }
  if (warehouse) {
    params.push(`%${warehouse}%`);
    cond.push(`w.name ILIKE $${params.length}`);
  }
  const r = await db.query<{
    item_code: string; item_name: string; warehouse_name: string;
    docs: string; qty_in: string; qty_out: string; amount_in: string; amount_out: string;
    last_date: string | Date;
  }>(
    `SELECT i.code AS item_code, i.name AS item_name, w.name AS warehouse_name,
            COUNT(*) AS docs,
            SUM(CASE WHEN m.qty > 0 THEN m.qty ELSE 0 END) AS qty_in,
            SUM(CASE WHEN m.qty < 0 THEN -m.qty ELSE 0 END) AS qty_out,
            SUM(CASE WHEN m.qty > 0 THEN m.amount ELSE 0 END) AS amount_in,
            SUM(CASE WHEN m.qty < 0 THEN -m.amount ELSE 0 END) AS amount_out,
            MAX(m.date) AS last_date
       FROM item_movements m
       JOIN items i ON i.id = m.item_id AND i.company_id = m.company_id
       JOIN warehouses w ON w.id = m.warehouse_id AND w.company_id = m.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY i.code, i.name, w.name
      ORDER BY i.code, w.name`,
    params,
  );
  let tIn = 0n, tOut = 0n, tAmount = 0n, tDocs = 0;
  const rows = r.rows.map((x) => {
    const qtyIn = dec(x.qty_in);
    const qtyOut = dec(x.qty_out);
    const amountIn = dec(x.amount_in);
    const amountOut = dec(x.amount_out);
    const docs = Number(x.docs);
    const netQty = qtyIn - qtyOut;
    const netAmount = amountIn - amountOut;
    tDocs += docs; tIn += qtyIn; tOut += qtyOut; tAmount += netAmount;
    const d = docDate(x.last_date);
    return {
      itemCode: x.item_code,
      itemName: x.item_name,
      warehouse: x.warehouse_name,
      adjustments: docs,
      qtyIn: fmt(qtyIn),
      qtyOut: fmt(qtyOut),
      qtyNet: fmt(netQty),
      amountIn: fmt(amountIn),
      amountOut: fmt(amountOut),
      amount: fmt(netAmount),
      lastDate: d,
      lastDateDisplay: formatReportDate(d, dateFormat),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    item: item ?? null,
    warehouse: warehouse ?? null,
    dateFormat,
    rows,
    totals: {
      groups: rows.length,
      adjustments: tDocs,
      qtyIn: fmt(tIn),
      qtyOut: fmt(tOut),
      qtyNet: fmt(tIn - tOut),
      amount: fmt(tAmount),
    },
  };
}

// F174: Lembar Penghitungan Stok Fisik (stock count sheet)
export async function stockCountSheetReport(
  db: Queryable,
  companyId: string,
  warehouseRaw?: string,
  itemRaw?: string,
  categoryRaw?: string,
  asOfRaw?: string,
  includeZeroRaw?: string,
) {
  const asOf = optDate(asOfRaw);
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const category = categoryRaw && categoryRaw.trim() !== "" ? categoryRaw.trim() : undefined;
  const includeZero = !(includeZeroRaw === "false" || includeZeroRaw === "0");
  const dateFormat = await getReportDateFormat(db, companyId);
  const params: unknown[] = [companyId];
  const cond: string[] = ["i.company_id = $1", "i.is_active = true", "w.is_active = true"];
  const joinCond: string[] = [];
  if (asOf) {
    params.push(asOf);
    joinCond.push(`AND m.date <= $${params.length}`);
  }
  if (warehouse) {
    params.push(`%${warehouse}%`);
    cond.push(`w.name ILIKE $${params.length}`);
  }
  if (category) {
    params.push(`%${category}%`);
    cond.push(`mc.name ILIKE $${params.length}`);
  }
  if (item) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item)) {
      params.push(item);
      cond.push(`i.id = $${params.length}::uuid`);
    } else {
      params.push(`%${item}%`);
      const k = params.length;
      cond.push(`(i.code ILIKE $${k} OR i.name ILIKE $${k})`);
    }
  }
  const having = includeZero
    ? ""
    : "HAVING COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END),0) <> 0";
  const r = await db.query<{
    code: string; name: string; unit: string; category_name: string;
    warehouse_name: string; qty: string; last_date: string | Date | null;
  }>(
    `SELECT i.code, i.name, i.unit, COALESCE(mc.name,'') AS category_name,
            w.name AS warehouse_name,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END),0) AS qty,
            MAX(m.date) AS last_date
       FROM items i
       JOIN warehouses w ON w.company_id = i.company_id
       LEFT JOIN master_categories mc ON mc.id = i.category_id AND mc.company_id = i.company_id
       LEFT JOIN item_movements m ON m.item_id = i.id AND m.warehouse_id = w.id AND m.company_id = i.company_id ${joinCond.join(" ")}
      WHERE ${cond.join(" AND ")}
      GROUP BY i.code, i.name, i.unit, mc.name, w.name
      ${having}
      ORDER BY w.name, i.code`,
    params,
  );
  let totalQty = 0n;
  const whs = new Set<string>();
  const rows = r.rows.map((x, idx) => {
    const q = dec(x.qty);
    totalQty += q;
    whs.add(x.warehouse_name);
    const last = x.last_date ? docDate(x.last_date) : "";
    return {
      lineNo: idx + 1,
      warehouse: x.warehouse_name,
      itemCode: x.code,
      itemName: x.name,
      unit: x.unit,
      category: x.category_name,
      qtySystem: fmt(q),
      qtyCounted: "",
      difference: "",
      note: "",
      lastMovementDate: last,
      lastMovementDateDisplay: last ? formatReportDate(last, dateFormat) : "",
    };
  });
  return {
    asOf: asOf ?? null,
    warehouse: warehouse ?? null,
    item: item ?? null,
    category: category ?? null,
    includeZero,
    dateFormat,
    rows,
    totals: { items: rows.length, warehouses: whs.size, qtySystem: fmt(totalQty) },
  };
}

export async function bestSellingItemsReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemRaw?: string,
  categoryRaw?: string,
  limitRaw?: string,
  sortRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const category = categoryRaw && categoryRaw.trim() !== "" ? categoryRaw.trim() : undefined;
  const sort = sortRaw === "revenue" ? "revenue" : "qty";
  const limitNum = limitRaw && limitRaw.trim() !== "" ? Number(limitRaw) : 20;
  const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.min(Math.floor(limitNum), 500) : 20;
  const params: unknown[] = [companyId];
  const cond = ["sil.company_id = $1", "si.status IN ('POSTED','PAID')"];
  if (from) { params.push(from); cond.push(`si.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`si.date <= $${params.length}`); }
  if (category) { params.push(`%${category}%`); cond.push(`mc.name ILIKE $${params.length}`); }
  if (item) {
    if (UUID_RE.test(item)) {
      params.push(item);
      cond.push(`sil.item_id = $${params.length}::uuid`);
    } else {
      params.push(`%${item}%`);
      const k = params.length;
      cond.push(`(i.code ILIKE $${k} OR i.name ILIKE $${k})`);
    }
  }
  const r = await db.query<{
    item_id: string | null; code: string; name: string; category_name: string; unit: string;
    qty: string; revenue: string; invoices: number;
  }>(
    `SELECT sil.item_id, COALESCE(i.code,'') AS code,
            COALESCE(i.name, sil.description) AS name,
            COALESCE(mc.name,'') AS category_name,
            COALESCE(i.unit,'') AS unit,
            COALESCE(SUM(sil.qty),0) AS qty,
            COALESCE(SUM(sil.amount),0) AS revenue,
            COUNT(DISTINCT si.id)::int AS invoices
       FROM sales_invoice_lines sil
       JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
       LEFT JOIN items i ON i.id = sil.item_id AND i.company_id = sil.company_id
       LEFT JOIN master_categories mc ON mc.id = i.category_id AND mc.company_id = si.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY sil.item_id, COALESCE(i.code,''), COALESCE(i.name, sil.description),
               COALESCE(mc.name,''), COALESCE(i.unit,'')`,
    params,
  );
  let tQty = 0n, tRev = 0n;
  const all = r.rows.map((x) => {
    const qty = dec(x.qty), revenue = dec(x.revenue);
    tQty += qty; tRev += revenue;
    return {
      itemId: x.item_id, code: x.code, name: x.name, category: x.category_name, unit: x.unit,
      qty, revenue, invoices: Number(x.invoices),
    };
  });
  all.sort((a, b) => {
    if (sort === "revenue") {
      if (b.revenue !== a.revenue) return b.revenue > a.revenue ? 1 : -1;
    } else if (b.qty !== a.qty) {
      return b.qty > a.qty ? 1 : -1;
    }
    return a.code.localeCompare(b.code) || a.name.localeCompare(b.name);
  });
  const rows = all.slice(0, limit).map((x, idx) => ({
    rank: idx + 1,
    itemId: x.itemId,
    itemCode: x.code,
    itemName: x.name,
    category: x.category,
    unit: x.unit,
    qtySold: fmt(x.qty),
    revenue: fmt(x.revenue),
    invoices: x.invoices,
    sharePct: sort === "revenue" ? pct2(x.revenue, tRev) : pct2(x.qty, tQty),
  }));
  return {
    from: from ?? null,
    to: to ?? null,
    sort,
    limit,
    item: item ?? null,
    category: category ?? null,
    rows,
    totals: { items: all.length, qtySold: fmt(tQty), revenue: fmt(tRev) },
  };
}

const UMKM_MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

// F180: laporan PPh Final UMKM 0,5% (PP 55/2022) — omzet bruto (DPP tanpa PPN) dikurangi retur, bebas pajak s.d. Rp500 juta/tahun.
export async function umkmFinalTaxReport(db: Queryable, companyId: string, yearRaw?: string) {
  const year = yearRaw && yearRaw.trim() !== "" ? Number(yearRaw.trim()) : new Date().getUTCFullYear();
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new LedgerError("Invalid year", 400);
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const [sales, returns] = await Promise.all([
    db.query<{ ym: string; amount: string; documents: number }>(
      `SELECT to_char(date, 'YYYY-MM') AS ym, COALESCE(SUM(total), 0) AS amount, COUNT(*)::int AS documents
         FROM sales_invoices
        WHERE company_id = $1 AND status IN ('POSTED','PAID') AND date >= $2::date AND date <= $3::date
        GROUP BY 1`,
      [companyId, start, end],
    ),
    db.query<{ ym: string; amount: string; documents: number }>(
      `SELECT to_char(date, 'YYYY-MM') AS ym, COALESCE(SUM(total), 0) AS amount, COUNT(*)::int AS documents
         FROM sales_returns
        WHERE company_id = $1 AND status = 'POSTED' AND date >= $2::date AND date <= $3::date
        GROUP BY 1`,
      [companyId, start, end],
    ),
  ]);
  const salesByMonth = new Map(sales.rows.map((r) => [r.ym, r]));
  const returnsByMonth = new Map(returns.rows.map((r) => [r.ym, r]));
  const exemption = dec("500000000");
  let cumulative = 0n;
  let previousTax = 0n;
  let totalSales = 0n;
  let totalReturns = 0n;
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const ym = `${year}-${String(m).padStart(2, "0")}`;
    const sale = salesByMonth.get(ym);
    const ret = returnsByMonth.get(ym);
    const salesAmount = dec(sale?.amount ?? "0");
    const returnsAmount = dec(ret?.amount ?? "0");
    const omzet = salesAmount - returnsAmount;
    totalSales += salesAmount;
    totalReturns += returnsAmount;
    cumulative += omzet;
    const taxableBase = cumulative > exemption ? cumulative - exemption : 0n;
    const cumulativeTax = (taxableBase * 5n + 500n) / 1000n; // 0,5% dari dasar pengenaan
    const monthlyTax = cumulativeTax - previousTax;
    previousTax = cumulativeTax;
    months.push({
      month: ym,
      label: `${UMKM_MONTHS[m - 1]} ${year}`,
      invoices: sale?.documents ?? 0,
      returns: ret?.documents ?? 0,
      sales: fmt(salesAmount),
      salesReturns: fmt(returnsAmount),
      omzet: fmt(omzet),
      cumulativeOmzet: fmt(cumulative),
      taxableBase: fmt(taxableBase),
      pphFinal: fmt(monthlyTax),
      cumulativeTax: fmt(cumulativeTax),
    });
  }
  const totalOmzet = totalSales - totalReturns;
  const totalTaxableBase = cumulative > exemption ? cumulative - exemption : 0n;
  const totalTax = (totalTaxableBase * 5n + 500n) / 1000n;
  return {
    year,
    rate: "0.5",
    exemptionLimit: fmt(exemption),
    months,
    totals: {
      sales: fmt(totalSales),
      salesReturns: fmt(totalReturns),
      omzet: fmt(totalOmzet),
      taxableBase: fmt(totalTaxableBase),
      pphFinal: fmt(totalTax),
    },
    rule: "PP 55/2022 — PPh final 0,5% atas peredaran bruto di atas Rp500.000.000 per tahun; omzet = DPP penjualan (tanpa PPN) dikurangi retur penjualan terposting.",
  };
}

export async function expenseDetailReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  accountRaw?: string,
  sourceRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);
  const account = accountRaw && accountRaw.trim() !== "" ? accountRaw.trim() : undefined;
  const source = sourceRaw && sourceRaw.trim() !== "" ? sourceRaw.trim() : undefined;
  const params: unknown[] = [companyId];
  const cond = ["jl.company_id = $1", "j.status = 'POSTED'", "j.source <> 'CLOSE'", "a.type = 'EXPENSE'"];
  if (from) { params.push(from); cond.push(`j.date >= $${params.length}::date`); }
  if (to) { params.push(to); cond.push(`j.date <= $${params.length}::date`); }
  if (source) { params.push(`%${source}%`); cond.push(`j.source ILIKE $${params.length}`); }
  if (account) {
    if (UUID_RE.test(account)) {
      params.push(account);
      cond.push(`jl.account_id = $${params.length}::uuid`);
    } else {
      params.push(`%${account}%`);
      const k = params.length;
      cond.push(`(a.code ILIKE $${k} OR a.name ILIKE $${k})`);
    }
  }
  const r = await db.query<{
    line_id: string; date: string; number: string; memo: string; source: string;
    account_id: string; code: string; name: string; debit: string; credit: string;
  }>(
    `SELECT jl.id AS line_id, to_char(j.date, 'YYYY-MM-DD') AS date, j.number, j.memo, j.source,
            a.id AS account_id, a.code, a.name, jl.debit, jl.credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.company_id = jl.company_id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = jl.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY j.date, j.number, a.code, jl.id`,
    params,
  );
  let tDebit = 0n, tCredit = 0n;
  const journals = new Set<string>();
  const accMap = new Map<string, { accountId: string; code: string; name: string; debit: bigint; credit: bigint; lines: number; journals: Set<string> }>();
  const rows = r.rows.map((x) => {
    const d = dec(x.debit), c = dec(x.credit);
    tDebit += d; tCredit += c;
    journals.add(x.number);
    const a = accMap.get(x.account_id) ?? { accountId: x.account_id, code: x.code, name: x.name, debit: 0n, credit: 0n, lines: 0, journals: new Set<string>() };
    a.debit += d; a.credit += c; a.lines += 1; a.journals.add(x.number);
    accMap.set(x.account_id, a);
    return {
      date: x.date, journalNumber: x.number, source: x.source,
      accountCode: x.code, accountName: x.name, memo: x.memo,
      debit: fmt(d), credit: fmt(c), amount: fmt(d - c),
    };
  });
  const byAccount = [...accMap.values()]
    .sort((a, b) => a.code.localeCompare(b.code) || a.name.localeCompare(b.name))
    .map((a) => ({
      accountId: a.accountId, accountCode: a.code, accountName: a.name,
      debit: fmt(a.debit), credit: fmt(a.credit), amount: fmt(a.debit - a.credit),
      lines: a.lines, journals: a.journals.size,
    }));
  const tNet = tDebit - tCredit;
  return {
    from: from ?? null,
    to: to ?? null,
    account: account ?? null,
    source: source ?? null,
    rows,
    byAccount,
    totals: {
      debit: fmt(tDebit),
      credit: fmt(tCredit),
      amount: fmt(tNet),
      lines: rows.length,
      accounts: byAccount.length,
      journals: journals.size,
    },
  };
}

// F195: Jurnal Proyek (project journals) — jurnal terposting per proyek dari
// journal_lines.project_id; Ringkasan Proyek (project summary) — pendapatan,
// HPP, beban, laba per proyek. ponytail: tanpa filter cabang/departemen; tambah bila UI membutuhkannya.
export async function projectJournalsReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  projectRaw?: string,
  projectIdRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const project = projectRaw?.trim() || null;
  const projectId = projectIdRaw?.trim() || null;
  const params: unknown[] = [companyId];
  const cond = [
    "jl.company_id = $1",
    "j.status = 'POSTED'",
    "j.source <> 'CLOSE'",
    "jl.project_id IS NOT NULL",
  ];
  if (from) { params.push(from); cond.push(`j.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`j.date <= $${params.length}`); }
  if (projectId) { params.push(projectId); cond.push(`jl.project_id = $${params.length}::uuid`); }
  if (project) { params.push(`%${project}%`); cond.push(`p.name ILIKE $${params.length}`); }
  const r = await db.query<{
    project_id: string; project_name: string; date: string; number: string; memo: string; source: string;
    code: string; name: string; account_type: string; debit: string; credit: string;
  }>(
    `SELECT p.id AS project_id, p.name AS project_name, to_char(j.date, 'YYYY-MM-DD') AS date,
            j.number, j.memo, j.source, a.code, a.name, a.type AS account_type, jl.debit, jl.credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.company_id = jl.company_id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = jl.company_id
       JOIN projects p ON p.id = jl.project_id AND p.company_id = jl.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY p.name, j.date, j.number, a.code, jl.id`,
    params,
  );
  const projMap = new Map<string, { projectId: string; projectName: string; debit: bigint; credit: bigint; lines: number; journals: Set<string> }>();
  const journals = new Set<string>();
  let tDebit = 0n, tCredit = 0n;
  const rows = r.rows.map((x) => {
    const d = dec(x.debit), c = dec(x.credit);
    tDebit += d; tCredit += c;
    journals.add(x.number);
    const pr = projMap.get(x.project_id) ?? { projectId: x.project_id, projectName: x.project_name, debit: 0n, credit: 0n, lines: 0, journals: new Set<string>() };
    pr.debit += d; pr.credit += c; pr.lines += 1; pr.journals.add(x.number);
    projMap.set(x.project_id, pr);
    return {
      projectId: x.project_id, projectName: x.project_name,
      date: x.date, journalNumber: x.number, memo: x.memo, source: x.source,
      accountCode: x.code, accountName: x.name, accountType: x.account_type,
      debit: fmt(d), credit: fmt(c),
    };
  });
  const byProject = [...projMap.values()]
    .sort((a, b) => a.projectName.localeCompare(b.projectName))
    .map((a) => ({ projectId: a.projectId, projectName: a.projectName, debit: fmt(a.debit), credit: fmt(a.credit), lines: a.lines, journals: a.journals.size }));
  return {
    from: from ?? null, to: to ?? null, project, projectId,
    rows, byProject,
    totals: { debit: fmt(tDebit), credit: fmt(tCredit), lines: rows.length, journals: journals.size, projects: byProject.length },
    rule: "Jurnal proyek = baris jurnal terposting yang memiliki project_id (sumber <> 'CLOSE').",
  };
}

export async function projectSummaryReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  projectRaw?: string,
  projectIdRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const project = projectRaw?.trim() || null;
  const projectId = projectIdRaw?.trim() || null;
  const params: unknown[] = [companyId];
  const cond = [
    "jl.company_id = $1",
    "j.status = 'POSTED'",
    "j.source <> 'CLOSE'",
    "jl.project_id IS NOT NULL",
    "a.type IN ('REVENUE','EXPENSE')",
  ];
  if (from) { params.push(from); cond.push(`j.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`j.date <= $${params.length}`); }
  if (projectId) { params.push(projectId); cond.push(`jl.project_id = $${params.length}::uuid`); }
  if (project) { params.push(`%${project}%`); cond.push(`p.name ILIKE $${params.length}`); }
  const cogsExpr = `(a.code LIKE '51%' OR a.name ILIKE '%harga pokok penjualan%' OR a.name ILIKE '%hpp%')`;
  const r = await db.query<{
    project_id: string; project_name: string; customer_name: string | null;
    revenue: string; cogs: string; expenses: string;
  }>(
    `SELECT p.id AS project_id, p.name AS project_name, p.customer_name,
            COALESCE(SUM(CASE WHEN a.type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND ${cogsExpr} THEN jl.debit - jl.credit ELSE 0 END), 0) AS cogs,
            COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND NOT ${cogsExpr} THEN jl.debit - jl.credit ELSE 0 END), 0) AS expenses
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.company_id = jl.company_id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = jl.company_id
       JOIN projects p ON p.id = jl.project_id AND p.company_id = jl.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY p.id, p.name, p.customer_name
      ORDER BY p.name`,
    params,
  );
  let tRevenue = 0n, tCogs = 0n, tExpenses = 0n;
  const rows = r.rows.map((x) => {
    const revenue = dec(x.revenue), cogs = dec(x.cogs), expenses = dec(x.expenses);
    const grossProfit = revenue - cogs;
    const profit = grossProfit - expenses;
    tRevenue += revenue; tCogs += cogs; tExpenses += expenses;
    const marginPct = revenue === 0n ? "0.00" : ((profit * 10000n) / revenue).toString();
    return {
      projectId: x.project_id, projectName: x.project_name, customerName: x.customer_name ?? "",
      revenue: fmt(revenue), cogs: fmt(cogs), grossProfit: fmt(grossProfit),
      expenses: fmt(expenses), profit: fmt(profit),
      marginPct: revenue === 0n ? "0.00" : `${(Number(marginPct) / 100).toFixed(2)}`,
    };
  });
  const tGross = tRevenue - tCogs;
  const tProfit = tGross - tExpenses;
  return {
    from: from ?? null, to: to ?? null, project, projectId,
    rows,
    totals: {
      projects: rows.length,
      revenue: fmt(tRevenue), cogs: fmt(tCogs), grossProfit: fmt(tGross),
      expenses: fmt(tExpenses), profit: fmt(tProfit),
      marginPct: tRevenue === 0n ? "0.00" : `${(Number(tProfit * 10000n / tRevenue) / 100).toFixed(2)}`,
    },
    rule: "Laba per proyek = pendapatan − HPP − beban dari baris jurnal terposting ber-project_id (sumber <> 'CLOSE'); HPP = akun 51% atau nama mengandung 'harga pokok penjualan'/'hpp'.",
  };
}
