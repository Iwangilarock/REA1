import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

async function reverseJournal(
  db: Queryable,
  companyId: string,
  journalId: string,
  opts: { userId?: string | null; memo?: string },
) {
  const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1 AND company_id = $2`,
    [journalId, companyId],
  );
  return postJournal(db, {
    companyId,
    date: new Date().toISOString().slice(0, 10),
    memo: opts.memo ?? "Reversal",
    source: "JV",
    userId: opts.userId ?? null,
    lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
  });
}
import {
  consumeStockFifo,
  divAmount,
  getItemRow,
  getStockState,
  getWarehouseRow,
  insertItemMovement,
  mulAmount,
} from "./inventory.service.js";

function positive(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

async function journalIdBySource(db: Queryable, companyId: string, source: string): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM journals WHERE company_id = $1 AND source = $2 AND status = 'POSTED' ORDER BY created_at DESC LIMIT 1`,
    [companyId, source],
  );
  return r.rows[0]?.id ?? null;
}

export async function itemAverage(db: Queryable, companyId: string, itemId: string): Promise<bigint> {
  const r = await db.query<{ qty: string; value: string }>(
    `SELECT COALESCE(SUM(CASE WHEN type = 'OUT' THEN -qty ELSE qty END),0) AS qty,
            COALESCE(SUM(CASE WHEN type = 'OUT' THEN -amount ELSE amount END),0) AS value
       FROM item_movements WHERE company_id = $1 AND item_id = $2`,
    [companyId, itemId],
  );
  const qty = dec(r.rows[0]?.qty ?? "0");
  const value = dec(r.rows[0]?.value ?? "0");
  return qty > 0n ? divAmount(value, qty) : 0n;
}

// ------------------------------------------------------------------ BOM

export async function createBom(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { itemId?: string; qty?: string | number; lines?: { itemId?: string; qty?: string | number }[] },
) {
  if (!body?.itemId) throw new LedgerError("itemId required", 400);
  const qty = positive(body.qty, "qty");
  const item = await getItemRow(db, ctx.companyId, body.itemId);
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);
  const seen = new Set<string>();
  const lines: { itemId: string; qty: bigint }[] = [];
  for (const l of body.lines) {
    if (!l?.itemId) throw new LedgerError("itemId required per line", 400);
    const lqty = positive(l.qty, "qty");
    const comp = await getItemRow(db, ctx.companyId, l.itemId);
    if (comp.id === item.id) throw new LedgerError("Component cannot be the finished good itself", 400);
    if (seen.has(comp.id)) throw new LedgerError("Duplicate component in BOM", 400);
    seen.add(comp.id);
    lines.push({ itemId: comp.id, qty: lqty });
  }
  const number = await nextNumber(db, ctx.companyId, "BOM", "boms", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO boms (id, company_id, number, item_id, qty, is_active) VALUES ($1,$2,$3,$4,$5,true)`,
    [id, ctx.companyId, number, item.id, fmt(qty)],
  );
  for (const l of lines) {
    await db.query(
      `INSERT INTO bom_lines (id, company_id, bom_id, item_id, qty) VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), ctx.companyId, id, l.itemId, fmt(l.qty)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "bom",
    entityId: id,
    detail: { number },
  });
  return { id, number, itemId: item.id, qty: fmt(qty), is_active: true };
}

export async function listBoms(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT b.id, b.number, b.item_id, i.code AS item_code, i.name AS item_name, b.qty, b.is_active, b.standard_cost, b.created_at
       FROM boms b JOIN items i ON i.id = b.item_id
      WHERE b.company_id = $1 ORDER BY b.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function getBom(db: Queryable, companyId: string, id: string) {
  const r = await db.query<Record<string, unknown>>(
    `SELECT b.id, b.number, b.item_id, i.code AS item_code, i.name AS item_name, b.qty, b.is_active, b.standard_cost, b.created_at
       FROM boms b JOIN items i ON i.id = b.item_id
      WHERE b.id = $1 AND b.company_id = $2`,
    [id, companyId],
  );
  const bom = r.rows[0];
  if (!bom) throw new LedgerError("BOM not found", 404);
  const lines = await db.query(
    `SELECT bl.id, bl.item_id, i.code AS item_code, i.name AS item_name, bl.qty
       FROM bom_lines bl JOIN items i ON i.id = bl.item_id
      WHERE bl.bom_id = $1 AND bl.company_id = $2 ORDER BY i.code`,
    [id, companyId],
  );
  return { ...bom, lines: lines.rows };
}

// ------------------------------------------------------------------ MO

async function getMoRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; bom_id: string; item_id: string; qty: string;
    date: string; status: string; memo: string; created_at: string;
  }>(
    `SELECT id, number, bom_id, item_id, qty, date, status, memo, created_at
       FROM manufacturing_orders WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const mo = r.rows[0];
  if (!mo) throw new LedgerError("Manufacturing order not found", 404);
  return mo;
}

export async function createManufacturingOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date?: string; bomId?: string; qty?: string | number; memo?: string },
) {
  if (!body?.date || !body?.bomId) throw new LedgerError("date and bomId required", 400);
  const qty = positive(body.qty, "qty");
  const bom = await db.query<{ id: string; item_id: string }>(
    `SELECT id, item_id FROM boms WHERE id = $1 AND company_id = $2`,
    [body.bomId, ctx.companyId],
  );
  if (!bom.rows.length) throw new LedgerError("BOM not found", 404);
  const number = await nextNumber(db, ctx.companyId, "MO", "manufacturing_orders", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO manufacturing_orders (id, company_id, number, bom_id, item_id, qty, date, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT',$8)`,
    [id, ctx.companyId, number, bom.rows[0].id, bom.rows[0].item_id, fmt(qty), body.date, body.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "manufacturing_order",
    entityId: id,
    detail: { number },
  });
  return { id, number, bomId: bom.rows[0].id, itemId: bom.rows[0].item_id, qty: fmt(qty), date: body.date, status: "DRAFT", memo: body.memo ?? "" };
}

export async function listManufacturingOrders(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT mo.id, mo.number, mo.bom_id, b.number AS bom_number, mo.item_id, i.code AS item_code,
            i.name AS item_name, mo.qty, mo.date, mo.status, mo.memo, mo.created_at
       FROM manufacturing_orders mo
       JOIN boms b ON b.id = mo.bom_id
       JOIN items i ON i.id = mo.item_id
      WHERE mo.company_id = $1 ORDER BY mo.date DESC, mo.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function getManufacturingOrder(db: Queryable, companyId: string, id: string) {
  const mo = await getMoRow(db, companyId, id);
  const item = await db.query<{ code: string; name: string }>(
    `SELECT code, name FROM items WHERE id = $1 AND company_id = $2`,
    [mo.item_id, companyId],
  );
  const wos = await db.query(
    `SELECT id, number, item_id, qty, date, status, received_qty, variance_amount, closed_at, memo, created_at
       FROM work_orders WHERE company_id = $1 AND mo_id = $2 ORDER BY number`,
    [companyId, id],
  );
  return { ...mo, item_code: item.rows[0]?.code, item_name: item.rows[0]?.name, work_orders: wos.rows };
}

export async function confirmManufacturingOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const mo = await getMoRow(db, ctx.companyId, id);
  if (mo.status !== "DRAFT") throw new LedgerError("Manufacturing order is not DRAFT", 400);
  await db.query(
    `UPDATE manufacturing_orders SET status = 'CONFIRMED' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CONFIRM",
    entity: "manufacturing_order",
    entityId: id,
    detail: { number: mo.number },
  });
  return { id, number: mo.number, status: "CONFIRMED" };
}

export async function voidManufacturingOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const mo = await getMoRow(db, ctx.companyId, id);
  if (mo.status === "VOID") throw new LedgerError("Manufacturing order already void", 400);
  const wo = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM work_orders WHERE company_id = $1 AND mo_id = $2 AND status <> 'VOID'`,
    [ctx.companyId, id],
  );
  if ((wo.rows[0]?.n ?? 0) > 0) throw new LedgerError("Cannot void MO with existing work orders", 400);
  await db.query(
    `UPDATE manufacturing_orders SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "manufacturing_order",
    entityId: id,
    detail: { number: mo.number },
  });
  return { id, number: mo.number, status: "VOID" };
}

// ------------------------------------------------------------------ WO

async function getWoRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; mo_id: string; item_id: string; qty: string; date: string;
    status: string; received_qty: string; variance_amount: string | null; closed_at: string | null;
    due_date: string | null; memo: string; created_at: string;
  }>(
    `SELECT id, number, mo_id, item_id, qty, date, status, received_qty, variance_amount, closed_at, due_date, memo, created_at
       FROM work_orders WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const wo = r.rows[0];
  if (!wo) throw new LedgerError("Work order not found", 404);
  return wo;
}

export async function createWorkOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { moId?: string; date?: string; qty?: string | number; dueDate?: string; memo?: string },
) {
  if (!body?.moId || !body?.date) throw new LedgerError("moId and date required", 400);
  const qty = positive(body.qty, "qty");
  const dueDate = body.dueDate ? optDate(body.dueDate) : undefined;
  const mo = await getMoRow(db, ctx.companyId, body.moId);
  if (mo.status !== "CONFIRMED") throw new LedgerError("Manufacturing order must be CONFIRMED", 400);
  const used = await db.query<{ qty: string }>(
    `SELECT COALESCE(SUM(qty),0) AS qty FROM work_orders
      WHERE company_id = $1 AND mo_id = $2 AND status <> 'VOID'`,
    [ctx.companyId, mo.id],
  );
  const remaining = dec(mo.qty) - dec(used.rows[0]?.qty ?? "0");
  if (qty > remaining) throw new LedgerError("Work order qty exceeds remaining MO qty", 400);
  const number = await nextNumber(db, ctx.companyId, "WO", "work_orders", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO work_orders (id, company_id, number, mo_id, item_id, qty, date, status, due_date, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'OPEN',$8,$9)`,
    [id, ctx.companyId, number, mo.id, mo.item_id, fmt(qty), body.date, dueDate ?? null, body.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "work_order",
    entityId: id,
    detail: { number },
  });
  return { id, number, moId: mo.id, itemId: mo.item_id, qty: fmt(qty), date: body.date, dueDate: dueDate ?? null, status: "OPEN", received_qty: "0.0000", memo: body.memo ?? "" };
}

function optDate(v: string | undefined): string | undefined {
  if (v === undefined || v === "") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new LedgerError("Invalid date", 400);
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    throw new LedgerError("Invalid date", 400);
  }
  return v;
}

export async function listWorkOrders(
  db: Queryable,
  companyId: string,
  filters: { status?: string; itemId?: string; from?: string; to?: string } = {},
) {
  const params: unknown[] = [companyId];
  const where = ["wo.company_id = $1"];
  if (filters.status) { params.push(filters.status); where.push(`wo.status = $${params.length}`); }
  if (filters.itemId) { params.push(filters.itemId); where.push(`wo.item_id = $${params.length}`); }
  const from = optDate(filters.from);
  const to = optDate(filters.to);
  if (from) { params.push(from); where.push(`wo.date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`wo.date <= $${params.length}`); }
  const r = await db.query(
    `SELECT wo.id, wo.number, wo.mo_id, mo.number AS mo_number, wo.item_id, i.code AS item_code,
            i.name AS item_name, wo.qty, wo.date, wo.due_date, wo.status, wo.received_qty, wo.variance_amount,
            wo.closed_at, wo.memo, wo.created_at
       FROM work_orders wo
       JOIN manufacturing_orders mo ON mo.id = wo.mo_id
       JOIN items i ON i.id = wo.item_id
      WHERE ${where.join(" AND ")} ORDER BY wo.date DESC, wo.number DESC`,
    params,
  );
  return { data: r.rows };
}

