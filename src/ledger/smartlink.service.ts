// F36: SmartLink E-Commerce — webhook order real-time + sinkronisasi stok.
// language: TypeScript, file: src/ledger/smartlink.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";
import { mulAmount } from "./inventory.service.js";
import { createSalesOrder } from "./sales.service.js";

interface Ctx {
  companyId: string;
  userId: string;
}

interface EcomOrderRow {
  id: string;
  company_id: string;
  external_id: string;
  order_date: string | Date;
  customer_name: string;
  total: string;
  status: string;
  sales_order_id: string | null;
  payload: unknown;
  channel: string;
  stock_deducted: boolean;
  created_at: string | Date;
}

interface StockRow {
  id: string;
  code: string;
  name: string;
  unit: string;
  brand: string;
  selling_price: string;
  min_qty: string;
  stock_qty: string;
}

interface StockSyncRow {
  id: string;
  company_id: string;
  channel: string;
  item_count: number;
  total_qty: string;
  payload: unknown;
  memo: string;
  created_at: string | Date;
}

function dateOnly(v: string | Date): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function parseDate(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new LedgerError("Invalid date", 400);
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new LedgerError("Invalid date", 400);
  return s;
}

function parsePositive(v: unknown, field: string): bigint {
  let n: bigint;
  try {
    n = dec(String(v ?? ""));
  } catch {
    throw new LedgerError(`${field} invalid`, 400);
  }
  if (n <= 0n) throw new LedgerError(`${field} must be greater than 0`, 400);
  return n;
}

function parseNonNegative(v: unknown, field: string): bigint {
  let n: bigint;
  try {
    n = dec(String(v ?? ""));
  } catch {
    throw new LedgerError(`${field} invalid`, 400);
  }
  if (n < 0n) throw new LedgerError(`${field} cannot be negative`, 400);
  return n;
}

function mapOrder(r: EcomOrderRow) {
  return {
    id: r.id,
    externalId: r.external_id,
    channel: r.channel ?? "",
    orderDate: dateOnly(r.order_date),
    customerName: r.customer_name,
    total: fmt(dec(r.total)),
    status: r.status,
    salesOrderId: r.sales_order_id,
    stockDeducted: Boolean(r.stock_deducted),
    payload: r.payload,
    createdAt: r.created_at,
  };
}

async function stockRows(db: Queryable, companyId: string): Promise<StockRow[]> {
  const r = await db.query<StockRow>(
    `SELECT i.id, i.code, i.name, i.unit, i.brand, i.selling_price, i.min_qty,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END), 0) AS stock_qty
       FROM items i
       LEFT JOIN item_movements m ON m.item_id = i.id AND m.company_id = i.company_id
      WHERE i.company_id = $1 AND i.is_active = true
      GROUP BY i.id, i.code, i.name, i.unit, i.brand, i.selling_price, i.min_qty
      ORDER BY i.code`,
    [companyId],
  );
  return r.rows;
}

function stockJson(x: StockRow) {
  const stockQty = dec(x.stock_qty);
  return {
    itemId: x.id,
    sku: x.code,
    name: x.name,
    unit: x.unit,
    brand: x.brand,
    sellingPrice: fmt(dec(x.selling_price)),
    minQty: fmt(dec(x.min_qty)),
    stockQty: fmt(stockQty),
    available: stockQty > 0n,
  };
}

async function resolveWarehouse(db: Queryable, companyId: string, warehouseId?: string): Promise<string> {
  if (warehouseId) {
    const r = await db.query<{ id: string }>(
      `SELECT id FROM warehouses WHERE id = $1 AND company_id = $2`,
      [warehouseId, companyId],
    );
    if (!r.rows.length) throw new LedgerError("Warehouse not found", 404);
    return r.rows[0].id;
  }
  const r = await db.query<{ id: string }>(
    `SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at, id LIMIT 1`,
    [companyId],
  );
  if (!r.rows.length) throw new LedgerError("Warehouse required", 400);
  return r.rows[0].id;
}

