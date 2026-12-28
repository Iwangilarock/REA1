import type { Queryable } from "../db.js";
import { randomUUID } from "node:crypto";
import { audit, LedgerError } from "../ledger.js";

// Incoterms 2020 codes; empty = not set.
export const FOB_TERMS = ["", "EXW", "FCA", "FAS", "FOB", "CFR", "CIF", "CPT", "CIP", "DAP", "DPU", "DDP"];

export interface ShippingMethodRow {
  id: string;
  company_id: string;
  code: string;
  name: string;
  description: string;
  is_active: boolean;
  created_at: string | Date;
}

function shippingMethodJson(r: ShippingMethodRow) {
  return { id: r.id, code: r.code, name: r.name, description: r.description, isActive: Boolean(r.is_active), createdAt: r.created_at };
}

export async function listShippingMethods(db: Queryable, companyId: string) {
  const r = await db.query<ShippingMethodRow>(`SELECT id, company_id, code, name, description, is_active, created_at FROM shipping_methods WHERE company_id = $1 ORDER BY code`, [companyId]);
  return { data: r.rows.map(shippingMethodJson) };
}

export async function createShippingMethod(db: Queryable, ctx: { companyId: string; userId: string }, body: { code?: string; name?: string; description?: string }) {
  const code = String(body?.code ?? "").trim().toUpperCase();
  const name = String(body?.name ?? "").trim();
  if (!code || !name) throw new LedgerError("code and name required", 400);
  const dup = await db.query(`SELECT 1 FROM shipping_methods WHERE company_id = $1 AND code = $2`, [ctx.companyId, code]);
  if (dup.rows.length) throw new LedgerError("Shipping method code already exists", 400);
  const id = randomUUID();
  await db.query(`INSERT INTO shipping_methods (id, company_id, code, name, description) VALUES ($1,$2,$3,$4,$5)`, [id, ctx.companyId, code, name, String(body?.description ?? "")]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "shipping_method", entityId: id, detail: { code, name } });
  return shippingMethodJson({ id, company_id: ctx.companyId, code, name, description: String(body?.description ?? ""), is_active: true, created_at: new Date() });
}

