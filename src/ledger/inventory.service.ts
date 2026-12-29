import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { readCsvRows, readXlsxRows } from "./xlsx.js";
import { assertModuleEnabled, getModulePreferenceValues } from "./module-preferences.service.js";
import { defaultCategoryId, itemCategoryAccounts } from "./master-data.service.js";
import { attachItemAttributes, loadItemAttributes, saveItemAttributes } from "./custom-attribute.service.js";
import type { LineAttributeValue } from "./custom-attribute.service.js";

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
  brand_id: string | null;
  brand_name: string | null;
  track_serial: boolean;
  track_batch: boolean;
  reorder_qty: string;
  preferred_supplier_id: string | null;
  preferred_supplier_name: string | null;
  last_purchase_price: string | null;
  tax_code_ref: string;
  sales_tax_id: string | null;
  sales_tax_code: string | null;
  sales_tax_rate: string | null;
  purchase_tax_id: string | null;
  purchase_tax_code: string | null;
  purchase_tax_rate: string | null;
}

export const MAX_TAX_CODE_REF_LENGTH = 30;

export function normalizeTaxCodeRef(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new LedgerError("taxCodeRef must be a string", 400);
  const s = v.trim();
  if (s.length > MAX_TAX_CODE_REF_LENGTH) {
    throw new LedgerError(`Field too long (max ${MAX_TAX_CODE_REF_LENGTH})`, 400);
  }
  return s;
}

