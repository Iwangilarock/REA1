// F41: Trade Portal (Beta) — portal B2B: katalog produk, agen/reseller, pesanan, bukti bayar, proses ke Sales Order.
// language: TypeScript, file: src/ledger/trade-portal.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber } from "../ledger.js";
import { mulAmount } from "./inventory.service.js";
import { createSalesOrder } from "./sales.service.js";

interface PortalRow {
  id: string;
  company_id: string;
  shop_name: string;
  slug: string;
  description: string;
  warehouse_id: string | null;
  payment_cash: boolean;
  payment_tempo: boolean;
  is_active: boolean;
  created_at: Date | string;
}

interface CatalogRow {
  id: string;
  company_id: string;
  portal_id: string;
  name: string;
  description: string;
  is_active: boolean;
  created_at: Date | string;
}

interface AgentRow {
  id: string;
  company_id: string;
  portal_id: string;
  contact_id: string | null;
  name: string;
  email: string;
  phone: string;
  invite_code: string;
  status: string;
  created_at: Date | string;
}

interface OrderRow {
  id: string;
  company_id: string;
  portal_id: string;
  agent_id: string;
  number: string;
  date: Date | string;
  payment_type: string;
  status: string;
  total: string;
  note: string;
  payment_proof: string;
  payment_note: string;
  sales_order_id: string | null;
  agent_name?: string | null;
  created_at: Date | string;
}

interface OrderLineRow {
  id: string;
  order_id: string;
  item_id: string;
  description: string;
  qty: string;
  unit_price: string;
  amount: string;
  item_code: string | null;
  item_name: string | null;
  item_unit: string | null;
}

function isoDate(v: Date | string): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v ?? "").slice(0, 10);
}

function isoDateTime(v: Date | string): string {
  if (v instanceof Date) return v.toISOString();
  const d = new Date(String(v ?? ""));
  return Number.isNaN(d.getTime()) ? String(v ?? "") : d.toISOString();
}

function requireDate(v: unknown, name = "date"): string {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new LedgerError(`${name} required (YYYY-MM-DD)`, 400);
  return s;
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function inviteCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 8; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function mapPortal(r: PortalRow) {
  return {
    id: r.id,
    shopName: r.shop_name,
    slug: r.slug,
    description: r.description,
    warehouseId: r.warehouse_id,
    paymentCash: r.payment_cash,
    paymentTempo: r.payment_tempo,
    isActive: r.is_active,
    createdAt: isoDateTime(r.created_at),
  };
}

function mapCatalog(r: CatalogRow) {
  return {
    id: r.id,
    portalId: r.portal_id,
    name: r.name,
    description: r.description,
    isActive: r.is_active,
    createdAt: isoDateTime(r.created_at),
  };
}

function mapAgent(r: AgentRow) {
  return {
    id: r.id,
    portalId: r.portal_id,
    contactId: r.contact_id,
    name: r.name,
    email: r.email,
    phone: r.phone,
    inviteCode: r.invite_code,
    status: r.status,
    createdAt: isoDateTime(r.created_at),
  };
}

function mapOrder(r: OrderRow, lines: ReturnType<typeof mapOrderLine>[]) {
  return {
    id: r.id,
    portalId: r.portal_id,
    agentId: r.agent_id,
    agentName: r.agent_name ?? "",
    number: r.number,
    date: isoDate(r.date),
    paymentType: r.payment_type,
    status: r.status,
    total: fmt(dec(r.total)),
    note: r.note,
    paymentProof: r.payment_proof,
    paymentNote: r.payment_note,
    salesOrderId: r.sales_order_id,
    lines,
    createdAt: isoDateTime(r.created_at),
  };
}

function mapOrderLine(r: OrderLineRow) {
  return {
    id: r.id,
    itemId: r.item_id,
    description: r.description || r.item_name || "",
    itemCode: r.item_code,
    itemName: r.item_name,
    itemUnit: r.item_unit,
    qty: fmt(dec(r.qty)),
    unitPrice: fmt(dec(r.unit_price)),
    amount: fmt(dec(r.amount)),
  };
}

// -------------------------------------------------- Portal

async function portalRow(db: Queryable, companyId: string, id: string): Promise<PortalRow> {
  const r = await db.query<PortalRow>(
    `SELECT id, company_id, shop_name, slug, description, warehouse_id, payment_cash, payment_tempo, is_active, created_at
       FROM trade_portals WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows[0]) throw new LedgerError("Trade portal not found", 404);
  return r.rows[0];
}

async function portalBySlug(db: Queryable, companyId: string, slug: string): Promise<PortalRow> {
  const r = await db.query<PortalRow>(
    `SELECT id, company_id, shop_name, slug, description, warehouse_id, payment_cash, payment_tempo, is_active, created_at
       FROM trade_portals WHERE slug = $1 AND company_id = $2`,
    [slug, companyId],
  );
  if (!r.rows[0]) throw new LedgerError("Trade portal not found", 404);
  return r.rows[0];
}

export async function listPortals(db: Queryable, companyId: string) {
  const r = await db.query<PortalRow>(
    `SELECT id, company_id, shop_name, slug, description, warehouse_id, payment_cash, payment_tempo, is_active, created_at
       FROM trade_portals WHERE company_id = $1 ORDER BY created_at DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapPortal) };
}