export async function getWorkOrderHistory(db: Queryable, companyId: string, id: string) {
  const wo = await getWoRow(db, companyId, id);
  const item = await db.query<{ code: string; name: string }>(
    `SELECT code, name FROM items WHERE id = $1 AND company_id = $2`,
    [wo.item_id, companyId],
  );
  const issues = await db.query<{ id: string; number: string; date: string; total_cost: string; status: string }>(
    `SELECT id, number, date::text AS date, total_cost, status FROM material_issues
      WHERE company_id = $1 AND wo_id = $2 ORDER BY date, number`,
    [companyId, id],
  );
  const allocations = await db.query<{ id: string; number: string; date: string; amount: string; status: string }>(
    `SELECT id, number, date::text AS date, amount, status FROM cost_allocations
      WHERE company_id = $1 AND wo_id = $2 ORDER BY date, number`,
    [companyId, id],
  );
  const receipts = await db.query<{
    id: string; number: string; date: string; qty: string; unit_cost: string; amount: string; status: string;
  }>(
    `SELECT id, number, date::text AS date, qty, unit_cost, amount, status FROM finished_goods_receipts
      WHERE company_id = $1 AND wo_id = $2 ORDER BY date, number`,
    [companyId, id],
  );

  const typeOrder: Record<string, number> = { MATERIAL_ISSUE: 0, COST_ALLOCATION: 1, FINISHED_GOODS: 2 };
  const timeline: { type: string; number: string; date: string; amount: string }[] = [
    { type: "WO_CREATED", number: wo.number, date: wo.date, amount: "0.0000" },
    ...issues.rows.map((m) => ({ type: "MATERIAL_ISSUE", number: m.number, date: m.date, amount: fmt(dec(m.total_cost)) })),
    ...allocations.rows.map((a) => ({ type: "COST_ALLOCATION", number: a.number, date: a.date, amount: fmt(dec(a.amount)) })),
    ...receipts.rows.map((f) => ({ type: "FINISHED_GOODS", number: f.number, date: f.date, amount: fmt(dec(f.amount)) })),
  ];
  timeline.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    const ta = a.type === "WO_CREATED" ? -1 : typeOrder[a.type];
    const tb = b.type === "WO_CREATED" ? -1 : typeOrder[b.type];
    return ta - tb;
  });

  return {
    id: wo.id,
    number: wo.number,
    status: wo.status,
    itemCode: item.rows[0]?.code ?? "",
    itemName: item.rows[0]?.name ?? "",
    qty: fmt(dec(wo.qty)),
    receivedQty: fmt(dec(wo.received_qty)),
    materialIssues: issues.rows.map((m) => ({
      id: m.id, number: m.number, date: m.date, totalCost: fmt(dec(m.total_cost)), status: m.status,
    })),
    costAllocations: allocations.rows.map((a) => ({
      id: a.id, number: a.number, date: a.date, amount: fmt(dec(a.amount)), status: a.status,
    })),
    finishedGoods: receipts.rows.map((f) => ({
      id: f.id, number: f.number, date: f.date, qty: fmt(dec(f.qty)), unitCost: fmt(dec(f.unit_cost)),
      amount: fmt(dec(f.amount)), status: f.status,
    })),
    timeline,
  };
}

export async function getWorkOrder(db: Queryable, companyId: string, id: string) {
  const wo = await getWoRow(db, companyId, id);
  const issues = await db.query(
    `SELECT id, number, date, warehouse_id, total_cost, status, memo FROM material_issues
      WHERE company_id = $1 AND wo_id = $2 ORDER BY number`,
    [companyId, id],
  );
  const allocations = await db.query(
    `SELECT id, number, date, amount, credit_account_id, status, memo FROM cost_allocations
      WHERE company_id = $1 AND wo_id = $2 ORDER BY number`,
    [companyId, id],
  );
  const receipts = await db.query(
    `SELECT id, number, date, warehouse_id, qty, unit_cost, amount, status, memo FROM finished_goods_receipts
      WHERE company_id = $1 AND wo_id = $2 ORDER BY number`,
    [companyId, id],
  );
  return { ...wo, material_issues: issues.rows, cost_allocations: allocations.rows, finished_goods_receipts: receipts.rows };
}

// ---------------------------------------------------- Material issue (MS)

export async function createMaterialIssue(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    woId?: string;
    date?: string;
    warehouseId?: string;
    memo?: string;
    lines?: { itemId?: string; qty?: string | number }[];
  },
) {
  if (!body?.woId || !body?.date || !body?.warehouseId) {
    throw new LedgerError("woId, date and warehouseId required", 400);
  }
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);
  const wo = await getWoRow(db, ctx.companyId, body.woId);
  if (wo.status !== "OPEN") throw new LedgerError("Work order must be OPEN", 400);
  const warehouse = await getWarehouseRow(db, ctx.companyId, body.warehouseId);

  const stockCache = new Map<string, bigint>();
  const prepared: { itemId: string; qty: bigint; unitCost: bigint; amount: bigint }[] = [];
  for (const l of body.lines) {
    if (!l?.itemId) throw new LedgerError("itemId required per line", 400);
    const qty = positive(l.qty, "qty");
    const item = await getItemRow(db, ctx.companyId, l.itemId);
    let available = stockCache.get(item.id);
    if (available === undefined) {
      available = (await getStockState(db, ctx.companyId, item.id, warehouse.id)).qty;
    }
    if (qty > available) {
      throw new LedgerError(`Insufficient stock for item ${item.code}; available ${fmt(available)}, requested ${fmt(qty)}`, 400);
    }
    stockCache.set(item.id, available - qty);
    if (item.cost_method === "FIFO") {
      const fifo = await consumeStockFifo(db, ctx.companyId, item.id, warehouse.id, qty);
      prepared.push({ itemId: item.id, qty, unitCost: divAmount(fifo.totalCost, qty), amount: fifo.totalCost });
    } else {
      const unitCost = await itemAverage(db, ctx.companyId, item.id);
      prepared.push({ itemId: item.id, qty, unitCost, amount: mulAmount(qty, unitCost) });
    }
  }
  const totalCost = prepared.reduce((acc, l) => acc + l.amount, 0n);
  const number = await nextNumber(db, ctx.companyId, "MS", "material_issues", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO material_issues (id, company_id, number, wo_id, warehouse_id, date, total_cost, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'POSTED',$8)`,
    [id, ctx.companyId, number, wo.id, warehouse.id, body.date, fmt(totalCost), body.memo ?? ""],
  );
  for (const l of prepared) {
    await db.query(
      `INSERT INTO material_issue_lines (id, company_id, issue_id, item_id, qty, unit_cost, amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), ctx.companyId, id, l.itemId, fmt(l.qty), fmt(l.unitCost), fmt(l.amount)],
    );
    await insertItemMovement(db, {
      companyId: ctx.companyId,
      itemId: l.itemId,
      warehouseId: warehouse.id,
      type: "OUT",
      date: body.date,
      qty: l.qty,
      unitCost: l.unitCost,
      amount: l.amount,
      refType: "MS",
      refId: id,
      memo: number,
    });
  }
  if (totalCost > 0n) {
    const wipAccount = await wipAccountId(db, ctx.companyId);
    const invAccount = await accountIdByCode(db, ctx.companyId, "1300");
    await postJournal(db, {
      companyId: ctx.companyId,
      date: body.date,
      memo: body.memo || `Pengambilan bahan ${number}`,
      source: number,
      userId: ctx.userId,
      lines: [
        { accountId: wipAccount, debit: fmt(totalCost) },
        { accountId: invAccount, credit: fmt(totalCost) },
      ],
    });
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "material_issue",
    entityId: id,
    detail: { number, totalCost: fmt(totalCost) },
  });
  return {
    id,
    number,
    woId: wo.id,
    warehouseId: warehouse.id,
    date: body.date,
    total_cost: fmt(totalCost),
    status: "POSTED",
    memo: body.memo ?? "",
    lines: prepared.map((l) => ({ item_id: l.itemId, qty: fmt(l.qty), unit_cost: fmt(l.unitCost), amount: fmt(l.amount) })),
  };
}

export async function listMaterialIssues(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT mi.id, mi.number, mi.wo_id, wo.number AS wo_number, mi.warehouse_id, w.name AS warehouse_name,
            mi.date, mi.total_cost, mi.status, mi.memo, mi.created_at
       FROM material_issues mi
       JOIN work_orders wo ON wo.id = mi.wo_id
       JOIN warehouses w ON w.id = mi.warehouse_id
      WHERE mi.company_id = $1 ORDER BY mi.date DESC, mi.number DESC`,
    [companyId],
  );
  const data = [];
  for (const row of r.rows as Record<string, unknown>[]) {
    const lines = await db.query(
      `SELECT ml.item_id, i.code AS item_code, i.name AS item_name, ml.qty, ml.unit_cost, ml.amount
         FROM material_issue_lines ml JOIN items i ON i.id = ml.item_id
        WHERE ml.issue_id = $1 AND ml.company_id = $2 ORDER BY i.code`,
      [row.id, companyId],
    );
    data.push({ ...row, lines: lines.rows });
  }
  return { data };
}

// --------------------------------------------- Cost allocation (CDT)

async function wipAccountId(db: Queryable, companyId: string): Promise<string> {
  const pref = await getModulePreferenceValues(db, companyId, "manufacturing");
  return accountIdByCode(db, companyId, String(pref.wipAccount || "1350"));
}

async function resolveCostCreditAccount(db: Queryable, companyId: string, creditAccountId?: string): Promise<string> {
  if (creditAccountId) {
    const acc = await db.query<{ id: string; is_active: boolean }>(
      `SELECT id, is_active FROM accounts WHERE id = $1 AND company_id = $2`,
      [creditAccountId, companyId],
    );
    if (!acc.rows.length || !acc.rows[0].is_active) {
      throw new LedgerError("Credit account not found or inactive", 400);
    }
    return acc.rows[0].id;
  }
  return accountIdByCode(db, companyId, "5210");
}

export async function createCostAllocation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { woId?: string; date?: string; amount?: string | number; creditAccountId?: string; memo?: string },
) {
  if (!body?.woId || !body?.date) throw new LedgerError("woId and date required", 400);
  const amount = positive(body.amount, "amount");
  const wo = await getWoRow(db, ctx.companyId, body.woId);
  if (wo.status !== "OPEN") throw new LedgerError("Work order must be OPEN", 400);
  const creditAccountId = await resolveCostCreditAccount(db, ctx.companyId, body.creditAccountId);
  const number = await nextNumber(db, ctx.companyId, "CDT", "cost_allocations", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO cost_allocations (id, company_id, number, wo_id, date, amount, credit_account_id, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'POSTED',$8)`,
    [id, ctx.companyId, number, wo.id, body.date, fmt(amount), creditAccountId, body.memo ?? ""],
  );
  const wipAccount = await wipAccountId(db, ctx.companyId);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo || `Alokasi biaya ${number}`,
    source: number,
    userId: ctx.userId,
    lines: [
      { accountId: wipAccount, debit: fmt(amount) },
      { accountId: creditAccountId, credit: fmt(amount) },
    ],
  });
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "cost_allocation",
    entityId: id,
    detail: { number, amount: fmt(amount), journal: journal.number },
  });
  return {
    id,
    number,
    woId: wo.id,
    date: body.date,
    amount: fmt(amount),
    creditAccountId,
    status: "POSTED",
    journalId: journal.id,
    journalNumber: journal.number,
    memo: body.memo ?? "",
  };
}