export const SALES_TAX_KINDS = ["PPN_OUT"];
export const PURCHASE_TAX_KINDS = ["PPN_IN", "PPH23"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Memvalidasi referensi pajak default item: harus ada di master pajak perusahaan
// dan jenisnya cocok (Penjualan: PPN_OUT; Pembelian: PPN_IN atau PPH23).
export async function resolveItemTax(
  db: Queryable,
  companyId: string,
  id: string | null | undefined,
  direction: "SALES" | "PURCHASE",
): Promise<string | null> {
  if (id === undefined || id === null || id === "") return null;
  if (typeof id !== "string" || !UUID_RE.test(id)) throw new LedgerError("Tax not found", 404);
  const r = await db.query<{ kind: string }>(
    `SELECT kind FROM taxes WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Tax not found", 404);
  const kinds = direction === "SALES" ? SALES_TAX_KINDS : PURCHASE_TAX_KINDS;
  if (!kinds.includes(r.rows[0].kind)) {
    throw new LedgerError(
      direction === "SALES" ? "Sales tax must be PPN_OUT" : "Purchase tax must be PPN_IN or PPH23",
      400,
    );
  }
  return id;
}

function itemJson(r: ItemRow) {
  return {
    ...r,
    categoryId: r.category_id,
    categoryName: r.category_name,
    brand: r.brand,
    brandId: r.brand_id ?? null,
    brandName: r.brand_name ?? r.brand ?? "",
    reorderQty: r.reorder_qty,
    preferredSupplierId: r.preferred_supplier_id,
    preferredSupplierName: r.preferred_supplier_name,
    lastPurchasePrice: r.last_purchase_price,
    taxCodeRef: r.tax_code_ref ?? "",
    salesTaxId: r.sales_tax_id ?? null,
    salesTaxCode: r.sales_tax_code ?? "",
    salesTaxRate: r.sales_tax_rate ?? null,
    purchaseTaxId: r.purchase_tax_id ?? null,
    purchaseTaxCode: r.purchase_tax_code ?? "",
    purchaseTaxRate: r.purchase_tax_rate ?? null,
  };
}

async function resolvePreferredSupplier(
  db: Queryable,
  companyId: string,
  id: string | null | undefined,
): Promise<string | null> {
  if (id === undefined || id === null || id === "") return null;
  const r = await db.query(`SELECT 1 FROM contacts WHERE id = $1 AND company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Contact not found", 404);
  return id;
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
            i.min_qty, i.is_active, i.created_at, i.category_id, i.brand, i.brand_id,
            b.name AS brand_name, i.track_serial, i.track_batch,
            i.reorder_qty, i.preferred_supplier_id, sup.name AS preferred_supplier_name,
            i.last_purchase_price, c.name AS category_name,
            i.tax_code_ref, i.sales_tax_id, st.code AS sales_tax_code, st.rate AS sales_tax_rate,
            i.purchase_tax_id, pt.code AS purchase_tax_code, pt.rate AS purchase_tax_rate
       FROM items i
       LEFT JOIN master_categories c ON c.id = i.category_id
       LEFT JOIN brands b ON b.id = i.brand_id
       LEFT JOIN contacts sup ON sup.id = i.preferred_supplier_id
       LEFT JOIN taxes st ON st.id = i.sales_tax_id
       LEFT JOIN taxes pt ON pt.id = i.purchase_tax_id
      WHERE i.id = $1 AND i.company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Item not found", 404);
  return r.rows[0];
}

async function resolveBrand(
  db: Queryable,
  companyId: string,
  brandId: string | null | undefined,
  brandText: string,
): Promise<{ brandId: string | null; brand: string }> {
  if (brandId !== undefined && brandId !== null && brandId !== "") {
    const r = await db.query<{ name: string }>(
      `SELECT name FROM brands WHERE id = $1 AND company_id = $2`,
      [brandId, companyId],
    );
    if (!r.rows.length) throw new LedgerError("Brand not found", 404);
    return { brandId, brand: r.rows[0].name };
  }
  const trimmed = brandText.trim();
  if (trimmed) {
    const r = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM brands WHERE company_id = $1 AND lower(name) = lower($2) LIMIT 1`,
      [companyId, trimmed],
    );
    if (r.rows.length) return { brandId: r.rows[0].id, brand: r.rows[0].name };
  }
  return { brandId: null, brand: brandText };
}

export interface WarehouseRow {
  id: string;
  company_id: string;
  name: string;
  is_active: boolean;
  created_at: string;
  branch_id: string | null;
  branch_name: string | null;
}

export async function getWarehouseRow(db: Queryable, companyId: string, id: string): Promise<WarehouseRow> {
  const r = await db.query<WarehouseRow>(
    `SELECT w.id, w.company_id, w.name, w.is_active, w.created_at, w.branch_id, b.name AS branch_name
       FROM warehouses w
       LEFT JOIN branches b ON b.id = w.branch_id AND b.company_id = w.company_id
      WHERE w.id = $1 AND w.company_id = $2`,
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

export async function assertStockAvailable(
  db: Queryable,
  companyId: string,
  itemId: string,
  warehouseId: string,
  requested: bigint,
  label: string,
): Promise<void> {
  const pref = await db.query<{ negative_stock_allowed: boolean }>(
    `SELECT negative_stock_allowed FROM company_settings WHERE company_id = $1`,
    [companyId],
  );
  if (Boolean(pref.rows[0]?.negative_stock_allowed)) return;
  const state = await getStockState(db, companyId, itemId, warehouseId);
  if (requested > state.qty) {
    throw new LedgerError(
      `Insufficient stock for item ${label}; available ${fmt(state.qty)}, requested ${fmt(requested)}`,
      400,
    );
  }
}

export async function negativeStockAllowed(db: Queryable, companyId: string): Promise<boolean> {
  const r = await db.query<{ negative_stock_allowed: boolean }>(
    `SELECT negative_stock_allowed FROM company_settings WHERE company_id = $1`, [companyId],
  );
  return Boolean(r.rows[0]?.negative_stock_allowed);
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

export async function getItem(
  db: Queryable,
  companyId: string,
  id: string,
): Promise<ReturnType<typeof itemJson> & { attributes: LineAttributeValue[] }> {
  const row = await getItemRow(db, companyId, id);
  const map = await loadItemAttributes(db, companyId, [row.id]);
  return { ...itemJson(row), attributes: map.get(row.id) ?? [] };
}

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
    brandId?: string | null;
    trackSerial?: boolean;
    trackBatch?: boolean;
    reorderQty?: string | number;
    preferredSupplierId?: string | null;
    taxCodeRef?: string;
    salesTaxId?: string | null;
    purchaseTaxId?: string | null;
    attributes?: Record<string, unknown>;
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
  const pref = await getModulePreferenceValues(db, ctx.companyId, "inventory");
  const unit = body.unit?.trim() || String(pref.defaultUnit || "PCS");
  const costMethod = body.costMethod?.trim() || String(pref.costMethod || "AVG");
  if (costMethod !== "AVG" && costMethod !== "FIFO") throw new LedgerError("costMethod must be AVG or FIFO", 400);
  const categoryId =
    body.categoryId === undefined || body.categoryId === null || body.categoryId === ""
      ? await defaultCategoryId(db, ctx.companyId, "ITEM")
      : await resolveItemCategory(db, ctx.companyId, body.categoryId);
  const brandText = typeof body.brand === "string" ? body.brand : String(pref.defaultBrand ?? "");
  const { brandId, brand } = await resolveBrand(db, ctx.companyId, body.brandId, brandText);
  const trackSerial = body.trackSerial === true;
  const trackBatch = body.trackBatch === true;
  const reorderQty =
    body.reorderQty === undefined || body.reorderQty === null || body.reorderQty === ""
      ? 0n
      : nonNeg(body.reorderQty, "reorderQty");
  const preferredSupplierId = await resolvePreferredSupplier(db, ctx.companyId, body.preferredSupplierId);
  const taxCodeRef = normalizeTaxCodeRef(body.taxCodeRef);
  const salesTaxId = await resolveItemTax(db, ctx.companyId, body.salesTaxId, "SALES");
  const purchaseTaxId = await resolveItemTax(db, ctx.companyId, body.purchaseTaxId, "PURCHASE");
  const id = randomUUID();
  await db.query(
    `INSERT INTO items (id, company_id, code, name, unit, selling_price, cost_method, min_qty, is_active, category_id, brand, brand_id, track_serial, track_batch, reorder_qty, preferred_supplier_id, tax_code_ref, sales_tax_id, purchase_tax_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [id, ctx.companyId, body.code, body.name, unit, fmt(sellingPrice), costMethod, fmt(minQty), categoryId, brand, brandId, trackSerial, trackBatch, fmt(reorderQty), preferredSupplierId, taxCodeRef, salesTaxId, purchaseTaxId],
  );
  await saveItemAttributes(db, ctx, id, body.attributes);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "item",
    entityId: id,
    detail: { code: body.code, name: body.name },
  });
  return getItem(db, ctx.companyId, id);
}

export async function listItems(db: Queryable, companyId: string, filter: { brandId?: string } = {}) {
  const params: unknown[] = [companyId];
  let where = `i.company_id = $1`;
  if (filter.brandId) {
    params.push(filter.brandId);
    where += ` AND i.brand_id = $2`;
  }
  const r = await db.query<ItemRow>(
    `SELECT i.id, i.company_id, i.code, i.name, i.unit, i.selling_price, i.cost_method,
            i.min_qty, i.is_active, i.created_at, i.category_id, i.brand, i.brand_id,
            b.name AS brand_name, i.track_serial, i.track_batch,
            i.reorder_qty, i.preferred_supplier_id, sup.name AS preferred_supplier_name,
            i.last_purchase_price, c.name AS category_name,
            i.tax_code_ref, i.sales_tax_id, st.code AS sales_tax_code, st.rate AS sales_tax_rate,
            i.purchase_tax_id, pt.code AS purchase_tax_code, pt.rate AS purchase_tax_rate
       FROM items i
       LEFT JOIN master_categories c ON c.id = i.category_id
       LEFT JOIN brands b ON b.id = i.brand_id
       LEFT JOIN contacts sup ON sup.id = i.preferred_supplier_id
       LEFT JOIN taxes st ON st.id = i.sales_tax_id
       LEFT JOIN taxes pt ON pt.id = i.purchase_tax_id
      WHERE ${where} ORDER BY i.code`,
    params,
  );
  return { data: await attachItemAttributes(db, companyId, r.rows.map(itemJson)) };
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
    brandId?: string | null;
    trackSerial?: boolean;
    trackBatch?: boolean;
    reorderQty?: string | number;
    preferredSupplierId?: string | null;
    taxCodeRef?: string;
    salesTaxId?: string | null;
    purchaseTaxId?: string | null;
    attributes?: Record<string, unknown>;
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
  const trackSerial = body.trackSerial === undefined ? cur.track_serial : body.trackSerial === true;
  const trackBatch = body.trackBatch === undefined ? cur.track_batch : body.trackBatch === true;
  const reorderQty = body.reorderQty === undefined ? dec(cur.reorder_qty) : nonNeg(body.reorderQty, "reorderQty");
  const preferredSupplierId =
    body.preferredSupplierId === undefined
      ? cur.preferred_supplier_id
      : await resolvePreferredSupplier(db, ctx.companyId, body.preferredSupplierId);
  const brandResolved =
    body.brandId === undefined && body.brand === undefined
      ? { brandId: cur.brand_id, brand: cur.brand }
      : await resolveBrand(db, ctx.companyId, body.brandId, body.brand === undefined ? "" : String(body.brand));
  const taxCodeRef = body.taxCodeRef === undefined ? cur.tax_code_ref : normalizeTaxCodeRef(body.taxCodeRef);
  const salesTaxId =
    body.salesTaxId === undefined ? cur.sales_tax_id : await resolveItemTax(db, ctx.companyId, body.salesTaxId, "SALES");
  const purchaseTaxId =
    body.purchaseTaxId === undefined
      ? cur.purchase_tax_id
      : await resolveItemTax(db, ctx.companyId, body.purchaseTaxId, "PURCHASE");
  await db.query(
    `UPDATE items SET code = $1, name = $2, unit = $3, selling_price = $4, cost_method = $5, min_qty = $6,
            is_active = $7, category_id = $8, brand = $9, brand_id = $10, track_serial = $11, track_batch = $12,
            reorder_qty = $13, preferred_supplier_id = $14, tax_code_ref = $15, sales_tax_id = $16, purchase_tax_id = $17
      WHERE id = $18 AND company_id = $19`,
    [code, name, unit, fmt(sellingPrice), costMethod, fmt(minQty), isActive, categoryId, brandResolved.brand, brandResolved.brandId, trackSerial, trackBatch,
      fmt(reorderQty), preferredSupplierId, taxCodeRef, salesTaxId, purchaseTaxId, id, ctx.companyId],
  );
  if (body.attributes !== undefined) await saveItemAttributes(db, ctx, id, body.attributes);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "item",
    entityId: id,
    detail: { code, name },
  });
  return getItem(db, ctx.companyId, id);
}

