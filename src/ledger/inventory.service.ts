import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";

const SCALE = 10000n;

export function mulAmount(qty: bigint, unitCost: bigint): bigint {
  const p = qty * unitCost;
  return p >= 0n ? p / SCALE : -((-p) / SCALE);
}

export function divAmount(value: bigint, qty: bigint): bigint {
  if (qty === 0n) return 0n;
  const num = value * SCALE;
  const neg = (num < 0n) !== (qty < 0n);
  const a = num < 0n ? -num : num;
  const b = qty < 0n ? -qty : qty;
  const r = a / b;
  return neg ? -r : r;
}

function dateStr(v: string | Date): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function nonNeg(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError(`${label} cannot be negative`, 400);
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

export interface ItemRow {
  id: string;
  company_id: string;
  code: string;
  name: string;
  unit: string;
  selling_price: string;
  cost_method: string;
  min_qty: string;
  is_active: boolean;
  created_at: string;
  category_id: string | null;
  category_name: string | null;
  brand: string;
}

function itemJson(r: ItemRow) {
  return {
    ...r,
    categoryId: r.category_id,
    categoryName: r.category_name,
    brand: r.brand,
  };
}

async function resolveItemCategory(
  db: Queryable,
  companyId: string,
  categoryId: string | null | undefined,
): Promise<string | null> {
  if (categoryId === undefined || categoryId === null || categoryId === "") return null;
  const r = await db.query(
    `SELECT 1 FROM master_categories WHERE id = $1 AND company_id = $2 AND kind = 'ITEM'`,
    [categoryId, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Invalid category", 400);
  return categoryId;
}

export async function getItemRow(db: Queryable, companyId: string, id: string): Promise<ItemRow> {
  const r = await db.query<ItemRow>(
    `SELECT i.id, i.company_id, i.code, i.name, i.unit, i.selling_price, i.cost_method,
            i.min_qty, i.is_active, i.created_at, i.category_id, i.brand, c.name AS category_name
       FROM items i
       LEFT JOIN master_categories c ON c.id = i.category_id
      WHERE i.id = $1 AND i.company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Item not found", 404);
  return r.rows[0];
}

export interface WarehouseRow {
  id: string;
  company_id: string;
  name: string;
  is_active: boolean;
  created_at: string;
}

export async function getWarehouseRow(db: Queryable, companyId: string, id: string): Promise<WarehouseRow> {
  const r = await db.query<WarehouseRow>(
    `SELECT id, company_id, name, is_active, created_at
       FROM warehouses WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Warehouse not found", 404);
  return r.rows[0];
}

export async function resolveWarehouseId(
  db: Queryable,
  companyId: string,
  requested?: string | null,
): Promise<string> {
  if (requested) {
    const w = await getWarehouseRow(db, companyId, requested);
    return w.id;
  }
  const r = await db.query<{ id: string }>(
    `SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at, id LIMIT 1`,
    [companyId],
  );
  if (!r.rows.length) throw new LedgerError("No warehouse available; create a warehouse first", 400);
  return r.rows[0].id;
}

export async function resolveItemId(
  db: Queryable,
  companyId: string,
  requested?: string | null,
): Promise<string | null> {
  if (requested === undefined || requested === null || requested === "") return null;
  const item = await getItemRow(db, companyId, requested);
  return item.id;
}

export async function getStockState(
  db: Queryable,
  companyId: string,
  itemId: string,
  warehouseId: string,
): Promise<{ qty: bigint; value: bigint; avg: bigint }> {
  const r = await db.query<{ qty: string; value: string }>(
    `SELECT COALESCE(SUM(CASE WHEN type = 'OUT' THEN -qty ELSE qty END),0) AS qty,
            COALESCE(SUM(CASE WHEN type = 'OUT' THEN -amount ELSE amount END),0) AS value
       FROM item_movements
      WHERE company_id = $1 AND item_id = $2 AND warehouse_id = $3`,
    [companyId, itemId, warehouseId],
  );
  const qty = dec(r.rows[0]?.qty ?? "0");
  const value = dec(r.rows[0]?.value ?? "0");
  return { qty, value, avg: qty > 0n ? divAmount(value, qty) : 0n };
}

export async function insertItemMovement(
  db: Queryable,
  input: {
    companyId: string;
    itemId: string;
    warehouseId: string;
    type: "IN" | "OUT" | "ADJUSTMENT";
    date: string;
    qty: bigint;
    unitCost: bigint;
    amount?: bigint;
    refType?: string | null;
    refId?: string | null;
    journalId?: string | null;
    memo?: string;
  },
): Promise<string> {
  const id = randomUUID();
  const amount = input.amount ?? mulAmount(input.qty, input.unitCost);
  await db.query(
    `INSERT INTO item_movements
       (id, company_id, item_id, warehouse_id, type, date, qty, unit_cost, amount, ref_type, ref_id, journal_id, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      input.companyId,
      input.itemId,
      input.warehouseId,
      input.type,
      input.date,
      fmt(input.qty),
      fmt(input.unitCost),
      fmt(amount),
      input.refType ?? null,
      input.refId ?? null,
      input.journalId ?? null,
      input.memo ?? "",
    ],
  );
  return id;
}

export async function deleteMovementsByRef(
  db: Queryable,
  companyId: string,
  refType: string,
  refId: string,
): Promise<void> {
  await db.query(
    `DELETE FROM item_movements WHERE company_id = $1 AND ref_type = $2 AND ref_id = $3`,
    [companyId, refType, refId],
  );
}

// ------------------------------------------------------------------ Items

export async function createItem(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    code?: string;
    name?: string;
    unit?: string;
    sellingPrice?: string | number;
    costMethod?: string;
    minQty?: string | number;
    categoryId?: string | null;
    brand?: string;
  },
) {
  if (!body?.code || !body?.name) throw new LedgerError("code and name required", 400);
  const dup = await db.query(`SELECT 1 FROM items WHERE company_id = $1 AND code = $2`, [
    ctx.companyId,
    body.code,
  ]);
  if (dup.rows.length) throw new LedgerError("Item code already exists", 400);
  const sellingPrice =
    body.sellingPrice === undefined || body.sellingPrice === null || body.sellingPrice === ""
      ? 0n
      : nonNeg(body.sellingPrice, "sellingPrice");
  const minQty =
    body.minQty === undefined || body.minQty === null || body.minQty === ""
      ? 0n
      : nonNeg(body.minQty, "minQty");
  const unit = body.unit?.trim() || "PCS";
  const costMethod = body.costMethod?.trim() || "AVG";
  if (costMethod !== "AVG" && costMethod !== "FIFO") throw new LedgerError("costMethod must be AVG or FIFO", 400);
  const categoryId = await resolveItemCategory(db, ctx.companyId, body.categoryId);
  const brand = typeof body.brand === "string" ? body.brand : "";
  const id = randomUUID();
  await db.query(
    `INSERT INTO items (id, company_id, code, name, unit, selling_price, cost_method, min_qty, is_active, category_id, brand)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10)`,
    [id, ctx.companyId, body.code, body.name, unit, fmt(sellingPrice), costMethod, fmt(minQty), categoryId, brand],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "item",
    entityId: id,
    detail: { code: body.code, name: body.name },
  });
  return itemJson(await getItemRow(db, ctx.companyId, id));
}

export async function listItems(db: Queryable, companyId: string) {
  const r = await db.query<ItemRow>(
    `SELECT i.id, i.company_id, i.code, i.name, i.unit, i.selling_price, i.cost_method,
            i.min_qty, i.is_active, i.created_at, i.category_id, i.brand, c.name AS category_name
       FROM items i
       LEFT JOIN master_categories c ON c.id = i.category_id
      WHERE i.company_id = $1 ORDER BY i.code`,
    [companyId],
  );
  return { data: r.rows.map(itemJson) };
}

export async function updateItem(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    code?: string;
    name?: string;
    unit?: string;
    sellingPrice?: string | number;
    costMethod?: string;
    minQty?: string | number;
    isActive?: boolean;
    categoryId?: string | null;
    brand?: string;
  },
) {
  const cur = await getItemRow(db, ctx.companyId, id);
  const code = body.code ?? cur.code;
  if (!code) throw new LedgerError("code required", 400);
  if (code !== cur.code) {
    const dup = await db.query(`SELECT 1 FROM items WHERE company_id = $1 AND code = $2 AND id <> $3`, [
      ctx.companyId,
      code,
      id,
    ]);
    if (dup.rows.length) throw new LedgerError("Item code already exists", 400);
  }
  const name = body.name ?? cur.name;
  const unit = body.unit ?? cur.unit;
  const sellingPrice =
    body.sellingPrice === undefined ? dec(cur.selling_price) : nonNeg(body.sellingPrice, "sellingPrice");
  const costMethod = body.costMethod ?? cur.cost_method;
  if (costMethod !== "AVG" && costMethod !== "FIFO") throw new LedgerError("costMethod must be AVG or FIFO", 400);
  const minQty = body.minQty === undefined ? dec(cur.min_qty) : nonNeg(body.minQty, "minQty");
  const isActive = body.isActive === undefined ? cur.is_active : body.isActive;
  const categoryId =
    body.categoryId === undefined
      ? cur.category_id
      : await resolveItemCategory(db, ctx.companyId, body.categoryId);
  const brand = body.brand === undefined ? cur.brand : String(body.brand);
  await db.query(
    `UPDATE items SET code = $1, name = $2, unit = $3, selling_price = $4, cost_method = $5, min_qty = $6,
            is_active = $7, category_id = $8, brand = $9
      WHERE id = $10 AND company_id = $11`,
    [code, name, unit, fmt(sellingPrice), costMethod, fmt(minQty), isActive, categoryId, brand, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "item",
    entityId: id,
    detail: { code, name },
  });
  return itemJson(await getItemRow(db, ctx.companyId, id));
}

// -------------------------------------------------------------- Warehouses

export async function createWarehouse(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name?: string },
) {
  if (!body?.name) throw new LedgerError("name required", 400);
  const dup = await db.query(`SELECT 1 FROM warehouses WHERE company_id = $1 AND name = $2`, [
    ctx.companyId,
    body.name,
  ]);
  if (dup.rows.length) throw new LedgerError("Warehouse name already exists", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO warehouses (id, company_id, name, is_active) VALUES ($1,$2,$3,true)`,
    [id, ctx.companyId, body.name],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "warehouse",
    entityId: id,
    detail: { name: body.name },
  });
  return getWarehouseRow(db, ctx.companyId, id);
}

export async function listWarehouses(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT id, name, is_active, created_at FROM warehouses WHERE company_id = $1 ORDER BY created_at, id`,
    [companyId],
  );
  return { data: r.rows };
}

export async function updateWarehouse(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; isActive?: boolean },
) {
  const cur = await getWarehouseRow(db, ctx.companyId, id);
  const name = body.name ?? cur.name;
  if (!name) throw new LedgerError("name required", 400);
  if (name !== cur.name) {
    const dup = await db.query(`SELECT 1 FROM warehouses WHERE company_id = $1 AND name = $2 AND id <> $3`, [
      ctx.companyId,
      name,
      id,
    ]);
    if (dup.rows.length) throw new LedgerError("Warehouse name already exists", 400);
  }
  const isActive = body.isActive === undefined ? cur.is_active : body.isActive;
  await db.query(
    `UPDATE warehouses SET name = $1, is_active = $2 WHERE id = $3 AND company_id = $4`,
    [name, isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "warehouse",
    entityId: id,
    detail: { name, isActive },
  });
  return getWarehouseRow(db, ctx.companyId, id);
}

// ------------------------------------------------------ Item adjustment

export async function createItemAdjustment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    itemId?: string;
    warehouseId?: string;
    date?: string;
    qty?: string | number;
    unitCost?: string | number;
    memo?: string;
  },
) {
  if (!body?.itemId || !body?.warehouseId || !body?.date) {
    throw new LedgerError("itemId, warehouseId and date required", 400);
  }
  if (body.qty === undefined || body.qty === null || body.qty === "") {
    throw new LedgerError("qty required", 400);
  }
  const item = await getItemRow(db, ctx.companyId, body.itemId);
  const warehouse = await getWarehouseRow(db, ctx.companyId, body.warehouseId);
  const targetQty = dec(body.qty);
  if (targetQty < 0n) throw new LedgerError("qty must be non-negative", 400);

  const current = await getStockState(db, ctx.companyId, item.id, warehouse.id);
  const delta = targetQty - current.qty;
  if (delta === 0n) throw new LedgerError("No stock adjustment required", 400);

  const hasUnitCost =
    body.unitCost !== undefined && body.unitCost !== null && (body.unitCost as unknown) !== "";
  let effectiveCost: bigint;
  let fifoDeltaCost: bigint | null = null;
  if (delta > 0n) {
    if (!hasUnitCost) {
      throw new LedgerError("unitCost required when increasing stock above current stock", 400);
    }
    effectiveCost = nonNeg(body.unitCost, "unitCost");
  } else if (hasUnitCost) {
    effectiveCost = nonNeg(body.unitCost, "unitCost");
  } else if (item.cost_method === "FIFO") {
    const fifo = await consumeStockFifo(db, ctx.companyId, item.id, warehouse.id, -delta);
    effectiveCost = divAmount(fifo.totalCost, -delta);
    fifoDeltaCost = -fifo.totalCost;
  } else {
    effectiveCost = current.avg;
  }

  const signedAmount = fifoDeltaCost !== null ? fifoDeltaCost : mulAmount(delta, effectiveCost);
  const absAmount = signedAmount < 0n ? -signedAmount : signedAmount;

  let journalId: string | null = null;
  let journalNumber: string | null = null;
  if (absAmount > 0n) {
    const invAccount = await accountIdByCode(db, ctx.companyId, "1300");
    const diffAccount = await accountIdByCode(db, ctx.companyId, "5990");
    const journal = await postJournal(db, {
      companyId: ctx.companyId,
      date: body.date,
      memo: body.memo || `Penyesuaian persediaan ${item.code}`,
      source: "ADJ",
      userId: ctx.userId,
      lines:
        delta > 0n
          ? [
              { accountId: invAccount, debit: fmt(absAmount) },
              { accountId: diffAccount, credit: fmt(absAmount) },
            ]
          : [
              { accountId: diffAccount, debit: fmt(absAmount) },
              { accountId: invAccount, credit: fmt(absAmount) },
            ],
    });
    journalId = journal.id;
    journalNumber = journal.number;
  }

  const movementId = await insertItemMovement(db, {
    companyId: ctx.companyId,
    itemId: item.id,
    warehouseId: warehouse.id,
    type: "ADJUSTMENT",
    date: body.date,
    qty: delta,
    unitCost: effectiveCost,
    amount: signedAmount,
    refType: "ADJ",
    refId: null,
    journalId,
    memo: body.memo ?? "",
  });

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "item_adjustment",
    entityId: movementId,
    detail: {
      itemId: item.id,
      warehouseId: warehouse.id,
      qty: fmt(delta),
      unitCost: fmt(effectiveCost),
      journal: journalNumber,
    },
  });

  return {
    id: movementId,
    itemId: item.id,
    warehouseId: warehouse.id,
    date: body.date,
    qty: fmt(delta),
    unitCost: fmt(effectiveCost),
    amount: fmt(signedAmount),
    previousQty: fmt(current.qty),
    newQty: fmt(targetQty),
    journalId,
    journalNumber,
  };
}

// ---------------------------------------------------------- Stock report

export async function stockReport(
  db: Queryable,
  companyId: string,
  filters: { itemId?: string; warehouseId?: string; date?: string } = {},
) {
  const where = ["m.company_id = $1"];
  const params: unknown[] = [companyId];
  if (filters.itemId) where.push(`m.item_id = $${params.push(filters.itemId)}`);
  if (filters.warehouseId) where.push(`m.warehouse_id = $${params.push(filters.warehouseId)}`);
  if (filters.date) where.push(`m.date <= $${params.push(filters.date)}`);
  const cond = where.join(" AND ");

  const grouped = await db.query<{
    item_id: string;
    item_code: string;
    item_name: string;
    unit: string;
    warehouse_id: string;
    warehouse_name: string;
    qty: string;
    value: string;
  }>(
    `SELECT m.item_id, i.code AS item_code, i.name AS item_name, i.unit,
            m.warehouse_id, w.name AS warehouse_name,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END),0) AS qty,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.amount ELSE m.amount END),0) AS value
       FROM item_movements m
       JOIN items i ON i.id = m.item_id
       JOIN warehouses w ON w.id = m.warehouse_id
      WHERE ${cond}
      GROUP BY m.item_id, i.code, i.name, i.unit, m.warehouse_id, w.name
      ORDER BY i.code, w.name`,
    params,
  );

  let totalValue = 0n;
  const data = grouped.rows.map((r) => {
    const qty = dec(r.qty);
    const value = dec(r.value);
    totalValue += value;
    return {
      itemId: r.item_id,
      itemCode: r.item_code,
      itemName: r.item_name,
      unit: r.unit,
      warehouseId: r.warehouse_id,
      warehouseName: r.warehouse_name,
      qty: fmt(qty),
      unit_cost: fmt(qty > 0n ? divAmount(value, qty) : 0n),
      value: fmt(value),
    };
  });

  const mov = await db.query<{
    id: string;
    item_id: string;
    item_code: string;
    item_name: string;
    warehouse_id: string;
    warehouse_name: string;
    type: string;
    date: string | Date;
    qty: string;
    unit_cost: string;
    amount: string;
    ref_type: string | null;
    ref_id: string | null;
    journal_id: string | null;
    memo: string;
    created_at: string;
  }>(
    `SELECT m.id, m.item_id, i.code AS item_code, i.name AS item_name,
            m.warehouse_id, w.name AS warehouse_name, m.type, m.date, m.qty,
            m.unit_cost, m.amount, m.ref_type, m.ref_id, m.journal_id, m.memo, m.created_at
       FROM item_movements m
       JOIN items i ON i.id = m.item_id
       JOIN warehouses w ON w.id = m.warehouse_id
      WHERE ${cond}
      ORDER BY m.date, m.created_at, m.id`,
    params,
  );

  const movements = mov.rows.map((r) => ({
    id: r.id,
    itemId: r.item_id,
    itemCode: r.item_code,
    itemName: r.item_name,
    warehouseId: r.warehouse_id,
    warehouseName: r.warehouse_name,
    type: r.type,
    date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10),
    qty: fmt(dec(r.qty)),
    unit_cost: fmt(dec(r.unit_cost)),
    amount: fmt(dec(r.amount)),
    refType: r.ref_type,
    refId: r.ref_id,
    journalId: r.journal_id,
    memo: r.memo,
    created_at: r.created_at,
  }));

  return {
    asOf: filters.date ?? null,
    data,
    movements,
    totalValue: fmt(totalValue),
  };
}

// ------------------------------------------------------------------- FIFO

interface FifoLayer {
  seq: number;
  date: string;
  refType: string | null;
  qty: bigint;
  unitCost: bigint;
  value: bigint;
}

function adjustLayerValues(layers: FifoLayer[], diff: bigint): void {
  let rem = diff;
  if (rem > 0n) {
    for (const l of layers) {
      if (rem <= 0n) break;
      const cut = rem < l.value ? rem : l.value;
      l.value -= cut;
      rem -= cut;
      if (l.qty > 0n) l.unitCost = divAmount(l.value, l.qty);
    }
  } else if (rem < 0n) {
    const add = -rem;
    if (layers.length) {
      layers[0].value += add;
      if (layers[0].qty > 0n) layers[0].unitCost = divAmount(layers[0].value, layers[0].qty);
    }
  }
}

async function replayFifo(
  db: Queryable,
  companyId: string,
  itemId: string,
  warehouseId: string,
  consumeQty = 0n,
): Promise<{ layers: FifoLayer[]; totalCost: bigint; layersUsed: { qty: bigint; unitCost: bigint }[] }> {
  const r = await db.query<{
    type: string;
    date: string | Date;
    qty: string;
    unit_cost: string;
    amount: string;
    ref_type: string | null;
  }>(
    `SELECT type, date, qty, unit_cost, amount, ref_type
       FROM item_movements
      WHERE company_id = $1 AND item_id = $2 AND warehouse_id = $3
      ORDER BY date ASC, created_at ASC, id ASC`,
    [companyId, itemId, warehouseId],
  );
  const layers: FifoLayer[] = [];
  let seq = 0;
  for (const row of r.rows) {
    const qty = dec(row.qty);
    const uc = dec(row.unit_cost);
    const amt = dec(row.amount);
    const isIn = row.type === "IN" || (row.type === "ADJUSTMENT" && qty > 0n);
    const date = dateStr(row.date);
    if (isIn) {
      layers.push({ seq: ++seq, date, refType: row.ref_type, qty, unitCost: uc, value: amt });
      continue;
    }
    const outQty = row.type === "OUT" ? qty : -qty;
    if (outQty <= 0n) continue;
    let rem = outQty;
    let consumed = 0n;
    while (rem > 0n && layers.length) {
      const l = layers[0];
      const take = l.qty < rem ? l.qty : rem;
      const effCost = l.qty > 0n ? divAmount(l.value, l.qty) : 0n;
      const c = mulAmount(take, effCost);
      l.qty -= take;
      l.value -= c;
      if (l.qty > 0n) l.unitCost = divAmount(l.value, l.qty);
      consumed += c;
      rem -= take;
      if (l.qty <= 0n) layers.shift();
    }
    if (row.type === "ADJUSTMENT") {
      const target = amt < 0n ? -amt : amt;
      const diff = target - consumed;
      if (diff !== 0n) adjustLayerValues(layers, diff);
    }
  }

  let totalCost = 0n;
  const layersUsed: { qty: bigint; unitCost: bigint }[] = [];
  if (consumeQty > 0n) {
    let rem = consumeQty;
    while (rem > 0n && layers.length) {
      const l = layers[0];
      const take = l.qty < rem ? l.qty : rem;
      const effCost = l.qty > 0n ? divAmount(l.value, l.qty) : 0n;
      const c = mulAmount(take, effCost);
      totalCost += c;
      layersUsed.push({ qty: take, unitCost: effCost });
      l.qty -= take;
      l.value -= c;
      if (l.qty > 0n) l.unitCost = divAmount(l.value, l.qty);
      rem -= take;
      if (l.qty <= 0n) layers.shift();
    }
  }
  return { layers, totalCost, layersUsed };
}

export async function consumeStockFifo(
  db: Queryable,
  companyId: string,
  itemId: string,
  warehouseId: string,
  qty: bigint,
): Promise<{ totalCost: bigint; layersUsed: { qty: bigint; unitCost: bigint }[] }> {
  const res = await replayFifo(db, companyId, itemId, warehouseId, qty);
  return { totalCost: res.totalCost, layersUsed: res.layersUsed };
}

export async function getItemLayers(
  db: Queryable,
  companyId: string,
  itemId: string,
  warehouseId?: string,
) {
  const item = await getItemRow(db, companyId, itemId);
  if (item.cost_method !== "FIFO") throw new LedgerError("Item does not use FIFO", 400);
  const whId = await resolveWarehouseId(db, companyId, warehouseId);
  const res = await replayFifo(db, companyId, itemId, whId);
  return {
    itemId: item.id,
    warehouseId: whId,
    layers: res.layers.map((l) => ({
      seq: l.seq,
      date: l.date,
      refType: l.refType,
      qty: fmt(l.qty),
      unitCost: fmt(l.unitCost),
      value: fmt(l.value),
    })),
  };
}

// ----------------------------------------------------------- Item locations

export async function listItemLocations(db: Queryable, companyId: string, itemId?: string) {
  if (!itemId) throw new LedgerError("itemId required", 400);
  const item = await getItemRow(db, companyId, itemId);
  const r = await db.query<{
    warehouse_id: string;
    warehouse_name: string;
    qty: string;
    value: string;
  }>(
    `SELECT w.id AS warehouse_id, w.name AS warehouse_name,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END),0) AS qty,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.amount ELSE m.amount END),0) AS value
       FROM warehouses w
       LEFT JOIN item_movements m
         ON m.warehouse_id = w.id AND m.company_id = w.company_id AND m.item_id = $2
      WHERE w.company_id = $1 AND w.is_active = true
      GROUP BY w.id, w.name
      ORDER BY w.name`,
    [companyId, item.id],
  );
  return {
    data: r.rows.map((x) => {
      const qty = dec(x.qty);
      const value = dec(x.value);
      return {
        warehouseId: x.warehouse_id,
        warehouseName: x.warehouse_name,
        qty: fmt(qty),
        value: fmt(value),
        avg: fmt(qty > 0n ? divAmount(value, qty) : 0n),
      };
    }),
  };
}

// ------------------------------------------------------------ Transfers (TRF)

export async function createItemTransfer(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    itemId?: string;
    fromWarehouseId?: string;
    toWarehouseId?: string;
    qty?: string | number;
    memo?: string;
  },
) {
  if (!body?.date || !body?.itemId || !body?.fromWarehouseId || !body?.toWarehouseId) {
    throw new LedgerError("date, itemId, fromWarehouseId and toWarehouseId required", 400);
  }
  if (body.fromWarehouseId === body.toWarehouseId) {
    throw new LedgerError("fromWarehouseId and toWarehouseId must differ", 400);
  }
  if (body.qty === undefined || body.qty === null || body.qty === "") throw new LedgerError("qty required", 400);
  const qty = dec(body.qty);
  if (qty <= 0n) throw new LedgerError("qty must be greater than 0", 400);
  const item = await getItemRow(db, ctx.companyId, body.itemId);
  const fromWh = await getWarehouseRow(db, ctx.companyId, body.fromWarehouseId);
  const toWh = await getWarehouseRow(db, ctx.companyId, body.toWarehouseId);
  const origin = await getStockState(db, ctx.companyId, item.id, fromWh.id);
  if (qty > origin.qty) {
    throw new LedgerError(
      `Insufficient stock for item ${item.code}; available ${fmt(origin.qty)}, requested ${fmt(qty)}`,
      400,
    );
  }
  let unitCost: bigint;
  let amount: bigint;
  if (item.cost_method === "FIFO") {
    const fifoTotal = (await consumeStockFifo(db, ctx.companyId, item.id, fromWh.id, qty)).totalCost;
    unitCost = divAmount(fifoTotal, qty);
    amount = fifoTotal;
  } else {
    unitCost = origin.avg;
    amount = mulAmount(qty, unitCost);
  }
  const number = await nextNumber(db, ctx.companyId, "TRF", "item_transfers");
  const id = randomUUID();
  await db.query(
    `INSERT INTO item_transfers
       (id, company_id, number, date, item_id, from_warehouse_id, to_warehouse_id, qty, unit_cost, amount, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'POSTED',$11)`,
    [
      id, ctx.companyId, number, body.date, item.id, fromWh.id, toWh.id,
      fmt(qty), fmt(unitCost), fmt(amount), body.memo ?? "",
    ],
  );
  await insertItemMovement(db, {
    companyId: ctx.companyId, itemId: item.id, warehouseId: fromWh.id, type: "OUT",
    date: body.date, qty, unitCost, amount, refType: "TRF", refId: id, memo: body.memo ?? number,
  });
  await insertItemMovement(db, {
    companyId: ctx.companyId, itemId: item.id, warehouseId: toWh.id, type: "IN",
    date: body.date, qty, unitCost, amount, refType: "TRF", refId: id, memo: body.memo ?? number,
  });
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "item_transfer",
    entityId: id,
    detail: { number, itemId: item.id, qty: fmt(qty), from: fromWh.id, to: toWh.id },
  });
  return {
    id,
    number,
    date: body.date,
    itemId: item.id,
    fromWarehouseId: fromWh.id,
    toWarehouseId: toWh.id,
    qty: fmt(qty),
    unitCost: fmt(unitCost),
    amount: fmt(amount),
    status: "POSTED",
    memo: body.memo ?? "",
  };
}

export async function listItemTransfers(
  db: Queryable,
  companyId: string,
  filters: { itemId?: string; warehouseId?: string } = {},
) {
  const where = ["t.company_id = $1"];
  const params: unknown[] = [companyId];
  if (filters.itemId) where.push(`t.item_id = $${params.push(filters.itemId)}`);
  if (filters.warehouseId) {
    const idx = params.push(filters.warehouseId);
    where.push(`(t.from_warehouse_id = $${idx} OR t.to_warehouse_id = $${idx})`);
  }
  const r = await db.query(
    `SELECT t.id, t.number, t.date, t.item_id, i.code AS item_code, i.name AS item_name,
            t.from_warehouse_id, fw.name AS from_warehouse_name,
            t.to_warehouse_id, tw.name AS to_warehouse_name,
            t.qty, t.unit_cost, t.amount, t.status, t.memo, t.created_at
       FROM item_transfers t
       JOIN items i ON i.id = t.item_id
       JOIN warehouses fw ON fw.id = t.from_warehouse_id
       JOIN warehouses tw ON tw.id = t.to_warehouse_id
      WHERE ${where.join(" AND ")}
      ORDER BY t.date DESC, t.number DESC`,
    params,
  );
  return { data: r.rows };
}

export async function voidItemTransfer(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{
    id: string; number: string; date: string; item_id: string; from_warehouse_id: string;
    to_warehouse_id: string; qty: string; unit_cost: string; amount: string; status: string;
  }>(
    `SELECT id, number, date, item_id, from_warehouse_id, to_warehouse_id, qty, unit_cost, amount, status
       FROM item_transfers WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const t = r.rows[0];
  if (!t) throw new LedgerError("Item transfer not found", 404);
  if (t.status === "VOID") throw new LedgerError("Item transfer already void", 400);
  const date = dateStr(t.date);
  const qty = dec(t.qty);
  const unitCost = dec(t.unit_cost);
  const amount = dec(t.amount);
  await insertItemMovement(db, {
    companyId: ctx.companyId, itemId: t.item_id, warehouseId: t.from_warehouse_id, type: "IN",
    date, qty, unitCost, amount, refType: "TRFVOID", refId: id, memo: t.number,
  });
  await insertItemMovement(db, {
    companyId: ctx.companyId, itemId: t.item_id, warehouseId: t.to_warehouse_id, type: "OUT",
    date, qty, unitCost, amount, refType: "TRFVOID", refId: id, memo: t.number,
  });
  await db.query(`UPDATE item_transfers SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "item_transfer",
    entityId: id,
    detail: { number: t.number },
  });
  return { id, number: t.number, status: "VOID" };
}

// -------------------------------------------------------- Stock opname (OPN)

async function getOpnameRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; warehouse_id: string; status: string;
    memo: string; journal_refs: string[] | string; created_at: string;
  }>(
    `SELECT id, number, date, warehouse_id, status, memo, journal_refs, created_at
       FROM stock_opnames WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const o = r.rows[0];
  if (!o) throw new LedgerError("Stock opname not found", 404);
  return o;
}

