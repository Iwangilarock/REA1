import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { isValidDateStr } from "./terms.js";

const CATEGORY_KINDS = ["CUSTOMER", "SUPPLIER", "ITEM", "SALES"];
const CONTACT_TYPES = ["CUSTOMER", "SUPPLIER", "BOTH"];
const ACCRUAL_STATUSES = ["OPEN", "SETTLED", "VOID"];

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

// ------------------------------------------------------------ Categories

interface CategoryRow {
  id: string;
  company_id: string;
  kind: string;
  name: string;
  is_active: boolean;
  parent_id: string | null;
  parent_name: string | null;
  is_default: boolean;
  sales_account_id: string | null;
  sales_account_code: string | null;
  purchase_account_id: string | null;
  purchase_account_code: string | null;
  inventory_account_id: string | null;
  inventory_account_code: string | null;
  cogs_account_id: string | null;
  cogs_account_code: string | null;
  created_at: string | Date;
}

const CATEGORY_SELECT = `SELECT mc.id, mc.company_id, mc.kind, mc.name, mc.is_active,
            mc.parent_id, p.name AS parent_name, mc.is_default, mc.created_at,
            mc.sales_account_id, sa.code AS sales_account_code,
            mc.purchase_account_id, pa.code AS purchase_account_code,
            mc.inventory_account_id, ia.code AS inventory_account_code,
            mc.cogs_account_id, ca.code AS cogs_account_code
       FROM master_categories mc
       LEFT JOIN master_categories p ON p.id = mc.parent_id
       LEFT JOIN accounts sa ON sa.id = mc.sales_account_id
       LEFT JOIN accounts pa ON pa.id = mc.purchase_account_id
       LEFT JOIN accounts ia ON ia.id = mc.inventory_account_id
       LEFT JOIN accounts ca ON ca.id = mc.cogs_account_id`;