// -------------------------------------------------------------- Warehouses

export async function createWarehouse(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name?: string; branchId?: string | null },
) {
  if (!body?.name) throw new LedgerError("name required", 400);
  const dup = await db.query(`SELECT 1 FROM warehouses WHERE company_id = $1 AND name = $2`, [
    ctx.companyId,
    body.name,
  ]);
  if (dup.rows.length) throw new LedgerError("Warehouse name already exists", 400);
  const branchId = await validateWarehouseBranch(db, ctx.companyId, body.branchId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO warehouses (id, company_id, name, is_active, branch_id) VALUES ($1,$2,$3,true,$4)`,
    [id, ctx.companyId, body.name, branchId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "warehouse",
    entityId: id,
    detail: { name: body.name, branchId },
  });
  return getWarehouseRow(db, ctx.companyId, id);
}

async function validateWarehouseBranch(db: Queryable, companyId: string, raw: string | null | undefined): Promise<string | null> {
  const branchId = raw === undefined || raw === null || raw === "" ? null : raw;
  if (branchId) {
    if (!UUID_RE.test(branchId)) throw new LedgerError("Invalid branchId", 400);
    const r = await db.query(`SELECT 1 FROM branches WHERE id = $1 AND company_id = $2`, [branchId, companyId]);
    if (!r.rows.length) throw new LedgerError("Branch not found", 404);
  }
  return branchId;
}

export async function listWarehouses(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT w.id, w.name, w.is_active, w.created_at, w.branch_id, b.name AS branch_name
       FROM warehouses w
       LEFT JOIN branches b ON b.id = w.branch_id AND b.company_id = w.company_id
      WHERE w.company_id = $1 ORDER BY w.created_at, w.id`,
    [companyId],
  );
  return { data: r.rows };
}