// POST /smartlink/ecommerce/orders — webhook order dari marketplace
export async function receiveEcommerceOrder(
  db: Queryable,
  ctx: Ctx,
  body: {
    channel?: string;
    externalId?: string;
    date?: string;
    customerName?: string;
    items?: { sku?: string; qty?: string | number; unitPrice?: string | number }[];
    createSalesOrder?: boolean;
    deductStock?: boolean;
    warehouseId?: string;
  },
) {
  if (body?.externalId === undefined || body.externalId === null || String(body.externalId).trim() === "") {
    throw new LedgerError("externalId required", 400);
  }
  const externalId = String(body.externalId).trim();
  const existing = await db.query(
    `SELECT 1 FROM ecommerce_orders WHERE company_id = $1 AND external_id = $2 LIMIT 1`,
    [ctx.companyId, externalId],
  );
  if (existing.rows.length) throw new LedgerError("Order already imported", 409);

  const date = body?.date ? parseDate(body.date) : new Date().toISOString().slice(0, 10);
  if (!Array.isArray(body?.items) || body.items.length === 0) throw new LedgerError("items required", 400);

  const lines: {
    sku: string;
    itemId: string;
    itemName: string;
    qty: bigint;
    unitPrice: bigint;
  }[] = [];
  let total = 0n;
  for (const it of body.items) {
    const sku = String(it?.sku ?? "").trim();
    if (!sku) throw new LedgerError("sku required", 400);
    const qty = parsePositive(it?.qty, "qty");
    const unitPrice = parseNonNegative(it?.unitPrice, "unitPrice");
    const itemRes = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM items WHERE company_id = $1 AND code = $2`,
      [ctx.companyId, sku],
    );
    if (!itemRes.rows.length) throw new LedgerError(`Item not found for SKU ${sku}`, 400);
    total += mulAmount(qty, unitPrice);
    lines.push({ sku, itemId: itemRes.rows[0].id, itemName: itemRes.rows[0].name, qty, unitPrice });
  }

  let warehouseId: string | null = null;
  if (body.deductStock) warehouseId = await resolveWarehouse(db, ctx.companyId, body.warehouseId);

  const id = randomUUID();
  const channel = String(body?.channel ?? "").trim();

  let allowNegativeStock = true;
  if (body.deductStock) {
    const pref = await db.query<{ negative_stock_allowed: boolean }>(
      `SELECT negative_stock_allowed FROM company_settings WHERE company_id = $1`,
      [ctx.companyId],
    );
    allowNegativeStock = pref.rows[0]?.negative_stock_allowed ?? true;
  }

  // Validasi stok sebelum menulis apa pun agar order gagal tidak meninggalkan data
  if (body.deductStock && !allowNegativeStock) {
    for (const l of lines) {
      const stock = await db.query<{ qty: string }>(
        `SELECT COALESCE(SUM(CASE WHEN type = 'OUT' THEN -qty ELSE qty END), 0) AS qty
           FROM item_movements WHERE company_id = $1 AND item_id = $2 AND warehouse_id = $3`,
        [ctx.companyId, l.itemId, warehouseId],
      );
      if (dec(stock.rows[0]?.qty ?? "0") < l.qty) {
        throw new LedgerError(`Insufficient stock for SKU ${l.sku}`, 400);
      }
    }
  }

  await db.query(
    `INSERT INTO ecommerce_orders
       (id, company_id, external_id, order_date, customer_name, total, status, payload, channel, stock_deducted)
     VALUES ($1,$2,$3,$4,$5,$6,'IMPORTED',$7,$8,false)`,
    [
      id,
      ctx.companyId,
      externalId,
      date,
      String(body?.customerName ?? ""),
      fmt(total),
      JSON.stringify(body ?? {}),
      channel,
    ],
  );

  try {
    if (body.deductStock) {
      for (const l of lines) {
        await db.query(
          `INSERT INTO item_movements
             (id, company_id, item_id, warehouse_id, type, date, qty, unit_cost, amount, ref_type, ref_id, memo)
           VALUES ($1,$2,$3,$4,'OUT',$5,$6,$7,$8,'ECOM',$9,$10)`,
          [
            randomUUID(),
            ctx.companyId,
            l.itemId,
            warehouseId,
            date,
            fmt(l.qty),
            fmt(l.unitPrice),
            fmt(mulAmount(l.qty, l.unitPrice)),
            id,
            `SmartLink ${channel || "e-commerce"} ${externalId}`,
          ],
        );
      }
      await db.query(`UPDATE ecommerce_orders SET stock_deducted = true WHERE id = $1 AND company_id = $2`, [
        id,
        ctx.companyId,
      ]);
    }

    if (body.createSalesOrder) {
      const so = await createSalesOrder(db, ctx, {
        date,
        customerName: String(body.customerName ?? "") || "Pelanggan E-Commerce",
        memo: `Import e-commerce ${externalId}`,
        lines: lines.map((l) => ({
          description: l.itemName,
          qty: fmt(l.qty),
          unitPrice: fmt(l.unitPrice),
          itemId: l.itemId,
        })),
      });
      await db.query(
        `UPDATE ecommerce_orders SET status = 'ORDERED', sales_order_id = $1 WHERE id = $2 AND company_id = $3`,
        [so.id, id, ctx.companyId],
      );
    }
  } catch (e) {
    // Kompensasi: hapus mutasi stok & order agar webhook gagal bisa diulang
    await db.query(`DELETE FROM item_movements WHERE company_id = $1 AND ref_type = 'ECOM' AND ref_id = $2`, [
      ctx.companyId,
      id,
    ]);
    await db.query(`DELETE FROM ecommerce_orders WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
    throw e;
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId || null,
    action: "IMPORT",
    entity: "ecommerce_order",
    entityId: id,
    detail: { externalId, channel, lines: lines.length, total: fmt(total), deductStock: Boolean(body.deductStock) },
  });

  const r = await db.query<EcomOrderRow>(
    `SELECT id, company_id, external_id, order_date, customer_name, total, status,
            sales_order_id, payload, channel, stock_deducted, created_at
       FROM ecommerce_orders WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return mapOrder(r.rows[0]);
}

// GET /smartlink/ecommerce/stock — snapshot stok per SKU untuk push ke marketplace
export async function ecommerceStock(db: Queryable, companyId: string, onlyAvailable?: boolean) {
  const rows = await stockRows(db, companyId);
  const items = rows.map(stockJson).filter((x) => (onlyAvailable ? x.available : true));
  return {
    generatedAt: new Date().toISOString(),
    itemCount: items.length,
    items,
  };
}

// POST /smartlink/ecommerce/stock/sync — catat snapshot sinkronisasi stok
export async function syncEcommerceStock(
  db: Queryable,
  ctx: Ctx,
  body: { channel?: string; memo?: string } = {},
) {
  const rows = await stockRows(db, ctx.companyId);
  const items = rows.map(stockJson);
  let totalQty = 0n;
  for (const x of rows) totalQty += dec(x.stock_qty);
  const id = randomUUID();
  const channel = String(body?.channel ?? "").trim();
  await db.query(
    `INSERT INTO ecommerce_stock_syncs
       (id, company_id, channel, item_count, total_qty, payload, memo, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      ctx.companyId,
      channel,
      items.length,
      fmt(totalQty),
      JSON.stringify(items),
      String(body?.memo ?? ""),
      ctx.userId || null,
    ],
  );
  const r = await db.query<StockSyncRow>(
    `SELECT id, company_id, channel, item_count, total_qty, payload, memo, created_at
       FROM ecommerce_stock_syncs WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return mapSync(r.rows[0]);
}

function mapSync(r: StockSyncRow) {
  return {
    id: r.id,
    channel: r.channel,
    itemCount: Number(r.item_count),
    totalQty: fmt(dec(r.total_qty)),
    payload: r.payload,
    memo: r.memo,
    createdAt: r.created_at,
  };
}

export async function listEcommerceStockSyncs(db: Queryable, companyId: string) {
  const r = await db.query<StockSyncRow>(
    `SELECT id, company_id, channel, item_count, total_qty, payload, memo, created_at
       FROM ecommerce_stock_syncs WHERE company_id = $1
      ORDER BY created_at DESC LIMIT 50`,
    [companyId],
  );
  return {
    data: r.rows.map((x) => ({
      id: x.id,
      channel: x.channel,
      itemCount: Number(x.item_count),
      totalQty: fmt(dec(x.total_qty)),
      memo: x.memo,
      createdAt: x.created_at,
    })),
  };
}
