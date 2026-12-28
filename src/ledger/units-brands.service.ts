// F35: master Satuan (units) & Merek (brands).
// language: TypeScript, file: src/ledger/units-brands.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";

interface UnitRow {
  id: string;
  code: string;
  name: string;
  description: string;
  is_active: boolean;
  created_at: string | Date;
}

interface BrandRow {
  id: string;
  name: string;
  description: string;
  is_active: boolean;
  created_at: string | Date;
}

function mapUnit(r: UnitRow) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    description: r.description,
    isActive: Boolean(r.is_active),
  };
}

function mapBrand(r: BrandRow) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    isActive: Boolean(r.is_active),
  };
}

async function unitRow(db: Queryable, companyId: string, id: string): Promise<UnitRow> {
  const r = await db.query<UnitRow>(
    `SELECT id, code, name, description, is_active, created_at FROM units WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Unit not found", 404);
  return r.rows[0];
}

async function brandRow(db: Queryable, companyId: string, id: string): Promise<BrandRow> {
  const r = await db.query<BrandRow>(
    `SELECT id, name, description, is_active, created_at FROM brands WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Brand not found", 404);
  return r.rows[0];
}

// ------------------------------------------------------------ Units

export async function listUnits(db: Queryable, companyId: string) {
  const r = await db.query<UnitRow>(
    `SELECT id, code, name, description, is_active, created_at FROM units WHERE company_id = $1 ORDER BY code`,
    [companyId],
  );
  return { data: r.rows.map(mapUnit) };
}

export async function createUnit(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { code?: string; name?: string; description?: string },
) {
  const code = String(body?.code ?? "").trim();
  const name = String(body?.name ?? "").trim();
  if (!code || !name) throw new LedgerError("code and name required", 400);
  const dup = await db.query(`SELECT 1 FROM units WHERE company_id = $1 AND code = $2`, [ctx.companyId, code]);
  if (dup.rows.length) throw new LedgerError("Unit code already exists", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO units (id, company_id, code, name, description) VALUES ($1,$2,$3,$4,$5)`,
    [id, ctx.companyId, code, name, String(body?.description ?? "")],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "unit", entityId: id, detail: { code, name } });
  return mapUnit(await unitRow(db, ctx.companyId, id));
}

export async function updateUnit(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { code?: string; name?: string; description?: string; isActive?: boolean },
) {
  const cur = await unitRow(db, ctx.companyId, id);
  const code = body?.code === undefined ? cur.code : String(body.code ?? "").trim();
  const name = body?.name === undefined ? cur.name : String(body.name ?? "").trim();
  if (!code || !name) throw new LedgerError("code and name required", 400);
  if (code !== cur.code) {
    const dup = await db.query(`SELECT 1 FROM units WHERE company_id = $1 AND code = $2 AND id <> $3`, [ctx.companyId, code, id]);
    if (dup.rows.length) throw new LedgerError("Unit code already exists", 400);
  }
  const description = body?.description === undefined ? cur.description : String(body.description ?? "");
  const isActive = body?.isActive === undefined ? Boolean(cur.is_active) : Boolean(body.isActive);
  await db.query(
    `UPDATE units SET code = $1, name = $2, description = $3, is_active = $4 WHERE id = $5 AND company_id = $6`,
    [code, name, description, isActive, id, ctx.companyId],
  );
  // Jaga referensi teks di item saat kode satuan diganti
  if (code !== cur.code) {
    await db.query(`UPDATE items SET unit = $1 WHERE company_id = $2 AND unit = $3`, [code, ctx.companyId, cur.code]);
  }
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "unit", entityId: id, detail: { code, name, isActive } });
  return mapUnit(await unitRow(db, ctx.companyId, id));
}

export async function deleteUnit(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const cur = await unitRow(db, ctx.companyId, id);
  const used = await db.query(`SELECT 1 FROM items WHERE company_id = $1 AND unit = $2 LIMIT 1`, [ctx.companyId, cur.code]);
  if (used.rows.length) throw new LedgerError("Unit is used by items", 400);
  await db.query(`DELETE FROM units WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "unit", entityId: id, detail: { code: cur.code } });
  return { deleted: true, id };
}

// ------------------------------------------------------------ Brands

export async function listBrands(db: Queryable, companyId: string) {
  const r = await db.query<BrandRow>(
    `SELECT id, name, description, is_active, created_at FROM brands WHERE company_id = $1 ORDER BY name`,
    [companyId],
  );
  return { data: r.rows.map(mapBrand) };
}

export async function createBrand(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name?: string; description?: string },
) {
  const name = String(body?.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  const dup = await db.query(`SELECT 1 FROM brands WHERE company_id = $1 AND name = $2`, [ctx.companyId, name]);
  if (dup.rows.length) throw new LedgerError("Brand already exists", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO brands (id, company_id, name, description) VALUES ($1,$2,$3,$4)`,
    [id, ctx.companyId, name, String(body?.description ?? "")],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "brand", entityId: id, detail: { name } });
  return mapBrand(await brandRow(db, ctx.companyId, id));
}

export async function updateBrand(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; description?: string; isActive?: boolean },
) {
  const cur = await brandRow(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : String(body.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  if (name !== cur.name) {
    const dup = await db.query(`SELECT 1 FROM brands WHERE company_id = $1 AND name = $2 AND id <> $3`, [ctx.companyId, name, id]);
    if (dup.rows.length) throw new LedgerError("Brand already exists", 400);
  }
  const description = body?.description === undefined ? cur.description : String(body.description ?? "");
  const isActive = body?.isActive === undefined ? Boolean(cur.is_active) : Boolean(body.isActive);
  await db.query(
    `UPDATE brands SET name = $1, description = $2, is_active = $3 WHERE id = $4 AND company_id = $5`,
    [name, description, isActive, id, ctx.companyId],
  );
  if (name !== cur.name) {
    await db.query(
      `UPDATE items SET brand = $1 WHERE company_id = $2 AND (brand_id = $3 OR (brand_id IS NULL AND brand = $4))`,
      [name, ctx.companyId, id, cur.name],
    );
  }
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "brand", entityId: id, detail: { name, isActive } });
  return mapBrand(await brandRow(db, ctx.companyId, id));
}

export async function deleteBrand(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const cur = await brandRow(db, ctx.companyId, id);
  const used = await db.query(
    `SELECT 1 FROM items WHERE company_id = $1 AND (brand_id = $2 OR (brand_id IS NULL AND brand = $3)) LIMIT 1`,
    [ctx.companyId, id, cur.name],
  );
  if (used.rows.length) throw new LedgerError("Brand is used by items", 400);
  await db.query(`DELETE FROM brands WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "brand", entityId: id, detail: { name: cur.name } });
  return { deleted: true, id };
}