export async function getPortal(db: Queryable, companyId: string, id: string) {
  return mapPortal(await portalRow(db, companyId, id));
}

export async function createPortal(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    shopName?: string; slug?: string; description?: string; warehouseId?: string | null;
    paymentCash?: boolean; paymentTempo?: boolean; isActive?: boolean;
  },
) {
  const shopName = String(body?.shopName ?? "").trim();
  if (!shopName) throw new LedgerError("shopName required", 400);
  let slug = String(body?.slug ?? "").trim() || slugify(shopName);
  slug = slugify(slug);
  if (!slug) throw new LedgerError("slug required", 400);
  const dup = await db.query(`SELECT id FROM trade_portals WHERE company_id = $1 AND slug = $2`, [ctx.companyId, slug]);
  if (dup.rows[0]) throw new LedgerError("Slug already exists", 409);
  const warehouseId = body?.warehouseId ? String(body.warehouseId) : null;
  if (warehouseId) {
    const w = await db.query(`SELECT id FROM warehouses WHERE id = $1 AND company_id = $2`, [warehouseId, ctx.companyId]);
    if (!w.rows[0]) throw new LedgerError("Warehouse not found", 404);
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO trade_portals (id, company_id, shop_name, slug, description, warehouse_id, payment_cash, payment_tempo, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      id, ctx.companyId, shopName, slug, String(body?.description ?? ""), warehouseId,
      body?.paymentCash !== false, body?.paymentTempo === true, body?.isActive !== false,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal", entityId: id,
    detail: { shopName, slug },
  });
  return getPortal(db, ctx.companyId, id);
}

export async function updatePortal(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    shopName?: string; description?: string; warehouseId?: string | null;
    paymentCash?: boolean; paymentTempo?: boolean; isActive?: boolean;
  },
) {
  const cur = await portalRow(db, ctx.companyId, id);
  const shopName = body?.shopName !== undefined ? String(body.shopName).trim() : cur.shop_name;
  if (!shopName) throw new LedgerError("shopName required", 400);
  const warehouseId = body?.warehouseId === undefined ? cur.warehouse_id : (body.warehouseId ? String(body.warehouseId) : null);
  if (warehouseId && warehouseId !== cur.warehouse_id) {
    const w = await db.query(`SELECT id FROM warehouses WHERE id = $1 AND company_id = $2`, [warehouseId, ctx.companyId]);
    if (!w.rows[0]) throw new LedgerError("Warehouse not found", 404);
  }
  await db.query(
    `UPDATE trade_portals
        SET shop_name = $3, description = $4, warehouse_id = $5, payment_cash = $6, payment_tempo = $7, is_active = $8
      WHERE id = $1 AND company_id = $2`,
    [
      id, ctx.companyId, shopName,
      body?.description !== undefined ? String(body.description) : cur.description,
      warehouseId,
      body?.paymentCash !== undefined ? Boolean(body.paymentCash) : cur.payment_cash,
      body?.paymentTempo !== undefined ? Boolean(body.paymentTempo) : cur.payment_tempo,
      body?.isActive !== undefined ? Boolean(body.isActive) : cur.is_active,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "PUT", entity: "trade_portal", entityId: id,
    detail: { shopName },
  });
  return getPortal(db, ctx.companyId, id);
}