function categoryJson(r: CategoryRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    kind: r.kind,
    name: r.name,
    isActive: Boolean(r.is_active),
    parentId: r.parent_id ?? null,
    parentName: r.parent_name ?? null,
    isDefault: Boolean(r.is_default),
    isSubCategory: Boolean(r.parent_id),
    salesAccountId: r.sales_account_id ?? null,
    salesAccountCode: r.sales_account_code ?? null,
    purchaseAccountId: r.purchase_account_id ?? null,
    purchaseAccountCode: r.purchase_account_code ?? null,
    inventoryAccountId: r.inventory_account_id ?? null,
    inventoryAccountCode: r.inventory_account_code ?? null,
    cogsAccountId: r.cogs_account_id ?? null,
    cogsAccountCode: r.cogs_account_code ?? null,
    createdAt: r.created_at,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CategoryAccountInput {
  salesAccountId?: string | null;
  purchaseAccountId?: string | null;
  inventoryAccountId?: string | null;
  cogsAccountId?: string | null;
}

interface CategoryAccountIds {
  salesAccountId: string | null;
  purchaseAccountId: string | null;
  inventoryAccountId: string | null;
  cogsAccountId: string | null;
}

async function resolveCategoryAccountId(
  db: Queryable,
  companyId: string,
  value: unknown,
): Promise<string | null> {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new LedgerError("Invalid account", 400);
  }
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE id = $1 AND company_id = $2`,
    [value, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Account not found", 400);
  return value;
}

async function resolveCategoryAccounts(
  db: Queryable,
  companyId: string,
  body: CategoryAccountInput,
  cur?: CategoryAccountIds,
): Promise<CategoryAccountIds> {
  return {
    salesAccountId:
      body?.salesAccountId === undefined
        ? (cur?.salesAccountId ?? null)
        : await resolveCategoryAccountId(db, companyId, body.salesAccountId),
    purchaseAccountId:
      body?.purchaseAccountId === undefined
        ? (cur?.purchaseAccountId ?? null)
        : await resolveCategoryAccountId(db, companyId, body.purchaseAccountId),
    inventoryAccountId:
      body?.inventoryAccountId === undefined
        ? (cur?.inventoryAccountId ?? null)
        : await resolveCategoryAccountId(db, companyId, body.inventoryAccountId),
    cogsAccountId:
      body?.cogsAccountId === undefined
        ? (cur?.cogsAccountId ?? null)
        : await resolveCategoryAccountId(db, companyId, body.cogsAccountId),
  };
}

// F120: akun default per kategori barang untuk item-item yang memakai kategori tersebut.
export async function itemCategoryAccounts(
  db: Queryable,
  companyId: string,
  itemIds: (string | null | undefined)[],
): Promise<Map<string, CategoryAccountIds>> {
  const ids = [...new Set(itemIds.filter((x): x is string => typeof x === "string" && x !== ""))];
  const map = new Map<string, CategoryAccountIds>();
  if (!ids.length) return map;
  const r = await db.query<{
    item_id: string;
    sales_account_id: string | null;
    purchase_account_id: string | null;
    inventory_account_id: string | null;
    cogs_account_id: string | null;
  }>(
    `SELECT i.id AS item_id, mc.sales_account_id, mc.purchase_account_id,
            mc.inventory_account_id, mc.cogs_account_id
       FROM items i
       JOIN master_categories mc ON mc.id = i.category_id
      WHERE i.company_id = $1 AND i.id = ANY($2::uuid[])`,
    [companyId, ids],
  );
  for (const row of r.rows) {
    map.set(row.item_id, {
      salesAccountId: row.sales_account_id ?? null,
      purchaseAccountId: row.purchase_account_id ?? null,
      inventoryAccountId: row.inventory_account_id ?? null,
      cogsAccountId: row.cogs_account_id ?? null,
    });
  }
  return map;
}

async function getCategoryRow(db: Queryable, companyId: string, id: string): Promise<CategoryRow> {
  const r = await db.query<CategoryRow>(
    `${CATEGORY_SELECT} WHERE mc.id = $1 AND mc.company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Category not found", 404);
  return r.rows[0];
}

async function resolveCategoryParent(
  db: Queryable,
  companyId: string,
  kind: string,
  parentId: string | null | undefined,
  selfId?: string,
): Promise<string | null> {
  if (parentId === undefined || parentId === null || parentId === "") return null;
  if (typeof parentId !== "string" || (selfId && parentId === selfId)) {
    throw new LedgerError("Invalid parent category", 400);
  }
  const r = await db.query<{ kind: string; parent_id: string | null }>(
    `SELECT kind, parent_id FROM master_categories WHERE id = $1 AND company_id = $2`,
    [parentId, companyId],
  );
  const p = r.rows[0];
  if (!p || p.kind !== kind) throw new LedgerError("Invalid parent category", 400);
  if (p.parent_id) throw new LedgerError("Sub category cannot have sub category", 400);
  return parentId;
}