export async function updateWarehouse(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; isActive?: boolean; branchId?: string | null },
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
  const branchId = body.branchId === undefined ? cur.branch_id : await validateWarehouseBranch(db, ctx.companyId, body.branchId);
  await db.query(
    `UPDATE warehouses SET name = $1, is_active = $2, branch_id = $3 WHERE id = $4 AND company_id = $5`,
    [name, isActive, branchId, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "warehouse",
    entityId: id,
    detail: { name, isActive, branchId },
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
  await assertModuleEnabled(db, ctx.companyId, "inventory");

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
    const invPref = await getModulePreferenceValues(db, ctx.companyId, "inventory");
    const accPref = await getModulePreferenceValues(db, ctx.companyId, "accounting");
    const invAccountDefault = await accountIdByCode(db, ctx.companyId, String(invPref.inventoryAccount || "1300"));
    // F120: akun persediaan per kategori barang (fallback ke preferensi modul)
    const catAcc = (await itemCategoryAccounts(db, ctx.companyId, [item.id])).get(item.id);
    const invAccount = catAcc?.inventoryAccountId ?? invAccountDefault;
    const diffAccount = await accountIdByCode(db, ctx.companyId, String(accPref.roundingDifferenceAccount || "5990"));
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

export interface FifoLayer {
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

export async function replayFifo(
  db: Queryable,
  companyId: string,
  itemId: string,
  warehouseId: string,
  consumeQty = 0n,
  asOf?: string,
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
        AND ($4::date IS NULL OR date <= $4::date)
      ORDER BY date ASC, created_at ASC, id ASC`,
    [companyId, itemId, warehouseId, asOf ?? null],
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
    serials?: string[];
    batchNo?: string;
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "inventory");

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
  await assertOutgoingLots(db, ctx.companyId, {
    itemId: item.id, warehouseId: fromWh.id, qty, date: body.date, refType: "TRF", refId: "",
    serials: body.serials, batchNo: body.batchNo,
  });
  const number = await nextNumber(db, ctx.companyId, "TRF", "item_transfers", undefined, ctx.userId);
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
  await moveLotsForTransfer(db, ctx, {
    itemId: item.id, warehouseId: fromWh.id, fromWarehouseId: fromWh.id, toWarehouseId: toWh.id,
    qty, unitCost, date: body.date, refType: "TRF", refId: id, memo: body.memo ?? number,
    serials: body.serials, batchNo: body.batchNo,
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
  await voidTransferLots(db, ctx, id);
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
  await assertModuleEnabled(db, ctx.companyId, "inventory");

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
  const number = await nextNumber(db, ctx.companyId, "OPN", "stock_opnames", undefined, ctx.userId);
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
  const invPref = await getModulePreferenceValues(db, ctx.companyId, "inventory");
  const accPref = await getModulePreferenceValues(db, ctx.companyId, "accounting");
  const invAccount = await accountIdByCode(db, ctx.companyId, String(invPref.inventoryAccount || "1300"));
  const diffAccount = await accountIdByCode(db, ctx.companyId, String(accPref.roundingDifferenceAccount || "5990"));
  // F120: akun persediaan per kategori barang (fallback ke preferensi modul)
  const catAccounts = await itemCategoryAccounts(db, ctx.companyId, lines.rows.map((l) => l.item_id));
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
                { accountId: catAccounts.get(item.id)?.inventoryAccountId ?? invAccount, debit: fmt(absAmount) },
                { accountId: diffAccount, credit: fmt(absAmount) },
              ]
            : [
                { accountId: diffAccount, debit: fmt(absAmount) },
                { accountId: catAccounts.get(item.id)?.inventoryAccountId ?? invAccount, credit: fmt(absAmount) },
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
    reorder_qty: string; preferred_supplier_id: string | null; preferred_supplier_name: string | null;
  }>(
    `SELECT i.id, i.code, i.name, i.unit, i.min_qty, i.reorder_qty,
            i.preferred_supplier_id, sup.name AS preferred_supplier_name,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END),0) AS stock_qty
       FROM items i
       LEFT JOIN contacts sup ON sup.id = i.preferred_supplier_id
       LEFT JOIN item_movements m ON m.item_id = i.id AND m.company_id = i.company_id
      WHERE i.company_id = $1 AND i.is_active = true AND i.min_qty > 0
      GROUP BY i.id, i.code, i.name, i.unit, i.min_qty, i.reorder_qty, i.preferred_supplier_id, sup.name`,
    [companyId],
  );
  const rows = r.rows
    .map((x) => {
      const minQty = dec(x.min_qty);
      const stockQty = dec(x.stock_qty);
      const shortfall = minQty > stockQty ? minQty - stockQty : 0n;
      const reorderQty = dec(x.reorder_qty);
      return {
        itemId: x.id, code: x.code, name: x.name, unit: x.unit, minQty, stockQty, shortfall,
        reorderQty, suggestedQty: reorderQty > 0n ? reorderQty : shortfall,
        preferredSupplierId: x.preferred_supplier_id, preferredSupplierName: x.preferred_supplier_name,
      };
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
      reorderQty: fmt(x.reorderQty),
      suggestedQty: fmt(x.suggestedQty),
      preferredSupplierId: x.preferredSupplierId,
      preferredSupplierName: x.preferredSupplierName,
    }));
  return { rows };
}

// ----------------------------------------------------- Serial / Batch lots (F26)

export interface LotInput {
  itemId: string;
  warehouseId: string;
  qty: bigint;
  unitCost?: bigint;
  date: string;
  refType: string;
  refId: string;
  serials?: string[];
  batchNo?: string;
  expiryDate?: string | null;
  memo?: string;
}

interface TrackingRow {
  id: string;
  code: string;
  name: string;
  track_serial: boolean;
  track_batch: boolean;
}

async function getTrackingRow(db: Queryable, companyId: string, itemId: string): Promise<TrackingRow> {
  const r = await db.query<TrackingRow>(
    `SELECT id, code, name, track_serial, track_batch FROM items WHERE id = $1 AND company_id = $2`,
    [itemId, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Item not found", 404);
  return r.rows[0];
}

function normalizeSerials(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.map((x) => String(x).trim()).filter((x) => x !== "");
}

function normalizeBatch(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function normalizeExpiry(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new LedgerError("expiryDate must be YYYY-MM-DD", 400);
  return s;
}

export async function assertIncomingLots(db: Queryable, companyId: string, l: LotInput): Promise<TrackingRow> {
  const item = await getTrackingRow(db, companyId, l.itemId);
  if (!item.track_serial && !item.track_batch) return item;
  const serials = normalizeSerials(l.serials);
  const batchNo = normalizeBatch(l.batchNo);
  normalizeExpiry(l.expiryDate);
  if (item.track_serial) {
    if (l.qty <= 0n || l.qty % 10000n !== 0n) {
      throw new LedgerError(`Item ${item.code} is serial tracked; qty must be a whole number`, 400);
    }
    const expected = Number(l.qty / 10000n);
    if (serials.length !== expected) {
      throw new LedgerError(
        `Item ${item.code} requires ${expected} serial number(s), got ${serials.length}`,
        400,
      );
    }
    const seen = new Set<string>();
    for (const s of serials) {
      if (seen.has(s)) throw new LedgerError(`Duplicate serial in request: ${s}`, 400);
      seen.add(s);
    }
    const dup = await db.query<{ serial_no: string }>(
      `SELECT serial_no FROM item_lots WHERE company_id = $1 AND item_id = $2 AND serial_no = ANY($3::text[])`,
      [companyId, l.itemId, serials],
    );
    if (dup.rows.length) throw new LedgerError(`Serial already exists: ${dup.rows[0].serial_no}`, 400);
  }
  if (item.track_batch && !batchNo) {
    throw new LedgerError(`Item ${item.code} is batch tracked; batchNo required`, 400);
  }
  return item;
}

async function logLotMovement(
  db: Queryable,
  m: {
    companyId: string;
    lotId: string;
    itemId: string;
    warehouseId: string;
    type: "IN" | "OUT" | "TRANSFER_IN" | "TRANSFER_OUT" | "ADJUST";
    qty: bigint;
    date: string;
    refType: string;
    refId: string;
    memo?: string;
    counterpartLotId?: string | null;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO item_lot_movements
       (id, company_id, lot_id, item_id, warehouse_id, type, qty, date, ref_type, ref_id, memo, counterpart_lot_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      randomUUID(), m.companyId, m.lotId, m.itemId, m.warehouseId, m.type,
      fmt(m.qty), m.date, m.refType, m.refId, m.memo ?? "", m.counterpartLotId ?? null,
    ],
  );
}

export async function registerIncomingLots(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  l: LotInput,
): Promise<{ lots: number }> {
  const item = await assertIncomingLots(db, ctx.companyId, l);
  if (!item.track_serial && !item.track_batch) return { lots: 0 };
  const serials = normalizeSerials(l.serials);
  const batchNo = normalizeBatch(l.batchNo);
  const expiryDate = normalizeExpiry(l.expiryDate);
  const unitCost = l.unitCost ?? 0n;
  const rows: { id: string; serial_no: string; qty: bigint }[] = [];
  if (item.track_serial) {
    for (const serial of serials) {
      rows.push({ id: randomUUID(), serial_no: serial, qty: 10000n });
    }
  } else {
    rows.push({ id: randomUUID(), serial_no: "", qty: l.qty });
  }
  for (const row of rows) {
    await db.query(
      `INSERT INTO item_lots
         (id, company_id, item_id, warehouse_id, batch_no, serial_no, expiry_date, qty, unit_cost, status, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'AVAILABLE',$10,$11)`,
      [
        row.id, ctx.companyId, l.itemId, l.warehouseId, batchNo, row.serial_no,
        expiryDate, fmt(row.qty), fmt(unitCost), l.refType, l.refId,
      ],
    );
    await logLotMovement(db, {
      companyId: ctx.companyId,
      lotId: row.id,
      itemId: l.itemId,
      warehouseId: l.warehouseId,
      type: "IN",
      qty: row.qty,
      date: l.date,
      refType: l.refType,
      refId: l.refId,
      memo: l.memo ?? "",
    });
  }
  return { lots: rows.length };
}

async function selectOutgoingLots(
  db: Queryable,
  companyId: string,
  item: TrackingRow,
  l: Pick<LotInput, "itemId" | "warehouseId" | "qty" | "serials" | "batchNo">,
): Promise<{ lot_id: string; qty: bigint; serial_no: string; batch_no: string }[]> {
  const pick: { lot_id: string; qty: bigint; serial_no: string; batch_no: string }[] = [];
  const serials = normalizeSerials(l.serials);
  const batchNo = normalizeBatch(l.batchNo);
  if (item.track_serial) {
    if (l.qty <= 0n || l.qty % 10000n !== 0n) {
      throw new LedgerError(`Item ${item.code} is serial tracked; qty must be a whole number`, 400);
    }
    const expected = Number(l.qty / 10000n);
    if (serials.length !== expected) {
      throw new LedgerError(
        `Item ${item.code} requires ${expected} serial number(s), got ${serials.length}`,
        400,
      );
    }
    const seen = new Set<string>();
    for (const serial of serials) {
      if (seen.has(serial)) throw new LedgerError(`Duplicate serial in request: ${serial}`, 400);
      seen.add(serial);
      const r = await db.query<{ id: string; qty: string; status: string; warehouse_id: string; batch_no: string }>(
        `SELECT id, qty, status, warehouse_id, batch_no FROM item_lots
          WHERE company_id = $1 AND item_id = $2 AND serial_no = $3`,
        [companyId, l.itemId, serial],
      );
      const lot = r.rows[0];
      if (!lot || lot.status !== "AVAILABLE" || dec(lot.qty) < 10000n) {
        throw new LedgerError(`Serial not available: ${serial}`, 400);
      }
      if (lot.warehouse_id !== l.warehouseId) {
        throw new LedgerError(`Serial ${serial} is not in the selected warehouse`, 400);
      }
      pick.push({ lot_id: lot.id, qty: 10000n, serial_no: serial, batch_no: lot.batch_no });
    }
    return pick;
  }
  const params: unknown[] = [companyId, l.itemId, l.warehouseId];
  let batchFilter = "";
  if (batchNo) {
    params.push(batchNo);
    batchFilter = ` AND batch_no = $${params.length}`;
  }
  const r = await db.query<{ id: string; qty: string; batch_no: string }>(
    `SELECT id, qty, batch_no FROM item_lots
      WHERE company_id = $1 AND item_id = $2 AND warehouse_id = $3 AND status = 'AVAILABLE' AND qty > 0${batchFilter}
      ORDER BY expiry_date ASC NULLS LAST, created_at ASC, id ASC`,
    params,
  );
  let remaining = l.qty;
  let available = 0n;
  for (const lot of r.rows) available += dec(lot.qty);
  if (available < l.qty) {
    throw new LedgerError(
      `Insufficient batch stock for item ${item.code}; available ${fmt(available)}, requested ${fmt(l.qty)}`,
      400,
    );
  }
  for (const lot of r.rows) {
    if (remaining <= 0n) break;
    const lotQty = dec(lot.qty);
    const take = lotQty < remaining ? lotQty : remaining;
    pick.push({ lot_id: lot.id, qty: take, serial_no: "", batch_no: lot.batch_no });
    remaining -= take;
  }
  return pick;
}

export async function assertOutgoingLots(
  db: Queryable,
  companyId: string,
  l: LotInput,
): Promise<void> {
  const item = await getTrackingRow(db, companyId, l.itemId);
  if (!item.track_serial && !item.track_batch) return;
  await selectOutgoingLots(db, companyId, item, l);
}

export async function consumeOutgoingLots(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  l: LotInput,
): Promise<{ lots: number }> {
  const item = await getTrackingRow(db, ctx.companyId, l.itemId);
  if (!item.track_serial && !item.track_batch) return { lots: 0 };
  const picks = await selectOutgoingLots(db, ctx.companyId, item, l);
  for (const p of picks) {
    const cur = await db.query<{ qty: string }>(
      `SELECT qty FROM item_lots WHERE id = $1 AND company_id = $2`,
      [p.lot_id, ctx.companyId],
    );
    const left = dec(cur.rows[0].qty) - p.qty;
    if (left < 0n) throw new LedgerError("Insufficient lot quantity", 400);
    await db.query(
      `UPDATE item_lots SET qty = $1, status = $2, updated_at = now() WHERE id = $3 AND company_id = $4`,
      [fmt(left), left === 0n ? "ISSUED" : "AVAILABLE", p.lot_id, ctx.companyId],
    );
    await logLotMovement(db, {
      companyId: ctx.companyId,
      lotId: p.lot_id,
      itemId: l.itemId,
      warehouseId: l.warehouseId,
      type: "OUT",
      qty: p.qty,
      date: l.date,
      refType: l.refType,
      refId: l.refId,
      memo: l.memo ?? "",
    });
  }
  return { lots: picks.length };
}

export async function assertVoidIncomingLots(
  db: Queryable,
  companyId: string,
  refType: string,
  refId: string,
): Promise<void> {
  const r = await db.query<{ serial_no: string; batch_no: string; status: string }>(
    `SELECT l.serial_no, l.batch_no, l.status
       FROM item_lots l
       JOIN item_lot_movements m ON m.lot_id = l.id AND m.company_id = l.company_id AND m.type = 'OUT'
      WHERE l.company_id = $1 AND m.ref_type = $2 AND m.ref_id = $3
      LIMIT 1`,
    [companyId, refType, refId],
  );
  if (r.rows.length) {
    const row = r.rows[0];
    throw new LedgerError(
      `Cannot void ${refType}: serial/batch already issued (${row.serial_no || row.batch_no})`,
      400,
    );
  }
}

export async function voidIncomingLots(
  db: Queryable,
  companyId: string,
  refType: string,
  refId: string,
): Promise<void> {
  const other = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(m.qty),0) AS total FROM item_lot_movements m
       JOIN item_lots l ON l.id = m.lot_id AND l.company_id = m.company_id
      WHERE l.company_id = $1 AND l.ref_type = $2 AND l.ref_id = $3 AND m.type = 'OUT'`,
    [companyId, refType, refId],
  );
  if (dec(other.rows[0]?.total ?? "0") > 0n) {
    throw new LedgerError(`Cannot void ${refType}: serial/batch already issued`, 400);
  }
  const lots = await db.query<{ id: string; item_id: string; warehouse_id: string; qty: string; status: string }>(
    `SELECT id, item_id, warehouse_id, qty, status FROM item_lots
      WHERE company_id = $1 AND ref_type = $2 AND ref_id = $3 AND status <> 'VOID'`,
    [companyId, refType, refId],
  );
  for (const lot of lots.rows) {
    const qty = dec(lot.qty);
    await db.query(
      `UPDATE item_lots SET qty = 0, status = 'VOID', updated_at = now() WHERE id = $1 AND company_id = $2`,
      [lot.id, companyId],
    );
    if (qty > 0n) {
      await logLotMovement(db, {
        companyId,
        lotId: lot.id,
        itemId: lot.item_id,
        warehouseId: lot.warehouse_id,
        type: "ADJUST",
        qty: -qty,
        date: new Date().toISOString().slice(0, 10),
        refType: "VOID",
        refId,
        memo: `Void ${refType}`,
      });
    }
  }
}