// -------------------------------------------------- Catalogs & products

export async function listCatalogs(db: Queryable, companyId: string, portalId: string) {
  await portalRow(db, companyId, portalId);
  const r = await db.query<CatalogRow & { product_count: number }>(
    `SELECT c.id, c.company_id, c.portal_id, c.name, c.description, c.is_active, c.created_at,
            (SELECT count(*)::int FROM trade_portal_products p WHERE p.catalog_id = c.id AND p.is_active = true) AS product_count
       FROM trade_portal_catalogs c
      WHERE c.company_id = $1 AND c.portal_id = $2
      ORDER BY c.name`,
    [companyId, portalId],
  );
  return { data: r.rows.map((x) => ({ ...mapCatalog(x), productCount: x.product_count })) };
}

export async function createCatalog(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  portalId: string,
  body: { name?: string; description?: string },
) {
  await portalRow(db, ctx.companyId, portalId);
  const name = String(body?.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO trade_portal_catalogs (id, company_id, portal_id, name, description) VALUES ($1,$2,$3,$4,$5)`,
    [id, ctx.companyId, portalId, name, String(body?.description ?? "")],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal_catalog", entityId: id,
    detail: { name },
  });
  const r = await db.query<CatalogRow>(
    `SELECT id, company_id, portal_id, name, description, is_active, created_at
       FROM trade_portal_catalogs WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return mapCatalog(r.rows[0]);
}

export async function addPortalProduct(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  portalId: string,
  body: { catalogId?: string; itemId?: string; price?: string | number },
) {
  const portal = await portalRow(db, ctx.companyId, portalId);
  const catalogId = String(body?.catalogId ?? "").trim();
  const itemId = String(body?.itemId ?? "").trim();
  if (!catalogId) throw new LedgerError("catalogId required", 400);
  if (!itemId) throw new LedgerError("itemId required", 400);
  const cat = await db.query(
    `SELECT id FROM trade_portal_catalogs WHERE id = $1 AND company_id = $2 AND portal_id = $3`,
    [catalogId, ctx.companyId, portalId],
  );
  if (!cat.rows[0]) throw new LedgerError("Catalog not found", 404);
  const item = await db.query<{ id: string; code: string; name: string; selling_price: string }>(
    `SELECT id, code, name, selling_price FROM items WHERE id = $1 AND company_id = $2`,
    [itemId, ctx.companyId],
  );
  if (!item.rows[0]) throw new LedgerError("Item not found", 404);
  const dup = await db.query(
    `SELECT id FROM trade_portal_products WHERE portal_id = $1 AND item_id = $2`,
    [portalId, itemId],
  );
  if (dup.rows[0]) throw new LedgerError("Product already in portal", 409);
  let price = item.rows[0].selling_price;
  if (body?.price !== undefined && body?.price !== null && String(body.price) !== "") {
    const p = dec(body.price as string | number);
    if (p < 0n) throw new LedgerError("price cannot be negative", 400);
    price = fmt(p);
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO trade_portal_products (id, company_id, portal_id, catalog_id, item_id, price)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, ctx.companyId, portalId, catalogId, itemId, price],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal_product", entityId: id,
    detail: { itemId, catalogId, price },
  });
  return (await listPortalProducts(db, ctx.companyId, portalId)).data.find((x) => x.id === id);
}