export async function defaultCategoryId(db: Queryable, companyId: string, kind: string): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM master_categories
      WHERE company_id = $1 AND kind = $2 AND is_default = true AND is_active = true
      LIMIT 1`,
    [companyId, kind],
  );
  return r.rows[0]?.id ?? null;
}

export async function listCategories(db: Queryable, companyId: string, kind?: string) {
  const params: unknown[] = [companyId];
  const where = ["mc.company_id = $1"];
  if (kind !== undefined && kind !== "") {
    if (!CATEGORY_KINDS.includes(kind)) throw new LedgerError("Invalid category kind", 400);
    params.push(kind);
    where.push(`mc.kind = $${params.length}`);
  }
  const r = await db.query<CategoryRow>(
    `${CATEGORY_SELECT}
      WHERE ${where.join(" AND ")}
      ORDER BY mc.kind, mc.name`,
    params,
  );
  return { data: r.rows.map(categoryJson) };
}

export async function createCategory(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { kind?: string; name?: string; parentId?: string | null; isDefault?: boolean } & CategoryAccountInput,
) {
  const kind = body?.kind;
  if (typeof kind !== "string" || !CATEGORY_KINDS.includes(kind)) {
    throw new LedgerError("Invalid category kind", 400);
  }
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  const parentId = await resolveCategoryParent(db, ctx.companyId, kind, body?.parentId);
  const isDefault = body?.isDefault === true;
  if (isDefault && parentId) throw new LedgerError("Sub category cannot be default", 400);
  const accounts = await resolveCategoryAccounts(db, ctx.companyId, body ?? {});
  const dup = await db.query(
    `SELECT 1 FROM master_categories WHERE company_id = $1 AND kind = $2 AND name = $3`,
    [ctx.companyId, kind, name],
  );
  if (dup.rows.length) throw new LedgerError("Category already exists", 409);
  if (isDefault) {
    await db.query(
      `UPDATE master_categories SET is_default = false
        WHERE company_id = $1 AND kind = $2 AND is_default = true`,
      [ctx.companyId, kind],
    );
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO master_categories
       (id, company_id, kind, name, is_active, parent_id, is_default,
        sales_account_id, purchase_account_id, inventory_account_id, cogs_account_id)
     VALUES ($1,$2,$3,$4,true,$5,$6,$7,$8,$9,$10)`,
    [
      id, ctx.companyId, kind, name, parentId, isDefault,
      accounts.salesAccountId, accounts.purchaseAccountId,
      accounts.inventoryAccountId, accounts.cogsAccountId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "master_category",
    entityId: id,
    detail: { kind, name, parentId, isDefault, ...accounts },
  });
  return categoryJson(await getCategoryRow(db, ctx.companyId, id));
}

export async function updateCategory(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; isActive?: boolean; parentId?: string | null; isDefault?: boolean } & CategoryAccountInput,
) {
  const cur = await getCategoryRow(db, ctx.companyId, id);
  let name = cur.name;
  if (body?.name !== undefined) {
    name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new LedgerError("name required", 400);
    if (name !== cur.name) {
      const dup = await db.query(
        `SELECT 1 FROM master_categories WHERE company_id = $1 AND kind = $2 AND name = $3 AND id <> $4`,
        [ctx.companyId, cur.kind, name, id],
      );
      if (dup.rows.length) throw new LedgerError("Category already exists", 409);
    }
  }
  const isActive = body?.isActive === undefined ? cur.is_active : Boolean(body.isActive);
  let parentId = cur.parent_id ?? null;
  if (body?.parentId !== undefined) {
    parentId = await resolveCategoryParent(db, ctx.companyId, cur.kind, body.parentId, id);
    if (parentId !== null) {
      const children = await db.query(
        `SELECT 1 FROM master_categories WHERE company_id = $1 AND parent_id = $2 LIMIT 1`,
        [ctx.companyId, id],
      );
      if (children.rows.length) throw new LedgerError("Category has sub categories", 400);
    }
  }
  const isDefault = body?.isDefault === undefined ? Boolean(cur.is_default) : Boolean(body.isDefault);
  if (isDefault && parentId) throw new LedgerError("Sub category cannot be default", 400);
  if (isDefault && !cur.is_default) {
    await db.query(
      `UPDATE master_categories SET is_default = false
        WHERE company_id = $1 AND kind = $2 AND is_default = true AND id <> $3`,
      [ctx.companyId, cur.kind, id],
    );
  }
  const accounts = await resolveCategoryAccounts(db, ctx.companyId, body ?? {}, {
    salesAccountId: cur.sales_account_id ?? null,
    purchaseAccountId: cur.purchase_account_id ?? null,
    inventoryAccountId: cur.inventory_account_id ?? null,
    cogsAccountId: cur.cogs_account_id ?? null,
  });
  await db.query(
    `UPDATE master_categories
        SET name = $1, is_active = $2, parent_id = $3, is_default = $4,
            sales_account_id = $5, purchase_account_id = $6,
            inventory_account_id = $7, cogs_account_id = $8
      WHERE id = $9 AND company_id = $10`,
    [
      name, isActive, parentId, isDefault,
      accounts.salesAccountId, accounts.purchaseAccountId,
      accounts.inventoryAccountId, accounts.cogsAccountId,
      id, ctx.companyId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "master_category",
    entityId: id,
    detail: { name, isActive, parentId, isDefault, ...accounts },
  });
  return categoryJson(await getCategoryRow(db, ctx.companyId, id));
}