export async function listCostAllocations(
  db: Queryable,
  companyId: string,
  filters: { kind?: string } = {},
) {
  const params: unknown[] = [companyId];
  const where = ["ca.company_id = $1"];
  if (filters.kind) {
    if (filters.kind !== "OVERHEAD" && filters.kind !== "SUBCON") throw new LedgerError("Invalid kind", 400);
    params.push(filters.kind);
    where.push(`ca.kind = $${params.length}`);
  }
  const r = await db.query(
    `SELECT ca.id, ca.number, ca.wo_id, wo.number AS wo_number, ca.date, ca.amount, ca.kind, ca.vendor_name,
            ca.credit_account_id, a.code AS credit_account_code, a.name AS credit_account_name,
            ca.status, ca.memo, ca.created_at
       FROM cost_allocations ca
       JOIN work_orders wo ON wo.id = ca.wo_id
       JOIN accounts a ON a.id = ca.credit_account_id
      WHERE ${where.join(" AND ")} ORDER BY ca.date DESC, ca.number DESC`,
    params,
  );
  return { data: r.rows };
}

// ----------------------------------- Finished goods receipt (FGS)

async function standardUnitCost(db: Queryable, companyId: string, woId: string): Promise<bigint> {
  const mo = await db.query<{ bom_id: string; standard_cost: string | null }>(
    `SELECT mo.bom_id, b.standard_cost FROM work_orders wo
       JOIN manufacturing_orders mo ON mo.id = wo.mo_id
       JOIN boms b ON b.id = mo.bom_id
      WHERE wo.id = $1 AND wo.company_id = $2`,
    [woId, companyId],
  );
  const bomId = mo.rows[0]?.bom_id;
  if (!bomId) throw new LedgerError("BOM not found for work order", 404);
  const explicit = mo.rows[0]?.standard_cost;
  if (explicit !== null && explicit !== undefined) return dec(explicit);
  const bom = await db.query<{ qty: string }>(
    `SELECT qty FROM boms WHERE id = $1 AND company_id = $2`,
    [bomId, companyId],
  );
  const bomQty = dec(bom.rows[0]?.qty ?? "1");
  const lines = await db.query<{ item_id: string; qty: string }>(
    `SELECT item_id, qty FROM bom_lines WHERE bom_id = $1 AND company_id = $2`,
    [bomId, companyId],
  );
  let unit = 0n;
  for (const l of lines.rows) {
    const avg = await itemAverage(db, companyId, l.item_id);
    const ratio = divAmount(dec(l.qty), bomQty);
    unit += mulAmount(ratio, avg);
  }
  return unit;
}

export async function createFinishedGoodsReceipt(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { woId?: string; warehouseId?: string; date?: string; qty?: string | number; memo?: string },
) {
  if (!body?.woId || !body?.warehouseId || !body?.date) {
    throw new LedgerError("woId, warehouseId and date required", 400);
  }
  const qty = positive(body.qty, "qty");
  const wo = await getWoRow(db, ctx.companyId, body.woId);
  if (wo.status !== "OPEN") throw new LedgerError("Work order must be OPEN", 400);
  const warehouse = await getWarehouseRow(db, ctx.companyId, body.warehouseId);
  const received = dec(wo.received_qty);
  if (received + qty > dec(wo.qty)) {
    throw new LedgerError("Received qty exceeds work order qty", 400);
  }
  const unitCost = await standardUnitCost(db, ctx.companyId, wo.id);
  const amount = mulAmount(qty, unitCost);
  const number = await nextNumber(db, ctx.companyId, "FGS", "finished_goods_receipts", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO finished_goods_receipts
       (id, company_id, number, wo_id, warehouse_id, date, qty, unit_cost, amount, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'POSTED',$10)`,
    [id, ctx.companyId, number, wo.id, warehouse.id, body.date, fmt(qty), fmt(unitCost), fmt(amount), body.memo ?? ""],
  );
  let journalId: string | null = null;
  let journalNumber: string | null = null;
  if (amount > 0n) {
    const invAccount = await accountIdByCode(db, ctx.companyId, "1300");
    const wipAccount = await wipAccountId(db, ctx.companyId);
    const journal = await postJournal(db, {
      companyId: ctx.companyId,
      date: body.date,
      memo: body.memo || `Penerimaan barang jadi ${number}`,
      source: number,
      userId: ctx.userId,
      lines: [
        { accountId: invAccount, debit: fmt(amount) },
        { accountId: wipAccount, credit: fmt(amount) },
      ],
    });
    journalId = journal.id;
    journalNumber = journal.number;
  }
  await insertItemMovement(db, {
    companyId: ctx.companyId,
    itemId: wo.item_id,
    warehouseId: warehouse.id,
    type: "IN",
    date: body.date,
    qty,
    unitCost,
    amount,
    refType: "FGS",
    refId: id,
    journalId,
    memo: number,
  });
  await db.query(
    `UPDATE work_orders SET received_qty = $1 WHERE id = $2 AND company_id = $3`,
    [fmt(received + qty), wo.id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "finished_goods_receipt",
    entityId: id,
    detail: { number, qty: fmt(qty), amount: fmt(amount), journal: journalNumber },
  });
  return {
    id,
    number,
    woId: wo.id,
    warehouseId: warehouse.id,
    date: body.date,
    qty: fmt(qty),
    unit_cost: fmt(unitCost),
    amount: fmt(amount),
    status: "POSTED",
    received_qty: fmt(received + qty),
    journalId,
    journalNumber,
    memo: body.memo ?? "",
  };
}

export async function listFinishedGoodsReceipts(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT fg.id, fg.number, fg.wo_id, wo.number AS wo_number, fg.warehouse_id, w.name AS warehouse_name,
            fg.date, fg.qty, fg.unit_cost, fg.amount, fg.status, fg.memo, fg.created_at
       FROM finished_goods_receipts fg
       JOIN work_orders wo ON wo.id = fg.wo_id
       JOIN warehouses w ON w.id = fg.warehouse_id
      WHERE fg.company_id = $1 ORDER BY fg.date DESC, fg.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

// -------------------------------------------------------- Close WO

export async function closeWorkOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  opts: { date?: string } = {},
) {
  const wo = await getWoRow(db, ctx.companyId, id);
  if (wo.status !== "OPEN") throw new LedgerError("Work order must be OPEN", 400);
  if (dec(wo.received_qty) !== dec(wo.qty)) {
    throw new LedgerError("Received qty does not match work order qty", 400);
  }
  const ms = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total_cost),0) AS total FROM material_issues
      WHERE company_id = $1 AND wo_id = $2 AND status = 'POSTED'`,
    [ctx.companyId, wo.id],
  );
  const cdt = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount),0) AS total FROM cost_allocations
      WHERE company_id = $1 AND wo_id = $2 AND status = 'POSTED'`,
    [ctx.companyId, wo.id],
  );
  const fgs = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount),0) AS total FROM finished_goods_receipts
      WHERE company_id = $1 AND wo_id = $2 AND status = 'POSTED'`,
    [ctx.companyId, wo.id],
  );
  const wipBalance =
    dec(ms.rows[0]?.total ?? "0") + dec(cdt.rows[0]?.total ?? "0") - dec(fgs.rows[0]?.total ?? "0");
  const variance = wipBalance;
  let journalNumber: string | null = null;
  if (variance !== 0n) {
    const pref = await getModulePreferenceValues(db, ctx.companyId, "manufacturing");
    const wipAccount = await wipAccountId(db, ctx.companyId);
    const varianceAccount = await accountIdByCode(db, ctx.companyId, String(pref.varianceAccount || "5320"));
    const abs = variance < 0n ? -variance : variance;
    const journal = await postJournal(db, {
      companyId: ctx.companyId,
      date: opts.date ?? new Date().toISOString().slice(0, 10),
      memo: `Tutup WO ${wo.number}`,
      source: wo.number,
      userId: ctx.userId,
      lines:
        variance > 0n
          ? [
              { accountId: varianceAccount, debit: fmt(abs) },
              { accountId: wipAccount, credit: fmt(abs) },
            ]
          : [
              { accountId: wipAccount, debit: fmt(abs) },
              { accountId: varianceAccount, credit: fmt(abs) },
            ],
    });
    journalNumber = journal.number;
  }
  await db.query(
    `UPDATE work_orders SET status = 'CLOSED', variance_amount = $1, closed_at = now()
      WHERE id = $2 AND company_id = $3`,
    [fmt(variance), wo.id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CLOSE",
    entity: "work_order",
    entityId: wo.id,
    detail: { number: wo.number, variance: fmt(variance), journal: journalNumber },
  });
  return {
    id: wo.id,
    number: wo.number,
    status: "CLOSED",
    received_qty: wo.received_qty,
    variance_amount: fmt(variance),
    journalNumber,
  };
}

// -------------------------------------------------------- Void docs

async function voidDocGuard(db: Queryable, companyId: string, woId: string): Promise<void> {
  const wo = await getWoRow(db, companyId, woId);
  if (wo.status === "CLOSED") throw new LedgerError("Work order is already CLOSED", 400);
}