export async function listPortalProducts(db: Queryable, companyId: string, portalId: string) {
  const portal = await portalRow(db, companyId, portalId);
  const r = await db.query<{
    id: string; portal_id: string; catalog_id: string; item_id: string; price: string; is_active: boolean;
    code: string; name: string; unit: string; selling_price: string; catalog_name: string; stock_qty: string;
  }>(
    `SELECT tp.id, tp.portal_id, tp.catalog_id, tp.item_id, tp.price, tp.is_active,
            i.code, i.name, i.unit, i.selling_price, c.name AS catalog_name,
            COALESCE((SELECT SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END)
                        FROM item_movements m
                       WHERE m.company_id = tp.company_id AND m.item_id = tp.item_id
                         AND ($3::uuid IS NULL OR m.warehouse_id = $3::uuid)), 0) AS stock_qty
       FROM trade_portal_products tp
       JOIN items i ON i.id = tp.item_id
       JOIN trade_portal_catalogs c ON c.id = tp.catalog_id
      WHERE tp.company_id = $1 AND tp.portal_id = $2 AND tp.is_active = true
      ORDER BY c.name, i.code`,
    [companyId, portalId, portal.warehouse_id],
  );
  return {
    data: r.rows.map((x) => ({
      id: x.id,
      portalId: x.portal_id,
      catalogId: x.catalog_id,
      catalogName: x.catalog_name,
      itemId: x.item_id,
      itemCode: x.code,
      itemName: x.name,
      itemUnit: x.unit,
      price: fmt(dec(x.price)),
      sellingPrice: fmt(dec(x.selling_price)),
      stockQty: fmt(dec(x.stock_qty)),
      isActive: x.is_active,
    })),
  };
}

export async function removePortalProduct(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  portalId: string,
  productId: string,
) {
  const r = await db.query(
    `UPDATE trade_portal_products SET is_active = false
      WHERE id = $1 AND portal_id = $2 AND company_id = $3 RETURNING id`,
    [productId, portalId, ctx.companyId],
  );
  if (!r.rows[0]) throw new LedgerError("Product not found", 404);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "trade_portal_product", entityId: productId,
    detail: { portalId },
  });
  return { id: productId, isActive: false };
}

// -------------------------------------------------- Agents (reseller/agen)

export async function inviteAgent(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  portalId: string,
  body: { name?: string; email?: string; phone?: string; contactId?: string },
) {
  await portalRow(db, ctx.companyId, portalId);
  const name = String(body?.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  const contactId = body?.contactId ? String(body.contactId) : null;
  if (contactId) {
    const c = await db.query(`SELECT id FROM contacts WHERE id = $1 AND company_id = $2`, [contactId, ctx.companyId]);
    if (!c.rows[0]) throw new LedgerError("Contact not found", 404);
  }
  const email = String(body?.email ?? "").trim().toLowerCase();
  if (email) {
    const dup = await db.query(
      `SELECT id FROM trade_portal_agents WHERE company_id = $1 AND portal_id = $2 AND lower(email) = $3`,
      [ctx.companyId, portalId, email],
    );
    if (dup.rows[0]) throw new LedgerError("Agent already invited", 409);
  }
  const id = randomUUID();
  const code = inviteCode();
  await db.query(
    `INSERT INTO trade_portal_agents (id, company_id, portal_id, contact_id, name, email, phone, invite_code, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'INVITED')`,
    [id, ctx.companyId, portalId, contactId, name, email, String(body?.phone ?? ""), code],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal_agent", entityId: id,
    detail: { name, email },
  });
  return getAgent(db, ctx.companyId, portalId, id);
}

async function agentRow(db: Queryable, companyId: string, portalId: string, id: string): Promise<AgentRow> {
  const r = await db.query<AgentRow>(
    `SELECT id, company_id, portal_id, contact_id, name, email, phone, invite_code, status, created_at
       FROM trade_portal_agents WHERE id = $1 AND company_id = $2 AND portal_id = $3`,
    [id, companyId, portalId],
  );
  if (!r.rows[0]) throw new LedgerError("Agent not found", 404);
  return r.rows[0];
}

export async function getAgent(db: Queryable, companyId: string, portalId: string, id: string) {
  return mapAgent(await agentRow(db, companyId, portalId, id));
}

export async function listAgents(db: Queryable, companyId: string, portalId: string) {
  await portalRow(db, companyId, portalId);
  const r = await db.query<AgentRow>(
    `SELECT id, company_id, portal_id, contact_id, name, email, phone, invite_code, status, created_at
       FROM trade_portal_agents WHERE company_id = $1 AND portal_id = $2 ORDER BY created_at DESC`,
    [companyId, portalId],
  );
  return { data: r.rows.map(mapAgent) };
}