// ------------------------------------------------------------ Contacts

interface ContactRow {
  id: string;
  company_id: string;
  type: string;
  code: string;
  name: string;
  category_id: string | null;
  category_name: string | null;
  npwp: string;
  email: string;
  phone: string;
  address: string;
  credit_limit: string;
  default_tax_id: string | null;
  default_tax_name: string | null;
  is_active: boolean;
  created_at: string | Date;
}

function parseCreditLimit(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError("creditLimit cannot be negative", 400);
  return fmt(n);
}

function contactJson(r: ContactRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    type: r.type,
    code: r.code,
    name: r.name,
    categoryId: r.category_id,
    categoryName: r.category_name ?? null,
    npwp: r.npwp,
    email: r.email,
    phone: r.phone,
    address: r.address,
    creditLimit: fmt(dec(r.credit_limit ?? "0")),
    defaultTaxId: r.default_tax_id ?? null,
    defaultTaxName: r.default_tax_name ?? null,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

async function getContactRow(db: Queryable, companyId: string, id: string): Promise<ContactRow> {
  const r = await db.query<ContactRow>(
    `SELECT c.id, c.company_id, c.type, c.code, c.name, c.category_id, mc.name AS category_name,
            c.npwp, c.email, c.phone, c.address, c.credit_limit, c.is_active, c.created_at,
            c.default_tax_id, tx.name AS default_tax_name
       FROM contacts c
       LEFT JOIN master_categories mc ON mc.id = c.category_id
       LEFT JOIN taxes tx ON tx.id = c.default_tax_id
      WHERE c.id = $1 AND c.company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Contact not found", 404);
  return r.rows[0];
}

async function resolveContactCategory(
  db: Queryable,
  companyId: string,
  categoryId: string | null | undefined,
): Promise<string | null> {
  if (categoryId === undefined || categoryId === null || categoryId === "") return null;
  const r = await db.query<{ kind: string }>(
    `SELECT kind FROM master_categories WHERE id = $1 AND company_id = $2`,
    [categoryId, companyId],
  );
  const cat = r.rows[0];
  if (!cat || (cat.kind !== "CUSTOMER" && cat.kind !== "SUPPLIER")) {
    throw new LedgerError("Invalid category", 400);
  }
  return categoryId;
}

export async function resolveContact(
  db: Queryable,
  companyId: string,
  contactId: string,
  kind: "CUSTOMER" | "SUPPLIER",
): Promise<{ id: string; name: string; defaultTaxId: string | null }> {
  const r = await db.query<{ id: string; name: string; type: string; default_tax_id: string | null }>(
    `SELECT id, name, type, default_tax_id FROM contacts WHERE id = $1 AND company_id = $2`,
    [contactId, companyId],
  );
  const c = r.rows[0];
  if (!c) throw new LedgerError("Contact not found", 404);
  if (c.type !== kind && c.type !== "BOTH") throw new LedgerError(`Contact must be ${kind}`, 400);
  return { id: c.id, name: c.name, defaultTaxId: c.default_tax_id ?? null };
}

// F238: pajak default kontak — divalidasi milik perusahaan yang sama.
async function resolveDefaultTax(db: Queryable, companyId: string, taxId: string | null | undefined): Promise<string | null> {
  if (taxId === undefined || taxId === null || taxId === "") return null;
  if (typeof taxId !== "string" || !UUID_RE.test(taxId)) throw new LedgerError("Invalid defaultTaxId", 400);
  const r = await db.query(`SELECT 1 FROM taxes WHERE id = $1 AND company_id = $2`, [taxId, companyId]);
  if (!r.rows.length) throw new LedgerError("Tax not found", 404);
  return taxId;
}

export async function listContacts(db: Queryable, companyId: string, type?: string, q?: string) {
  const params: unknown[] = [companyId];
  const where = ["c.company_id = $1"];
  if (type !== undefined && type !== "") {
    if (type !== "CUSTOMER" && type !== "SUPPLIER") throw new LedgerError("Invalid contact type", 400);
    params.push(type);
    where.push(`c.type IN ($${params.length}, 'BOTH')`);
  }
  if (q !== undefined && q !== "") {
    params.push(`%${q}%`);
    where.push(`(c.name ILIKE $${params.length} OR c.code ILIKE $${params.length} OR c.email ILIKE $${params.length})`);
  }
  const r = await db.query<ContactRow>(
    `SELECT c.id, c.company_id, c.type, c.code, c.name, c.category_id, mc.name AS category_name,
            c.npwp, c.email, c.phone, c.address, c.credit_limit, c.is_active, c.created_at,
            c.default_tax_id, tx.name AS default_tax_name
       FROM contacts c
       LEFT JOIN master_categories mc ON mc.id = c.category_id
       LEFT JOIN taxes tx ON tx.id = c.default_tax_id
      WHERE ${where.join(" AND ")}
      ORDER BY c.code`,
    params,
  );
  return { data: r.rows.map(contactJson) };
}

export async function createContact(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    type?: string;
    code?: string;
    name?: string;
    categoryId?: string | null;
    npwp?: string;
    email?: string;
    phone?: string;
    address?: string;
    creditLimit?: string | number;
    defaultTaxId?: string | null;
  },
) {
  const type = body?.type;
  if (typeof type !== "string" || !CONTACT_TYPES.includes(type)) {
    throw new LedgerError("Invalid contact type", 400);
  }
  const code = typeof body?.code === "string" ? body.code.trim() : "";
  if (!code) throw new LedgerError("code required", 400);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  const contactKind = type === "SUPPLIER" ? "SUPPLIER" : "CUSTOMER";
  const categoryId =
    body?.categoryId === undefined || body?.categoryId === null || body?.categoryId === ""
      ? await defaultCategoryId(db, ctx.companyId, contactKind)
      : await resolveContactCategory(db, ctx.companyId, body?.categoryId);
  const creditLimit = parseCreditLimit(body?.creditLimit) ?? "0.0000";
  const defaultTaxId = await resolveDefaultTax(db, ctx.companyId, body?.defaultTaxId);
  const dup = await db.query(`SELECT 1 FROM contacts WHERE company_id = $1 AND code = $2`, [
    ctx.companyId,
    code,
  ]);
  if (dup.rows.length) throw new LedgerError("Contact code already exists", 409);
  const id = randomUUID();
  await db.query(
    `INSERT INTO contacts (id, company_id, type, code, name, category_id, npwp, email, phone, address, credit_limit, default_tax_id, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)`,
    [
      id,
      ctx.companyId,
      type,
      code,
      name,
      categoryId,
      body.npwp ?? "",
      body.email ?? "",
      body.phone ?? "",
      body.address ?? "",
      creditLimit,
      defaultTaxId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "contact",
    entityId: id,
    detail: { type, code, name },
  });
  return contactJson(await getContactRow(db, ctx.companyId, id));
}

export async function updateContact(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    type?: string;
    code?: string;
    name?: string;
    categoryId?: string | null;
    npwp?: string;
    email?: string;
    phone?: string;
    address?: string;
    creditLimit?: string | number;
    defaultTaxId?: string | null;
    isActive?: boolean;
  },
) {
  const cur = await getContactRow(db, ctx.companyId, id);
  let type = cur.type;
  if (body?.type !== undefined) {
    if (typeof body.type !== "string" || !CONTACT_TYPES.includes(body.type)) {
      throw new LedgerError("Invalid contact type", 400);
    }
    type = body.type;
  }
  let code = cur.code;
  if (body?.code !== undefined) {
    code = typeof body.code === "string" ? body.code.trim() : "";
    if (!code) throw new LedgerError("code required", 400);
    if (code !== cur.code) {
      const dup = await db.query(
        `SELECT 1 FROM contacts WHERE company_id = $1 AND code = $2 AND id <> $3`,
        [ctx.companyId, code, id],
      );
      if (dup.rows.length) throw new LedgerError("Contact code already exists", 409);
    }
  }
  let name = cur.name;
  if (body?.name !== undefined) {
    name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new LedgerError("name required", 400);
  }
  const categoryId =
    body?.categoryId === undefined
      ? cur.category_id
      : await resolveContactCategory(db, ctx.companyId, body.categoryId);
  const npwp = body?.npwp ?? cur.npwp;
  const email = body?.email ?? cur.email;
  const phone = body?.phone ?? cur.phone;
  const address = body?.address ?? cur.address;
  const parsedLimit = parseCreditLimit(body?.creditLimit);
  const creditLimit = parsedLimit ?? cur.credit_limit;
  const defaultTaxId =
    body?.defaultTaxId === undefined ? cur.default_tax_id : await resolveDefaultTax(db, ctx.companyId, body.defaultTaxId);
  const isActive = body?.isActive === undefined ? cur.is_active : Boolean(body.isActive);
  await db.query(
    `UPDATE contacts
        SET type = $1, code = $2, name = $3, category_id = $4, npwp = $5,
            email = $6, phone = $7, address = $8, is_active = $9, credit_limit = $10, default_tax_id = $11
      WHERE id = $12 AND company_id = $13`,
    [type, code, name, categoryId, npwp, email, phone, address, isActive, creditLimit, defaultTaxId, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "contact",
    entityId: id,
    detail: { type, code, name },
  });
  return contactJson(await getContactRow(db, ctx.companyId, id));
}

// ------------------------------------------------------------ Expense accruals

interface AccrualRow {
  id: string;
  company_id: string;
  number: string;
  date: string | Date;
  due_date: string | Date | null;
  expense_account_id: string;
  expense_account_name: string | null;
  payable_account_id: string;
  payable_account_name: string | null;
  amount: string;
  memo: string;
  journal_id: string;
  journal_number: string | null;
  status: string;
  settle_date: string | Date | null;
  settle_journal_id: string | null;
  settle_bank_account_id: string | null;
  settle_bank_account_name: string | null;
  created_at: string | Date;
}

const ACCRUAL_SELECT = `SELECT a.id, a.company_id, a.number, a.date, a.due_date,
       a.expense_account_id, ea.name AS expense_account_name,
       a.payable_account_id, pa.name AS payable_account_name,
       a.amount, a.memo, a.journal_id, j.number AS journal_number, a.status,
       a.settle_date, a.settle_journal_id, a.settle_bank_account_id,
       sb.name AS settle_bank_account_name, a.created_at
  FROM expense_accruals a
  LEFT JOIN accounts ea ON ea.id = a.expense_account_id
  LEFT JOIN accounts pa ON pa.id = a.payable_account_id
  LEFT JOIN journals j ON j.id = a.journal_id
  LEFT JOIN bank_accounts sb ON sb.id = a.settle_bank_account_id`;

function accrualJson(r: AccrualRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    number: r.number,
    date: dateOnly(r.date),
    dueDate: dateOnly(r.due_date),
    expenseAccountId: r.expense_account_id,
    expenseAccount: r.expense_account_name ?? null,
    payableAccountId: r.payable_account_id,
    payableAccount: r.payable_account_name ?? null,
    amount: fmt(dec(r.amount)),
    memo: r.memo,
    journalId: r.journal_id,
    journalNumber: r.journal_number ?? null,
    status: r.status,
    settleDate: dateOnly(r.settle_date),
    settleJournalId: r.settle_journal_id,
    settleBankAccountId: r.settle_bank_account_id,
    settleBankAccount: r.settle_bank_account_name ?? null,
    createdAt: r.created_at,
  };
}

async function getAccrualRow(db: Queryable, companyId: string, id: string): Promise<AccrualRow> {
  const r = await db.query<AccrualRow>(
    `${ACCRUAL_SELECT} WHERE a.id = $1 AND a.company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Accrual not found", 404);
  return r.rows[0];
}

export async function listAccruals(db: Queryable, companyId: string) {
  const r = await db.query<AccrualRow>(
    `${ACCRUAL_SELECT} WHERE a.company_id = $1 ORDER BY a.date DESC, a.number DESC`,
    [companyId],
  );
  return { data: r.rows.map(accrualJson) };
}

export async function createAccrual(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    expenseAccountId?: string;
    payableAccountId?: string;
    amount?: string | number;
    dueDate?: string;
    memo?: string;
  },
) {
  const date = body?.date;
  if (!isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  const dueDateRaw = body?.dueDate;
  let dueDate: string | null = null;
  if (dueDateRaw !== undefined && dueDateRaw !== null && dueDateRaw !== "") {
    if (!isValidDateStr(dueDateRaw)) throw new LedgerError("Invalid dueDate", 400);
    dueDate = dueDateRaw;
  }
  if (body?.amount === undefined || body?.amount === null || body?.amount === "") {
    throw new LedgerError("amount required", 400);
  }
  const amount = dec(body.amount);
  if (amount <= 0n) throw new LedgerError("amount must be greater than 0", 400);

  if (!body?.expenseAccountId) throw new LedgerError("expenseAccountId required", 400);
  const exp = await db.query<{ id: string; type: string }>(
    `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
    [body.expenseAccountId, ctx.companyId],
  );
  if (!exp.rows.length || exp.rows[0].type !== "EXPENSE") {
    throw new LedgerError("Expense account must be an EXPENSE account", 400);
  }
  const expenseAccountId = exp.rows[0].id;

  let payableAccountId: string;
  if (body?.payableAccountId === undefined || body?.payableAccountId === null || body?.payableAccountId === "") {
    const def = await db.query<{ id: string; type: string }>(
      `SELECT id, type FROM accounts WHERE company_id = $1 AND code = '2160'`,
      [ctx.companyId],
    );
    if (!def.rows.length) throw new LedgerError("Payable account not found", 400);
    if (def.rows[0].type !== "LIABILITY") {
      throw new LedgerError("Payable account must be a LIABILITY account", 400);
    }
    payableAccountId = def.rows[0].id;
  } else {
    const pay = await db.query<{ id: string; type: string }>(
      `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
      [body.payableAccountId, ctx.companyId],
    );
    if (!pay.rows.length) throw new LedgerError("Payable account not found", 400);
    if (pay.rows[0].type !== "LIABILITY") {
      throw new LedgerError("Payable account must be a LIABILITY account", 400);
    }
    payableAccountId = pay.rows[0].id;
  }

  const number = await nextNumber(db, ctx.companyId, "ACC", "expense_accruals", undefined, ctx.userId);
  const memo = typeof body?.memo === "string" ? body.memo : "";
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: memo || `Beban akrual ${number}`,
    source: "ACCR",
    userId: ctx.userId,
    lines: [
      { accountId: expenseAccountId, debit: fmt(amount) },
      { accountId: payableAccountId, credit: fmt(amount) },
    ],
  });
  const id = randomUUID();
  await db.query(
    `INSERT INTO expense_accruals
       (id, company_id, number, date, due_date, expense_account_id, payable_account_id,
        amount, memo, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'OPEN')`,
    [
      id, ctx.companyId, number, date, dueDate, expenseAccountId,
      payableAccountId, fmt(amount), memo, journal.id,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "expense_accrual",
    entityId: id,
    detail: { number, journal: journal.number, amount: fmt(amount) },
  });
  return accrualJson(await getAccrualRow(db, ctx.companyId, id));
}