export async function restoreOutgoingLots(
  db: Queryable,
  companyId: string,
  refType: string,
  refId: string,
): Promise<void> {
  const moves = await db.query<{ lot_id: string; item_id: string; warehouse_id: string; qty: string }>(
    `SELECT lot_id, item_id, warehouse_id, qty FROM item_lot_movements
      WHERE company_id = $1 AND ref_type = $2 AND ref_id = $3 AND type = 'OUT'`,
    [companyId, refType, refId],
  );
  for (const m of moves.rows) {
    const qty = dec(m.qty);
    await db.query(
      `UPDATE item_lots SET qty = qty + $1, status = 'AVAILABLE', updated_at = now()
        WHERE id = $2 AND company_id = $3`,
      [fmt(qty), m.lot_id, companyId],
    );
    await logLotMovement(db, {
      companyId,
      lotId: m.lot_id,
      itemId: m.item_id,
      warehouseId: m.warehouse_id,
      type: "ADJUST",
      qty,
      date: new Date().toISOString().slice(0, 10),
      refType: "VOID",
      refId,
      memo: `Void ${refType}`,
    });
  }
}

export async function moveLotsForTransfer(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  l: LotInput & { toWarehouseId: string; fromWarehouseId: string },
): Promise<{ lots: number }> {
  const item = await getTrackingRow(db, ctx.companyId, l.itemId);
  if (!item.track_serial && !item.track_batch) return { lots: 0 };
  const picks = await selectOutgoingLots(db, ctx.companyId, item, l);
  let count = 0;
  for (const p of picks) {
    const src = await db.query<{
      id: string; batch_no: string; serial_no: string; expiry_date: string | null; unit_cost: string;
    }>(
      `SELECT id, batch_no, serial_no, expiry_date, unit_cost FROM item_lots WHERE id = $1 AND company_id = $2`,
      [p.lot_id, ctx.companyId],
    );
    const lot = src.rows[0];
    if (item.track_serial) {
      // A serial is a single physical unit: move the lot row to the destination warehouse.
      await db.query(
        `UPDATE item_lots SET warehouse_id = $1, updated_at = now() WHERE id = $2 AND company_id = $3`,
        [l.toWarehouseId, p.lot_id, ctx.companyId],
      );
      await logLotMovement(db, {
        companyId: ctx.companyId, lotId: p.lot_id, itemId: l.itemId, warehouseId: l.fromWarehouseId,
        type: "TRANSFER_OUT", qty: p.qty, date: l.date, refType: "TRF", refId: l.refId, memo: l.memo ?? "",
      });
      await logLotMovement(db, {
        companyId: ctx.companyId, lotId: p.lot_id, itemId: l.itemId, warehouseId: l.toWarehouseId,
        type: "TRANSFER_IN", qty: p.qty, date: l.date, refType: "TRF", refId: l.refId, memo: l.memo ?? "",
      });
    } else {
      // Batch: split the source lot, create a destination lot with the same batch/expiry/cost.
      const left = dec((await db.query<{ qty: string }>(
        `SELECT qty FROM item_lots WHERE id = $1 AND company_id = $2`, [p.lot_id, ctx.companyId],
      )).rows[0].qty) - p.qty;
      await db.query(
        `UPDATE item_lots SET qty = $1, status = $2, updated_at = now() WHERE id = $3 AND company_id = $4`,
        [fmt(left), left === 0n ? "ISSUED" : "AVAILABLE", p.lot_id, ctx.companyId],
      );
      const destId = randomUUID();
      await db.query(
        `INSERT INTO item_lots
           (id, company_id, item_id, warehouse_id, batch_no, serial_no, expiry_date, qty, unit_cost, status, ref_type, ref_id)
         VALUES ($1,$2,$3,$4,$5,'',$6,$7,$8,'AVAILABLE','TRF',$9)`,
        [
          destId, ctx.companyId, l.itemId, l.toWarehouseId, lot.batch_no, lot.expiry_date,
          fmt(p.qty), lot.unit_cost, l.refId,
        ],
      );
      await logLotMovement(db, {
        companyId: ctx.companyId, lotId: p.lot_id, itemId: l.itemId, warehouseId: l.fromWarehouseId,
        type: "TRANSFER_OUT", qty: p.qty, date: l.date, refType: "TRF", refId: l.refId,
        memo: l.memo ?? "", counterpartLotId: destId,
      });
      await logLotMovement(db, {
        companyId: ctx.companyId, lotId: destId, itemId: l.itemId, warehouseId: l.toWarehouseId,
        type: "TRANSFER_IN", qty: p.qty, date: l.date, refType: "TRF", refId: l.refId,
        memo: l.memo ?? "", counterpartLotId: p.lot_id,
      });
    }
    count++;
  }
  return { lots: count };
}