export async function activateAgent(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  portalId: string,
  agentId: string,
) {
  const agent = await agentRow(db, ctx.companyId, portalId, agentId);
  if (agent.status === "ACTIVE") throw new LedgerError("Agent already active", 400);
  await db.query(`UPDATE trade_portal_agents SET status = 'ACTIVE' WHERE id = $1 AND company_id = $2`, [agentId, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal_agent", entityId: agentId,
    detail: { action: "ACTIVATE" },
  });
  return getAgent(db, ctx.companyId, portalId, agentId);
}

export async function loginAgent(
  db: Queryable,
  companyId: string,
  slug: string,
  body: { inviteCode?: string },
) {
  const portal = await portalBySlug(db, companyId, slug);
  const code = String(body?.inviteCode ?? "").trim().toUpperCase();
  if (!code) throw new LedgerError("inviteCode required", 400);
  const r = await db.query<AgentRow>(
    `SELECT id, company_id, portal_id, contact_id, name, email, phone, invite_code, status, created_at
       FROM trade_portal_agents WHERE company_id = $1 AND portal_id = $2 AND invite_code = $3`,
    [companyId, portal.id, code],
  );
  if (!r.rows[0]) throw new LedgerError("Invalid invite code", 404);
  const agent = r.rows[0];
  if (agent.status === "INVITED") {
    await db.query(`UPDATE trade_portal_agents SET status = 'ACTIVE' WHERE id = $1 AND company_id = $2`, [agent.id, companyId]);
    agent.status = "ACTIVE";
  }
  return { portal: mapPortal(portal), agent: mapAgent(agent) };
}

// -------------------------------------------------- Orders

async function orderLines(db: Queryable, companyId: string, orderIds: string[]) {
  const map = new Map<string, ReturnType<typeof mapOrderLine>[]>();
  if (orderIds.length === 0) return map;
  const r = await db.query<OrderLineRow>(
    `SELECT l.id, l.order_id, l.item_id, l.description, l.qty, l.unit_price, l.amount,
            i.code AS item_code, i.name AS item_name, i.unit AS item_unit
       FROM trade_portal_order_lines l
       LEFT JOIN items i ON i.id = l.item_id
      WHERE l.company_id = $1 AND l.order_id = ANY($2::uuid[])
      ORDER BY l.created_at, l.id`,
    [companyId, orderIds],
  );
  for (const row of r.rows) {
    const list = map.get(row.order_id) ?? [];
    list.push(mapOrderLine(row));
    map.set(row.order_id, list);
  }
  return map;
}

async function orderRow(db: Queryable, companyId: string, id: string): Promise<OrderRow> {
  const r = await db.query<OrderRow>(
    `SELECT o.id, o.company_id, o.portal_id, o.agent_id, o.number, o.date, o.payment_type, o.status, o.total, o.note,
            o.payment_proof, o.payment_note, o.sales_order_id, o.created_at, a.name AS agent_name
       FROM trade_portal_orders o
       LEFT JOIN trade_portal_agents a ON a.id = o.agent_id AND a.company_id = o.company_id
      WHERE o.id = $1 AND o.company_id = $2`,
    [id, companyId],
  );
  if (!r.rows[0]) throw new LedgerError("Trade portal order not found", 404);
  return r.rows[0];
}

export async function getPortalOrder(db: Queryable, companyId: string, id: string) {
  const row = await orderRow(db, companyId, id);
  const lines = await orderLines(db, companyId, [id]);
  return mapOrder(row, lines.get(id) ?? []);
}

export async function listPortalOrders(
  db: Queryable,
  companyId: string,
  filters: { status?: string; agentId?: string; portalId?: string; dateFrom?: string; dateTo?: string } = {},
) {
  const where: string[] = ["o.company_id = $1"];
  const params: unknown[] = [companyId];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (filters.status) add("o.status = ?", filters.status.toUpperCase());
  if (filters.agentId) add("o.agent_id = ?", filters.agentId);
  if (filters.portalId) add("o.portal_id = ?", filters.portalId);
  if (filters.dateFrom) add("o.date >= ?::date", requireDate(filters.dateFrom, "dateFrom"));
  if (filters.dateTo) add("o.date <= ?::date", requireDate(filters.dateTo, "dateTo"));
  const r = await db.query<OrderRow>(
    `SELECT o.id, o.company_id, o.portal_id, o.agent_id, o.number, o.date, o.payment_type, o.status, o.total, o.note,
            o.payment_proof, o.payment_note, o.sales_order_id, o.created_at, a.name AS agent_name
       FROM trade_portal_orders o
       LEFT JOIN trade_portal_agents a ON a.id = o.agent_id AND a.company_id = o.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY o.date DESC, o.created_at DESC`,
    params,
  );
  const lines = await orderLines(db, companyId, r.rows.map((x) => x.id));
  return { data: r.rows.map((row) => mapOrder(row, lines.get(row.id) ?? [])) };
}