export async function settleAccrual(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string; bankAccountId?: string },
) {
  const cur = await getAccrualRow(db, ctx.companyId, id);
  if (cur.status !== "OPEN") throw new LedgerError("Accrual is not open", 409);
  const date = body?.date;
  if (!isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  if (!body?.bankAccountId) throw new LedgerError("bankAccountId required", 400);
  const bank = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  if (!bank.rows.length) throw new LedgerError("Bank account not found", 400);
  const amount = dec(cur.amount);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: `Pelunasan beban akrual ${cur.number}`,
    source: "ACCR",
    userId: ctx.userId,
    lines: [
      { accountId: cur.payable_account_id, debit: fmt(amount) },
      { accountId: bank.rows[0].account_id, credit: fmt(amount) },
    ],
  });
  await db.query(
    `UPDATE expense_accruals
        SET status = 'SETTLED', settle_date = $1, settle_journal_id = $2, settle_bank_account_id = $3
      WHERE id = $4 AND company_id = $5`,
    [date, journal.id, bank.rows[0].id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "SETTLE",
    entity: "expense_accrual",
    entityId: id,
    detail: { number: cur.number, journal: journal.number, bankAccountId: bank.rows[0].id },
  });
  return accrualJson(await getAccrualRow(db, ctx.companyId, id));
}