export async function voidTransferLots(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  transferId: string,
): Promise<void> {
  const moves = await db.query<{
    lot_id: string; item_id: string; warehouse_id: string; qty: string; counterpart_lot_id: string | null;
  }>(
    `SELECT lot_id, item_id, warehouse_id, qty, counterpart_lot_id
       FROM item_lot_movements
      WHERE company_id = $1 AND ref_type = 'TRF' AND ref_id = $2 AND type = 'TRANSFER_OUT'
      ORDER BY created_at DESC`,
    [ctx.companyId, transferId],
  );
  for (const m of moves.rows) {
    const qty = dec(m.qty);
    if (!m.counterpart_lot_id) {
      // serial lot: put it back in the source warehouse
      await db.query(
        `UPDATE item_lots SET warehouse_id = $1, updated_at = now() WHERE id = $2 AND company_id = $3`,
        [m.warehouse_id, m.lot_id, ctx.companyId],
      );
      continue;
    }
    const dest = await db.query<{ qty: string; status: string }>(
      `SELECT qty, status FROM item_lots WHERE id = $1 AND company_id = $2`,
      [m.counterpart_lot_id, ctx.companyId],
    );
    if (!dest.rows.length || dest.rows[0].status !== "AVAILABLE" || dec(dest.rows[0].qty) < qty) {
      throw new LedgerError("Cannot void transfer: batch stock in destination warehouse already consumed", 400);
    }
    const destLeft = dec(dest.rows[0].qty) - qty;
    await db.query(
      `UPDATE item_lots SET qty = $1, status = $2, updated_at = now() WHERE id = $3 AND company_id = $4`,
      [fmt(destLeft), destLeft === 0n ? "VOID" : "AVAILABLE", m.counterpart_lot_id, ctx.companyId],
    );
    await db.query(
      `UPDATE item_lots SET qty = qty + $1, status = 'AVAILABLE', updated_at = now()
        WHERE id = $2 AND company_id = $3`,
      [fmt(qty), m.lot_id, ctx.companyId],
    );
  }
}

