import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";

export const CUSTOM_ATTRIBUTE_DOC_TYPES = ["SALES_INVOICE", "PURCHASE_INVOICE"] as const;
export const CUSTOM_ATTRIBUTE_FIELD_TYPES = ["TEXT", "NUMBER", "DATE"] as const;
export const CUSTOM_ATTRIBUTE_LIMITS: Record<string, number> = { TEXT: 15, NUMBER: 10, DATE: 2 };
const INPUT_TYPES = ["TEXT", "DROPDOWN"];
const MAX_NAME_LENGTH = 100;
const MAX_TEXT_LENGTH = 255;
const MAX_NUMBER_LENGTH = 30;

export interface CustomAttributeRow {
  id: string;
  company_id: string;
  name: string;
  field_type: string;
  input_type: string;
  options: unknown;
  is_active: boolean;
  sort_order: number;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface CustomAttributeJson {
  id: string;
  name: string;
  fieldType: string;
  inputType: string;
  options: string[];
  isActive: boolean;
  sortOrder: number;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface CustomAttributeInput {
  name?: string;
  fieldType?: string;
  inputType?: string;
  options?: unknown;
  isActive?: boolean;
  sortOrder?: number | string;
}

function parseOptions(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function attributeJson(r: CustomAttributeRow): CustomAttributeJson {
  return {
    id: r.id,
    name: r.name,
    fieldType: r.field_type,
    inputType: r.input_type,
    options: parseOptions(r.options),
    isActive: Boolean(r.is_active),
    sortOrder: r.sort_order,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function checkAttributeDocType(value: unknown): string {
  const t = String(value ?? "").trim().toUpperCase();
  if (!(CUSTOM_ATTRIBUTE_DOC_TYPES as readonly string[]).includes(t)) {
    throw new LedgerError("Invalid doc type", 400);
  }
  return t;
}

function checkName(value: unknown): string {
  const name = String(value ?? "").trim();
  if (!name) throw new LedgerError("Attribute name required", 400);
  if (name.length > MAX_NAME_LENGTH) throw new LedgerError("Attribute name too long", 400);
  return name;
}

function checkFieldType(value: unknown): string {
  const t = String(value ?? "TEXT").trim().toUpperCase();
  if (!(CUSTOM_ATTRIBUTE_FIELD_TYPES as readonly string[]).includes(t)) {
    throw new LedgerError("Invalid field type", 400);
  }
  return t;
}

function checkInputType(value: unknown, fieldType: string): string {
  const t = String(value ?? "TEXT").trim().toUpperCase();
  if (!INPUT_TYPES.includes(t)) throw new LedgerError("Invalid input type", 400);
  if (t === "DROPDOWN" && fieldType !== "TEXT") {
    throw new LedgerError("Dropdown input only allowed for TEXT field type", 400);
  }
  return t;
}

function checkOptions(value: unknown, fieldType: string, inputType: string): string[] {
  if (inputType !== "DROPDOWN") return [];
  if (!Array.isArray(value)) throw new LedgerError("Dropdown options required", 400);
  const out: string[] = [];
  for (const raw of value) {
    const opt = String(raw ?? "").trim();
    if (!opt) continue;
    if (opt.length > MAX_TEXT_LENGTH) throw new LedgerError("Option too long", 400);
    if (!out.includes(opt)) out.push(opt);
  }
  if (!out.length) throw new LedgerError("Dropdown options required", 400);
  return out;
}

function checkSortOrder(value: unknown, fallback = 0): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 9999) throw new LedgerError("Invalid sort order", 400);
  return n;
}

async function assertTypeLimit(
  db: Queryable,
  companyId: string,
  fieldType: string,
  excludeId?: string,
): Promise<void> {
  const r = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM custom_attributes
      WHERE company_id = $1 AND field_type = $2 AND ($3::uuid IS NULL OR id <> $3)`,
    [companyId, fieldType, excludeId ?? null],
  );
  const limit = CUSTOM_ATTRIBUTE_LIMITS[fieldType];
  if (Number(r.rows[0]?.count ?? 0) >= limit) {
    throw new LedgerError(`Maximum ${limit} ${fieldType} custom attributes reached`, 400);
  }
}

async function attributeRow(db: Queryable, companyId: string, id: string): Promise<CustomAttributeRow> {
  const r = await db.query<CustomAttributeRow>(
    `SELECT id, company_id, name, field_type, input_type, options, is_active, sort_order, created_at, updated_at
       FROM custom_attributes WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Attribute not found", 404);
  return row;
}

export async function listCustomAttributes(db: Queryable, companyId: string) {
  const r = await db.query<CustomAttributeRow>(
    `SELECT id, company_id, name, field_type, input_type, options, is_active, sort_order, created_at, updated_at
       FROM custom_attributes WHERE company_id = $1
      ORDER BY sort_order ASC, created_at ASC, name ASC`,
    [companyId],
  );
  return {
    data: r.rows.map(attributeJson),
    limits: CUSTOM_ATTRIBUTE_LIMITS,
  };
}

export async function createCustomAttribute(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: CustomAttributeInput,
) {
  const name = checkName(body?.name);
  const fieldType = checkFieldType(body?.fieldType);
  const inputType = checkInputType(body?.inputType, fieldType);
  const options = checkOptions(body?.options, fieldType, inputType);
  const isActive = body?.isActive === undefined ? true : Boolean(body.isActive);

  const dup = await db.query(
    `SELECT 1 FROM custom_attributes WHERE company_id = $1 AND name = $2`,
    [ctx.companyId, name],
  );
  if (dup.rows.length) throw new LedgerError("Attribute name already exists", 400);
  await assertTypeLimit(db, ctx.companyId, fieldType);

  let sortOrder = checkSortOrder(body?.sortOrder);
  if (body?.sortOrder === undefined || body?.sortOrder === null || body?.sortOrder === "") {
    const max = await db.query<{ max: string | null }>(
      `SELECT MAX(sort_order)::text AS max FROM custom_attributes WHERE company_id = $1`,
      [ctx.companyId],
    );
    sortOrder = Number(max.rows[0]?.max ?? 0) + 1;
  }

  const id = randomUUID();
  await db.query(
    `INSERT INTO custom_attributes
       (id, company_id, name, field_type, input_type, options, is_active, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, ctx.companyId, name, fieldType, inputType, JSON.stringify(options), isActive, sortOrder],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "CREATE",
    entity: "custom_attribute", entityId: id,
    detail: { name, fieldType, inputType, options, isActive, sortOrder },
  });
  return attributeJson(await attributeRow(db, ctx.companyId, id));
}

export async function updateCustomAttribute(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: CustomAttributeInput,
) {
  const cur = await attributeRow(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : checkName(body.name);
  const fieldType = body?.fieldType === undefined ? cur.field_type : checkFieldType(body.fieldType);
  const inputType = body?.inputType === undefined
    ? cur.input_type
    : checkInputType(body.inputType, fieldType);
  const options = body?.inputType === undefined && body?.fieldType === undefined && body?.options === undefined
    ? parseOptions(cur.options)
    : checkOptions(body?.options ?? parseOptions(cur.options), fieldType, inputType);
  if (inputType === "DROPDOWN" && !options.length) throw new LedgerError("Dropdown options required", 400);
  const isActive = body?.isActive === undefined ? Boolean(cur.is_active) : Boolean(body.isActive);
  const sortOrder = body?.sortOrder === undefined ? cur.sort_order : checkSortOrder(body.sortOrder);

  if (name !== cur.name) {
    const dup = await db.query(
      `SELECT 1 FROM custom_attributes WHERE company_id = $1 AND name = $2 AND id <> $3`,
      [ctx.companyId, name, id],
    );
    if (dup.rows.length) throw new LedgerError("Attribute name already exists", 400);
  }
  if (fieldType !== cur.field_type) await assertTypeLimit(db, ctx.companyId, fieldType, id);

  await db.query(
    `UPDATE custom_attributes
        SET name = $1, field_type = $2, input_type = $3, options = $4,
            is_active = $5, sort_order = $6, updated_at = now()
      WHERE id = $7 AND company_id = $8`,
    [name, fieldType, inputType, JSON.stringify(options), isActive, sortOrder, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE",
    entity: "custom_attribute", entityId: id,
    detail: { name, fieldType, inputType, options, isActive, sortOrder },
  });
  return attributeJson(await attributeRow(db, ctx.companyId, id));
}

export async function deleteCustomAttribute(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await attributeRow(db, ctx.companyId, id);
  await db.query(`DELETE FROM custom_attributes WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "DELETE",
    entity: "custom_attribute", entityId: id,
    detail: { name: cur.name },
  });
  return { id, deleted: true };
}

export interface FormLayoutAttribute {
  id: string;
  name: string;
  fieldType: string;
  inputType: string;
  options: string[];
  isActive: boolean;
  visible: boolean;
  sortOrder: number;
}

export async function getFormLayout(db: Queryable, companyId: string, docTypeRaw: string) {
  const docType = checkAttributeDocType(docTypeRaw);
  const r = await db.query<CustomAttributeRow & { layout_id: string | null; layout_sort: number | null }>(
    `SELECT a.id, a.company_id, a.name, a.field_type, a.input_type, a.options, a.is_active,
            a.sort_order, a.created_at, a.updated_at,
            fl.id AS layout_id, fl.sort_order AS layout_sort
       FROM custom_attributes a
       LEFT JOIN form_layouts fl
         ON fl.attribute_id = a.id AND fl.company_id = a.company_id AND fl.doc_type = $2
      WHERE a.company_id = $1
      ORDER BY COALESCE(fl.sort_order, a.sort_order) ASC, a.created_at ASC, a.name ASC`,
    [companyId, docType],
  );
  const attributes: FormLayoutAttribute[] = r.rows.map((row) => ({
    id: row.id,
    name: row.name,
    fieldType: row.field_type,
    inputType: row.input_type,
    options: parseOptions(row.options),
    isActive: Boolean(row.is_active),
    visible: row.layout_id !== null,
    sortOrder: row.layout_sort ?? row.sort_order,
  }));
  return { docType, attributes };
}

export async function updateFormLayout(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  docTypeRaw: string,
  body: { attributeIds?: unknown },
) {
  const docType = checkAttributeDocType(docTypeRaw);
  if (!Array.isArray(body?.attributeIds)) throw new LedgerError("attributeIds required", 400);
  const ids: string[] = [];
  for (const raw of body.attributeIds) {
    const id = String(raw ?? "").trim();
    if (!id) continue;
    if (!ids.includes(id)) ids.push(id);
  }
  for (const id of ids) await attributeRow(db, ctx.companyId, id);

  await db.query(
    `DELETE FROM form_layouts WHERE company_id = $1 AND doc_type = $2`,
    [ctx.companyId, docType],
  );
  for (let i = 0; i < ids.length; i++) {
    await db.query(
      `INSERT INTO form_layouts (id, company_id, doc_type, attribute_id, sort_order)
       VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), ctx.companyId, docType, ids[i], i + 1],
    );
  }
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE",
    entity: "form_layout", entityId: null,
    detail: { docType, attributeIds: ids },
  });
  return getFormLayout(db, ctx.companyId, docType);
}

function validateValue(attr: CustomAttributeRow, raw: unknown): string {
  const value = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!value) return "";
  if (attr.field_type === "TEXT") {
    if (value.length > MAX_TEXT_LENGTH) {
      throw new LedgerError(`Invalid value for attribute ${attr.name}`, 400);
    }
    if (attr.input_type === "DROPDOWN") {
      const options = parseOptions(attr.options);
      if (!options.includes(value)) {
        throw new LedgerError(`Invalid value for attribute ${attr.name}`, 400);
      }
    }
    return value;
  }
  if (attr.field_type === "NUMBER") {
    if (value.length > MAX_NUMBER_LENGTH || !/^-?\d+(\.\d+)?$/.test(value)) {
      throw new LedgerError(`Invalid value for attribute ${attr.name}`, 400);
    }
    return value;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new LedgerError(`Invalid value for attribute ${attr.name}`, 400);
  }
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new LedgerError(`Invalid value for attribute ${attr.name}`, 400);
  }
  return value;
}

export async function saveLineAttributes(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  docTypeRaw: string,
  docId: string,
  lineId: string,
  values: unknown,
): Promise<void> {
  if (values === undefined || values === null) return;
  if (typeof values !== "object" || Array.isArray(values)) {
    throw new LedgerError("Attribute values must be an object", 400);
  }
  const docType = checkAttributeDocType(docTypeRaw);
  for (const [attributeId, raw] of Object.entries(values as Record<string, unknown>)) {
    const attr = await attributeRow(db, ctx.companyId, attributeId);
    if (!attr.is_active) throw new LedgerError(`Attribute ${attr.name} is inactive`, 400);
    const value = validateValue(attr, raw);
    if (!value) continue;
    await db.query(
      `INSERT INTO custom_attribute_values
         (id, company_id, attribute_id, doc_type, doc_id, line_id, value)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (line_id, attribute_id)
       DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [randomUUID(), ctx.companyId, attributeId, docType, docId, lineId, value],
    );
  }
}

export interface LineAttributeValue {
  id: string;
  name: string;
  fieldType: string;
  inputType: string;
  value: string;
}

export async function loadLineAttributes(
  db: Queryable,
  companyId: string,
  docTypeRaw: string,
  lineIds: string[],
): Promise<Map<string, LineAttributeValue[]>> {
  const map = new Map<string, LineAttributeValue[]>();
  if (!lineIds.length) return map;
  const docType = checkAttributeDocType(docTypeRaw);
  const r = await db.query<{
    line_id: string; attribute_id: string; name: string; field_type: string; input_type: string; value: string;
  }>(
    `SELECT v.line_id, a.id AS attribute_id, a.name, a.field_type, a.input_type, v.value
       FROM custom_attribute_values v
       JOIN custom_attributes a ON a.id = v.attribute_id AND a.company_id = v.company_id
      WHERE v.company_id = $1 AND v.doc_type = $2 AND v.line_id = ANY($3::uuid[])
      ORDER BY a.sort_order ASC, a.created_at ASC, a.name ASC`,
    [companyId, docType, lineIds],
  );
  for (const row of r.rows) {
    const list = map.get(row.line_id) ?? [];
    list.push({
      id: row.attribute_id,
      name: row.name,
      fieldType: row.field_type,
      inputType: row.input_type,
      value: row.value,
    });
    map.set(row.line_id, list);
  }
  return map;
}

export async function saveItemAttributes(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  itemId: string,
  values: unknown,
): Promise<void> {
  if (values === undefined || values === null) return;
  if (typeof values !== "object" || Array.isArray(values)) {
    throw new LedgerError("Attribute values must be an object", 400);
  }
  for (const [attributeId, raw] of Object.entries(values as Record<string, unknown>)) {
    const attr = await attributeRow(db, ctx.companyId, attributeId);
    if (!attr.is_active) throw new LedgerError(`Attribute ${attr.name} is inactive`, 400);
    const value = validateValue(attr, raw);
    if (!value) {
      await db.query(
        `DELETE FROM item_attribute_values
          WHERE company_id = $1 AND item_id = $2 AND attribute_id = $3`,
        [ctx.companyId, itemId, attributeId],
      );
      continue;
    }
    await db.query(
      `INSERT INTO item_attribute_values (id, company_id, item_id, attribute_id, value)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (item_id, attribute_id)
       DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [randomUUID(), ctx.companyId, itemId, attributeId, value],
    );
  }
}

export async function loadItemAttributes(
  db: Queryable,
  companyId: string,
  itemIds: string[],
): Promise<Map<string, LineAttributeValue[]>> {
  const map = new Map<string, LineAttributeValue[]>();
  if (!itemIds.length) return map;
  const r = await db.query<{
    item_id: string; attribute_id: string; name: string; field_type: string; input_type: string; value: string;
  }>(
    `SELECT v.item_id, a.id AS attribute_id, a.name, a.field_type, a.input_type, v.value
       FROM item_attribute_values v
       JOIN custom_attributes a ON a.id = v.attribute_id AND a.company_id = v.company_id
      WHERE v.company_id = $1 AND v.item_id = ANY($2::uuid[])
      ORDER BY a.sort_order ASC, a.created_at ASC, a.name ASC`,
    [companyId, itemIds],
  );
  for (const row of r.rows) {
    const list = map.get(row.item_id) ?? [];
    list.push({
      id: row.attribute_id,
      name: row.name,
      fieldType: row.field_type,
      inputType: row.input_type,
      value: row.value,
    });
    map.set(row.item_id, list);
  }
  return map;
}

export async function attachItemAttributes<T extends Record<string, unknown>>(
  db: Queryable,
  companyId: string,
  items: T[],
): Promise<Array<T & { attributes: LineAttributeValue[] }>> {
  const ids = items
    .map((i) => (typeof i.id === "string" ? i.id : ""))
    .filter(Boolean);
  if (!ids.length) return items.map((i) => ({ ...i, attributes: [] }));
  const map = await loadItemAttributes(db, companyId, ids);
  return items.map((i) => ({
    ...i,
    attributes: map.get(String(i.id)) ?? [],
  }));
}

// Menyelipkan atribut barang ke baris dokumen; atribut baris dengan nama sama tetap menang.
export async function mergeItemAttributes<T extends Record<string, unknown>>(
  db: Queryable,
  companyId: string,
  lines: T[],
): Promise<T[]> {
  const itemIds = [
    ...new Set(lines.map((l) => (typeof l.item_id === "string" ? l.item_id : "")).filter(Boolean)),
  ];
  if (!itemIds.length) return lines;
  const map = await loadItemAttributes(db, companyId, itemIds);
  return lines.map((l) => {
    const extra = map.get(String(l.item_id ?? "")) ?? [];
    if (!extra.length) return l;
    const own = Array.isArray(l.attributes) ? (l.attributes as LineAttributeValue[]) : [];
    const names = new Set(own.map((a) => a.name));
    return {
      ...l,
      attributes: [...own, ...extra.filter((a) => !names.has(a.name))],
    };
  });
}

export async function attachLineAttributes<T extends Record<string, unknown>>(
  db: Queryable,
  companyId: string,
  docType: string,
  lines: T[],
): Promise<T[]> {
  const ids = lines
    .map((l) => (typeof l.id === "string" ? l.id : ""))
    .filter(Boolean);
  if (!ids.length) return lines;
  const map = await loadLineAttributes(db, companyId, docType, ids);
  return lines.map((l) => ({
    ...l,
    attributes: map.get(String(l.id)) ?? [],
  }));
}