function parseJournalRefs(v: string[] | string | null | undefined): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function createStockOpname(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date?: string; warehouseId?: string; memo?: string; itemIds?: string[] },
) {
  if (!body?.date || !body?.warehouseId) throw new LedgerError("date and warehouseId required", 400);
  const warehouse = await getWarehouseRow(db, ctx.companyId, body.warehouseId);
  let itemIds: string[] = [];
  if (Array.isArray(body.itemIds) && body.itemIds.length > 0) {
    const seen = new Set<string>();
    for (const raw of body.itemIds) {
      const item = await getItemRow(db, ctx.companyId, raw);
      if (!seen.has(item.id)) {
        seen.add(item.id);
        itemIds.push(item.id);
      }
    }
  } else {
    const r = await db.query<{ id: string }>(
      `SELECT i.id FROM items i
        WHERE i.company_id = $1 AND i.is_active = true
          AND EXISTS (SELECT 1 FROM item_movements m
                       WHERE m.company_id = $1 AND m.item_id = i.id AND m.warehouse_id = $2)
        ORDER BY i.code`,
      [ctx.companyId, warehouse.id],
    );
    itemIds = r.rows.map((x) => x.id);
    if (itemIds.length === 0) {
      const all = await db.query<{ id: string }>(
        `SELECT id FROM items WHERE company_id = $1 AND is_active = true ORDER BY code`,
        [ctx.companyId],
      );
      itemIds = all.rows.map((x) => x.id);
    }
  }
  const number = await nextNumber(db, ctx.companyId, "OPN", "stock_opnames");
  const id = randomUUID();
  await db.query(
    `INSERT INTO stock_opnames (id, company_id, number, date, warehouse_id, status, memo, journal_refs)
     VALUES ($1,$2,$3,$4,$5,'DRAFT',$6,'[]')`,
    [id, ctx.companyId, number, body.date, warehouse.id, body.memo ?? ""],
  );
  const lines: { itemId: string; itemCode: string; itemName: string; systemQty: string; countedQty: null }[] = [];
  for (const itemId of itemIds) {
    const item = await getItemRow(db, ctx.companyId, itemId);
    const st = await getStockState(db, ctx.companyId, itemId, warehouse.id);
    await db.query(
      `INSERT INTO stock_opname_lines
         (id, company_id, opname_id, item_id, system_qty, counted_qty, unit_cost, difference, amount)
       VALUES ($1,$2,$3,$4,$5,NULL,0,0,0)`,
      [randomUUID(), ctx.companyId, id, itemId, fmt(st.qty)],
    );
    lines.push({
      itemId,
      itemCode: item.code,
      itemName: item.name,
      systemQty: fmt(st.qty),
      countedQty: null,
    });
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "stock_opname",
    entityId: id,
    detail: { number, warehouseId: warehouse.id, lines: lines.length },
  });
  return { id, number, status: "DRAFT", lines };
}