export async function listItemLots(
  db: Queryable,
  companyId: string,
  filters: { itemId?: string; warehouseId?: string; status?: string; batchNo?: string; serialNo?: string } = {},
) {
  const where = ["l.company_id = $1"];
  const params: unknown[] = [companyId];
  if (filters.itemId) where.push(`l.item_id = $${params.push(filters.itemId)}`);
  if (filters.warehouseId) where.push(`l.warehouse_id = $${params.push(filters.warehouseId)}`);
  if (filters.status) where.push(`l.status = $${params.push(filters.status)}`);
  if (filters.batchNo) where.push(`l.batch_no = $${params.push(filters.batchNo)}`);
  if (filters.serialNo) where.push(`l.serial_no = $${params.push(filters.serialNo)}`);
  const r = await db.query(
    `SELECT l.id, l.item_id, i.code AS item_code, i.name AS item_name,
            l.warehouse_id, w.name AS warehouse_name,
            l.batch_no, l.serial_no, l.expiry_date, l.qty, l.unit_cost, l.status,
            l.ref_type, l.ref_id, l.created_at, l.updated_at
       FROM item_lots l
       JOIN items i ON i.id = l.item_id
       JOIN warehouses w ON w.id = l.warehouse_id
      WHERE ${where.join(" AND ")}
      ORDER BY i.code, l.expiry_date ASC NULLS LAST, l.batch_no, l.serial_no, l.created_at`,
    params,
  );
  return { data: r.rows };
}

export async function listExpiringLots(
  db: Queryable,
  companyId: string,
  opts: { before?: string; days?: string | number; warehouseId?: string } = {},
) {
  let before = opts.before;
  if (!before) {
    const days = opts.days === undefined ? 30 : Number(opts.days);
    if (!Number.isFinite(days) || days < 0) throw new LedgerError("days must be 0 or greater", 400);
    const d = new Date();
    d.setDate(d.getDate() + Math.floor(days));
    before = d.toISOString().slice(0, 10);
  }
  const params: unknown[] = [companyId, before];
  let whFilter = "";
  if (opts.warehouseId) {
    params.push(opts.warehouseId);
    whFilter = ` AND l.warehouse_id = $${params.length}`;
  }
  const r = await db.query(
    `SELECT l.id, l.item_id, i.code AS item_code, i.name AS item_name,
            l.warehouse_id, w.name AS warehouse_name,
            l.batch_no, l.serial_no, l.expiry_date, l.qty, l.unit_cost, l.status
       FROM item_lots l
       JOIN items i ON i.id = l.item_id
       JOIN warehouses w ON w.id = l.warehouse_id
      WHERE l.company_id = $1 AND l.status = 'AVAILABLE' AND l.qty > 0
        AND l.expiry_date IS NOT NULL AND l.expiry_date <= $2${whFilter}
      ORDER BY l.expiry_date ASC, i.code`,
    params,
  );
  return { before, rows: r.rows };
}

// -------------------------------------------------- Stock opname import (F26)