export async function voidMaterialIssue(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{
    id: string; number: string; wo_id: string; warehouse_id: string; date: string; status: string;
  }>(
    `SELECT id, number, wo_id, warehouse_id, date, status FROM material_issues WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const mi = r.rows[0];
  if (!mi) throw new LedgerError("Material issue not found", 404);
  if (mi.status === "VOID") throw new LedgerError("Material issue already void", 400);
  await voidDocGuard(db, ctx.companyId, mi.wo_id);
  const journalId = await journalIdBySource(db, ctx.companyId, mi.number);
  let reversalNumber: string | null = null;
  if (journalId) {
    const rev = await reverseJournal(db, ctx.companyId, journalId, {
      userId: ctx.userId,
      memo: `Reversal of material issue ${mi.number}`,
    });
    reversalNumber = rev.number;
  }
  const lines = await db.query<{ item_id: string; qty: string; unit_cost: string; amount: string }>(
    `SELECT item_id, qty, unit_cost, amount FROM material_issue_lines WHERE issue_id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  for (const l of lines.rows) {
    await insertItemMovement(db, {
      companyId: ctx.companyId,
      itemId: l.item_id,
      warehouseId: mi.warehouse_id,
      type: "IN",
      date: mi.date,
      qty: dec(l.qty),
      unitCost: dec(l.unit_cost),
      amount: dec(l.amount),
      refType: "MS-VOID",
      refId: id,
      memo: mi.number,
    });
  }
  await db.query(`UPDATE material_issues SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "material_issue",
    entityId: id,
    detail: { number: mi.number, reversal: reversalNumber },
  });
  return { id, number: mi.number, status: "VOID", reversalNumber };
}

export async function voidCostAllocation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; number: string; wo_id: string; status: string }>(
    `SELECT id, number, wo_id, status FROM cost_allocations WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const ca = r.rows[0];
  if (!ca) throw new LedgerError("Cost allocation not found", 404);
  if (ca.status === "VOID") throw new LedgerError("Cost allocation already void", 400);
  await voidDocGuard(db, ctx.companyId, ca.wo_id);
  const journalId = await journalIdBySource(db, ctx.companyId, ca.number);
  let reversalNumber: string | null = null;
  if (journalId) {
    const rev = await reverseJournal(db, ctx.companyId, journalId, {
      userId: ctx.userId,
      memo: `Reversal of cost allocation ${ca.number}`,
    });
    reversalNumber = rev.number;
  }
  await db.query(`UPDATE cost_allocations SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "cost_allocation",
    entityId: id,
    detail: { number: ca.number, reversal: reversalNumber },
  });
  return { id, number: ca.number, status: "VOID", reversalNumber };
}

export async function voidFinishedGoodsReceipt(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{
    id: string; number: string; wo_id: string; warehouse_id: string; date: string; qty: string;
    unit_cost: string; amount: string; status: string;
  }>(
    `SELECT id, number, wo_id, warehouse_id, date, qty, unit_cost, amount, status
       FROM finished_goods_receipts WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const fg = r.rows[0];
  if (!fg) throw new LedgerError("Finished goods receipt not found", 404);
  if (fg.status === "VOID") throw new LedgerError("Finished goods receipt already void", 400);
  await voidDocGuard(db, ctx.companyId, fg.wo_id);
  const journalId = await journalIdBySource(db, ctx.companyId, fg.number);
  let reversalNumber: string | null = null;
  if (journalId) {
    const rev = await reverseJournal(db, ctx.companyId, journalId, {
      userId: ctx.userId,
      memo: `Reversal of finished goods receipt ${fg.number}`,
    });
    reversalNumber = rev.number;
  }
  const wo = await getWoRow(db, ctx.companyId, fg.wo_id);
  await insertItemMovement(db, {
    companyId: ctx.companyId,
    itemId: wo.item_id,
    warehouseId: fg.warehouse_id,
    type: "OUT",
    date: fg.date,
    qty: dec(fg.qty),
    unitCost: dec(fg.unit_cost),
    amount: dec(fg.amount),
    refType: "FGS-VOID",
    refId: id,
    memo: fg.number,
  });
  await db.query(
    `UPDATE finished_goods_receipts SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await db.query(
    `UPDATE work_orders SET received_qty = $1 WHERE id = $2 AND company_id = $3`,
    [fmt(dec(wo.received_qty) - dec(fg.qty)), wo.id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "finished_goods_receipt",
    entityId: id,
    detail: { number: fg.number, reversal: reversalNumber },
  });
  return { id, number: fg.number, status: "VOID", reversalNumber };
}


// ------------------------------------------------ F31: standard cost, subkon, laporan

export async function setBomStandardCost(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { standardCost?: string | number },
) {
  if (body?.standardCost === undefined || body?.standardCost === null || body?.standardCost === "") {
    throw new LedgerError("standardCost required", 400);
  }
  const cost = dec(body.standardCost);
  if (cost < 0n) throw new LedgerError("standardCost cannot be negative", 400);
  const bom = await db.query<{ id: string; number: string }>(
    `SELECT id, number FROM boms WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!bom.rows.length) throw new LedgerError("BOM not found", 404);
  await db.query(`UPDATE boms SET standard_cost = $1 WHERE id = $2 AND company_id = $3`, [
    fmt(cost),
    id,
    ctx.companyId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "bom",
    entityId: id,
    detail: { number: bom.rows[0].number, standardCost: fmt(cost) },
  });
  return { id, number: bom.rows[0].number, standardCost: fmt(cost) };
}

export async function createSubcontractCost(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    woId?: string;
    date?: string;
    amount?: string | number;
    vendorName?: string;
    creditAccountId?: string;
    memo?: string;
  },
) {
  if (!body?.woId || !body?.date) throw new LedgerError("woId and date required", 400);
  const amount = positive(body.amount, "amount");
  const vendorName = (body.vendorName ?? "").trim();
  if (!vendorName) throw new LedgerError("vendorName required", 400);
  const wo = await getWoRow(db, ctx.companyId, body.woId);
  if (wo.status !== "OPEN") throw new LedgerError("Work order must be OPEN", 400);
  const creditAccountId = await resolveCostCreditAccount(db, ctx.companyId, body.creditAccountId);
  const number = await nextNumber(db, ctx.companyId, "SUB", "cost_allocations", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO cost_allocations (id, company_id, number, wo_id, date, amount, credit_account_id, status, kind, vendor_name, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'POSTED','SUBCON',$8,$9)`,
    [id, ctx.companyId, number, wo.id, body.date, fmt(amount), creditAccountId, vendorName, body.memo ?? ""],
  );
  const wipAccount = await accountIdByCode(db, ctx.companyId, "1350");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo || `Subkon biaya produksi ${number}`,
    source: number,
    userId: ctx.userId,
    lines: [
      { accountId: wipAccount, debit: fmt(amount) },
      { accountId: creditAccountId, credit: fmt(amount) },
    ],
  });
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "subcontract_cost",
    entityId: id,
    detail: { number, amount: fmt(amount), vendorName, journal: journal.number },
  });
  return {
    id,
    number,
    woId: wo.id,
    date: body.date,
    amount: fmt(amount),
    vendorName,
    kind: "SUBCON",
    creditAccountId,
    status: "POSTED",
    journalId: journal.id,
    journalNumber: journal.number,
    memo: body.memo ?? "",
  };
}

export async function productionVarianceReport(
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
    id: string; number: string; date: string; status: string; item_code: string; item_name: string;
    qty: string; received_qty: string; material_cost: string; allocated_cost: string;
  }>(
    `SELECT wo.id, wo.number, wo.date::text AS date, wo.status, i.code AS item_code, i.name AS item_name,
            wo.qty, wo.received_qty,
            COALESCE((SELECT SUM(mi.total_cost) FROM material_issues mi
                       WHERE mi.company_id = wo.company_id AND mi.wo_id = wo.id AND mi.status = 'POSTED'), 0) AS material_cost,
            COALESCE((SELECT SUM(ca.amount) FROM cost_allocations ca
                       WHERE ca.company_id = wo.company_id AND ca.wo_id = wo.id AND ca.status = 'POSTED'), 0) AS allocated_cost
       FROM work_orders wo
       JOIN items i ON i.id = wo.item_id
      WHERE ${where.join(" AND ")}
      ORDER BY wo.date, wo.number`,
    params,
  );
  let tActual = 0n, tStandard = 0n, tVariance = 0n, tQty = 0n;
  const rows: Record<string, unknown>[] = [];
  for (const row of r.rows) {
    const receivedQty = dec(row.received_qty);
    const actualCost = dec(row.material_cost) + dec(row.allocated_cost);
    const standardUnit = await standardUnitCost(db, companyId, row.id);
    const standardCost = mulAmount(receivedQty, standardUnit);
    const variance = actualCost - standardCost;
    tActual += actualCost;
    tStandard += standardCost;
    tVariance += variance;
    tQty += receivedQty;
    rows.push({
      woId: row.id,
      number: row.number,
      date: row.date,
      status: row.status,
      itemCode: row.item_code,
      itemName: row.item_name,
      qty: fmt(dec(row.qty)),
      receivedQty: fmt(receivedQty),
      actualCost: fmt(actualCost),
      standardUnitCost: fmt(standardUnit),
      standardCost: fmt(standardCost),
      variance: fmt(variance),
      variancePerUnit: fmt(receivedQty > 0n ? divAmount(variance, receivedQty) : 0n),
      result: variance > 0n ? "UNFAVORABLE" : variance < 0n ? "FAVORABLE" : "NONE",
    });
  }
  return {
    from: from ?? null,
    to: to ?? null,
    rows,
    totals: {
      receivedQty: fmt(tQty),
      actualCost: fmt(tActual),
      standardCost: fmt(tStandard),
      variance: fmt(tVariance),
      result: tVariance > 0n ? "UNFAVORABLE" : tVariance < 0n ? "FAVORABLE" : "NONE",
    },
  };
}

export async function productionScheduleReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const today = new Date().toISOString().slice(0, 10);
  const params: unknown[] = [companyId];
  const where = ["wo.company_id = $1", "wo.status <> 'VOID'"];
  if (from) { params.push(from); where.push(`wo.date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`wo.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; mo_number: string; date: string; due_date: string | null; status: string;
    item_code: string; item_name: string; qty: string; received_qty: string;
  }>(
    `SELECT wo.id, wo.number, mo.number AS mo_number, wo.date::text AS date, wo.due_date::text AS due_date,
            wo.status, i.code AS item_code, i.name AS item_name, wo.qty, wo.received_qty
       FROM work_orders wo
       JOIN manufacturing_orders mo ON mo.id = wo.mo_id
       JOIN items i ON i.id = wo.item_id
      WHERE ${where.join(" AND ")}
      ORDER BY COALESCE(wo.due_date, wo.date), wo.number`,
    params,
  );
  let tPlanned = 0n, tReceived = 0n;
  const rows = r.rows.map((row) => {
    const qty = dec(row.qty);
    const received = dec(row.received_qty);
    const effectiveDue = row.due_date ?? row.date;
    tPlanned += qty;
    tReceived += received;
    return {
      woId: row.id,
      number: row.number,
      moNumber: row.mo_number,
      date: row.date,
      dueDate: row.due_date,
      effectiveDue,
      status: row.status,
      itemCode: row.item_code,
      itemName: row.item_name,
      qty: fmt(qty),
      receivedQty: fmt(received),
      remainingQty: fmt(qty - received),
      progressPct: fmt(divAmount(received * 100n, qty)),
      overdue: row.status === "OPEN" && effectiveDue < today,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    today,
    rows,
    totals: { plannedQty: fmt(tPlanned), receivedQty: fmt(tReceived), remainingQty: fmt(tPlanned - tReceived) },
  };
}

export async function materialFulfillment(db: Queryable, companyId: string, woId: string) {
  const wo = await getWoRow(db, companyId, woId);
  const bom = await db.query<{ bom_id: string; bom_qty: string }>(
    `SELECT mo.bom_id, b.qty AS bom_qty FROM work_orders wo
       JOIN manufacturing_orders mo ON mo.id = wo.mo_id
       JOIN boms b ON b.id = mo.bom_id
      WHERE wo.id = $1 AND wo.company_id = $2`,
    [woId, companyId],
  );
  if (!bom.rows.length) throw new LedgerError("BOM not found for work order", 404);
  const bomQty = dec(bom.rows[0].bom_qty);
  const lines = await db.query<{ item_id: string; code: string; name: string; qty: string }>(
    `SELECT bl.item_id, i.code, i.name, bl.qty FROM bom_lines bl
       JOIN items i ON i.id = bl.item_id
      WHERE bl.bom_id = $1 AND bl.company_id = $2 ORDER BY i.code`,
    [bom.rows[0].bom_id, companyId],
  );
  let totalEstimated = 0n;
  let shortageCount = 0;
  const rows: Record<string, unknown>[] = [];
  for (const l of lines.rows) {
    const required = mulAmount(divAmount(dec(l.qty), bomQty), dec(wo.qty));
    const stock = await db.query<{ qty: string }>(
      `SELECT COALESCE(SUM(CASE WHEN type = 'OUT' THEN -qty ELSE qty END),0) AS qty
         FROM item_movements WHERE company_id = $1 AND item_id = $2`,
      [companyId, l.item_id],
    );
    const issued = await db.query<{ qty: string }>(
      `SELECT COALESCE(SUM(mil.qty),0) AS qty FROM material_issue_lines mil
         JOIN material_issues mi ON mi.id = mil.issue_id
        WHERE mil.company_id = $1 AND mi.wo_id = $2 AND mi.status = 'POSTED' AND mil.item_id = $3`,
      [companyId, woId, l.item_id],
    );
    const stockQty = dec(stock.rows[0]?.qty ?? "0");
    const issuedQty = dec(issued.rows[0]?.qty ?? "0");
    const unitCost = await itemAverage(db, companyId, l.item_id);
    const shortage = stockQty < required ? required - stockQty : 0n;
    const estimatedCost = mulAmount(required, unitCost);
    totalEstimated += estimatedCost;
    if (shortage > 0n) shortageCount++;
    rows.push({
      itemId: l.item_id,
      code: l.code,
      name: l.name,
      requiredQty: fmt(required),
      stockQty: fmt(stockQty),
      issuedQty: fmt(issuedQty),
      shortageQty: fmt(shortage),
      unitCost: fmt(unitCost),
      estimatedCost: fmt(estimatedCost),
      sufficient: shortage === 0n,
    });
  }
  return {
    woId: wo.id,
    number: wo.number,
    itemId: wo.item_id,
    qty: fmt(dec(wo.qty)),
    dueDate: wo.due_date,
    rows,
    totals: { estimatedCost: fmt(totalEstimated), shortageCount, allSufficient: shortageCount === 0 },
  };
}

export async function workOrderMonitorReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const today = new Date().toISOString().slice(0, 10);
  const params: unknown[] = [companyId];
  const where = ["wo.company_id = $1", "wo.status <> 'VOID'"];
  if (from) { params.push(from); where.push(`wo.date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`wo.date <= $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string; due_date: string | null; status: string;
    item_code: string; item_name: string; qty: string; received_qty: string;
    material_cost: string; allocated_cost: string; fg_amount: string;
  }>(
    `SELECT wo.id, wo.number, wo.date::text AS date, wo.due_date::text AS due_date, wo.status,
            i.code AS item_code, i.name AS item_name, wo.qty, wo.received_qty,
            COALESCE((SELECT SUM(mi.total_cost) FROM material_issues mi
                       WHERE mi.company_id = wo.company_id AND mi.wo_id = wo.id AND mi.status = 'POSTED'), 0) AS material_cost,
            COALESCE((SELECT SUM(ca.amount) FROM cost_allocations ca
                       WHERE ca.company_id = wo.company_id AND ca.wo_id = wo.id AND ca.status = 'POSTED'), 0) AS allocated_cost,
            COALESCE((SELECT SUM(fg.amount) FROM finished_goods_receipts fg
                       WHERE fg.company_id = wo.company_id AND fg.wo_id = wo.id AND fg.status = 'POSTED'), 0) AS fg_amount
       FROM work_orders wo
       JOIN items i ON i.id = wo.item_id
      WHERE ${where.join(" AND ")}
      ORDER BY COALESCE(wo.due_date, wo.date), wo.number`,
    params,
  );
  let openCount = 0, closedCount = 0, overdueCount = 0, tOpenQty = 0n, tWip = 0n;
  const rows = r.rows.map((row) => {
    const qty = dec(row.qty);
    const received = dec(row.received_qty);
    const wip = dec(row.material_cost) + dec(row.allocated_cost) - dec(row.fg_amount);
    const effectiveDue = row.due_date ?? row.date;
    const overdue = row.status === "OPEN" && effectiveDue < today;
    if (row.status === "OPEN") { openCount++; tOpenQty += qty - received; tWip += wip; }
    if (row.status === "CLOSED") closedCount++;
    if (overdue) overdueCount++;
    return {
      woId: row.id,
      number: row.number,
      date: row.date,
      dueDate: row.due_date,
      status: row.status,
      itemCode: row.item_code,
      itemName: row.item_name,
      qty: fmt(qty),
      receivedQty: fmt(received),
      remainingQty: fmt(qty - received),
      progressPct: fmt(divAmount(received * 100n, qty)),
      materialCost: fmt(dec(row.material_cost)),
      allocatedCost: fmt(dec(row.allocated_cost)),
      finishedGoodsAmount: fmt(dec(row.fg_amount)),
      wipCost: fmt(wip),
      overdue,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    today,
    rows,
    summary: {
      openCount,
      closedCount,
      overdueCount,
      openRemainingQty: fmt(tOpenQty),
      openWipCost: fmt(tWip),
    },
  };
}

// ----------------------------------- F148 rincian alokasi overhead manufaktur

export async function overheadAllocationReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  woId?: string,
  kindRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  const kind = (kindRaw ?? "").trim().toUpperCase();
  if (kind && kind !== "OVERHEAD" && kind !== "SUBCON") throw new LedgerError("Invalid kind", 400);
  const params: unknown[] = [companyId];
  const where = ["ca.company_id = $1", "ca.status = 'POSTED'"];
  if (from) { params.push(from); where.push(`ca.date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`ca.date <= $${params.length}`); }
  if (woId) { params.push(woId); where.push(`ca.wo_id = $${params.length}`); }
  if (kind) { params.push(kind); where.push(`ca.kind = $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string; wo_id: string; wo_number: string;
    item_code: string | null; item_name: string | null; kind: string; vendor_name: string;
    account_code: string; account_name: string; amount: string; memo: string;
  }>(
    `SELECT ca.id, ca.number, ca.date::text AS date, ca.wo_id, wo.number AS wo_number,
            i.code AS item_code, i.name AS item_name, ca.kind, ca.vendor_name,
            a.code AS account_code, a.name AS account_name, ca.amount, ca.memo
       FROM cost_allocations ca
       JOIN work_orders wo ON wo.id = ca.wo_id AND wo.company_id = ca.company_id
       JOIN items i ON i.id = wo.item_id AND i.company_id = wo.company_id
       JOIN accounts a ON a.id = ca.credit_account_id AND a.company_id = ca.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY ca.date, ca.number`,
    params,
  );
  type WoAgg = { woNumber: string; itemCode: string; itemName: string; allocations: number; overhead: bigint; subcontract: bigint; amount: bigint };
  const perWo = new Map<string, WoAgg>();
  let tOverhead = 0n, tSub = 0n, tAmount = 0n;
  const rows = r.rows.map((x) => {
    const amt = dec(x.amount);
    const isSub = x.kind === "SUBCON";
    tAmount += amt;
    if (isSub) tSub += amt; else tOverhead += amt;
    const cur = perWo.get(x.wo_id) ?? {
      woNumber: x.wo_number, itemCode: x.item_code ?? "", itemName: x.item_name ?? "",
      allocations: 0, overhead: 0n, subcontract: 0n, amount: 0n,
    };
    cur.allocations++;
    cur.amount += amt;
    if (isSub) cur.subcontract += amt; else cur.overhead += amt;
    perWo.set(x.wo_id, cur);
    return {
      id: x.id,
      number: x.number,
      date: x.date,
      woId: x.wo_id,
      woNumber: x.wo_number,
      itemCode: x.item_code ?? "",
      itemName: x.item_name ?? "",
      kind: x.kind,
      vendorName: x.vendor_name,
      accountCode: x.account_code,
      accountName: x.account_name,
      amount: fmt(amt),
      memo: x.memo,
    };
  });
  const byWorkOrder = [...perWo.entries()].map(([id, v]) => ({
    woId: id,
    woNumber: v.woNumber,
    itemCode: v.itemCode,
    itemName: v.itemName,
    allocations: v.allocations,
    overheadAmount: fmt(v.overhead),
    subcontractAmount: fmt(v.subcontract),
    amount: fmt(v.amount),
  }));
  return {
    from: from ?? null,
    to: to ?? null,
    woId: woId ?? null,
    kind: kind || null,
    rows,
    byWorkOrder,
    totals: {
      workOrders: byWorkOrder.length,
      allocations: rows.length,
      overheadAmount: fmt(tOverhead),
      subcontractAmount: fmt(tSub),
      amount: fmt(tAmount),
    },
  };
}

// ----------------------------------- F151 bahan dalam proses per WO & nilai akun WIP

export async function wipMaterialReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  woId?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const params: unknown[] = [companyId];
  const where = ["wo.company_id = $1", "wo.status <> 'VOID'"];
  if (from) { params.push(from); where.push(`wo.date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`wo.date <= $${params.length}`); }
  if (woId) { params.push(woId); where.push(`wo.id = $${params.length}`); }
  const wos = await db.query<{
    id: string; number: string; date: string; status: string;
    item_code: string; item_name: string; material_cost: string;
    allocated_cost: string; fg_amount: string;
  }>(
    `SELECT wo.id, wo.number, wo.date::text AS date, wo.status,
            i.code AS item_code, i.name AS item_name,
            COALESCE((SELECT SUM(mi.total_cost) FROM material_issues mi
                       WHERE mi.company_id = wo.company_id AND mi.wo_id = wo.id AND mi.status = 'POSTED'), 0) AS material_cost,
            COALESCE((SELECT SUM(ca.amount) FROM cost_allocations ca
                       WHERE ca.company_id = wo.company_id AND ca.wo_id = wo.id AND ca.status = 'POSTED'), 0) AS allocated_cost,
            COALESCE((SELECT SUM(fg.amount) FROM finished_goods_receipts fg
                       WHERE fg.company_id = wo.company_id AND fg.wo_id = wo.id AND fg.status = 'POSTED'), 0) AS fg_amount
       FROM work_orders wo
       JOIN items i ON i.id = wo.item_id
      WHERE ${where.join(" AND ")}
      ORDER BY wo.date, wo.number`,
    params,
  );
  const lines = await db.query<{
    wo_id: string; wo_number: string; wo_date: string; item_code: string; item_name: string;
    issue_number: string; issue_date: string; material_code: string; material_name: string;
    qty: string; amount: string;
  }>(
    `SELECT wo.id AS wo_id, wo.number AS wo_number, wo.date::text AS wo_date,
            i.code AS item_code, i.name AS item_name,
            mi.number AS issue_number, mi.date::text AS issue_date,
            m.code AS material_code, m.name AS material_name,
            ml.qty, ml.amount
       FROM material_issue_lines ml
       JOIN material_issues mi ON mi.id = ml.issue_id AND mi.company_id = ml.company_id
       JOIN work_orders wo ON wo.id = mi.wo_id AND wo.company_id = mi.company_id
       JOIN items i ON i.id = wo.item_id AND i.company_id = wo.company_id
       JOIN items m ON m.id = ml.item_id AND m.company_id = ml.company_id
      WHERE ml.company_id = $1 AND mi.status = 'POSTED' AND ${where.join(" AND ")}
      ORDER BY wo.date, wo.number, mi.date, mi.number, m.code`,
    params,
  );
  const rows = lines.rows.map((x) => ({
    woId: x.wo_id,
    woNumber: x.wo_number,
    woDate: x.wo_date,
    itemCode: x.item_code,
    itemName: x.item_name,
    issueNumber: x.issue_number,
    issueDate: x.issue_date,
    materialCode: x.material_code,
    materialName: x.material_name,
    qty: fmt(dec(x.qty)),
    amount: fmt(dec(x.amount)),
  }));
  const lineCount = new Map<string, number>();
  for (const x of lines.rows) lineCount.set(x.wo_id, (lineCount.get(x.wo_id) ?? 0) + 1);
  let tMat = 0n, tAlloc = 0n, tFg = 0n, tWip = 0n;
  const byWorkOrder = wos.rows.map((w) => {
    const mat = dec(w.material_cost);
    const alloc = dec(w.allocated_cost);
    const fg = dec(w.fg_amount);
    const wip = mat + alloc - fg;
    tMat += mat; tAlloc += alloc; tFg += fg; tWip += wip;
    return {
      woId: w.id,
      woNumber: w.number,
      woDate: w.date,
      status: w.status,
      itemCode: w.item_code,
      itemName: w.item_name,
      lines: lineCount.get(w.id) ?? 0,
      materialCost: fmt(mat),
      allocatedCost: fmt(alloc),
      finishedGoodsAmount: fmt(fg),
      wipValue: fmt(wip),
    };
  });
  const wipId = await wipAccountId(db, companyId);
  const accRow = await db.query<{ code: string; name: string }>(
    `SELECT code, name FROM accounts WHERE id = $1 AND company_id = $2`,
    [wipId, companyId],
  );
  const jparams: unknown[] = [companyId, wipId];
  let jdate = "";
  if (to) { jparams.push(to); jdate = ` AND j.date <= $3`; }
  const jr = await db.query<{ debit: string; credit: string }>(
    `SELECT COALESCE(SUM(jl.debit), 0) AS debit, COALESCE(SUM(jl.credit), 0) AS credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.company_id = jl.company_id
      WHERE jl.company_id = $1 AND jl.account_id = $2 AND j.status = 'POSTED'${jdate}`,
    jparams,
  );
  const jdebit = dec(jr.rows[0]?.debit ?? "0");
  const jcredit = dec(jr.rows[0]?.credit ?? "0");
  const jbalance = jdebit - jcredit;
  const accounts = accRow.rows[0]
    ? [{
        accountId: wipId,
        accountCode: accRow.rows[0].code,
        accountName: accRow.rows[0].name,
        debit: fmt(jdebit),
        credit: fmt(jcredit),
        balance: fmt(jbalance),
      }]
    : [];
  return {
    from: from ?? null,
    to: to ?? null,
    woId: woId ?? null,
    rows,
    byWorkOrder,
    accounts,
    totals: {
      workOrders: byWorkOrder.length,
      lines: rows.length,
      materialCost: fmt(tMat),
      allocatedCost: fmt(tAlloc),
      finishedGoodsAmount: fmt(tFg),
      wipValue: fmt(tWip),
      accountBalance: fmt(jbalance),
    },
  };
}

// ---------------------------------- F152: Rincian standar biaya produksi

export async function standardCostReport(db: Queryable, companyId: string, bomId?: string) {
  const params: unknown[] = [companyId];
  const where = ["b.company_id = $1"];
  if (bomId) { params.push(bomId); where.push(`b.id = $${params.length}`); }
  const bomsQ = await db.query<{
    id: string; number: string; qty: string; is_active: boolean; standard_cost: string | null;
    item_code: string; item_name: string;
  }>(
    `SELECT b.id, b.number, b.qty, b.is_active, b.standard_cost,
            i.code AS item_code, i.name AS item_name
       FROM boms b
       JOIN items i ON i.id = b.item_id AND i.company_id = b.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY b.number`,
    params,
  );
  const linesQ = await db.query<{
    bom_id: string; item_id: string; code: string; name: string; unit: string; qty: string;
  }>(
    `SELECT bl.bom_id, bl.item_id, i.code, i.name, i.unit, bl.qty
       FROM bom_lines bl
       JOIN items i ON i.id = bl.item_id AND i.company_id = bl.company_id
       JOIN boms b ON b.id = bl.bom_id AND b.company_id = bl.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY b.number, i.code`,
    params,
  );
  const linesByBom = new Map<string, typeof linesQ.rows>();
  for (const l of linesQ.rows) {
    const arr = linesByBom.get(l.bom_id) ?? [];
    arr.push(l);
    linesByBom.set(l.bom_id, arr);
  }
  const rows: {
    bomId: string; bomNumber: string; itemCode: string; itemName: string;
    materialCode: string; materialName: string; unit: string;
    qty: string; qtyPerUnit: string; unitPrice: string; amount: string;
  }[] = [];
  const byBom: {
    bomId: string; bomNumber: string; itemCode: string; itemName: string;
    qty: string; isActive: boolean; lines: number;
    componentCost: string; standardCost: string; standardSource: "BOM" | "KOMPONEN"; variance: string;
  }[] = [];
  let tComp = 0n, tStd = 0n, tVar = 0n;
  for (const b of bomsQ.rows) {
    const bomQty = dec(b.qty);
    let comp = 0n;
    const ls = linesByBom.get(b.id) ?? [];
    for (const l of ls) {
      const ratio = divAmount(dec(l.qty), bomQty);
      const price = await itemAverage(db, companyId, l.item_id);
      const amount = mulAmount(ratio, price);
      comp += amount;
      rows.push({
        bomId: b.id,
        bomNumber: b.number,
        itemCode: b.item_code,
        itemName: b.item_name,
        materialCode: l.code,
        materialName: l.name,
        unit: l.unit,
        qty: fmt(dec(l.qty)),
        qtyPerUnit: fmt(ratio),
        unitPrice: fmt(price),
        amount: fmt(amount),
      });
    }
    const explicit = b.standard_cost !== null && b.standard_cost !== undefined;
    const std = explicit ? dec(b.standard_cost!) : comp;
    const variance = std - comp;
    tComp += comp;
    tStd += std;
    tVar += variance;
    byBom.push({
      bomId: b.id,
      bomNumber: b.number,
      itemCode: b.item_code,
      itemName: b.item_name,
      qty: fmt(bomQty),
      isActive: b.is_active,
      lines: ls.length,
      componentCost: fmt(comp),
      standardCost: fmt(std),
      standardSource: explicit ? "BOM" : "KOMPONEN",
      variance: fmt(variance),
    });
  }
  return {
    bomId: bomId ?? null,
    rows,
    byBom,
    totals: {
      boms: byBom.length,
      lines: rows.length,
      componentCost: fmt(tComp),
      standardCost: fmt(tStd),
      variance: fmt(tVar),
    },
  };
}

// ----------------------------------- F153 tahapan per perintah kerja

const STAGE_STATUSES = ["PENDING", "IN_PROGRESS", "DONE", "VOID"];

function stageOut(row: {
  id: string; wo_id: string; sequence: number; name: string; process_type: string;
  supplier_name: string; status: string; start_date: string | null; end_date: string | null;
  cost: string; memo: string;
}) {
  return {
    id: row.id, woId: row.wo_id, sequence: row.sequence, name: row.name,
    processType: row.process_type, supplierName: row.supplier_name, status: row.status,
    startDate: row.start_date, endDate: row.end_date, cost: fmt(dec(row.cost)), memo: row.memo,
  };
}
const STAGE_TYPES = ["INTERNAL", "SUBCON"];

async function getStageRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; wo_id: string; sequence: number; name: string; process_type: string;
    supplier_name: string; status: string; start_date: string | null; end_date: string | null;
    cost: string; memo: string;
  }>(
    `SELECT id, wo_id, sequence, name, process_type, supplier_name, status,
            start_date::text AS start_date, end_date::text AS end_date, cost, memo
       FROM work_order_stages WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Work order stage not found", 404);
  return row;
}

function optText(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  return String(v).trim();
}

export async function createWorkOrderStage(
  db: Queryable,
  ctx: { companyId: string; userId?: string | null },
  woId: string,
  body: {
    sequence?: number | string; name?: string; processType?: string; supplierName?: string;
    status?: string; startDate?: string; endDate?: string; cost?: string | number; memo?: string;
  },
) {
  const wo = await getWoRow(db, ctx.companyId, woId);
  if (wo.status === "VOID") throw new LedgerError("Work order is VOID", 400);
  const name = optText(body?.name);
  if (!name) throw new LedgerError("name required", 400);
  const processType = (optText(body?.processType) ?? "INTERNAL").toUpperCase();
  if (!STAGE_TYPES.includes(processType)) throw new LedgerError("Invalid processType", 400);
  const status = (optText(body?.status) ?? "PENDING").toUpperCase();
  if (!STAGE_STATUSES.includes(status)) throw new LedgerError("Invalid status", 400);
  const startDate = optDate(body?.startDate);
  const endDate = optDate(body?.endDate);
  if (startDate && endDate && startDate > endDate) throw new LedgerError("startDate must be <= endDate", 400);
  let cost = 0n;
  if (body?.cost !== undefined && body?.cost !== null && body?.cost !== "") {
    cost = dec(body.cost as string | number);
    if (cost < 0n) throw new LedgerError("cost must be >= 0", 400);
  }
  let sequence = body?.sequence !== undefined && body?.sequence !== null && body?.sequence !== ""
    ? Number(body.sequence) : NaN;
  if (!Number.isInteger(sequence) || sequence < 1) {
    const maxQ = await db.query<{ max: number | null }>(
      `SELECT MAX(sequence) AS max FROM work_order_stages WHERE company_id = $1 AND wo_id = $2 AND status <> 'VOID'`,
      [ctx.companyId, wo.id],
    );
    sequence = Number(maxQ.rows[0]?.max ?? 0) + 1;
  }
  const dup = await db.query(
    `SELECT 1 FROM work_order_stages WHERE company_id = $1 AND wo_id = $2 AND sequence = $3 AND status <> 'VOID'`,
    [ctx.companyId, wo.id, sequence],
  );
  if (dup.rows.length > 0) throw new LedgerError("Sequence already used", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO work_order_stages
       (id, company_id, wo_id, sequence, name, process_type, supplier_name, status, start_date, end_date, cost, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [id, ctx.companyId, wo.id, sequence, name, processType, optText(body?.supplierName) ?? "", status,
      startDate ?? null, endDate ?? null, fmt(cost), optText(body?.memo) ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId ?? null, action: "CREATE",
    entity: "work_order_stage", entityId: id, detail: { woId: wo.id, sequence, name },
  });
  return stageOut(await getStageRow(db, ctx.companyId, id));
}

export async function listWorkOrderStages(db: Queryable, companyId: string, woId?: string) {
  const params: unknown[] = [companyId];
  const where = ["s.company_id = $1", "s.status <> 'VOID'"];
  if (woId) { params.push(woId); where.push(`s.wo_id = $${params.length}`); }
  const q = await db.query<{
    id: string; wo_id: string; wo_number: string; sequence: number; name: string;
    process_type: string; supplier_name: string; status: string;
    start_date: string | null; end_date: string | null; cost: string; memo: string;
  }>(
    `SELECT s.id, s.wo_id, wo.number AS wo_number, s.sequence, s.name, s.process_type,
            s.supplier_name, s.status, s.start_date::text AS start_date, s.end_date::text AS end_date, s.cost, s.memo
       FROM work_order_stages s
       JOIN work_orders wo ON wo.id = s.wo_id AND wo.company_id = s.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY wo.number, s.sequence`,
    params,
  );
  return {
    rows: q.rows.map((r) => ({
      id: r.id, woId: r.wo_id, woNumber: r.wo_number, sequence: r.sequence, name: r.name,
      processType: r.process_type, supplierName: r.supplier_name, status: r.status,
      startDate: r.start_date, endDate: r.end_date, cost: fmt(dec(r.cost)), memo: r.memo,
    })),
  };
}

export async function updateWorkOrderStage(
  db: Queryable,
  ctx: { companyId: string; userId?: string | null },
  id: string,
  body: {
    sequence?: number | string; name?: string; processType?: string; supplierName?: string;
    status?: string; startDate?: string | null; endDate?: string | null; cost?: string | number; memo?: string;
  },
) {
  const cur = await getStageRow(db, ctx.companyId, id);
  if (cur.status === "VOID") throw new LedgerError("Work order stage is VOID", 400);
  const name = optText(body?.name) ?? cur.name;
  if (!name) throw new LedgerError("name required", 400);
  const processType = (optText(body?.processType) ?? cur.process_type).toUpperCase();
  if (!STAGE_TYPES.includes(processType)) throw new LedgerError("Invalid processType", 400);
  const status = (optText(body?.status) ?? cur.status).toUpperCase();
  if (!STAGE_STATUSES.includes(status) || status === "VOID") throw new LedgerError("Invalid status", 400);
  const startDate = body?.startDate === null ? undefined : (optDate(body?.startDate) ?? cur.start_date ?? undefined);
  let endDate = body?.endDate === null ? undefined : (optDate(body?.endDate) ?? cur.end_date ?? undefined);
  if (status === "DONE" && !endDate) endDate = new Date().toISOString().slice(0, 10);
  if (startDate && endDate && startDate > endDate) throw new LedgerError("startDate must be <= endDate", 400);
  let cost = dec(cur.cost);
  if (body?.cost !== undefined && body?.cost !== null && body?.cost !== "") {
    cost = dec(body.cost as string | number);
    if (cost < 0n) throw new LedgerError("cost must be >= 0", 400);
  }
  let sequence = cur.sequence;
  if (body?.sequence !== undefined && body?.sequence !== null && body?.sequence !== "") {
    const n = Number(body.sequence);
    if (!Number.isInteger(n) || n < 1) throw new LedgerError("Invalid sequence", 400);
    if (n !== cur.sequence) {
      const dup = await db.query(
        `SELECT 1 FROM work_order_stages WHERE company_id = $1 AND wo_id = $2 AND sequence = $3 AND status <> 'VOID' AND id <> $4`,
        [ctx.companyId, cur.wo_id, n, id],
      );
      if (dup.rows.length > 0) throw new LedgerError("Sequence already used", 400);
    }
    sequence = n;
  }
  await db.query(
    `UPDATE work_order_stages
        SET sequence = $3, name = $4, process_type = $5, supplier_name = $6, status = $7,
            start_date = $8, end_date = $9, cost = $10, memo = $11
      WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId, sequence, name, processType, optText(body?.supplierName) ?? cur.supplier_name,
      status, startDate ?? null, endDate ?? null, fmt(cost), optText(body?.memo) ?? cur.memo],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId ?? null, action: "UPDATE",
    entity: "work_order_stage", entityId: id, detail: { status },
  });
  return stageOut(await getStageRow(db, ctx.companyId, id));
}