export async function listStockOpnames(db: Queryable, companyId: string, filters: { status?: string } = {}) {
  const where = ["o.company_id = $1"];
  const params: unknown[] = [companyId];
  if (filters.status) where.push(`o.status = $${params.push(filters.status)}`);
  const r = await db.query(
    `SELECT o.id, o.number, o.date, o.warehouse_id, w.name AS warehouse_name,
            o.status, o.memo, o.journal_refs, o.created_at
       FROM stock_opnames o
       JOIN warehouses w ON w.id = o.warehouse_id
      WHERE ${where.join(" AND ")}
      ORDER BY o.date DESC, o.number DESC`,
    params,
  );
  return { data: r.rows };
}

export async function getStockOpname(db: Queryable, companyId: string, id: string) {
  const o = await getOpnameRow(db, companyId, id);
  const wh = await db.query<{ name: string }>(`SELECT name FROM warehouses WHERE id = $1`, [o.warehouse_id]);
  const lines = await db.query(
    `SELECT l.id, l.item_id, i.code AS item_code, i.name AS item_name,
            l.system_qty, l.counted_qty, l.unit_cost, l.difference, l.amount
       FROM stock_opname_lines l
       JOIN items i ON i.id = l.item_id
      WHERE l.opname_id = $1 AND l.company_id = $2
      ORDER BY i.code`,
    [id, companyId],
  );
  return {
    ...o,
    warehouse_name: wh.rows[0]?.name ?? null,
    journal_refs: parseJournalRefs(o.journal_refs),
    lines: lines.rows.map((l) => ({
      id: l.id,
      itemId: l.item_id,
      itemCode: l.item_code,
      itemName: l.item_name,
      systemQty: l.system_qty,
      countedQty: l.counted_qty,
      unitCost: l.unit_cost,
      difference: l.difference,
      amount: l.amount,
    })),
  };
}

