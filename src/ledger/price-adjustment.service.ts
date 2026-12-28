// F70: Penyesuaian Harga/Diskon per Kategori Penjualan.
// language: TypeScript, file: src/ledger/price-adjustment.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber } from "../ledger.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function dateOnly(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v ?? "").slice(0, 10);
}

function isDateStr(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export interface PriceAdjustmentLineInput {
  itemId?: string;
  newPrice?: string | number | null;
  discountPercent?: string | number | null;
}

export interface PriceAdjustmentInput {
  date?: string;
  salesCategoryId?: string;
  memo?: string;
  lines?: PriceAdjustmentLineInput[];
}

interface AdjustmentRow {
  id: string;
  number: string;
  date: string | Date;
  sales_category_id: string;
  sales_category_name: string | null;
  memo: string;
  created_at: string | Date;
}

interface AdjustmentLineRow {
  id: string;
  item_id: string;
  item_code: string | null;
  item_name: string | null;
  new_price: string | null;
  discount_percent: string;
}

function lineJson(l: AdjustmentLineRow) {
  return {
    id: l.id,
    itemId: l.item_id,
    itemCode: l.item_code ?? "",
    itemName: l.item_name ?? "",
    newPrice: l.new_price === null ? null : fmt(dec(l.new_price)),
    discountPercent: fmt(dec(l.discount_percent)),
  };
}

async function loadAdjustment(db: Queryable, companyId: string, id: string) {
  if (!UUID_RE.test(id)) throw new LedgerError("Price adjustment not found", 404);
  const r = await db.query<AdjustmentRow>(
    `SELECT pa.id, pa.number, pa.date, pa.sales_category_id, sc.name AS sales_category_name, pa.memo, pa.created_at
       FROM price_adjustments pa
       LEFT JOIN sales_categories sc ON sc.id = pa.sales_category_id AND sc.company_id = pa.company_id
      WHERE pa.id = $1 AND pa.company_id = $2`,
    [id, companyId],
  );
  const adj = r.rows[0];
  if (!adj) throw new LedgerError("Price adjustment not found", 404);
  const lines = await db.query<AdjustmentLineRow>(
    `SELECT pal.id, pal.item_id, i.code AS item_code, i.name AS item_name, pal.new_price, pal.discount_percent
       FROM price_adjustment_lines pal
       LEFT JOIN items i ON i.id = pal.item_id AND i.company_id = pal.company_id
      WHERE pal.adjustment_id = $1 AND pal.company_id = $2
      ORDER BY i.code NULLS LAST, pal.id`,
    [id, companyId],
  );
  return {
    id: adj.id,
    number: adj.number,
    date: dateOnly(adj.date),
    salesCategoryId: adj.sales_category_id,
    salesCategoryName: adj.sales_category_name ?? "",
    memo: adj.memo,
    createdAt: adj.created_at instanceof Date ? adj.created_at.toISOString() : String(adj.created_at),
    lines: lines.rows.map(lineJson),
  };
}

export async function listPriceAdjustments(db: Queryable, companyId: string) {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM price_adjustments WHERE company_id = $1 ORDER BY date DESC, created_at DESC, number DESC`,
    [companyId],
  );
  const data = [];
  for (const row of r.rows) data.push(await loadAdjustment(db, companyId, row.id));
  return { data };
}

export async function getPriceAdjustment(db: Queryable, companyId: string, id: string) {
  return loadAdjustment(db, companyId, id);
}

export async function createPriceAdjustment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: PriceAdjustmentInput,
) {
  const date = body?.date;
  if (!isDateStr(date)) throw new LedgerError("date required (YYYY-MM-DD)", 400);
  const salesCategoryId = String(body?.salesCategoryId ?? "").trim();
  if (!salesCategoryId) throw new LedgerError("salesCategoryId required", 400);
  if (!UUID_RE.test(salesCategoryId)) throw new LedgerError("Sales category not found", 404);
  const cat = await db.query(
    `SELECT 1 FROM sales_categories WHERE id = $1 AND company_id = $2`,
    [salesCategoryId, ctx.companyId],
  );
  if (!cat.rows.length) throw new LedgerError("Sales category not found", 404);

  const rawLines = Array.isArray(body?.lines) ? body.lines : [];
  if (!rawLines.length) throw new LedgerError("lines required", 400);

  const seen = new Set<string>();
  const lines: { itemId: string; newPrice: bigint | null; discountPercent: bigint }[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const l = rawLines[i];
    if (!l) throw new LedgerError(`line ${i + 1} invalid`, 400);
    const itemId = String(l.itemId ?? "").trim();
    if (!itemId || !UUID_RE.test(itemId)) throw new LedgerError("Item not found", 404);
    if (seen.has(itemId)) throw new LedgerError(`Duplicate item on line ${i + 1}`, 400);
    seen.add(itemId);
    const item = await db.query(
      `SELECT 1 FROM items WHERE id = $1 AND company_id = $2`,
      [itemId, ctx.companyId],
    );
    if (!item.rows.length) throw new LedgerError("Item not found", 404);

    let newPrice: bigint | null = null;
    if (l.newPrice !== undefined && l.newPrice !== null && l.newPrice !== "") {
      newPrice = dec(l.newPrice);
      if (newPrice < 0n) throw new LedgerError("newPrice cannot be negative", 400);
    }
    let discountPercent = 0n;
    if (l.discountPercent !== undefined && l.discountPercent !== null && l.discountPercent !== "") {
      discountPercent = dec(l.discountPercent);
      if (discountPercent < 0n) throw new LedgerError("discountPercent cannot be negative", 400);
      if (discountPercent > dec("100")) throw new LedgerError("discountPercent cannot exceed 100", 400);
    }
    if (newPrice === null && discountPercent === 0n) {
      throw new LedgerError(`line ${i + 1} requires newPrice or discountPercent`, 400);
    }
    lines.push({ itemId, newPrice, discountPercent });
  }

  const number = await nextNumber(db, ctx.companyId, "PA", "price_adjustments", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO price_adjustments (id, company_id, number, date, sales_category_id, memo)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, ctx.companyId, number, date, salesCategoryId, String(body?.memo ?? "")],
  );
  for (const l of lines) {
    await db.query(
      `INSERT INTO price_adjustment_lines (id, company_id, adjustment_id, item_id, new_price, discount_percent)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), ctx.companyId, id, l.itemId, l.newPrice === null ? null : fmt(l.newPrice), fmt(l.discountPercent)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "price_adjustment",
    entityId: id,
    detail: { number, salesCategoryId, lineCount: lines.length },
  });
  return loadAdjustment(db, ctx.companyId, id);
}