export async function voidWorkOrderStage(
  db: Queryable,
  ctx: { companyId: string; userId?: string | null },
  id: string,
) {
  const cur = await getStageRow(db, ctx.companyId, id);
  if (cur.status === "VOID") throw new LedgerError("Work order stage is VOID", 400);
  await db.query(`UPDATE work_order_stages SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId ?? null, action: "VOID",
    entity: "work_order_stage", entityId: id, detail: {},
  });
  return stageOut(await getStageRow(db, ctx.companyId, id));
}

export async function workOrderJournalsReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  woIdRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const woId = woIdRaw && woIdRaw.trim() !== "" ? woIdRaw.trim() : undefined;
  const params: unknown[] = [companyId];
  const cond = ["j.company_id = $1", "j.status = 'POSTED'"];
  if (from) { params.push(from); cond.push(`j.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`j.date <= $${params.length}`); }
  if (woId) {
    if (ISSUE_UUID_RE.test(woId)) { params.push(woId); cond.push(`wo.id::text = $${params.length}`); }
    else { params.push(`%${woId}%`); cond.push(`wo.number ILIKE $${params.length}`); }
  }
  const q = await db.query<{
    wo_id: string; wo_number: string; fg_code: string; fg_name: string;
    doc_type: string; doc_number: string; doc_date: string;
    journal_id: string; journal_number: string; journal_date: string; memo: string;
    account_code: string; account_name: string; debit: string; credit: string;
  }>(
    `WITH docs AS (
       SELECT mi.wo_id, 'MATERIAL' AS doc_type, mi.number AS doc_number, mi.date AS doc_date FROM material_issues mi WHERE mi.company_id = $1 AND mi.status = 'POSTED'
       UNION ALL
       SELECT ca.wo_id, ca.kind, ca.number, ca.date FROM cost_allocations ca WHERE ca.company_id = $1 AND ca.status = 'POSTED'
       UNION ALL
       SELECT fg.wo_id, 'FINISHED', fg.number, fg.date FROM finished_goods_receipts fg WHERE fg.company_id = $1 AND fg.status = 'POSTED'
       UNION ALL
       SELECT wo.id, 'CLOSE', wo.number, wo.date FROM work_orders wo WHERE wo.company_id = $1
     )
     SELECT wo.id AS wo_id, wo.number AS wo_number, fg.code AS fg_code, fg.name AS fg_name,
            d.doc_type, d.doc_number, d.doc_date::text AS doc_date,
            j.id AS journal_id, j.number AS journal_number, j.date::text AS journal_date, j.memo,
            a.code AS account_code, a.name AS account_name, jl.debit, jl.credit
       FROM docs d
       JOIN work_orders wo ON wo.id = d.wo_id AND wo.company_id = $1
       JOIN items fg ON fg.id = wo.item_id AND fg.company_id = wo.company_id
       JOIN journals j ON j.company_id = $1 AND j.source = d.doc_number AND j.status = 'POSTED'
       JOIN journal_lines jl ON jl.journal_id = j.id AND jl.company_id = j.company_id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = jl.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY j.date, j.number, jl.id`,
    params,
  );
  let tDebit = 0n, tCredit = 0n;
  const journals = new Set<string>();
  const byWo = new Map<string, { woNumber: string; fgCode: string; fgName: string; debit: bigint; credit: bigint; journals: Set<string> }>();
  const rows = q.rows.map((x) => {
    const debit = dec(x.debit);
    const credit = dec(x.credit);
    tDebit += debit; tCredit += credit;
    journals.add(x.journal_id);
    let g = byWo.get(x.wo_id);
    if (!g) { g = { woNumber: x.wo_number, fgCode: x.fg_code, fgName: x.fg_name, debit: 0n, credit: 0n, journals: new Set<string>() }; byWo.set(x.wo_id, g); }
    g.debit += debit; g.credit += credit; g.journals.add(x.journal_id);
    return {
      woNumber: x.wo_number,
      fgCode: x.fg_code,
      fgName: x.fg_name,
      docType: x.doc_type,
      docNumber: x.doc_number,
      docDate: x.doc_date,
      journalId: x.journal_id,
      journalNumber: x.journal_number,
      journalDate: x.journal_date,
      accountCode: x.account_code,
      accountName: x.account_name,
      memo: x.memo,
      debit: fmt(debit),
      credit: fmt(credit),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    woId: woId ?? null,
    rows,
    byWorkOrder: [...byWo.values()].map((g) => ({
      woNumber: g.woNumber,
      fgCode: g.fgCode,
      fgName: g.fgName,
      journals: g.journals.size,
      debit: fmt(g.debit),
      credit: fmt(g.credit),
    })),
    totals: {
      rows: rows.length,
      journals: journals.size,
      workOrders: byWo.size,
      debit: fmt(tDebit),
      credit: fmt(tCredit),
    },
  };
}

export async function workOrderStagesReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  woId?: string,
  status?: string,
  processType?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const st = status ? status.toUpperCase() : undefined;
  if (st && !STAGE_STATUSES.includes(st)) throw new LedgerError("Invalid status", 400);
  const pt = processType ? processType.toUpperCase() : undefined;
  if (pt && !STAGE_TYPES.includes(pt)) throw new LedgerError("Invalid processType", 400);
  const params: unknown[] = [companyId];
  const where = ["s.company_id = $1", "wo.status <> 'VOID'", "s.status <> 'VOID'"];
  if (from) { params.push(from); where.push(`wo.date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`wo.date <= $${params.length}`); }
  if (woId) { params.push(woId); where.push(`wo.id = $${params.length}`); }
  if (st) { params.push(st); where.push(`s.status = $${params.length}`); }
  if (pt) { params.push(pt); where.push(`s.process_type = $${params.length}`); }
  const q = await db.query<{
    id: string; wo_id: string; wo_number: string; wo_date: string; wo_status: string;
    item_code: string; item_name: string; sequence: number; name: string; process_type: string;
    supplier_name: string; status: string; start_date: string | null; end_date: string | null;
    cost: string; memo: string;
  }>(
    `SELECT s.id, s.wo_id, wo.number AS wo_number, wo.date::text AS wo_date, wo.status AS wo_status,
            i.code AS item_code, i.name AS item_name, s.sequence, s.name, s.process_type,
            s.supplier_name, s.status, s.start_date::text AS start_date, s.end_date::text AS end_date,
            s.cost, s.memo
       FROM work_order_stages s
       JOIN work_orders wo ON wo.id = s.wo_id AND wo.company_id = s.company_id
       JOIN items i ON i.id = wo.item_id AND i.company_id = wo.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY wo.number, s.sequence`,
    params,
  );
  const rows = q.rows.map((r) => ({
    stageId: r.id,
    woId: r.wo_id,
    woNumber: r.wo_number,
    woDate: r.wo_date,
    woStatus: r.wo_status,
    itemCode: r.item_code,
    itemName: r.item_name,
    sequence: r.sequence,
    name: r.name,
    processType: r.process_type,
    supplierName: r.supplier_name,
    status: r.status,
    startDate: r.start_date,
    endDate: r.end_date,
    cost: fmt(dec(r.cost)),
    memo: r.memo,
  }));
  const map = new Map<string, {
    woId: string; woNumber: string; woDate: string; woStatus: string; itemCode: string; itemName: string;
    stages: number; pending: number; inProgress: number; done: number; progress: string;
    cost: string; subcontractCost: string;
  }>();
  let tCost = 0n, tSub = 0n, tPending = 0, tProg = 0, tDone = 0;
  for (const r of rows) {
    const c = dec(r.cost);
    tCost += c;
    if (r.processType === "SUBCON") tSub += c;
    if (r.status === "PENDING") tPending += 1;
    if (r.status === "IN_PROGRESS") tProg += 1;
    if (r.status === "DONE") tDone += 1;
    const e = map.get(r.woId) ?? {
      woId: r.woId, woNumber: r.woNumber, woDate: r.woDate, woStatus: r.woStatus,
      itemCode: r.itemCode, itemName: r.itemName,
      stages: 0, pending: 0, inProgress: 0, done: 0, progress: "0.0000",
      cost: "0.0000", subcontractCost: "0.0000",
    };
    e.stages += 1;
    if (r.status === "PENDING") e.pending += 1;
    if (r.status === "IN_PROGRESS") e.inProgress += 1;
    if (r.status === "DONE") e.done += 1;
    e.cost = fmt(dec(e.cost) + c);
    if (r.processType === "SUBCON") e.subcontractCost = fmt(dec(e.subcontractCost) + c);
    map.set(r.woId, e);
  }
  const byWorkOrder = [...map.values()].map((e) => ({
    ...e,
    progress: e.stages > 0 ? fmt(divAmount(BigInt(e.done) * 100n, BigInt(e.stages))) : "0.0000",
  }));
  return {
    from: from ?? null,
    to: to ?? null,
    woId: woId ?? null,
    status: st ?? null,
    processType: pt ?? null,
    rows,
    byWorkOrder,
    totals: {
      workOrders: byWorkOrder.length,
      stages: rows.length,
      pending: tPending,
      inProgress: tProg,
      done: tDone,
      cost: fmt(tCost),
      subcontractCost: fmt(tSub),
    },
  };
}


// ---------------------------------- F172: Laporan pengambilan bahan baku per bulan

const ISSUE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function materialIssueReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  woIdRaw?: string,
  itemRaw?: string,
  warehouseRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const woId = woIdRaw && woIdRaw.trim() !== "" ? woIdRaw.trim() : undefined;
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const params: unknown[] = [companyId];
  const cond = ["mi.company_id = $1", "mi.status = 'POSTED'"];
  if (from) { params.push(from); cond.push(`mi.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`mi.date <= $${params.length}`); }
  if (woId) { params.push(woId); cond.push(`wo.id::text = $${params.length}`); }
  if (warehouse) { params.push(`%${warehouse}%`); cond.push(`w.name ILIKE $${params.length}`); }
  if (item) {
    if (ISSUE_UUID_RE.test(item)) { params.push(item); cond.push(`fg.id = $${params.length}::uuid`); }
    else { params.push(`%${item}%`); const k = params.length; cond.push(`(fg.code ILIKE $${k} OR fg.name ILIKE $${k})`); }
  }
  const q = await db.query<{
    id: string; number: string; date: string; wo_number: string;
    fg_code: string; fg_name: string; warehouse_name: string;
    lines: string; qty: string; total_cost: string; memo: string;
  }>(
    `SELECT mi.id, mi.number, mi.date::text AS date, wo.number AS wo_number,
            fg.code AS fg_code, fg.name AS fg_name, w.name AS warehouse_name,
            COALESCE((SELECT COUNT(*) FROM material_issue_lines ml
                       WHERE ml.issue_id = mi.id AND ml.company_id = mi.company_id), 0) AS lines,
            COALESCE((SELECT SUM(ml.qty) FROM material_issue_lines ml
                       WHERE ml.issue_id = mi.id AND ml.company_id = mi.company_id), 0) AS qty,
            mi.total_cost, mi.memo
       FROM material_issues mi
       JOIN work_orders wo ON wo.id = mi.wo_id AND wo.company_id = mi.company_id
       JOIN items fg ON fg.id = wo.item_id AND fg.company_id = wo.company_id
       JOIN warehouses w ON w.id = mi.warehouse_id AND w.company_id = mi.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY mi.date, mi.number`,
    params,
  );
  let tQty = 0n, tAmount = 0n, tLines = 0;
  const rows = q.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.total_cost);
    tQty += qty; tAmount += amount; tLines += Number(x.lines);
    return {
      id: x.id,
      number: x.number,
      date: x.date,
      woNumber: x.wo_number,
      fgCode: x.fg_code,
      fgName: x.fg_name,
      warehouse: x.warehouse_name,
      lines: Number(x.lines),
      qty: fmt(qty),
      amount: fmt(amount),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    woId: woId ?? null,
    item: item ?? null,
    warehouse: warehouse ?? null,
    rows,
    totals: {
      documents: rows.length,
      lines: tLines,
      qty: fmt(tQty),
      amount: fmt(tAmount),
    },
  };
}

