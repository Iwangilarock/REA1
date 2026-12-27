// F29: Diskon penjualan, harga bertingkat, salesman & komisi, landed cost.
// language: TypeScript, file: src/ledger/sales-advanced.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";
import { resolveItemId } from "./inventory.service.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

export const PRICE_TIER_TYPES = ["SALES", "PURCHASE"] as const;
export type PriceTierType = (typeof PRICE_TIER_TYPES)[number];

function normalizeTierType(v: unknown): PriceTierType {
  const t = String(v ?? "SALES").toUpperCase();
  if (!PRICE_TIER_TYPES.includes(t as PriceTierType)) throw new LedgerError("Invalid price tier type", 400);
  return t as PriceTierType;
}

function nonNegative(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError(`${label} cannot be negative`, 400);
  return n;
}

// ------------------------------------------------------------ Salespersons

export async function listSalespersons(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT id, code, name, commission_percent, is_active, created_at
       FROM salespersons WHERE company_id = $1 ORDER BY code`,
    [companyId],
  );
  return { data: r.rows };
}

export async function resolveSalesperson(db: Queryable, companyId: string, id?: string | null) {
  if (id === undefined || id === null || id === "") return null;
  const r = await db.query<{ id: string; code: string; name: string; commission_percent: string }>(
    `SELECT id, code, name, commission_percent FROM salespersons WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Salesperson not found", 404);
  return r.rows[0];
}

export async function createSalesperson(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { code?: string; name?: string; commissionPercent?: string | number },
) {
  const code = String(body?.code ?? "").trim().toUpperCase();
  const name = String(body?.name ?? "").trim();
  if (!code || !name) throw new LedgerError("code and name required", 400);
  const commission = nonNegative(body?.commissionPercent, "commissionPercent");
  if (commission > 1000000n) throw new LedgerError("commissionPercent cannot exceed 100", 400);
  const dup = await db.query(
    `SELECT 1 FROM salespersons WHERE company_id = $1 AND code = $2`,
    [ctx.companyId, code],
  );
  if (dup.rows.length) throw new LedgerError("Salesperson code already exists", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO salespersons (id, company_id, code, name, commission_percent)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, ctx.companyId, code, name, fmt(commission)],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "salesperson",
    entityId: id,
    detail: { code, name, commissionPercent: fmt(commission) },
  });
  return { id, code, name, commissionPercent: fmt(commission), isActive: true };
}

