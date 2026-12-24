import { randomBytes, randomInt, randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import { mulAmount } from "./inventory.service.js";
import { createSalesInvoice, createSalesOrder } from "./sales.service.js";
import { isValidDateStr } from "./terms.js";
import { hashToken } from "../auth/auth.service.js";

export interface Ctx {
  companyId: string;
  userId: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function dateOnly(v: string | Date | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function requireDate(v: unknown, label: string): string {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  if (typeof v !== "string" || !isValidDateStr(v)) throw new LedgerError("Invalid date", 400);
  return v;
}

function requireString(v: unknown, label: string): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw new LedgerError(`${label} required`, 400);
  return s;
}

function positive(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

function nonNegative(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError(`${label} cannot be negative`, 400);
  return n;
}

function optDateParam(v: string | undefined): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (!isValidDateStr(v)) throw new LedgerError("Invalid date", 400);
  return v;
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

async function firstBankAccount(db: Queryable, companyId: string) {
  const r = await db.query<{ id: string; account_id: string; name: string }>(
    `SELECT id, account_id, name FROM bank_accounts WHERE company_id = $1
      ORDER BY created_at, id LIMIT 1`,
    [companyId],
  );
  if (!r.rows.length) throw new LedgerError("No bank account configured", 409);
  return r.rows[0];
}

// ------------------------------------------------------------ C1 Contacts

export async function getContactDetail(db: Queryable, companyId: string, id: string) {
  if (!isUuid(id)) throw new LedgerError("Contact not found", 404);
  const r = await db.query<{
    id: string; company_id: string; type: string; code: string; name: string;
    category_id: string | null; category_name: string | null; npwp: string; email: string;
    phone: string; address: string; is_active: boolean; created_at: string | Date;
  }>(
    `SELECT c.id, c.company_id, c.type, c.code, c.name, c.category_id, mc.name AS category_name,
            c.npwp, c.email, c.phone, c.address, c.is_active, c.created_at
       FROM contacts c
       LEFT JOIN master_categories mc ON mc.id = c.category_id
      WHERE c.id = $1 AND c.company_id = $2`,
    [id, companyId],
  );
  const c = r.rows[0];
  if (!c) throw new LedgerError("Contact not found", 404);

  const sales = await db.query<{ invoices: number; total: string }>(
    `SELECT count(*)::int AS invoices, COALESCE(SUM(total),0) AS total
       FROM sales_invoices
      WHERE company_id = $1 AND customer_name = $2 AND status <> 'VOID'`,
    [companyId, c.name],
  );
  const purchases = await db.query<{ invoices: number; total: string }>(
    `SELECT count(*)::int AS invoices, COALESCE(SUM(total),0) AS total
       FROM purchase_invoices
      WHERE company_id = $1 AND supplier_name = $2 AND status <> 'VOID'`,
    [companyId, c.name],
  );

  return {
    id: c.id,
    companyId: c.company_id,
    type: c.type,
    code: c.code,
    name: c.name,
    categoryId: c.category_id,
    categoryName: c.category_name ?? null,
    npwp: c.npwp,
    email: c.email,
    phone: c.phone,
    address: c.address,
    isActive: Boolean(c.is_active),
    createdAt: c.created_at,
    asCustomer: {
      invoices: Number(sales.rows[0]?.invoices ?? 0),
      totalSales: fmt(dec(sales.rows[0]?.total ?? "0")),
    },
    asSupplier: {
      invoices: Number(purchases.rows[0]?.invoices ?? 0),
      totalPurchases: fmt(dec(purchases.rows[0]?.total ?? "0")),
    },
  };
}

// ------------------------------------------------------------ C2 Favorites

interface FavoriteRow {
  id: string;
  company_id: string;
  user_id: string;
  name: string;
  module: string;
  payload: Record<string, unknown>;
  created_at: string | Date;
}

function favoriteJson(r: FavoriteRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    userId: r.user_id,
    name: r.name,
    module: r.module,
    payload: r.payload,
    createdAt: r.created_at,
  };
}

async function getFavoriteRow(db: Queryable, companyId: string, userId: string, id: string): Promise<FavoriteRow> {
  if (!isUuid(id)) throw new LedgerError("Favorite transaction not found", 404);
  const r = await db.query<FavoriteRow>(
    `SELECT id, company_id, user_id, name, module, payload, created_at
       FROM favorite_transactions WHERE id = $1 AND company_id = $2 AND user_id = $3`,
    [id, companyId, userId],
  );
  if (!r.rows.length) throw new LedgerError("Favorite transaction not found", 404);
  return r.rows[0];
}

export async function listFavorites(db: Queryable, companyId: string, userId: string) {
  const r = await db.query<FavoriteRow>(
    `SELECT id, company_id, user_id, name, module, payload, created_at
       FROM favorite_transactions WHERE company_id = $1 AND user_id = $2
      ORDER BY created_at DESC`,
    [companyId, userId],
  );
  return { data: r.rows.map(favoriteJson) };
}

export async function createFavorite(
  db: Queryable,
  ctx: Ctx,
  body: { name?: string; module?: string; payload?: unknown },
) {
  const name = requireString(body?.name, "name");
  const module = requireString(body?.module, "module");
  const payload = body?.payload === undefined ? {} : body.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new LedgerError("payload must be an object", 400);
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO favorite_transactions (id, company_id, user_id, name, module, payload)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, ctx.companyId, ctx.userId, name, module, JSON.stringify(payload)],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "favorite_transaction",
    entityId: id,
    detail: { name, module },
  });
  return favoriteJson(await getFavoriteRow(db, ctx.companyId, ctx.userId, id));
}

export async function getFavorite(db: Queryable, companyId: string, userId: string, id: string) {
  return favoriteJson(await getFavoriteRow(db, companyId, userId, id));
}

export async function updateFavorite(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: { name?: string; payload?: unknown },
) {
  const cur = await getFavoriteRow(db, ctx.companyId, ctx.userId, id);
  const name = body?.name === undefined ? cur.name : requireString(body.name, "name");
  let payload = cur.payload;
  if (body?.payload !== undefined) {
    const p = body.payload;
    if (p === null || typeof p !== "object" || Array.isArray(p)) {
      throw new LedgerError("payload must be an object", 400);
    }
    payload = p as Record<string, unknown>;
  }
  await db.query(
    `UPDATE favorite_transactions SET name = $1, payload = $2
      WHERE id = $3 AND company_id = $4 AND user_id = $5`,
    [name, JSON.stringify(payload), id, ctx.companyId, ctx.userId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "favorite_transaction",
    entityId: id,
    detail: { name },
  });
  return favoriteJson(await getFavoriteRow(db, ctx.companyId, ctx.userId, id));
}