export async function materialIssueDetailReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemRaw?: string,
  warehouseRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const params: unknown[] = [companyId];
  const cond = ["ml.company_id = $1", "mi.status = 'POSTED'"];
  if (from) { params.push(from); cond.push(`mi.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`mi.date <= $${params.length}`); }
  if (warehouse) { params.push(`%${warehouse}%`); cond.push(`w.name ILIKE $${params.length}`); }
  if (item) {
    if (ISSUE_UUID_RE.test(item)) { params.push(item); cond.push(`m.id = $${params.length}::uuid`); }
    else { params.push(`%${item}%`); const k = params.length; cond.push(`(m.code ILIKE $${k} OR m.name ILIKE $${k})`); }
  }
  const q = await db.query<{
    month: string; item_code: string; item_name: string;
    issues: string; qty: string; amount: string;
  }>(
    `SELECT to_char(mi.date, 'YYYY-MM') AS month, m.code AS item_code, m.name AS item_name,
            COUNT(DISTINCT mi.id) AS issues, SUM(ml.qty) AS qty, SUM(ml.amount) AS amount
       FROM material_issue_lines ml
       JOIN material_issues mi ON mi.id = ml.issue_id AND mi.company_id = ml.company_id
       JOIN items m ON m.id = ml.item_id AND m.company_id = ml.company_id
       JOIN warehouses w ON w.id = mi.warehouse_id AND w.company_id = mi.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY 1, m.code, m.name
      ORDER BY 1, m.code`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const months = new Set<string>();
  const rows = q.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount; months.add(x.month);
    return {
      month: x.month,
      itemCode: x.item_code,
      itemName: x.item_name,
      issues: Number(x.issues),
      qty: fmt(qty),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    item: item ?? null,
    warehouse: warehouse ?? null,
    rows,
    totals: {
      months: months.size,
      rows: rows.length,
      qty: fmt(tQty),
      amount: fmt(tAmount),
    },
  };
}

export async function finishedGoodsReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  woIdRaw?: string,
  itemRaw?: string,
  warehouseRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const woId = woIdRaw && woIdRaw.trim() !== "" ? woIdRaw.trim() : undefined;
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const params: unknown[] = [companyId];
  const cond = ["fg.company_id = $1", "fg.status = 'POSTED'"];
  if (from) { params.push(from); cond.push(`fg.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`fg.date <= $${params.length}`); }
  if (woId) { params.push(woId); cond.push(`wo.id::text = $${params.length}`); }
  if (warehouse) { params.push(`%${warehouse}%`); cond.push(`w.name ILIKE $${params.length}`); }
  if (item) {
    if (ISSUE_UUID_RE.test(item)) { params.push(item); cond.push(`it.id = $${params.length}::uuid`); }
    else { params.push(`%${item}%`); const k = params.length; cond.push(`(it.code ILIKE $${k} OR it.name ILIKE $${k})`); }
  }
  const q = await db.query<{
    id: string; number: string; date: string; wo_number: string;
    fg_code: string; fg_name: string; warehouse_name: string;
    qty: string; unit_cost: string; amount: string; memo: string;
  }>(
    `SELECT fg.id, fg.number, fg.date::text AS date, wo.number AS wo_number,
            it.code AS fg_code, it.name AS fg_name, w.name AS warehouse_name,
            fg.qty, fg.unit_cost, fg.amount, fg.memo
       FROM finished_goods_receipts fg
       JOIN work_orders wo ON wo.id = fg.wo_id AND wo.company_id = fg.company_id
       JOIN items it ON it.id = wo.item_id AND it.company_id = wo.company_id
       JOIN warehouses w ON w.id = fg.warehouse_id AND w.company_id = fg.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY fg.date, fg.number`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const rows = q.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount;
    return {
      id: x.id,
      number: x.number,
      date: x.date,
      woNumber: x.wo_number,
      fgCode: x.fg_code,
      fgName: x.fg_name,
      warehouse: x.warehouse_name,
      qty: fmt(qty),
      unitCost: fmt(dec(x.unit_cost)),
      amount: fmt(amount),
      memo: x.memo,
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    woId: woId ?? null,
    item: item ?? null,
    warehouse: warehouse ?? null,
    rows,
    totals: {
      documents: rows.length,
      qty: fmt(tQty),
      amount: fmt(tAmount),
    },
  };
}