export async function countStockOpname(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { lines?: { itemId?: string; countedQty?: string | number }[] },
) {
  const o = await getOpnameRow(db, ctx.companyId, id);
  if (o.status !== "DRAFT") throw new LedgerError("Stock opname is not DRAFT", 400);
  if (!Array.isArray(body?.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);
  const existing = await db.query<{ item_id: string; system_qty: string }>(
    `SELECT item_id, system_qty FROM stock_opname_lines WHERE opname_id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const member = new Set(existing.rows.map((r) => r.item_id));
  for (const l of body.lines) {
    if (!l?.itemId || !member.has(l.itemId)) {
      throw new LedgerError("Item is not part of this stock opname", 400);
    }
    if (l.countedQty === undefined || l.countedQty === null || l.countedQty === "") {
      throw new LedgerError("countedQty required", 400);
    }
    const counted = dec(l.countedQty);
    if (counted < 0n) throw new LedgerError("countedQty cannot be negative", 400);
  }
  for (const l of body.lines) {
    const counted = dec(l.countedQty as string | number);
    const lineRow = await db.query<{ id: string; system_qty: string }>(
      `SELECT id, system_qty FROM stock_opname_lines WHERE opname_id = $1 AND item_id = $2 AND company_id = $3`,
      [id, l.itemId, ctx.companyId],
    );
    const line = lineRow.rows[0];
    const systemQty = dec(line.system_qty);
    const difference = counted - systemQty;
    const st = await getStockState(db, ctx.companyId, l.itemId!, o.warehouse_id);
    const unitCost = st.avg;
    const amount = mulAmount(difference, unitCost);
    await db.query(
      `UPDATE stock_opname_lines
          SET counted_qty = $1, unit_cost = $2, difference = $3, amount = $4
        WHERE id = $5 AND company_id = $6`,
      [fmt(counted), fmt(unitCost), fmt(difference), fmt(amount), line.id, ctx.companyId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "COUNT",
    entity: "stock_opname",
    entityId: id,
    detail: { number: o.number, lines: body.lines.length },
  });
  return getStockOpname(db, ctx.companyId, id);
}

export async function postStockOpname(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const o = await getOpnameRow(db, ctx.companyId, id);
  if (o.status !== "DRAFT") throw new LedgerError("Stock opname is not DRAFT", 400);
  const lines = await db.query<{
    id: string; item_id: string; system_qty: string; counted_qty: string | null;
    unit_cost: string; difference: string; amount: string;
  }>(
    `SELECT id, item_id, system_qty, counted_qty, unit_cost, difference, amount
       FROM stock_opname_lines WHERE opname_id = $1 AND company_id = $2 ORDER BY item_id`,
    [id, ctx.companyId],
  );
  if (lines.rows.some((l) => l.counted_qty === null || l.counted_qty === undefined)) {
    throw new LedgerError("All lines must be counted before posting", 400);
  }
  const date = dateStr(o.date);
  const invAccount = await accountIdByCode(db, ctx.companyId, "1300");
  const diffAccount = await accountIdByCode(db, ctx.companyId, "5990");
  const journals: { id: string; number: string }[] = [];
  const adjustments: { itemId: string; delta: string; amount: string }[] = [];
  for (const l of lines.rows) {
    const systemQty = dec(l.system_qty);
    const countedQty = dec(l.counted_qty as string);
    const delta = countedQty - systemQty;
    if (delta === 0n) continue;
    const item = await getItemRow(db, ctx.companyId, l.item_id);
    const st = await getStockState(db, ctx.companyId, item.id, o.warehouse_id);
    const lineCost = dec(l.unit_cost);
    let effectiveCost: bigint;
    let amount: bigint;
    if (delta > 0n) {
      effectiveCost = lineCost > 0n ? lineCost : st.avg;
      amount = mulAmount(delta, effectiveCost);
    } else if (item.cost_method === "FIFO") {
      const fifo = await consumeStockFifo(db, ctx.companyId, item.id, o.warehouse_id, -delta);
      amount = -fifo.totalCost;
      effectiveCost = divAmount(fifo.totalCost, -delta);
    } else {
      effectiveCost = lineCost > 0n ? lineCost : st.avg;
      amount = mulAmount(delta, effectiveCost);
    }
    const absAmount = amount < 0n ? -amount : amount;
    let journalId: string | null = null;
    let journalNumber: string | null = null;
    if (absAmount > 0n) {
      const journal = await postJournal(db, {
        companyId: ctx.companyId,
        date,
        memo: `Stok opname ${o.number}`,
        source: "OPN",
        userId: ctx.userId,
        lines:
          delta > 0n
            ? [
                { accountId: invAccount, debit: fmt(absAmount) },
                { accountId: diffAccount, credit: fmt(absAmount) },
              ]
            : [
                { accountId: diffAccount, debit: fmt(absAmount) },
                { accountId: invAccount, credit: fmt(absAmount) },
              ],
      });
      journalId = journal.id;
      journalNumber = journal.number;
      journals.push({ id: journal.id, number: journal.number });
    }
    await insertItemMovement(db, {
      companyId: ctx.companyId,
      itemId: item.id,
      warehouseId: o.warehouse_id,
      type: "ADJUSTMENT",
      date,
      qty: delta,
      unitCost: effectiveCost,
      amount,
      refType: "OPN",
      refId: id,
      journalId,
      memo: `Stok opname ${o.number}`,
    });
    await db.query(
      `UPDATE stock_opname_lines SET unit_cost = $1, difference = $2, amount = $3
        WHERE id = $4 AND company_id = $5`,
      [fmt(effectiveCost), fmt(delta), fmt(amount), l.id, ctx.companyId],
    );
    adjustments.push({ itemId: item.id, delta: fmt(delta), amount: fmt(amount) });
    void journalNumber;
  }
  await db.query(
    `UPDATE stock_opnames SET status = 'POSTED', journal_refs = $1 WHERE id = $2 AND company_id = $3`,
    [JSON.stringify(journals.map((j) => j.id)), id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "stock_opname",
    entityId: id,
    detail: { number: o.number, journals: journals.map((j) => j.number) },
  });
  return { id, number: o.number, status: "POSTED", journals, adjustments };
}

export async function voidStockOpname(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const o = await getOpnameRow(db, ctx.companyId, id);
  if (o.status === "VOID") throw new LedgerError("Stock opname already void", 400);
  if (o.status !== "POSTED") throw new LedgerError("Stock opname is not POSTED", 400);
  const date = dateStr(o.date);
  const journalRefs = parseJournalRefs(o.journal_refs);
  for (const jid of journalRefs) {
    await reverseJournal(db, ctx.companyId, jid, {
      userId: ctx.userId,
      memo: `Reversal of stock opname ${o.number}`,
    });
  }
  const lines = await db.query<{ item_id: string; difference: string; unit_cost: string; amount: string }>(
    `SELECT item_id, difference, unit_cost, amount FROM stock_opname_lines
      WHERE opname_id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  for (const l of lines.rows) {
    const delta = dec(l.difference);
    if (delta === 0n) continue;
    await insertItemMovement(db, {
      companyId: ctx.companyId,
      itemId: l.item_id,
      warehouseId: o.warehouse_id,
      type: delta > 0n ? "OUT" : "IN",
      date,
      qty: delta > 0n ? delta : -delta,
      unitCost: dec(l.unit_cost),
      amount: delta > 0n ? dec(l.amount) : -dec(l.amount),
      refType: "OPNVOID",
      refId: id,
      memo: `Void stok opname ${o.number}`,
    });
  }
  await db.query(`UPDATE stock_opnames SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "stock_opname",
    entityId: id,
    detail: { number: o.number },
  });
  return { id, number: o.number, status: "VOID" };
}

// --------------------------------------------------------- Minimum stock

export async function stockMinimumReport(db: Queryable, companyId: string) {
  const r = await db.query<{
    id: string; code: string; name: string; unit: string; min_qty: string; stock_qty: string;
  }>(
    `SELECT i.id, i.code, i.name, i.unit, i.min_qty,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END),0) AS stock_qty
       FROM items i
       LEFT JOIN item_movements m ON m.item_id = i.id AND m.company_id = i.company_id
      WHERE i.company_id = $1 AND i.is_active = true AND i.min_qty > 0
      GROUP BY i.id, i.code, i.name, i.unit, i.min_qty`,
    [companyId],
  );
  const rows = r.rows
    .map((x) => {
      const minQty = dec(x.min_qty);
      const stockQty = dec(x.stock_qty);
      const shortfall = minQty > stockQty ? minQty - stockQty : 0n;
      return { itemId: x.id, code: x.code, name: x.name, unit: x.unit, minQty, stockQty, shortfall };
    })
    .filter((x) => x.shortfall > 0n)
    .sort((a, b) => (b.shortfall > a.shortfall ? 1 : b.shortfall < a.shortfall ? -1 : a.code.localeCompare(b.code)))
    .map((x) => ({
      itemId: x.itemId,
      code: x.code,
      name: x.name,
      unit: x.unit,
      minQty: fmt(x.minQty),
      stockQty: fmt(x.stockQty),
      shortfall: fmt(x.shortfall),
    }));
  return { rows };
}