export async function updateSalesperson(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { code?: string; name?: string; commissionPercent?: string | number; isActive?: boolean },
) {
  const cur = await db.query<{
    id: string; code: string; name: string; commission_percent: string; is_active: boolean;
  }>(
    `SELECT id, code, name, commission_percent, is_active
       FROM salespersons WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!cur.rows.length) throw new LedgerError("Salesperson not found", 404);
  const row = cur.rows[0];
  const code = body.code !== undefined ? String(body.code).trim().toUpperCase() : row.code;
  const name = body.name !== undefined ? String(body.name).trim() : row.name;
  if (!code || !name) throw new LedgerError("code and name required", 400);
  const commission =
    body.commissionPercent !== undefined && body.commissionPercent !== null && body.commissionPercent !== ""
      ? nonNegative(body.commissionPercent, "commissionPercent")
      : dec(row.commission_percent);
  if (commission > 1000000n) throw new LedgerError("commissionPercent cannot exceed 100", 400);
  const isActive = body.isActive !== undefined ? Boolean(body.isActive) : row.is_active;
  if (code !== row.code) {
    const dup = await db.query(
      `SELECT 1 FROM salespersons WHERE company_id = $1 AND code = $2 AND id <> $3`,
      [ctx.companyId, code, id],
    );
    if (dup.rows.length) throw new LedgerError("Salesperson code already exists", 400);
  }
  await db.query(
    `UPDATE salespersons SET code = $1, name = $2, commission_percent = $3, is_active = $4
      WHERE id = $5 AND company_id = $6`,
    [code, name, fmt(commission), isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "salesperson",
    entityId: id,
    detail: { code, name, commissionPercent: fmt(commission) },
  });
  return { id, code, name, commissionPercent: fmt(commission), isActive };
}

export async function deleteSalesperson(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await db.query<{ code: string; name: string }>(
    `SELECT code, name FROM salespersons WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!cur.rows.length) throw new LedgerError("Salesperson not found", 404);
  const used = await db.query(
    `SELECT 1 FROM sales_orders WHERE company_id = $1 AND salesperson_id = $2
     UNION ALL
     SELECT 1 FROM sales_invoices WHERE company_id = $1 AND salesperson_id = $2
     LIMIT 1`,
    [ctx.companyId, id],
  );
  if (used.rows.length) throw new LedgerError("Salesperson is used by transactions", 400);
  await db.query(`DELETE FROM salespersons WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "salesperson",
    entityId: id,
    detail: { code: cur.rows[0].code },
  });
  return { id, deleted: true };
}

// ----------------------------------------------------------- Price tiers (harga bertingkat / grosir)

export async function listPriceTiers(
  db: Queryable,
  companyId: string,
  query: { itemId?: string; tierType?: string } = {},
) {
  const params: unknown[] = [companyId];
  let where = "pt.company_id = $1";
  if (query.itemId) {
    params.push(query.itemId);
    where += ` AND pt.item_id = $${params.length}`;
  }
  if (query.tierType) {
    params.push(normalizeTierType(query.tierType));
    where += ` AND pt.tier_type = $${params.length}`;
  }
  const r = await db.query(
    `SELECT pt.id, pt.item_id, i.code AS item_code, i.name AS item_name, pt.tier_type,
            pt.min_qty, pt.unit_price, pt.created_at
       FROM item_price_tiers pt
       JOIN items i ON i.id = pt.item_id
      WHERE ${where}
      ORDER BY i.code, pt.tier_type, pt.min_qty`,
    params,
  );
  return { data: r.rows };
}

export async function createPriceTier(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { itemId?: string; tierType?: string; minQty?: string | number; unitPrice?: string | number },
) {
  const itemId = await resolveItemId(db, ctx.companyId, body?.itemId);
  if (!itemId) throw new LedgerError("itemId required", 400);
  const tierType = normalizeTierType(body?.tierType);
  const minQty = dec((body?.minQty ?? 0) as string | number);
  if (minQty <= 0n) throw new LedgerError("minQty must be greater than 0", 400);
  const unitPrice = dec((body?.unitPrice ?? 0) as string | number);
  if (unitPrice < 0n) throw new LedgerError("unitPrice cannot be negative", 400);
  const dup = await db.query(
    `SELECT 1 FROM item_price_tiers
      WHERE company_id = $1 AND item_id = $2 AND tier_type = $3 AND min_qty = $4`,
    [ctx.companyId, itemId, tierType, fmt(minQty)],
  );
  if (dup.rows.length) throw new LedgerError("Price tier already exists for this quantity", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO item_price_tiers (id, company_id, item_id, tier_type, min_qty, unit_price)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, ctx.companyId, itemId, tierType, fmt(minQty), fmt(unitPrice)],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "item_price_tier",
    entityId: id,
    detail: { itemId, tierType, minQty: fmt(minQty), unitPrice: fmt(unitPrice) },
  });
  return { id, itemId, tierType, minQty: fmt(minQty), unitPrice: fmt(unitPrice) };
}

export async function deletePriceTier(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await db.query<{ item_id: string; tier_type: string; min_qty: string }>(
    `SELECT item_id, tier_type, min_qty FROM item_price_tiers WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!cur.rows.length) throw new LedgerError("Price tier not found", 404);
  await db.query(`DELETE FROM item_price_tiers WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "item_price_tier",
    entityId: id,
    detail: { itemId: cur.rows[0].item_id, tierType: cur.rows[0].tier_type },
  });
  return { id, deleted: true };
}

// Highest tier with min_qty <= qty. Fallback: items.selling_price for SALES when > 0.
export async function resolveItemPrice(
  db: Queryable,
  companyId: string,
  opts: { itemId?: string | null; tierType?: string; qty?: string | number },
): Promise<{
  itemId: string; itemCode: string; itemName: string; tierType: PriceTierType;
  qty: string; unitPrice: string | null; source: "TIER" | "ITEM" | "NONE";
}> {
  const itemId = await resolveItemId(db, companyId, opts.itemId);
  if (!itemId) throw new LedgerError("itemId required", 400);
  const tierType = normalizeTierType(opts.tierType);
  const qty = dec((opts.qty ?? 1) as string | number);
  if (qty <= 0n) throw new LedgerError("qty must be greater than 0", 400);
  const item = await db.query<{ id: string; code: string; name: string; selling_price: string }>(
    `SELECT id, code, name, selling_price FROM items WHERE id = $1 AND company_id = $2`,
    [itemId, companyId],
  );
  if (!item.rows.length) throw new LedgerError("Item not found", 404);
  const it = item.rows[0];
  const tier = await db.query<{ unit_price: string }>(
    `SELECT unit_price FROM item_price_tiers
      WHERE company_id = $1 AND item_id = $2 AND tier_type = $3 AND min_qty <= $4
      ORDER BY min_qty DESC LIMIT 1`,
    [companyId, itemId, tierType, fmt(qty)],
  );
  let unitPrice: string | null = null;
  let source: "TIER" | "ITEM" | "NONE" = "NONE";
  if (tier.rows.length) {
    unitPrice = tier.rows[0].unit_price;
    source = "TIER";
  } else if (tierType === "SALES" && dec(it.selling_price) > 0n) {
    unitPrice = fmt(dec(it.selling_price));
    source = "ITEM";
  }
  return {
    itemId,
    itemCode: it.code,
    itemName: it.name,
    tierType,
    qty: fmt(qty),
    unitPrice,
    source,
  };
}

// --------------------------------------------------- Salesperson commission report

export async function salesCommissionReport(
  db: Queryable,
  companyId: string,
  query: { from?: string; to?: string } = {},
) {
  const params: unknown[] = [companyId];
  let where = `si.company_id = $1 AND si.status IN ('POSTED','PAID') AND si.salesperson_id IS NOT NULL`;
  if (query.from) {
    params.push(query.from);
    where += ` AND si.date >= $${params.length}`;
  }
  if (query.to) {
    params.push(query.to);
    where += ` AND si.date <= $${params.length}`;
  }
  const pref = await getModulePreferenceValues(db, companyId, "general");
  const commissionBase = String(pref.commissionBase) === "PAID" ? "PAID" : "INVOICE";
  if (commissionBase === "PAID") {
    where += ` AND si.status = 'PAID'`;
  }
  const r = await db.query<{
    salesperson_id: string; code: string; name: string; commission_percent: string;
    invoice_count: string; sales_total: string;
  }>(
    `SELECT sp.id AS salesperson_id, sp.code, sp.name, sp.commission_percent,
            COUNT(si.id)::text AS invoice_count, COALESCE(SUM(si.total),0)::text AS sales_total
       FROM salespersons sp
       JOIN sales_invoices si ON si.salesperson_id = sp.id
      WHERE ${where}
      GROUP BY sp.id, sp.code, sp.name, sp.commission_percent
      ORDER BY sp.code`,
    params,
  );
  const data = r.rows.map((row) => {
    const salesTotal = dec(row.sales_total);
    const pct = dec(row.commission_percent);
    const commission = (salesTotal * pct) / 1000000n; // pct is ×10000, divide by 100
    return {
      salesperson_id: row.salesperson_id,
      code: row.code,
      name: row.name,
      commission_percent: row.commission_percent,
      invoice_count: Number(row.invoice_count),
      sales_total: fmt(salesTotal),
      commission_amount: fmt(commission),
    };
  });
  const totalSales = data.reduce((acc, d) => acc + dec(d.sales_total), 0n);
  const totalCommission = data.reduce((acc, d) => acc + dec(d.commission_amount), 0n);
  return { data, totalSales: fmt(totalSales), totalCommission: fmt(totalCommission) };
}