export async function createPortalOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  slug: string,
  body: {
    agentId?: string;
    inviteCode?: string;
    date?: string;
    paymentType?: string;
    note?: string;
    items?: { itemId?: string; qty?: string | number }[];
  },
) {
  const portal = await portalBySlug(db, ctx.companyId, slug);
  if (!portal.is_active) throw new LedgerError("Trade portal is inactive", 400);
  const agentId = String(body?.agentId ?? "").trim();
  if (!agentId) throw new LedgerError("agentId required", 400);
  const agent = await agentRow(db, ctx.companyId, portal.id, agentId);
  const paymentType = String(body?.paymentType ?? "CASH").toUpperCase();
  if (paymentType !== "CASH" && paymentType !== "TEMPO") throw new LedgerError("paymentType must be CASH or TEMPO", 400);
  if (paymentType === "CASH" && !portal.payment_cash) throw new LedgerError("Cash payment not enabled", 400);
  if (paymentType === "TEMPO" && !portal.payment_tempo) throw new LedgerError("Tempo payment not enabled", 400);
  if (agent.status !== "ACTIVE") {
    const code = String(body?.inviteCode ?? "").trim().toUpperCase();
    if (!code || code !== agent.invite_code) throw new LedgerError("Agent is not active", 400);
    await db.query(`UPDATE trade_portal_agents SET status = 'ACTIVE' WHERE id = $1 AND company_id = $2`, [agent.id, ctx.companyId]);
  }
  const date = body?.date ? requireDate(body.date) : new Date().toISOString().slice(0, 10);

  const items = Array.isArray(body?.items) ? body.items : [];
  if (items.length === 0) throw new LedgerError("items required", 400);

  const created: { itemId: string; itemCode: string; itemName: string; qty: bigint; unitPrice: bigint; amount: bigint }[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const itemId = String(it?.itemId ?? "").trim();
    if (!itemId) throw new LedgerError(`items[${i}].itemId required`, 400);
    const qty = dec(it?.qty ?? "0");
    if (qty <= 0n) throw new LedgerError(`items[${i}].qty must be positive`, 400);
    const prod = await db.query<{
      id: string; price: string; code: string; name: string; selling_price: string; stock_qty: string;
    }>(
      `SELECT tp.id, tp.price, i.code, i.name, i.selling_price,
              COALESCE((SELECT SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END)
                          FROM item_movements m
                         WHERE m.company_id = tp.company_id AND m.item_id = tp.item_id
                           AND ($3::uuid IS NULL OR m.warehouse_id = $3::uuid)), 0) AS stock_qty
         FROM trade_portal_products tp
         JOIN items i ON i.id = tp.item_id
        WHERE tp.company_id = $1 AND tp.portal_id = $2 AND tp.item_id = $4 AND tp.is_active = true`,
      [ctx.companyId, portal.id, portal.warehouse_id, itemId],
    );
    if (!prod.rows[0]) throw new LedgerError(`Item ${itemId} not available in trade portal`, 400);
    const p = prod.rows[0];
    const stock = dec(p.stock_qty);
    if (qty > stock) {
      throw new LedgerError(`Insufficient stock for item ${p.code}; available ${fmt(stock)}, requested ${fmt(qty)}`, 400);
    }
    const price = dec(p.price);
    const unitPrice = price > 0n ? price : dec(p.selling_price);
    if (unitPrice <= 0n) throw new LedgerError(`Price for item ${p.code} is not set`, 400);
    created.push({ itemId, itemCode: p.code, itemName: p.name, qty, unitPrice, amount: mulAmount(qty, unitPrice) });
  }
  const total = created.reduce((acc, l) => acc + l.amount, 0n);
  const id = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "TPO", "trade_portal_orders", undefined, ctx.userId);
  const status = paymentType === "TEMPO" ? "PENDING_CONFIRM" : "PENDING_PAYMENT";
  await db.query(
    `INSERT INTO trade_portal_orders (id, company_id, portal_id, agent_id, number, date, payment_type, status,
            total, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, ctx.companyId, portal.id, agent.id, number, date, paymentType, status, fmt(total), String(body?.note ?? "")],
  );
  for (const l of created) {
    await db.query(
      `INSERT INTO trade_portal_order_lines (id, company_id, order_id, item_id, description, qty, unit_price, amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), ctx.companyId, id, l.itemId, l.itemName, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal_order", entityId: id,
    detail: { number, agent: agent.name, total: fmt(total), paymentType, status },
  });
  return getPortalOrder(db, ctx.companyId, id);
}