export async function finishedGoodsDetailReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemRaw?: string,
  warehouseRaw?: string,
) {
  const from = optDate(fromRaw);
  const to = optDate(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const item = itemRaw && itemRaw.trim() !== "" ? itemRaw.trim() : undefined;
  const warehouse = warehouseRaw && warehouseRaw.trim() !== "" ? warehouseRaw.trim() : undefined;
  const params: unknown[] = [companyId];
  const cond = ["fg.company_id = $1", "fg.status = 'POSTED'"];
  if (from) { params.push(from); cond.push(`fg.date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`fg.date <= $${params.length}`); }
  if (warehouse) { params.push(`%${warehouse}%`); cond.push(`w.name ILIKE $${params.length}`); }
  if (item) {
    if (ISSUE_UUID_RE.test(item)) { params.push(item); cond.push(`it.id = $${params.length}::uuid`); }
    else { params.push(`%${item}%`); const k = params.length; cond.push(`(it.code ILIKE $${k} OR it.name ILIKE $${k})`); }
  }
  const q = await db.query<{
    month: string; item_code: string; item_name: string;
    receipts: string; qty: string; amount: string;
  }>(
    `SELECT to_char(fg.date, 'YYYY-MM') AS month, it.code AS item_code, it.name AS item_name,
            COUNT(DISTINCT fg.id) AS receipts, SUM(fg.qty) AS qty, SUM(fg.amount) AS amount
       FROM finished_goods_receipts fg
       JOIN work_orders wo ON wo.id = fg.wo_id AND wo.company_id = fg.company_id
       JOIN items it ON it.id = wo.item_id AND it.company_id = wo.company_id
       JOIN warehouses w ON w.id = fg.warehouse_id AND w.company_id = fg.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY 1, it.code, it.name
      ORDER BY 1, it.code`,
    params,
  );
  let tQty = 0n, tAmount = 0n;
  const months = new Set<string>();
  const rows = q.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    tQty += qty; tAmount += amount; months.add(x.month);
    return {
      month: x.month,
      itemCode: x.item_code,
      itemName: x.item_name,
      receipts: Number(x.receipts),
      qty: fmt(qty),
      amount: fmt(amount),
    };
  });
  return {
    from: from ?? null,
    to: to ?? null,
    item: item ?? null,
    warehouse: warehouse ?? null,
    rows,
    totals: {
      months: months.size,
      rows: rows.length,
      qty: fmt(tQty),
      amount: fmt(tAmount),
    },
  };
}