export async function deleteFavorite(db: Queryable, ctx: Ctx, id: string) {
  await getFavoriteRow(db, ctx.companyId, ctx.userId, id);
  await db.query(`DELETE FROM favorite_transactions WHERE id = $1 AND company_id = $2 AND user_id = $3`, [
    id,
    ctx.companyId,
    ctx.userId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "favorite_transaction",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

// ------------------------------------------------------------ C3 Calendar

interface CalendarEventRow {
  id: string;
  company_id: string;
  title: string;
  date: string | Date;
  start_time: string;
  end_time: string;
  description: string;
  color: string;
  created_by: string | null;
  created_at: string | Date;
}

function calendarEventJson(r: CalendarEventRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    title: r.title,
    date: dateOnly(r.date),
    startTime: r.start_time,
    endTime: r.end_time,
    description: r.description,
    color: r.color,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

const EVENT_COLUMNS = `id, company_id, title, date, start_time, end_time, description, color, created_by, created_at`;

async function getEventRow(db: Queryable, companyId: string, id: string): Promise<CalendarEventRow> {
  if (!isUuid(id)) throw new LedgerError("Calendar event not found", 404);
  const r = await db.query<CalendarEventRow>(
    `SELECT ${EVENT_COLUMNS} FROM calendar_events WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Calendar event not found", 404);
  return r.rows[0];
}

export async function listCalendarEvents(db: Queryable, companyId: string, fromRaw?: string, toRaw?: string) {
  const from = optDateParam(fromRaw);
  const to = optDateParam(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);
  const params: unknown[] = [companyId];
  const where = ["company_id = $1"];
  if (from) {
    params.push(from);
    where.push(`date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    where.push(`date <= $${params.length}`);
  }
  const r = await db.query<CalendarEventRow>(
    `SELECT ${EVENT_COLUMNS} FROM calendar_events WHERE ${where.join(" AND ")}
      ORDER BY date, start_time, created_at`,
    params,
  );
  return { data: r.rows.map(calendarEventJson) };
}

export async function createCalendarEvent(
  db: Queryable,
  ctx: Ctx,
  body: {
    title?: string;
    date?: string;
    startTime?: string;
    endTime?: string;
    description?: string;
    color?: string;
  },
) {
  const title = requireString(body?.title, "title");
  const date = requireDate(body?.date, "date");
  const id = randomUUID();
  await db.query(
    `INSERT INTO calendar_events (id, company_id, title, date, start_time, end_time, description, color, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      id,
      ctx.companyId,
      title,
      date,
      body?.startTime ?? "",
      body?.endTime ?? "",
      body?.description ?? "",
      body?.color ?? "",
      ctx.userId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "calendar_event",
    entityId: id,
    detail: { title, date },
  });
  return calendarEventJson(await getEventRow(db, ctx.companyId, id));
}

export async function updateCalendarEvent(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: {
    title?: string;
    date?: string;
    startTime?: string;
    endTime?: string;
    description?: string;
    color?: string;
  },
) {
  const cur = await getEventRow(db, ctx.companyId, id);
  const title = body?.title === undefined ? cur.title : requireString(body.title, "title");
  const date = body?.date === undefined ? dateOnly(cur.date)! : requireDate(body.date, "date");
  await db.query(
    `UPDATE calendar_events
        SET title = $1, date = $2, start_time = $3, end_time = $4, description = $5, color = $6
      WHERE id = $7 AND company_id = $8`,
    [
      title,
      date,
      body?.startTime === undefined ? cur.start_time : String(body.startTime ?? ""),
      body?.endTime === undefined ? cur.end_time : String(body.endTime ?? ""),
      body?.description === undefined ? cur.description : String(body.description ?? ""),
      body?.color === undefined ? cur.color : String(body.color ?? ""),
      id,
      ctx.companyId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "calendar_event",
    entityId: id,
    detail: { title, date },
  });
  return calendarEventJson(await getEventRow(db, ctx.companyId, id));
}

export async function deleteCalendarEvent(db: Queryable, ctx: Ctx, id: string) {
  await getEventRow(db, ctx.companyId, id);
  await db.query(`DELETE FROM calendar_events WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "calendar_event",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

export async function getCalendar(db: Queryable, companyId: string, from?: string, to?: string) {
  if (!from || !to) throw new LedgerError("from and to required", 400);
  const f = requireDate(from, "from");
  const t = requireDate(to, "to");
  if (f > t) throw new LedgerError("from must be before or equal to to", 400);
  const events = await listCalendarEvents(db, companyId, f, t);
  const tx = await db.query<{
    id: string; number: string; date: string | Date; memo: string; total: string;
  }>(
    `SELECT j.id, j.number, j.date, j.memo, COALESCE(SUM(jl.debit),0) AS total
       FROM journals j
       LEFT JOIN journal_lines jl ON jl.journal_id = j.id
      WHERE j.company_id = $1 AND j.status = 'POSTED' AND j.source <> 'CLOSE'
        AND j.date >= $2 AND j.date <= $3
      GROUP BY j.id, j.number, j.date, j.memo
      ORDER BY j.date, j.number`,
    [companyId, f, t],
  );
  return {
    events: events.data,
    transactions: tx.rows.map((j) => ({
      date: dateOnly(j.date),
      journalId: j.id,
      number: j.number,
      memo: j.memo,
      total: fmt(dec(j.total)),
    })),
  };
}

// ------------------------------------------------------------ C4 Proforma

interface ProformaRow {
  id: string;
  company_id: string;
  number: string;
  date: string | Date;
  customer_name: string;
  memo: string;
  total: string;
  status: string;
  sales_invoice_id: string | null;
  lines: unknown;
  created_by: string | null;
  created_at: string | Date;
}

const PROFORMA_COLUMNS = `id, company_id, number, date, customer_name, memo, total, status,
       sales_invoice_id, lines, created_by, created_at`;

function proformaJson(r: ProformaRow) {
  let lines: unknown = r.lines;
  if (typeof lines === "string") {
    try {
      lines = JSON.parse(lines);
    } catch {
      lines = [];
    }
  }
  return {
    id: r.id,
    companyId: r.company_id,
    number: r.number,
    date: dateOnly(r.date),
    customerName: r.customer_name,
    memo: r.memo,
    total: fmt(dec(r.total)),
    status: r.status,
    salesInvoiceId: r.sales_invoice_id,
    lines: lines ?? [],
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

async function getProformaRow(db: Queryable, companyId: string, id: string): Promise<ProformaRow> {
  if (!isUuid(id)) throw new LedgerError("Proforma invoice not found", 404);
  const r = await db.query<ProformaRow>(
    `SELECT ${PROFORMA_COLUMNS} FROM proforma_invoices WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Proforma invoice not found", 404);
  return r.rows[0];
}

export async function createProforma(
  db: Queryable,
  ctx: Ctx,
  body: {
    date?: string;
    customerName?: string;
    memo?: string;
    lines?: { description?: string; qty?: string | number; unitPrice?: string | number; itemId?: string }[];
  },
) {
  const date = requireDate(body?.date, "date");
  const customerName = requireString(body?.customerName, "customerName");
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);
  const lines = body.lines.map((l) => {
    if (!l) throw new LedgerError("Invalid line", 400);
    const qty = positive(l.qty, "qty");
    const unitPrice = nonNegative(l.unitPrice, "unitPrice");
    return {
      description: String(l.description ?? ""),
      qty: fmt(qty),
      unitPrice: fmt(unitPrice),
      amount: fmt(mulAmount(qty, unitPrice)),
      itemId: typeof l.itemId === "string" && l.itemId ? l.itemId : null,
    };
  });
  const total = lines.reduce((acc, l) => acc + dec(l.amount), 0n);
  const number = await nextNumber(db, ctx.companyId, "PF", "proforma_invoices");
  const id = randomUUID();
  await db.query(
    `INSERT INTO proforma_invoices
       (id, company_id, number, date, customer_name, memo, total, status, lines, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'OPEN',$8,$9)`,
    [id, ctx.companyId, number, date, customerName, body?.memo ?? "", fmt(total), JSON.stringify(lines), ctx.userId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "proforma_invoice",
    entityId: id,
    detail: { number, total: fmt(total) },
  });
  return proformaJson(await getProformaRow(db, ctx.companyId, id));
}

export async function listProformas(db: Queryable, companyId: string) {
  const r = await db.query<ProformaRow>(
    `SELECT ${PROFORMA_COLUMNS} FROM proforma_invoices WHERE company_id = $1
      ORDER BY date DESC, number DESC`,
    [companyId],
  );
  return { data: r.rows.map(proformaJson) };
}

export async function getProforma(db: Queryable, companyId: string, id: string) {
  return proformaJson(await getProformaRow(db, companyId, id));
}

export async function voidProforma(db: Queryable, ctx: Ctx, id: string) {
  const row = await getProformaRow(db, ctx.companyId, id);
  if (row.status === "CONVERTED") throw new LedgerError("Proforma already converted", 409);
  if (row.status === "VOID") throw new LedgerError("Proforma already void", 409);
  await db.query(`UPDATE proforma_invoices SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [
    id,
    ctx.companyId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "proforma_invoice",
    entityId: id,
    detail: { number: row.number },
  });
  return proformaJson(await getProformaRow(db, ctx.companyId, id));
}

export async function convertProforma(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: { date?: string; customerName?: string; memo?: string; taxAmount?: string | number } = {},
) {
  const row = await getProformaRow(db, ctx.companyId, id);
  if (row.sales_invoice_id || row.status === "CONVERTED") throw new LedgerError("Already converted", 409);
  if (row.status !== "OPEN") throw new LedgerError("Proforma is not open", 409);
  const rawLines = proformaJson(row).lines as {
    description?: string;
    qty?: string;
    unitPrice?: string;
    itemId?: string | null;
  }[];
  const lines = Array.isArray(rawLines) ? rawLines : [];
  if (!lines.length || lines.every((l) => !l.itemId)) {
    throw new LedgerError("Proforma lines require itemId to convert", 400);
  }
  const invoice = await createSalesInvoice(db, ctx, {
    date: body.date ?? dateOnly(row.date)!,
    customerName: body.customerName ?? row.customer_name,
    memo: body.memo ?? row.memo,
    taxAmount: body.taxAmount,
    lines: lines.map((l) => ({
      description: String(l.description ?? ""),
      qty: l.qty ?? "0",
      unitPrice: l.unitPrice ?? "0",
      itemId: l.itemId ?? undefined,
    })),
  });
  await db.query(
    `UPDATE proforma_invoices SET status = 'CONVERTED', sales_invoice_id = $1
      WHERE id = $2 AND company_id = $3`,
    [invoice.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CONVERT",
    entity: "proforma_invoice",
    entityId: id,
    detail: { number: row.number, salesInvoiceId: invoice.id },
  });
  return invoice;
}

export async function deleteProforma(db: Queryable, ctx: Ctx, id: string) {
  const row = await getProformaRow(db, ctx.companyId, id);
  if (row.status !== "OPEN") throw new LedgerError("Only OPEN proforma can be deleted", 409);
  await db.query(`DELETE FROM proforma_invoices WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "proforma_invoice",
    entityId: id,
    detail: { number: row.number },
  });
  return { deleted: true };
}

// ------------------------------------------------------------ C5 PSAK 118

const CLASSIFICATIONS = ["ASSET", "LIABILITY", "EQUITY", "REVENUE", "EXPENSE", "OTHER"];

interface FinCategoryRow {
  id: string;
  company_id: string;
  code: string;
  name: string;
  classification: string;
  sort_order: number;
  created_at: string | Date;
}

function finCategoryJson(r: FinCategoryRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    code: r.code,
    name: r.name,
    classification: r.classification,
    sortOrder: Number(r.sort_order ?? 0),
    createdAt: r.created_at,
  };
}

async function getFinCategoryRow(db: Queryable, companyId: string, id: string): Promise<FinCategoryRow> {
  if (!isUuid(id)) throw new LedgerError("Financial category not found", 404);
  const r = await db.query<FinCategoryRow>(
    `SELECT id, company_id, code, name, classification, sort_order, created_at
       FROM financial_categories WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Financial category not found", 404);
  return r.rows[0];
}

export async function listFinancialCategories(db: Queryable, companyId: string) {
  const r = await db.query<FinCategoryRow>(
    `SELECT id, company_id, code, name, classification, sort_order, created_at
       FROM financial_categories WHERE company_id = $1 ORDER BY sort_order, code`,
    [companyId],
  );
  return { data: r.rows.map(finCategoryJson) };
}

export async function createFinancialCategory(
  db: Queryable,
  ctx: Ctx,
  body: { code?: string; name?: string; classification?: string; sortOrder?: number | string },
) {
  const code = requireString(body?.code, "code");
  const name = requireString(body?.name, "name");
  const classification = body?.classification;
  if (!classification || !CLASSIFICATIONS.includes(classification)) {
    throw new LedgerError("Invalid classification", 400);
  }
  const dup = await db.query(
    `SELECT 1 FROM financial_categories WHERE company_id = $1 AND code = $2`,
    [ctx.companyId, code],
  );
  if (dup.rows.length) throw new LedgerError("Financial category code already exists", 409);
  const id = randomUUID();
  await db.query(
    `INSERT INTO financial_categories (id, company_id, code, name, classification, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, ctx.companyId, code, name, classification, Number(body?.sortOrder ?? 0) || 0],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "financial_category",
    entityId: id,
    detail: { code, name, classification },
  });
  return finCategoryJson(await getFinCategoryRow(db, ctx.companyId, id));
}

export async function updateFinancialCategory(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: { code?: string; name?: string; classification?: string; sortOrder?: number | string },
) {
  const cur = await getFinCategoryRow(db, ctx.companyId, id);
  const code = body?.code === undefined ? cur.code : requireString(body.code, "code");
  if (code !== cur.code) {
    const dup = await db.query(
      `SELECT 1 FROM financial_categories WHERE company_id = $1 AND code = $2 AND id <> $3`,
      [ctx.companyId, code, id],
    );
    if (dup.rows.length) throw new LedgerError("Financial category code already exists", 409);
  }
  const name = body?.name === undefined ? cur.name : requireString(body.name, "name");
  let classification = cur.classification;
  if (body?.classification !== undefined) {
    if (!CLASSIFICATIONS.includes(body.classification)) throw new LedgerError("Invalid classification", 400);
    classification = body.classification;
  }
  const sortOrder = body?.sortOrder === undefined ? cur.sort_order : Number(body.sortOrder) || 0;
  await db.query(
    `UPDATE financial_categories SET code = $1, name = $2, classification = $3, sort_order = $4
      WHERE id = $5 AND company_id = $6`,
    [code, name, classification, sortOrder, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "financial_category",
    entityId: id,
    detail: { code, name, classification },
  });
  return finCategoryJson(await getFinCategoryRow(db, ctx.companyId, id));
}

export async function deleteFinancialCategory(db: Queryable, ctx: Ctx, id: string) {
  await getFinCategoryRow(db, ctx.companyId, id);
  const used = await db.query(
    `SELECT 1 FROM accounts WHERE company_id = $1 AND financial_category_id = $2 LIMIT 1`,
    [ctx.companyId, id],
  );
  if (used.rows.length) throw new LedgerError("Financial category is in use", 409);
  await db.query(`DELETE FROM financial_categories WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "financial_category",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

export async function setAccountFinancialCategory(
  db: Queryable,
  ctx: Ctx,
  accountId: string,
  body: { financialCategoryId?: string | null },
) {
  if (!isUuid(accountId)) throw new LedgerError("Account not found", 404);
  const acc = await db.query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM accounts WHERE id = $1 AND company_id = $2`,
    [accountId, ctx.companyId],
  );
  if (!acc.rows.length) throw new LedgerError("Account not found", 404);
  const categoryId = body?.financialCategoryId ?? null;
  if (categoryId !== null && categoryId !== "") {
    await getFinCategoryRow(db, ctx.companyId, categoryId);
  }
  const value = categoryId === "" ? null : categoryId;
  await db.query(`UPDATE accounts SET financial_category_id = $1 WHERE id = $2 AND company_id = $3`, [
    value,
    accountId,
    ctx.companyId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "account",
    entityId: accountId,
    detail: { financialCategoryId: value },
  });
  return { accountId, financialCategoryId: value };
}

export async function getAccountFinancialCategory(db: Queryable, companyId: string, accountId: string) {
  if (!isUuid(accountId)) throw new LedgerError("Account not found", 404);
  const r = await db.query<{
    id: string; code: string; name: string; financial_category_id: string | null;
    cat_code: string | null; cat_name: string | null; cat_classification: string | null;
  }>(
    `SELECT a.id, a.code, a.name, a.financial_category_id,
            fc.code AS cat_code, fc.name AS cat_name, fc.classification AS cat_classification
       FROM accounts a
       LEFT JOIN financial_categories fc ON fc.id = a.financial_category_id
      WHERE a.id = $1 AND a.company_id = $2`,
    [accountId, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Account not found", 404);
  return {
    accountId: row.id,
    accountCode: row.code,
    accountName: row.name,
    financialCategoryId: row.financial_category_id,
    category: row.financial_category_id
      ? { id: row.financial_category_id, code: row.cat_code, name: row.cat_name, classification: row.cat_classification }
      : null,
  };
}

async function ensureSettings(db: Queryable, companyId: string) {
  await db.query(
    `INSERT INTO company_settings (company_id) VALUES ($1) ON CONFLICT (company_id) DO NOTHING`,
    [companyId],
  );
}

export async function getPsak118(db: Queryable, companyId: string) {
  await ensureSettings(db, companyId);
  const r = await db.query<{ psak118_enabled: boolean }>(
    `SELECT psak118_enabled FROM company_settings WHERE company_id = $1`,
    [companyId],
  );
  return { enabled: Boolean(r.rows[0]?.psak118_enabled) };
}

export async function setPsak118(db: Queryable, ctx: Ctx, body: { enabled?: unknown }) {
  if (typeof body?.enabled !== "boolean") throw new LedgerError("enabled must be boolean", 400);
  await ensureSettings(db, ctx.companyId);
  await db.query(
    `UPDATE company_settings SET psak118_enabled = $1, updated_at = now() WHERE company_id = $2`,
    [body.enabled, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "company_settings",
    entityId: ctx.companyId,
    detail: { psak118Enabled: body.enabled },
  });
  return { enabled: body.enabled };
}

export async function incomeStatementPsak118(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const from = optDateParam(fromRaw);
  const to = optDateParam(toRaw);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);
  const enabled = (await getPsak118(db, companyId)).enabled;

  const params: unknown[] = [companyId];
  const cond = [
    "jl.company_id = $1",
    "j.status = 'POSTED'",
    "j.source <> 'CLOSE'",
    "a.type IN ('REVENUE','EXPENSE')",
  ];
  if (from) {
    params.push(from);
    cond.push(`j.date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    cond.push(`j.date <= $${params.length}`);
  }
  const rows = await db.query<{
    id: string; code: string; name: string; type: string; financial_category_id: string | null;
    debit: string; credit: string;
  }>(
    `SELECT a.id, a.code, a.name, a.type, a.financial_category_id,
            COALESCE(SUM(jl.debit),0) AS debit,
            COALESCE(SUM(jl.credit),0) AS credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE ${cond.join(" AND ")}
      GROUP BY a.id, a.code, a.name, a.type, a.financial_category_id
      HAVING SUM(jl.debit) <> 0 OR SUM(jl.credit) <> 0
      ORDER BY a.code`,
    params,
  );

  const catsResult = await db.query<FinCategoryRow>(
    `SELECT id, company_id, code, name, classification, sort_order, created_at
       FROM financial_categories WHERE company_id = $1 ORDER BY sort_order, code`,
    [companyId],
  );
  const catMap = new Map(catsResult.rows.map((c) => [c.id, c]));

  type Group = {
    id: string | null;
    code: string;
    name: string;
    classification: string;
    sortOrder: number;
    amount: bigint;
    lines: { accountId: string; code: string; name: string; amount: bigint }[];
  };
  const groups = new Map<string, Group>();
  let totalRevenue = 0n;
  let totalExpense = 0n;

  for (const r of rows.rows) {
    const amount = r.type === "REVENUE" ? dec(r.credit) - dec(r.debit) : dec(r.debit) - dec(r.credit);
    if (amount === 0n) continue;
    let groupKey: string;
    let cat: FinCategoryRow | undefined;
    if (r.financial_category_id) {
      cat = catMap.get(r.financial_category_id);
      groupKey = cat ? cat.id : "OTHER";
    } else {
      groupKey = "OTHER";
    }
    let g = groups.get(groupKey);
    if (!g) {
      if (cat) {
        g = {
          id: cat.id,
          code: cat.code,
          name: cat.name,
          classification: cat.classification,
          sortOrder: Number(cat.sort_order ?? 0),
          amount: 0n,
          lines: [],
        };
      } else {
        g = {
          id: null,
          code: "OTHER",
          name: "Lain-lain",
          classification: "OTHER",
          sortOrder: 999999,
          amount: 0n,
          lines: [],
        };
      }
      groups.set(groupKey, g);
    }
    g.amount += amount;
    g.lines.push({ accountId: r.id, code: r.code, name: r.name, amount });
    if (r.type === "REVENUE") totalRevenue += amount;
    else totalExpense += amount;
  }

  const categories = [...groups.values()]
    .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code))
    .map((g) => ({
      id: g.id,
      code: g.code,
      name: g.name,
      classification: g.classification,
      amount: fmt(g.amount),
      lines: g.lines.map((l) => ({
        accountId: l.accountId,
        code: l.code,
        name: l.name,
        amount: fmt(l.amount),
      })),
    }));

  return {
    from,
    to,
    enabled,
    categories,
    totalRevenue: fmt(totalRevenue),
    totalExpense: fmt(totalExpense),
    netIncome: fmt(totalRevenue - totalExpense),
  };
}

// ------------------------------------------------------------ C7 Add-ons

const ADDON_CATALOG: { code: string; name: string }[] = [
  { code: "contractor", name: "Proyek Kontraktor" },
  { code: "smartlink-ecommerce", name: "SmartLink E-Commerce" },
  { code: "smartlink-ebanking", name: "SmartLink e-Banking" },
  { code: "smartlink-va", name: "SmartLink Virtual Account" },
  { code: "smartlink-epayment", name: "SmartLink e-Payment" },
  { code: "smartlink-tax", name: "SmartLink Tax / e-Faktur" },
  { code: "psak118", name: "PSAK 118" },
  { code: "two-factor", name: "Autentikasi 2 Faktor" },
];

export async function listAddons(db: Queryable, companyId: string) {
  const r = await db.query<{ code: string; enabled: boolean; installed_at: string | Date }>(
    `SELECT code, enabled, installed_at FROM addons WHERE company_id = $1`,
    [companyId],
  );
  const map = new Map(r.rows.map((x) => [x.code, x]));
  return {
    data: ADDON_CATALOG.map((c) => {
      const row = map.get(c.code);
      return {
        code: c.code,
        name: c.name,
        enabled: row ? Boolean(row.enabled) : false,
        installedAt: row ? row.installed_at : null,
      };
    }),
  };
}

export async function setAddon(db: Queryable, ctx: Ctx, code: string, body: { enabled?: unknown }) {
  const entry = ADDON_CATALOG.find((c) => c.code === code);
  if (!entry) throw new LedgerError("Add-on not found", 404);
  if (typeof body?.enabled !== "boolean") throw new LedgerError("enabled must be boolean", 400);
  const r = await db.query<{
    id: string; code: string; name: string; enabled: boolean; installed_at: string | Date;
  }>(
    `INSERT INTO addons (id, company_id, code, name, enabled)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (company_id, code)
     DO UPDATE SET enabled = EXCLUDED.enabled, name = EXCLUDED.name
     RETURNING id, code, name, enabled, installed_at`,
    [randomUUID(), ctx.companyId, entry.code, entry.name, body.enabled],
  );
  const row = r.rows[0];
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "addon",
    entityId: row.id,
    detail: { code: entry.code, enabled: body.enabled },
  });
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    enabled: Boolean(row.enabled),
    installedAt: row.installed_at,
  };
}

// ------------------------------------------------------------ C8 SmartLink: e-commerce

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
  created_at: string | Date;
}

function ecomOrderJson(r: EcomOrderRow) {
  return {
    id: r.id,
    externalId: r.external_id,
    orderDate: dateOnly(r.order_date),
    customerName: r.customer_name,
    total: fmt(dec(r.total)),
    status: r.status,
    salesOrderId: r.sales_order_id,
    payload: r.payload,
    createdAt: r.created_at,
  };
}

export async function importEcommerceOrders(
  db: Queryable,
  ctx: Ctx,
  body: {
    orders?: {
      externalId?: string;
      date?: string;
      customerName?: string;
      items?: { sku?: string; qty?: string | number; unitPrice?: string | number }[];
    }[];
    createSalesOrder?: boolean;
  },
) {
  if (!Array.isArray(body?.orders) || body.orders.length === 0) {
    throw new LedgerError("orders required", 400);
  }
  const seen = new Set<string>();
  const prepared: {
    externalId: string;
    date: string;
    customerName: string;
    total: bigint;
    payload: Record<string, unknown>;
    lines: { sku: string; itemId: string; itemName: string; qty: bigint; unitPrice: bigint }[];
  }[] = [];
  for (const o of body.orders) {
    const externalId = requireString(o?.externalId, "externalId");
    if (seen.has(externalId)) throw new LedgerError("Order already imported", 409);
    seen.add(externalId);
    const existing = await db.query(
      `SELECT 1 FROM ecommerce_orders WHERE company_id = $1 AND external_id = $2 LIMIT 1`,
      [ctx.companyId, externalId],
    );
    if (existing.rows.length) throw new LedgerError("Order already imported", 409);
    const date = requireDate(o?.date, "date");
    if (!Array.isArray(o.items) || o.items.length === 0) throw new LedgerError("items required", 400);
    const lines = [];
    let total = 0n;
    for (const it of o.items) {
      const sku = requireString(it?.sku, "sku");
      const qty = positive(it.qty, "qty");
      const unitPrice = nonNegative(it.unitPrice, "unitPrice");
      const itemRes = await db.query<{ id: string; name: string }>(
        `SELECT id, name FROM items WHERE company_id = $1 AND code = $2`,
        [ctx.companyId, sku],
      );
      if (!itemRes.rows.length) throw new LedgerError(`Item not found for SKU ${sku}`, 400);
      total += mulAmount(qty, unitPrice);
      lines.push({
        sku,
        itemId: itemRes.rows[0].id,
        itemName: itemRes.rows[0].name,
        qty,
        unitPrice,
      });
    }
    prepared.push({
      externalId,
      date,
      customerName: String(o.customerName ?? ""),
      total,
      payload: o as Record<string, unknown>,
      lines,
    });
  }

  const orders = [];
  for (const o of prepared) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO ecommerce_orders
         (id, company_id, external_id, order_date, customer_name, total, status, payload)
       VALUES ($1,$2,$3,$4,$5,$6,'IMPORTED',$7)`,
      [id, ctx.companyId, o.externalId, o.date, o.customerName, fmt(o.total), JSON.stringify(o.payload ?? {})],
    );
    let salesOrderId: string | null = null;
    if (body.createSalesOrder) {
      const so = await createSalesOrder(db, ctx, {
        date: o.date,
        customerName: o.customerName || "Pelanggan E-Commerce",
        memo: `Import e-commerce ${o.externalId}`,
        lines: o.lines.map((l) => ({
          description: l.itemName,
          qty: fmt(l.qty),
          unitPrice: fmt(l.unitPrice),
          itemId: l.itemId,
        })),
      });
      salesOrderId = so.id;
      await db.query(
        `UPDATE ecommerce_orders SET status = 'ORDERED', sales_order_id = $1
          WHERE id = $2 AND company_id = $3`,
        [so.id, id, ctx.companyId],
      );
    }
    const r = await db.query<EcomOrderRow>(
      `SELECT id, company_id, external_id, order_date, customer_name, total, status,
              sales_order_id, payload, created_at
         FROM ecommerce_orders WHERE id = $1 AND company_id = $2`,
      [id, ctx.companyId],
    );
    orders.push(ecomOrderJson(r.rows[0]));
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "IMPORT",
    entity: "ecommerce_order",
    entityId: null,
    detail: { imported: orders.length },
  });
  return { imported: orders.length, orders };
}

export async function listEcommerceOrders(db: Queryable, companyId: string) {
  const r = await db.query<EcomOrderRow>(
    `SELECT id, company_id, external_id, order_date, customer_name, total, status,
            sales_order_id, payload, created_at
       FROM ecommerce_orders WHERE company_id = $1
      ORDER BY order_date DESC, created_at DESC`,
    [companyId],
  );
  return { data: r.rows.map(ecomOrderJson) };
}

// ------------------------------------------------------------ C8 SmartLink: e-banking

interface StatementRow {
  id: string;
  company_id: string;
  bank_account_id: string;
  date: string | Date;
  description: string;
  reference: string;
  amount: string;
  matched_transaction_id: string | null;
  status: string;
  created_at: string | Date;
}

function statementJson(r: StatementRow) {
  return {
    id: r.id,
    bankAccountId: r.bank_account_id,
    date: dateOnly(r.date),
    description: r.description,
    reference: r.reference,
    amount: fmt(dec(r.amount)),
    matchedTransactionId: r.matched_transaction_id,
    status: r.status,
    createdAt: r.created_at,
  };
}

const STATEMENT_COLUMNS = `id, company_id, bank_account_id, date, description, reference,
       amount, matched_transaction_id, status, created_at`;

async function getStatementRow(db: Queryable, companyId: string, id: string): Promise<StatementRow> {
  if (!isUuid(id)) throw new LedgerError("Statement not found", 404);
  const r = await db.query<StatementRow>(
    `SELECT ${STATEMENT_COLUMNS} FROM bank_statement_lines WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Statement not found", 404);
  return r.rows[0];
}

export async function importBankStatement(
  db: Queryable,
  ctx: Ctx,
  body: {
    bankAccountId?: string;
    lines?: { date?: string; description?: string; reference?: string; amount?: string | number }[];
  },
) {
  if (!body?.bankAccountId) throw new LedgerError("bankAccountId required", 400);
  const bank = await db.query<{ id: string }>(
    `SELECT id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  if (!bank.rows.length) throw new LedgerError("Bank account not found", 404);
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);

  const prepared = body.lines.map((l) => {
    if (!l) throw new LedgerError("Invalid line", 400);
    const date = requireDate(l.date, "date");
    if (l.amount === undefined || l.amount === null || l.amount === "") {
      throw new LedgerError("amount required", 400);
    }
    const amount = dec(l.amount);
    return {
      date,
      description: String(l.description ?? ""),
      reference: String(l.reference ?? ""),
      amount,
    };
  });

  let matched = 0;
  for (const l of prepared) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO bank_statement_lines
         (id, company_id, bank_account_id, date, description, reference, amount, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'UNMATCHED')`,
      [id, ctx.companyId, body.bankAccountId, l.date, l.description, l.reference, fmt(l.amount)],
    );
    const cand = await db.query<{ id: string }>(
      `SELECT ct.id FROM cash_transactions ct
        WHERE ct.company_id = $1 AND ct.bank_account_id = $2 AND ct.status = 'POSTED'
          AND ABS(ct.amount) = ABS($3::numeric)
          AND ABS(ct.date - $4::date) <= 3
          AND NOT EXISTS (
            SELECT 1 FROM bank_statement_lines b
             WHERE b.company_id = ct.company_id AND b.matched_transaction_id = ct.id
          )
        ORDER BY ABS(ct.date - $4::date), ct.date
        LIMIT 1`,
      [ctx.companyId, body.bankAccountId, fmt(l.amount), l.date],
    );
    if (cand.rows.length) {
      await db.query(
        `UPDATE bank_statement_lines SET status = 'MATCHED', matched_transaction_id = $1
          WHERE id = $2 AND company_id = $3`,
        [cand.rows[0].id, id, ctx.companyId],
      );
      matched += 1;
    }
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "IMPORT",
    entity: "bank_statement_line",
    entityId: null,
    detail: { imported: prepared.length, matched },
  });
  return { imported: prepared.length, matched };
}

export async function listBankStatements(
  db: Queryable,
  companyId: string,
  bankAccountId?: string,
  status?: string,
) {
  const params: unknown[] = [companyId];
  const where = ["company_id = $1"];
  if (bankAccountId) {
    params.push(bankAccountId);
    where.push(`bank_account_id = $${params.length}`);
  }
  if (status) {
    if (status !== "UNMATCHED" && status !== "MATCHED") throw new LedgerError("Invalid status", 400);
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  const r = await db.query<StatementRow>(
    `SELECT ${STATEMENT_COLUMNS} FROM bank_statement_lines
      WHERE ${where.join(" AND ")}
      ORDER BY date, created_at`,
    params,
  );
  return { data: r.rows.map(statementJson) };
}

export async function matchBankStatement(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: { cashTransactionId?: string },
) {
  const row = await getStatementRow(db, ctx.companyId, id);
  if (row.status === "MATCHED") throw new LedgerError("Statement already matched", 409);
  const txId = requireString(body?.cashTransactionId, "cashTransactionId");
  if (!isUuid(txId)) throw new LedgerError("Cash transaction not found", 404);
  const tx = await db.query(
    `SELECT 1 FROM cash_transactions WHERE id = $1 AND company_id = $2`,
    [txId, ctx.companyId],
  );
  if (!tx.rows.length) throw new LedgerError("Cash transaction not found", 404);
  const used = await db.query(
    `SELECT 1 FROM bank_statement_lines
      WHERE company_id = $1 AND matched_transaction_id = $2 LIMIT 1`,
    [ctx.companyId, txId],
  );
  if (used.rows.length) throw new LedgerError("Cash transaction already matched", 409);
  await db.query(
    `UPDATE bank_statement_lines SET status = 'MATCHED', matched_transaction_id = $1
      WHERE id = $2 AND company_id = $3`,
    [txId, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "MATCH",
    entity: "bank_statement_line",
    entityId: id,
    detail: { cashTransactionId: txId },
  });
  return statementJson(await getStatementRow(db, ctx.companyId, id));
}

// ------------------------------------------------------------ C8 SmartLink: Virtual Account

interface VaBillRow {
  id: string;
  company_id: string;
  va_number: string;
  customer_name: string;
  description: string;
  amount: string;
  status: string;
  paid_at: string | Date | null;
  payment_ref: string;
  journal_id: string | null;
  created_at: string | Date;
}

const VA_COLUMNS = `id, company_id, va_number, customer_name, description, amount,
       status, paid_at, payment_ref, journal_id, created_at`;

function vaBillJson(r: VaBillRow) {
  return {
    id: r.id,
    vaNumber: r.va_number,
    customerName: r.customer_name,
    description: r.description,
    amount: fmt(dec(r.amount)),
    status: r.status,
    paidAt: r.paid_at,
    paymentRef: r.payment_ref,
    journalId: r.journal_id,
    createdAt: r.created_at,
  };
}

async function getVaBillRow(db: Queryable, companyId: string, id: string): Promise<VaBillRow> {
  if (!isUuid(id)) throw new LedgerError("VA bill not found", 404);
  const r = await db.query<VaBillRow>(
    `SELECT ${VA_COLUMNS} FROM va_bills WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("VA bill not found", 404);
  return r.rows[0];
}

export async function createVaBill(
  db: Queryable,
  ctx: Ctx,
  body: { customerName?: string; description?: string; amount?: string | number; vaNumber?: string },
) {
  const amount = positive(body?.amount, "amount");
  let vaNumber = typeof body?.vaNumber === "string" ? body.vaNumber.trim() : "";
  if (!vaNumber) {
    for (let i = 0; i < 25; i++) {
      const candidate = `8808${String(randomInt(0, 100000000)).padStart(8, "0")}`;
      const exists = await db.query(
        `SELECT 1 FROM va_bills WHERE company_id = $1 AND va_number = $2 LIMIT 1`,
        [ctx.companyId, candidate],
      );
      if (!exists.rows.length) {
        vaNumber = candidate;
        break;
      }
    }
    if (!vaNumber) throw new LedgerError("Unable to generate VA number", 409);
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO va_bills
       (id, company_id, va_number, customer_name, description, amount, status)
     VALUES ($1,$2,$3,$4,$5,$6,'OPEN')`,
    [id, ctx.companyId, vaNumber, String(body?.customerName ?? ""), String(body?.description ?? ""), fmt(amount)],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "va_bill",
    entityId: id,
    detail: { vaNumber, amount: fmt(amount) },
  });
  return vaBillJson(await getVaBillRow(db, ctx.companyId, id));
}

export async function listVaBills(db: Queryable, companyId: string) {
  const r = await db.query<VaBillRow>(
    `SELECT ${VA_COLUMNS} FROM va_bills WHERE company_id = $1 ORDER BY created_at DESC`,
    [companyId],
  );
  return { data: r.rows.map(vaBillJson) };
}

export async function notifyVaPayment(
  db: Queryable,
  ctx: Ctx,
  body: { vaNumber?: string; amount?: string | number; reference?: string },
) {
  const vaNumber = requireString(body?.vaNumber, "vaNumber");
  if (body?.amount === undefined || body?.amount === null || body?.amount === "") {
    throw new LedgerError("amount required", 400);
  }
  const amount = dec(body.amount);
  const r = await db.query<VaBillRow>(
    `SELECT ${VA_COLUMNS} FROM va_bills
      WHERE company_id = $1 AND va_number = $2 ORDER BY created_at DESC LIMIT 1`,
    [ctx.companyId, vaNumber],
  );
  const bill = r.rows[0];
  if (!bill) throw new LedgerError("VA bill not found", 404);
  if (bill.status !== "OPEN") throw new LedgerError("Bill already paid", 409);
  if (dec(bill.amount) !== amount) throw new LedgerError("Amount mismatch", 409);
  const bank = await firstBankAccount(db, ctx.companyId);
  const revenue = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND type = 'REVENUE' ORDER BY code LIMIT 1`,
    [ctx.companyId],
  );
  if (!revenue.rows.length) throw new LedgerError("Revenue account not found", 404);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: new Date().toISOString().slice(0, 10),
    memo: `Pembayaran VA ${vaNumber}`,
    source: "VA",
    userId: ctx.userId,
    lines: [
      { accountId: bank.account_id, debit: fmt(amount) },
      { accountId: revenue.rows[0].id, credit: fmt(amount) },
    ],
  });
  await db.query(
    `UPDATE va_bills
        SET status = 'PAID', paid_at = now(), payment_ref = $1, journal_id = $2
      WHERE id = $3 AND company_id = $4`,
    [body?.reference ?? "", journal.id, bill.id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "PAY",
    entity: "va_bill",
    entityId: bill.id,
    detail: { vaNumber, amount: fmt(amount), journalId: journal.id },
  });
  return vaBillJson(await getVaBillRow(db, ctx.companyId, bill.id));
}

// ------------------------------------------------------------ C8 SmartLink: e-Payment

interface EpayRow {
  id: string;
  company_id: string;
  token: string;
  invoice_type: string;
  invoice_id: string | null;
  amount: string;
  description: string;
  status: string;
  paid_at: string | Date | null;
  journal_id: string | null;
  created_at: string | Date;
}

const EPAY_COLUMNS = `id, company_id, token, invoice_type, invoice_id, amount, description,
       status, paid_at, journal_id, created_at`;

function epayJson(r: EpayRow) {
  return {
    id: r.id,
    token: r.token,
    invoiceType: r.invoice_type,
    invoiceId: r.invoice_id,
    amount: fmt(dec(r.amount)),
    description: r.description,
    status: r.status,
    paidAt: r.paid_at,
    journalId: r.journal_id,
    createdAt: r.created_at,
    url: `/pay/${r.token}`,
  };
}

async function getEpayRow(db: Queryable, companyId: string, id: string): Promise<EpayRow> {
  if (!isUuid(id)) throw new LedgerError("Payment link not found", 404);
  const r = await db.query<EpayRow>(
    `SELECT ${EPAY_COLUMNS} FROM epayment_links WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Payment link not found", 404);
  return r.rows[0];
}

export async function createEpaymentLink(
  db: Queryable,
  ctx: Ctx,
  body: { invoiceType?: string; invoiceId?: string | null; amount?: string | number; description?: string },
) {
  const amount = positive(body?.amount, "amount");
  const invoiceType = body?.invoiceType ?? "SALES_INVOICE";
  let invoiceId: string | null = body?.invoiceId || null;
  if (invoiceId) {
    if (!isUuid(invoiceId)) throw new LedgerError("Invoice not found", 400);
    const inv = await db.query(
      `SELECT 1 FROM sales_invoices WHERE id = $1 AND company_id = $2`,
      [invoiceId, ctx.companyId],
    );
    if (!inv.rows.length) throw new LedgerError("Invoice not found", 400);
  }
  const token = randomBytes(16).toString("hex");
  const id = randomUUID();
  await db.query(
    `INSERT INTO epayment_links (id, company_id, token, invoice_type, invoice_id, amount, description, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'OPEN')`,
    [id, ctx.companyId, token, invoiceType, invoiceId, fmt(amount), body?.description ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "epayment_link",
    entityId: id,
    detail: { token, amount: fmt(amount) },
  });
  return epayJson(await getEpayRow(db, ctx.companyId, id));
}

export async function listEpaymentLinks(db: Queryable, companyId: string) {
  const r = await db.query<EpayRow>(
    `SELECT ${EPAY_COLUMNS} FROM epayment_links WHERE company_id = $1 ORDER BY created_at DESC`,
    [companyId],
  );
  return { data: r.rows.map(epayJson) };
}

export async function getEpaymentLinkByToken(db: Queryable, companyId: string, token: string) {
  const r = await db.query<EpayRow>(
    `SELECT ${EPAY_COLUMNS} FROM epayment_links WHERE token = $1 AND company_id = $2`,
    [token, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Payment link not found", 404);
  return epayJson(r.rows[0]);
}

export async function getEpaymentLinkPublic(db: Queryable, token: string) {
  const r = await db.query<EpayRow>(
    `SELECT ${EPAY_COLUMNS} FROM epayment_links WHERE token = $1`,
    [token],
  );
  if (!r.rows.length) throw new LedgerError("Payment link not found", 404);
  return epayJson(r.rows[0]);
}

export async function payEpaymentLink(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: { reference?: string } = {},
) {
  const row = await getEpayRow(db, ctx.companyId, id);
  if (row.status === "PAID") throw new LedgerError("Already paid", 409);
  if (row.status === "VOID") throw new LedgerError("Link is void", 409);
  if (row.invoice_id) {
    const inv = await db.query(
      `SELECT 1 FROM sales_invoices WHERE id = $1 AND company_id = $2`,
      [row.invoice_id, ctx.companyId],
    );
    if (!inv.rows.length) throw new LedgerError("Invoice not found", 400);
  }
  const bank = await firstBankAccount(db, ctx.companyId);
  const arAccount = await accountIdByCode(db, ctx.companyId, "1200");
  const amount = dec(row.amount);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: new Date().toISOString().slice(0, 10),
    memo: `Pembayaran e-Payment ${row.token}`,
    source: "EPY",
    userId: ctx.userId,
    lines: [
      { accountId: bank.account_id, debit: fmt(amount) },
      { accountId: arAccount, credit: fmt(amount) },
    ],
  });
  await db.query(
    `UPDATE epayment_links SET status = 'PAID', paid_at = now(), journal_id = $1
      WHERE id = $2 AND company_id = $3`,
    [journal.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "PAY",
    entity: "epayment_link",
    entityId: id,
    detail: { reference: body?.reference ?? "", journalId: journal.id },
  });
  return epayJson(await getEpayRow(db, ctx.companyId, id));
}

// ------------------------------------------------------------ C10 API tokens

interface ApiTokenRow {
  id: string;
  company_id: string;
  name: string;
  token_prefix: string;
  scopes: string;
  is_active: boolean;
  created_by: string | null;
  created_at: string | Date;
  last_used_at: string | Date | null;
}

function apiTokenJson(r: ApiTokenRow) {
  return {
    id: r.id,
    name: r.name,
    tokenPrefix: r.token_prefix,
    scopes: r.scopes,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  };
}

export async function createApiToken(db: Queryable, ctx: Ctx, body: { name?: string; scopes?: string }) {
  const name = requireString(body?.name, "name");
  const token = `acr_${randomBytes(24).toString("hex")}`;
  const tokenPrefix = token.slice(0, 12);
  const scopes = body?.scopes === undefined ? "*" : String(body.scopes);
  const id = randomUUID();
  await db.query(
    `INSERT INTO api_tokens (id, company_id, name, token_prefix, token_hash, scopes, is_active, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7)`,
    [id, ctx.companyId, name, tokenPrefix, hashToken(token), scopes, ctx.userId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "api_token",
    entityId: id,
    detail: { name, tokenPrefix },
  });
  const r = await db.query<ApiTokenRow>(
    `SELECT id, company_id, name, token_prefix, scopes, is_active, created_by, created_at, last_used_at
       FROM api_tokens WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = r.rows[0];
  return { ...apiTokenJson(row), token };
}

export async function listApiTokens(db: Queryable, companyId: string) {
  const r = await db.query<ApiTokenRow>(
    `SELECT id, company_id, name, token_prefix, scopes, is_active, created_by, created_at, last_used_at
       FROM api_tokens WHERE company_id = $1 ORDER BY created_at DESC`,
    [companyId],
  );
  return { data: r.rows.map(apiTokenJson) };
}

export async function revokeApiToken(db: Queryable, ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new LedgerError("API token not found", 404);
  const r = await db.query<{ id: string }>(
    `SELECT id FROM api_tokens WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("API token not found", 404);
  await db.query(
    `UPDATE api_tokens SET is_active = false WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "REVOKE",
    entity: "api_token",
    entityId: id,
    detail: {},
  });
  return { revoked: true };
}