export async function updateShippingMethod(db: Queryable, ctx: { companyId: string; userId: string }, id: string, body: { code?: string; name?: string; description?: string; isActive?: boolean }) {
  const cur = await db.query<ShippingMethodRow>(`SELECT id, company_id, code, name, description, is_active, created_at FROM shipping_methods WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  const row = cur.rows[0];
  if (!row) throw new LedgerError("Shipping method not found", 404);
  const code = body.code === undefined ? row.code : String(body.code).trim().toUpperCase();
  const name = body.name === undefined ? row.name : String(body.name).trim();
  if (!code || !name) throw new LedgerError("code and name required", 400);
  if (body.code !== undefined) {
    const dup = await db.query(`SELECT 1 FROM shipping_methods WHERE company_id = $1 AND code = $2 AND id <> $3`, [ctx.companyId, code, id]);
    if (dup.rows.length) throw new LedgerError("Shipping method code already exists", 400);
  }
  const description = body.description === undefined ? row.description : String(body.description);
  const isActive = body.isActive === undefined ? Boolean(row.is_active) : Boolean(body.isActive);
  await db.query(`UPDATE shipping_methods SET code=$1, name=$2, description=$3, is_active=$4 WHERE id=$5 AND company_id=$6`, [code, name, description, isActive, id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "shipping_method", entityId: id, detail: { code, name, isActive } });
  return shippingMethodJson({ ...row, code, name, description, is_active: isActive });
}

export async function resolveShippingMethod(
  db: Queryable,
  companyId: string,
  id: string | null | undefined,
): Promise<{ id: string; code: string; name: string } | null> {
  if (!id) return null;
  const r = await db.query<{ id: string; code: string; name: string; is_active: boolean }>(
    `SELECT id, code, name, is_active FROM shipping_methods WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Shipping method not found", 404);
  if (!r.rows[0].is_active) throw new LedgerError("Shipping method is inactive", 400);
  return { id: r.rows[0].id, code: r.rows[0].code, name: r.rows[0].name };
}

export interface FobTermRow {
  id: string;
  company_id: string;
  code: string;
  name: string;
  description: string;
  is_active: boolean;
  created_at: string | Date;
}

function fobTermJson(r: FobTermRow) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    description: r.description,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

// F115: master FOB (default FOB Destination & FOB Shipping Point).
export const DEFAULT_FOB_TERMS: { code: string; name: string; description: string }[] = [
  { code: "FOB_DESTINATION", name: "FOB Destination", description: "Penjual menanggung ongkos kirim sampai lokasi pembeli." },
  { code: "FOB_SHIPPING_POINT", name: "FOB Shipping Point", description: "Ongkos kirim ditanggung pembeli sejak titik pengiriman." },
];

export async function seedDefaultFobTerms(db: Queryable, companyId: string): Promise<void> {
  for (const t of DEFAULT_FOB_TERMS) {
    await db.query(
      `INSERT INTO fob_terms (id, company_id, code, name, description)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (company_id, code) DO NOTHING`,
      [randomUUID(), companyId, t.code, t.name, t.description],
    );
  }
}

export async function listFobTerms(db: Queryable, companyId: string) {
  const r = await db.query<FobTermRow>(
    `SELECT id, company_id, code, name, description, is_active, created_at
       FROM fob_terms WHERE company_id = $1 ORDER BY code`,
    [companyId],
  );
  return { data: r.rows.map(fobTermJson) };
}

export async function createFobTerm(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { code?: string; name?: string; description?: string },
) {
  const name = String(body?.name ?? "").trim();
  const code = String(body?.code ?? name).trim().toUpperCase().replace(/\s+/g, "_");
  const description = String(body?.description ?? "");
  if (!code || !name) throw new LedgerError("code and name required", 400);
  const dup = await db.query(`SELECT 1 FROM fob_terms WHERE company_id = $1 AND code = $2`, [ctx.companyId, code]);
  if (dup.rows.length) throw new LedgerError("FOB code already exists", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO fob_terms (id, company_id, code, name, description) VALUES ($1,$2,$3,$4,$5)`,
    [id, ctx.companyId, code, name, description],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "fob_term", entityId: id,
    detail: { code, name },
  });
  return fobTermJson({ id, company_id: ctx.companyId, code, name, description, is_active: true, created_at: new Date() });
}

export async function updateFobTerm(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { code?: string; name?: string; description?: string; isActive?: boolean },
) {
  const cur = await db.query<FobTermRow>(
    `SELECT id, company_id, code, name, description, is_active, created_at
       FROM fob_terms WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = cur.rows[0];
  if (!row) throw new LedgerError("FOB term not found", 404);
  const b = body ?? {};
  const name = b.name === undefined ? row.name : String(b.name ?? "").trim();
  let code = row.code;
  if (b.code !== undefined) {
    code = String(b.code ?? "").trim().toUpperCase().replace(/\s+/g, "_");
  }
  if (!code || !name) throw new LedgerError("code and name required", 400);
  if (code !== row.code) {
    const dup = await db.query(`SELECT 1 FROM fob_terms WHERE company_id = $1 AND code = $2 AND id <> $3`, [ctx.companyId, code, id]);
    if (dup.rows.length) throw new LedgerError("FOB code already exists", 400);
  }
  const description = b.description === undefined ? row.description : String(b.description ?? "");
  const isActive = b.isActive === undefined ? Boolean(row.is_active) : Boolean(b.isActive);
  await db.query(
    `UPDATE fob_terms SET code = $1, name = $2, description = $3, is_active = $4 WHERE id = $5 AND company_id = $6`,
    [code, name, description, isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "fob_term", entityId: id,
    detail: { code, name, isActive },
  });
  return fobTermJson({ ...row, code, name, description, is_active: isActive });
}

export async function resolveFobTerm(
  db: Queryable,
  companyId: string,
  id: string | null | undefined,
): Promise<{ id: string; code: string; name: string } | null> {
  if (!id) return null;
  const r = await db.query<{ id: string; code: string; name: string; is_active: boolean }>(
    `SELECT id, code, name, is_active FROM fob_terms WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("FOB term not found", 404);
  if (!r.rows[0].is_active) throw new LedgerError("FOB term is inactive", 400);
  return { id: r.rows[0].id, code: r.rows[0].code, name: r.rows[0].name };
}

export function normalizeFob(value: unknown, fallback = ""): string {
  if (value === undefined || value === null) return fallback;
  const code = String(value).trim().toUpperCase();
  if (!FOB_TERMS.includes(code)) throw new LedgerError("Invalid FOB term", 400);
  return code;
}

export async function resolveDeliveryTerm(
  db: Queryable,
  companyId: string,
  id: string | null | undefined,
): Promise<{ id: string; name: string } | null> {
  if (!id) return null;
  const r = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM delivery_terms WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Delivery term not found", 404);
  return r.rows[0];
}

interface DeliveryTermRow {
  id: string;
  company_id: string;
  code: string;
  name: string;
  description: string;
  is_active: boolean;
  created_at: string | Date;
}

function deliveryTermJson(r: DeliveryTermRow) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    description: r.description,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

export async function listDeliveryTerms(db: Queryable, companyId: string) {
  const r = await db.query<DeliveryTermRow>(
    `SELECT id, company_id, code, name, description, is_active, created_at
       FROM delivery_terms WHERE company_id = $1 ORDER BY code`,
    [companyId],
  );
  return { data: r.rows.map(deliveryTermJson) };
}

export async function createDeliveryTerm(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { code?: string; name?: string; description?: string },
) {
  const code = String(body?.code ?? "").trim().toUpperCase();
  const name = String(body?.name ?? "").trim();
  if (!code || !name) throw new LedgerError("code and name required", 400);
  const dup = await db.query(`SELECT 1 FROM delivery_terms WHERE company_id = $1 AND code = $2`, [ctx.companyId, code]);
  if (dup.rows.length) throw new LedgerError("Delivery term code already exists", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO delivery_terms (id, company_id, code, name, description) VALUES ($1,$2,$3,$4,$5)`,
    [id, ctx.companyId, code, name, String(body?.description ?? "")],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "delivery_term", entityId: id,
    detail: { code, name },
  });
  const r = await db.query<DeliveryTermRow>(
    `SELECT id, company_id, code, name, description, is_active, created_at FROM delivery_terms WHERE id = $1`,
    [id],
  );
  return deliveryTermJson(r.rows[0]);
}

export async function updateDeliveryTerm(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { code?: string; name?: string; description?: string; isActive?: boolean },
) {
  const cur = await db.query<DeliveryTermRow>(
    `SELECT id, company_id, code, name, description, is_active, created_at
       FROM delivery_terms WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = cur.rows[0];
  if (!row) throw new LedgerError("Delivery term not found", 404);
  const b = body ?? {};
  let code = row.code;
  if (b.code !== undefined) {
    code = String(b.code ?? "").trim().toUpperCase();
    if (!code) throw new LedgerError("code and name required", 400);
    const dup = await db.query(
      `SELECT 1 FROM delivery_terms WHERE company_id = $1 AND code = $2 AND id <> $3`,
      [ctx.companyId, code, id],
    );
    if (dup.rows.length) throw new LedgerError("Delivery term code already exists", 400);
  }
  const name = b.name === undefined ? row.name : String(b.name ?? "").trim();
  if (!name) throw new LedgerError("code and name required", 400);
  const description = b.description === undefined ? row.description : String(b.description ?? "");
  const isActive = b.isActive === undefined ? Boolean(row.is_active) : Boolean(b.isActive);
  await db.query(
    `UPDATE delivery_terms SET code = $1, name = $2, description = $3, is_active = $4 WHERE id = $5 AND company_id = $6`,
    [code, name, description, isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "delivery_term", entityId: id,
    detail: { code, name, isActive },
  });
  return deliveryTermJson({ ...row, code, name, description, is_active: isActive });
}