export async function uploadPortalOrderPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { paymentProof?: string; paymentNote?: string },
) {
  const row = await orderRow(db, ctx.companyId, id);
  if (row.status !== "PENDING_PAYMENT") throw new LedgerError("Order is not awaiting payment", 400);
  const proof = String(body?.paymentProof ?? "").trim();
  if (!proof) throw new LedgerError("paymentProof required", 400);
  await db.query(
    `UPDATE trade_portal_orders SET payment_proof = $3, payment_note = $4, status = 'PENDING_CONFIRM'
      WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId, proof, String(body?.paymentNote ?? "")],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal_order", entityId: id,
    detail: { action: "UPLOAD_PAYMENT", status: "PENDING_CONFIRM" },
  });
  return getPortalOrder(db, ctx.companyId, id);
}

export async function confirmPortalOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await orderRow(db, ctx.companyId, id);
  if (row.status !== "PENDING_CONFIRM") throw new LedgerError("Order is not pending confirmation", 400);
  await db.query(
    `UPDATE trade_portal_orders SET status = 'CONFIRMED' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal_order", entityId: id,
    detail: { action: "CONFIRM", status: "CONFIRMED" },
  });
  return getPortalOrder(db, ctx.companyId, id);
}

export async function createSalesOrderFromPortalOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await orderRow(db, ctx.companyId, id);
  if (row.status !== "CONFIRMED") throw new LedgerError("Order must be CONFIRMED before creating sales order", 400);
  if (row.sales_order_id) throw new LedgerError("Sales order already created", 400);
  const agent = await agentRow(db, ctx.companyId, row.portal_id, row.agent_id);
  const lines = (await orderLines(db, ctx.companyId, [id])).get(id) ?? [];
  if (lines.length === 0) throw new LedgerError("Order has no lines", 400);
  const so = await createSalesOrder(db, ctx, {
    date: isoDate(row.date),
    contactId: agent.contact_id ?? undefined,
    customerName: agent.name,
    memo: `Trade Portal ${row.number}`,
    lines: lines.map((l) => ({
      description: l.description || l.itemName || "",
      qty: l.qty,
      unitPrice: l.unitPrice,
      itemId: l.itemId,
    })),
  });
  const soId = (so as { id: string }).id;
  await db.query(
    `UPDATE trade_portal_orders SET sales_order_id = $3, status = 'COMPLETED' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId, soId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "trade_portal_order", entityId: id,
    detail: { action: "CREATE_SALES_ORDER", salesOrderId: soId },
  });
  return { order: await getPortalOrder(db, ctx.companyId, id), salesOrder: so };
}

export async function cancelPortalOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { reason?: string } = {},
) {
  const row = await orderRow(db, ctx.companyId, id);
  if (row.status === "CANCELLED") throw new LedgerError("Order already cancelled", 400);
  if (row.status === "COMPLETED") throw new LedgerError("Order already completed", 400);
  await db.query(
    `UPDATE trade_portal_orders SET status = 'CANCELLED',
            payment_note = CASE WHEN $3 <> '' THEN $3 ELSE payment_note END
      WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId, String(body?.reason ?? "")],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "VOID", entity: "trade_portal_order", entityId: id,
    detail: { action: "CANCEL", reason: body?.reason ?? "" },
  });
  return getPortalOrder(db, ctx.companyId, id);
}