export async function deletePriceAdjustment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  await loadAdjustment(db, ctx.companyId, id);
  await db.query(`DELETE FROM price_adjustments WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "price_adjustment",
    entityId: id,
  });
  return { deleted: true, id };
}

interface EffectiveRow {
  item_id: string;
  item_code: string;
  item_name: string;
  selling_price: string;
  adjustment_id: string | null;
  number: string | null;
  date: string | Date | null;
  new_price: string | null;
  discount_percent: string | null;
}

// Penyesuaian aktif per barang untuk satu kategori penjualan:
// baris terbaru menurut (date, created_at, id) di antara dokumen kategori tsb.
async function effectiveRows(
  db: Queryable,
  companyId: string,
  salesCategoryId: string,
  itemIds: string[],
): Promise<EffectiveRow[]> {
  const r = await db.query<EffectiveRow>(
    `SELECT i.id AS item_id, i.code AS item_code, i.name AS item_name, i.selling_price,
            adj.id AS adjustment_id, adj.number, adj.date, adj.new_price, adj.discount_percent
       FROM items i
       LEFT JOIN LATERAL (
         SELECT pa.id, pa.number, pa.date, pal.new_price, pal.discount_percent
           FROM price_adjustment_lines pal
           JOIN price_adjustments pa ON pa.id = pal.adjustment_id AND pa.company_id = pal.company_id
          WHERE pal.company_id = i.company_id
            AND pal.item_id = i.id
            AND pa.sales_category_id = $2
          ORDER BY pa.date DESC, pa.created_at DESC, pal.id DESC
          LIMIT 1
       ) adj ON true
      WHERE i.company_id = $1 AND i.id = ANY($3::uuid[])
      ORDER BY i.code`,
    [companyId, salesCategoryId, itemIds],
  );
  return r.rows;
}

function effectiveUnitPrice(row: { selling_price: string; new_price: string | null }): bigint {
  return row.new_price === null ? dec(row.selling_price) : dec(row.new_price);
}

export async function effectivePriceAdjustment(
  db: Queryable,
  companyId: string,
  salesCategoryId: string,
  itemId: string,
) {
  if (!salesCategoryId) throw new LedgerError("salesCategoryId required", 400);
  if (!itemId) throw new LedgerError("itemId required", 400);
  if (!UUID_RE.test(salesCategoryId)) throw new LedgerError("Sales category not found", 404);
  if (!UUID_RE.test(itemId)) throw new LedgerError("Item not found", 404);
  const rows = await effectiveRows(db, companyId, salesCategoryId, [itemId]);
  const row = rows[0];
  if (!row) throw new LedgerError("Item not found", 404);
  const unitPrice = effectiveUnitPrice(row);
  const discountPercent = dec(row.discount_percent ?? "0");
  return {
    itemId: row.item_id,
    itemCode: row.item_code,
    itemName: row.item_name,
    sellingPrice: fmt(dec(row.selling_price)),
    adjustmentId: row.adjustment_id,
    number: row.number ?? "",
    date: row.date ? dateOnly(row.date) : "",
    newPrice: row.new_price === null ? null : fmt(dec(row.new_price)),
    discountPercent: fmt(discountPercent),
    unitPrice: fmt(unitPrice),
  };
}

// Dipakai createSalesInvoice: isi unitPrice & discount baris yang belum diisi
// berdasarkan penyesuaian harga/diskon aktif untuk kategori penjualan faktur.
// unitPrice eksplisit dari pemanggil tidak ditimpa.
export async function applyPriceAdjustments(
  db: Queryable,
  companyId: string,
  salesCategoryId: string,
  lines: { itemId?: string; qty?: string | number; unitPrice?: string | number; discount?: string | number }[],
): Promise<void> {
  const itemIds = [...new Set(
    lines.map((l) => (typeof l?.itemId === "string" ? l.itemId : "")).filter((x) => UUID_RE.test(x)),
  )];
  if (!itemIds.length) return;
  const rows = await effectiveRows(db, companyId, salesCategoryId, itemIds);
  const byItem = new Map(rows.map((r) => [r.item_id, r]));
  for (const l of lines) {
    const row = l?.itemId ? byItem.get(l.itemId) : undefined;
    if (!row) continue;
    const hasPrice = l.unitPrice !== undefined && l.unitPrice !== null && l.unitPrice !== "";
    // Bila penyesuaian tidak menetapkan new_price, jangan paksa harga master di sini —
    // pemanggil (F71) mengisi harga tier SALES per kuantitas atau harga jual master.
    if (!hasPrice && row.new_price !== null) l.unitPrice = fmt(dec(row.new_price));
    const hasDiscount = l.discount !== undefined && l.discount !== null && l.discount !== "";
    const pct = dec(row.discount_percent ?? "0");
    if (!hasDiscount && pct > 0n && l.qty !== undefined && l.qty !== null && l.qty !== "" && l.unitPrice !== undefined) {
      // qty*unitPrice skala 1e8 (1e4 x 1e4); pct skala 1e4 → pembagi 1e10, pembulatan setengah ke atas.
      const grossRaw = dec(String(l.qty)) * dec(String(l.unitPrice));
      const gross = grossRaw / 10000n;
      const disc = (grossRaw * pct + 5000000000n) / 10000000000n;
      l.discount = fmt(disc > gross ? gross : disc);
    }
  }
}