export async function voidAccrual(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getAccrualRow(db, ctx.companyId, id);
  if (cur.status === "SETTLED") throw new LedgerError("Settled accrual cannot be voided", 409);
  if (cur.status === "VOID") throw new LedgerError("Already voided", 409);
  const rev = await reverseJournal(db, ctx.companyId, cur.journal_id, {
    userId: ctx.userId,
    memo: `Reversal of expense accrual ${cur.number}`,
  });
  await db.query(
    `UPDATE expense_accruals SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "expense_accrual",
    entityId: id,
    detail: { number: cur.number, reversal: rev.number },
  });
  return accrualJson(await getAccrualRow(db, ctx.companyId, id));
}

export async function expenseAccrualReport(
  db: Queryable,
  companyId: string,
  q: { status?: string; asOf?: string },
) {
  const status = q.status;
  if (status !== undefined && status !== "") {
    if (!ACCRUAL_STATUSES.includes(status)) throw new LedgerError("Invalid status", 400);
  }
  const asOf = q.asOf && q.asOf !== "" ? q.asOf : today();
  if (!isValidDateStr(asOf)) throw new LedgerError("Invalid date", 400);
  const params: unknown[] = [companyId];
  const where = ["a.company_id = $1"];
  if (status) {
    params.push(status);
    where.push(`a.status = $${params.length}`);
  }
  const r = await db.query<AccrualRow>(
    `${ACCRUAL_SELECT} WHERE ${where.join(" AND ")} ORDER BY a.date, a.number`,
    params,
  );
  let total = 0n;
  const rows = r.rows.map((row) => {
    const amt = dec(row.amount);
    total += amt;
    const date = dateOnly(row.date) as string;
    const ageDays = row.status === "OPEN" ? daysBetween(date, asOf) : null;
    return {
      id: row.id,
      number: row.number,
      date,
      dueDate: dateOnly(row.due_date),
      memo: row.memo,
      expenseAccount: row.expense_account_name ?? null,
      payableAccount: row.payable_account_name ?? null,
      amount: fmt(amt),
      status: row.status,
      settleDate: dateOnly(row.settle_date),
      ageDays,
      days: ageDays,
    };
  });
  return { asOf, status: status || null, total: fmt(total), rows };
}
