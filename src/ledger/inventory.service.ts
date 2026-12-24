import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, postJournal } from "../ledger.js";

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
  is_active: boolean;
  created_at: string;
}

export async function getItemRow(db: Queryable, companyId: string, id: string): Promise<ItemRow> {
  const r = await db.query<ItemRow>(
    `SELECT id, company_id, code, name, unit, selling_price, cost_method, is_active, created_at
       FROM items WHERE id = $1 AND company_id = $2`,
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
  const unit = body.unit?.trim() || "PCS";
  const costMethod = body.costMethod?.trim() || "AVG";
  const id = randomUUID();
  await db.query(
    `INSERT INTO items (id, company_id, code, name, unit, selling_price, cost_method, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,true)`,
    [id, ctx.companyId, body.code, body.name, unit, fmt(sellingPrice), costMethod],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "item",
    entityId: id,
    detail: { code: body.code, name: body.name },
  });
  return getItemRow(db, ctx.companyId, id);
}

export async function listItems(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT id, code, name, unit, selling_price, cost_method, is_active, created_at
       FROM items WHERE company_id = $1 ORDER BY code`,
    [companyId],
  );
  return { data: r.rows };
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
    isActive?: boolean;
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
  const isActive = body.isActive === undefined ? cur.is_active : body.isActive;
  await db.query(
    `UPDATE items SET code = $1, name = $2, unit = $3, selling_price = $4, cost_method = $5, is_active = $6
      WHERE id = $7 AND company_id = $8`,
    [code, name, unit, fmt(sellingPrice), costMethod, isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "item",
    entityId: id,
    detail: { code, name },
  });
  return getItemRow(db, ctx.companyId, id);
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
  if (delta > 0n) {
    if (!hasUnitCost) {
      throw new LedgerError("unitCost required when increasing stock above current stock", 400);
    }
    effectiveCost = nonNeg(body.unitCost, "unitCost");
  } else if (hasUnitCost) {
    effectiveCost = nonNeg(body.unitCost, "unitCost");
  } else {
    effectiveCost = current.avg;
  }

  const signedAmount = mulAmount(delta, effectiveCost);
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