export async function importStockOpname(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { contentBase64?: string; filename?: string; rows?: string[][] },
) {
  const o = await getOpnameRow(db, ctx.companyId, id);
  if (o.status !== "DRAFT") throw new LedgerError("Stock opname is not DRAFT", 400);
  let rows: string[][];
  if (Array.isArray(body?.rows)) {
    rows = body.rows.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "")) : []));
  } else if (typeof body?.contentBase64 === "string" && body.contentBase64 !== "") {
    const buf = Buffer.from(body.contentBase64, "base64");
    const isZip = buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;
    if (isZip || /\.xlsx$/i.test(body.filename ?? "")) {
      rows = readXlsxRows(buf);
    } else {
      rows = readCsvRows(buf.toString("utf8"));
    }
  } else {
    throw new LedgerError("contentBase64 or rows required", 400);
  }

  const entries: { code: string; qty: string; row: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const code = String(r[0] ?? "").trim();
    const qtyRaw = String(r[1] ?? "").trim();
    if (!code && !qtyRaw) continue;
    if (i === 0 && (/^(kode|code|sku|item|item code|kode barang)$/i.test(code) || !/^-?\d+([.,]\d+)?$/.test(qtyRaw))) {
      continue;
    }
    if (!code) throw new LedgerError(`Row ${i + 1}: item code required`, 400);
    if (qtyRaw === "") throw new LedgerError(`Row ${i + 1}: qty required for ${code}`, 400);
    const qty = qtyRaw.replace(",", ".");
    const n = dec(qty);
    if (n < 0n) throw new LedgerError(`Row ${i + 1}: qty cannot be negative`, 400);
    entries.push({ code, qty, row: i + 1 });
  }
  if (entries.length === 0) throw new LedgerError("No rows to import", 400);

  const items = await db.query<{ id: string; code: string }>(
    `SELECT id, code FROM items WHERE company_id = $1`,
    [ctx.companyId],
  );
  const byCode = new Map(items.rows.map((x) => [x.code.toLowerCase(), x]));

  const existing = await db.query<{ item_id: string }>(
    `SELECT item_id FROM stock_opname_lines WHERE opname_id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const member = new Set(existing.rows.map((r) => r.item_id));
  const seen = new Set<string>();
  for (const e of entries) {
    const item = byCode.get(e.code.toLowerCase());
    if (!item) throw new LedgerError(`Row ${e.row}: item code not found: ${e.code}`, 400);
    if (seen.has(item.id)) throw new LedgerError(`Row ${e.row}: duplicate item code: ${e.code}`, 400);
    seen.add(item.id);
    if (!member.has(item.id)) {
      const st = await getStockState(db, ctx.companyId, item.id, o.warehouse_id);
      await db.query(
        `INSERT INTO stock_opname_lines
           (id, company_id, opname_id, item_id, system_qty, counted_qty, unit_cost, difference, amount)
         VALUES ($1,$2,$3,$4,$5,NULL,0,0,0)`,
        [randomUUID(), ctx.companyId, id, item.id, fmt(st.qty)],
      );
      member.add(item.id);
    }
  }
  const lines = entries.map((e) => ({
    itemId: byCode.get(e.code.toLowerCase())!.id,
    countedQty: e.qty,
  }));
  await countStockOpname(db, ctx, id, { lines });
  const result = await getStockOpname(db, ctx.companyId, id);
  return { ...result, imported: entries.length };
}


// ------------------------------------------- Stock by warehouse (F30)

export async function stockByWarehouseReport(
  db: Queryable,
  companyId: string,
  opts: { warehouseId?: string; itemId?: string } = {},
) {
  const params: unknown[] = [companyId];
  let cond = "";
  if (opts.warehouseId) {
    params.push(opts.warehouseId);
    cond += ` AND w.id = $${params.length}`;
  }
  if (opts.itemId) {
    params.push(opts.itemId);
    cond += ` AND i.id = $${params.length}`;
  }
  const r = await db.query<{
    item_id: string; code: string; name: string; unit: string;
    warehouse_id: string; warehouse_name: string; qty: string; amount: string;
  }>(
    `SELECT i.id AS item_id, i.code, i.name, i.unit,
            w.id AS warehouse_id, w.name AS warehouse_name,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END),0) AS qty,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.amount ELSE m.amount END),0) AS amount
       FROM items i
       JOIN warehouses w ON w.company_id = i.company_id
       LEFT JOIN item_movements m ON m.item_id = i.id AND m.warehouse_id = w.id AND m.company_id = i.company_id
      WHERE i.company_id = $1 AND i.is_active = true AND w.is_active = true${cond}
      GROUP BY i.id, i.code, i.name, i.unit, w.id, w.name
     HAVING COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END),0) <> 0
      ORDER BY i.code, w.name`,
    params,
  );
  const itemMap = new Map<string, {
    itemId: string; code: string; name: string; unit: string; totalQty: bigint;
    warehouses: { warehouseId: string; warehouseName: string; qty: string; value: string }[];
  }>();
  let grandQty = 0n;
  for (const row of r.rows) {
    const qty = dec(row.qty);
    grandQty += qty;
    const prev = itemMap.get(row.item_id) ?? {
      itemId: row.item_id, code: row.code, name: row.name, unit: row.unit, totalQty: 0n, warehouses: [],
    };
    prev.totalQty += qty;
    prev.warehouses.push({
      warehouseId: row.warehouse_id,
      warehouseName: row.warehouse_name,
      qty: fmt(qty),
      value: fmt(dec(row.amount)),
    });
    itemMap.set(row.item_id, prev);
  }
  return {
    rows: [...itemMap.values()].map((x) => ({
      itemId: x.itemId,
      code: x.code,
      name: x.name,
      unit: x.unit,
      totalQty: fmt(x.totalQty),
      warehouses: x.warehouses,
    })),
    totalQty: fmt(grandQty),
  };
}

// ------------------------------------------- Serial numbers report (F30)

export async function serialNumbersReport(
  db: Queryable,
  companyId: string,
  opts: { itemId?: string; warehouseId?: string; status?: string; q?: string } = {},
) {
  const params: unknown[] = [companyId];
  let cond = " AND l.serial_no <> ''";
  if (opts.itemId) {
    params.push(opts.itemId);
    cond += ` AND l.item_id = $${params.length}`;
  }
  if (opts.warehouseId) {
    params.push(opts.warehouseId);
    cond += ` AND l.warehouse_id = $${params.length}`;
  }
  if (opts.status) {
    const st = String(opts.status).toUpperCase();
    if (!["AVAILABLE", "ISSUED", "VOID"].includes(st)) throw new LedgerError("Invalid status", 400);
    params.push(st);
    cond += ` AND l.status = $${params.length}`;
  }
  if (opts.q) {
    params.push(`%${opts.q}%`);
    cond += ` AND (l.serial_no ILIKE $${params.length} OR i.code ILIKE $${params.length} OR i.name ILIKE $${params.length})`;
  }
  const r = await db.query<{
    id: string; item_id: string; item_code: string; item_name: string;
    warehouse_id: string; warehouse_name: string; serial_no: string; batch_no: string;
    expiry_date: string | null; qty: string; unit_cost: string; status: string;
    ref_type: string; ref_id: string | null; created_at: string;
  }>(
    `SELECT l.id, l.item_id, i.code AS item_code, i.name AS item_name,
            l.warehouse_id, w.name AS warehouse_name, l.serial_no, l.batch_no,
            l.expiry_date::text AS expiry_date, l.qty, l.unit_cost, l.status,
            l.ref_type, l.ref_id, l.created_at
       FROM item_lots l
       JOIN items i ON i.id = l.item_id
       JOIN warehouses w ON w.id = l.warehouse_id
      WHERE l.company_id = $1${cond}
      ORDER BY i.code, l.serial_no`,
    params,
  );
  return {
    rows: r.rows.map((x) => ({
      id: x.id,
      itemId: x.item_id,
      itemCode: x.item_code,
      itemName: x.item_name,
      warehouseId: x.warehouse_id,
      warehouseName: x.warehouse_name,
      serialNo: x.serial_no,
      batchNo: x.batch_no,
      expiryDate: x.expiry_date,
      qty: x.qty,
      unitCost: x.unit_cost,
      status: x.status,
      refType: x.ref_type,
      refId: x.ref_id,
      createdAt: x.created_at,
    })),
    total: r.rows.length,
  };
}

// ------------------------------------------- Auto PRQ from minimum stock (F30)

export async function generateRequisitionsFromMinimum(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date?: string; neededDate?: string; requestor?: string; memo?: string } = {},
) {
  const date = body.date || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new LedgerError("Invalid date", 400);
  const report = await stockMinimumReport(db, ctx.companyId);
  if (report.rows.length === 0) throw new LedgerError("No items below minimum stock", 400);
  const lines: { description: string; qty: string; unitPrice: string; itemId: string }[] = [];
  const suppliers: { itemId: string; code: string; supplierId: string | null; supplierName: string | null }[] = [];
  for (const row of report.rows) {
    const last = await db.query<{ unit_cost: string }>(
      `SELECT unit_cost FROM item_movements
        WHERE company_id = $1 AND item_id = $2 AND type IN ('IN', 'ADJUSTMENT') AND unit_cost > 0
        ORDER BY date DESC, created_at DESC LIMIT 1`,
      [ctx.companyId, row.itemId],
    );
    lines.push({
      description: row.name,
      qty: row.suggestedQty,
      unitPrice: last.rows[0]?.unit_cost ?? "0",
      itemId: row.itemId,
    });
    suppliers.push({
      itemId: row.itemId,
      code: row.code,
      supplierId: row.preferredSupplierId,
      supplierName: row.preferredSupplierName,
    });
  }
  const { createPurchaseRequisition } = await import("./purchase-requisition.service.js");
  const requisition = await createPurchaseRequisition(db, ctx, {
    date,
    requestor: body.requestor ?? "Auto",
    neededDate: body.neededDate,
    memo: body.memo ?? "Auto PRQ: stok minimum",
    lines,
  });
  return { requisition, suppliers };
}
