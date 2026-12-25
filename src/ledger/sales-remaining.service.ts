// F37: sisa modul penjualan - gift voucher, kategori penjualan, target penjualan.
// language: TypeScript, file: src/ledger/sales-remaining.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function dateStr(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v ?? "").slice(0, 10);
}

function positiveAmount(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

function requireDate(v: unknown, label: string): string {
  const s = String(v ?? "").trim();
  if (!DATE_RE.test(s)) throw new LedgerError(`${label} must be YYYY-MM-DD`, 400);
  return s;
}

// ------------------------------------------------------------ Gift vouchers

interface VoucherRow {
  id: string; code: string; name: string; amount: string; issued_date: string | Date;
  expiry_date: string | Date | null; status: string; invoice_id: string | null;
  memo: string; created_at: string | Date;
}

function mapVoucher(r: VoucherRow) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    amount: fmt(dec(r.amount)),
    issuedDate: dateStr(r.issued_date),
    expiryDate: r.expiry_date ? dateStr(r.expiry_date) : null,
    status: r.status,
    invoiceId: r.invoice_id,
    memo: r.memo,
    createdAt: r.created_at,
  };
}

async function voucherRow(db: Queryable, companyId: string, id: string): Promise<VoucherRow> {
  const r = await db.query<VoucherRow>(
    `SELECT id, code, name, amount, issued_date, expiry_date, status, invoice_id, memo, created_at
       FROM gift_vouchers WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Gift voucher not found", 404);
  return r.rows[0];
}

export async function listGiftVouchers(db: Queryable, companyId: string) {
  const r = await db.query<VoucherRow>(
    `SELECT id, code, name, amount, issued_date, expiry_date, status, invoice_id, memo, created_at
       FROM gift_vouchers WHERE company_id = $1 ORDER BY issued_date DESC, code`,
    [companyId],
  );
  return { data: r.rows.map(mapVoucher) };
}

export async function getGiftVoucher(db: Queryable, companyId: string, id: string) {
  return mapVoucher(await voucherRow(db, companyId, id));
}

export async function createGiftVoucher(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    code?: string; name?: string; amount?: string | number;
    issuedDate?: string; expiryDate?: string | null; memo?: string;
  },
) {
  const code = String(body?.code ?? "").trim();
  const name = String(body?.name ?? "").trim();
  if (!code || !name) throw new LedgerError("code and name required", 400);
  const amount = positiveAmount(body?.amount, "amount");
  const issuedDate = body?.issuedDate ? requireDate(body.issuedDate, "issuedDate") : new Date().toISOString().slice(0, 10);
  const expiryDate = body?.expiryDate ? requireDate(body.expiryDate, "expiryDate") : null;
  if (expiryDate && expiryDate < issuedDate) {
    throw new LedgerError("expiryDate cannot be before issuedDate", 400);
  }
  const dup = await db.query(`SELECT 1 FROM gift_vouchers WHERE company_id = $1 AND code = $2`, [ctx.companyId, code]);
  if (dup.rows.length) throw new LedgerError("Gift voucher code already exists", 409);
  const id = randomUUID();
  await db.query(
    `INSERT INTO gift_vouchers (id, company_id, code, name, amount, issued_date, expiry_date, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE',$8)`,
    [id, ctx.companyId, code, name, fmt(amount), issuedDate, expiryDate, body?.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "gift_voucher", entityId: id,
    detail: { code, amount: fmt(amount) },
  });
  return mapVoucher(await voucherRow(db, ctx.companyId, id));
}

export async function voidGiftVoucher(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const v = await voucherRow(db, ctx.companyId, id);
  if (v.status === "VOID") throw new LedgerError("Gift voucher already void", 400);
  if (v.status === "USED") throw new LedgerError("Gift voucher has been used", 400);
  await db.query(`UPDATE gift_vouchers SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "VOID", entity: "gift_voucher", entityId: id,
    detail: { code: v.code },
  });
  return mapVoucher(await voucherRow(db, ctx.companyId, id));
}

// ------------------------------------------------------------ Sales categories

interface CategoryRow {
  id: string; code: string; name: string; description: string; is_active: boolean;
  created_at: string | Date;
}

function mapCategory(r: CategoryRow) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    description: r.description,
    isActive: Boolean(r.is_active),
  };
}

async function categoryRow(db: Queryable, companyId: string, id: string): Promise<CategoryRow> {
  const r = await db.query<CategoryRow>(
    `SELECT id, code, name, description, is_active, created_at FROM sales_categories
      WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Sales category not found", 404);
  return r.rows[0];
}

export async function getSalesCategory(db: Queryable, companyId: string, id: string) {
  return mapCategory(await categoryRow(db, companyId, id));
}

export async function listSalesCategories(db: Queryable, companyId: string) {
  const r = await db.query<CategoryRow>(
    `SELECT id, code, name, description, is_active, created_at FROM sales_categories
      WHERE company_id = $1 ORDER BY code`,
    [companyId],
  );
  return { data: r.rows.map(mapCategory) };
}

export async function createSalesCategory(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { code?: string; name?: string; description?: string },
) {
  const code = String(body?.code ?? "").trim();
  const name = String(body?.name ?? "").trim();
  if (!code || !name) throw new LedgerError("code and name required", 400);
  const dup = await db.query(`SELECT 1 FROM sales_categories WHERE company_id = $1 AND code = $2`, [ctx.companyId, code]);
  if (dup.rows.length) throw new LedgerError("Sales category code already exists", 409);
  const id = randomUUID();
  await db.query(
    `INSERT INTO sales_categories (id, company_id, code, name, description) VALUES ($1,$2,$3,$4,$5)`,
    [id, ctx.companyId, code, name, body?.description ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "sales_category", entityId: id,
    detail: { code, name },
  });
  return mapCategory(await categoryRow(db, ctx.companyId, id));
}

export async function updateSalesCategory(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { code?: string; name?: string; description?: string; isActive?: boolean },
) {
  const cur = await categoryRow(db, ctx.companyId, id);
  const code = body?.code !== undefined ? String(body.code).trim() : cur.code;
  const name = body?.name !== undefined ? String(body.name).trim() : cur.name;
  if (!code || !name) throw new LedgerError("code and name required", 400);
  if (code !== cur.code) {
    const dup = await db.query(`SELECT 1 FROM sales_categories WHERE company_id = $1 AND code = $2`, [ctx.companyId, code]);
    if (dup.rows.length) throw new LedgerError("Sales category code already exists", 409);
  }
  const desc = body?.description !== undefined ? String(body.description) : cur.description;
  const active = body?.isActive !== undefined ? Boolean(body.isActive) : Boolean(cur.is_active);
  await db.query(
    `UPDATE sales_categories SET code = $1, name = $2, description = $3, is_active = $4
      WHERE id = $5 AND company_id = $6`,
    [code, name, desc, active, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "PUT", entity: "sales_category", entityId: id,
    detail: { code, name },
  });
  return mapCategory(await categoryRow(db, ctx.companyId, id));
}

export async function deleteSalesCategory(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await categoryRow(db, ctx.companyId, id);
  const used = await db.query(`SELECT 1 FROM sales_invoices WHERE company_id = $1 AND sales_category_id = $2 LIMIT 1`, [
    ctx.companyId, id,
  ]);
  if (used.rows.length) throw new LedgerError("Sales category is in use", 400);
  await db.query(`DELETE FROM sales_categories WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "sales_category", entityId: id,
    detail: { code: cur.code },
  });
  return { id, deleted: true };
}

// ------------------------------------------------------------ Sales targets

interface TargetRow {
  id: string; period_from: string | Date; period_to: string | Date; salesperson_id: string | null;
  salesperson_name: string | null; amount: string; memo: string; created_at: string | Date;
}

function mapTarget(r: TargetRow) {
  return {
    id: r.id,
    periodFrom: dateStr(r.period_from),
    periodTo: dateStr(r.period_to),
    salespersonId: r.salesperson_id,
    salespersonName: r.salesperson_name,
    amount: fmt(dec(r.amount)),
    memo: r.memo,
    createdAt: r.created_at,
  };
}

const TARGET_SELECT = `SELECT t.id, t.period_from, t.period_to, t.salesperson_id, sp.name AS salesperson_name,
                               t.amount, t.memo, t.created_at
                          FROM sales_targets t
                          LEFT JOIN salespersons sp ON sp.id = t.salesperson_id`;

async function targetRow(db: Queryable, companyId: string, id: string): Promise<TargetRow> {
  const r = await db.query<TargetRow>(`${TARGET_SELECT} WHERE t.id = $1 AND t.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Sales target not found", 404);
  return r.rows[0];
}

function targetInput(body: {
  periodFrom?: string; periodTo?: string; salespersonId?: string | null; amount?: string | number;
}): { periodFrom: string; periodTo: string; amount: bigint } {
  const periodFrom = requireDate(body?.periodFrom, "periodFrom");
  const periodTo = requireDate(body?.periodTo, "periodTo");
  if (periodTo < periodFrom) throw new LedgerError("periodTo cannot be before periodFrom", 400);
  const amount = positiveAmount(body?.amount, "amount");
  return { periodFrom, periodTo, amount };
}

async function resolveSalesperson(db: Queryable, companyId: string, salespersonId: string | null | undefined) {
  if (!salespersonId) return null;
  const r = await db.query(`SELECT 1 FROM salespersons WHERE id = $1 AND company_id = $2`, [salespersonId, companyId]);
  if (!r.rows.length) throw new LedgerError("Salesperson not found", 404);
  return salespersonId;
}

export async function listSalesTargets(db: Queryable, companyId: string) {
  const r = await db.query<TargetRow>(
    `${TARGET_SELECT} WHERE t.company_id = $1 ORDER BY t.period_from DESC, t.created_at DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapTarget) };
}

export async function createSalesTarget(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { periodFrom?: string; periodTo?: string; salespersonId?: string | null; amount?: string | number; memo?: string },
) {
  const { periodFrom, periodTo, amount } = targetInput(body);
  const spId = await resolveSalesperson(db, ctx.companyId, body?.salespersonId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO sales_targets (id, company_id, period_from, period_to, salesperson_id, amount, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, ctx.companyId, periodFrom, periodTo, spId, fmt(amount), body?.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "sales_target", entityId: id,
    detail: { periodFrom, periodTo, amount: fmt(amount) },
  });
  return mapTarget(await targetRow(db, ctx.companyId, id));
}

export async function updateSalesTarget(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { periodFrom?: string; periodTo?: string; salespersonId?: string | null; amount?: string | number; memo?: string },
) {
  const cur = await targetRow(db, ctx.companyId, id);
  const periodFrom = body?.periodFrom !== undefined ? requireDate(body.periodFrom, "periodFrom") : dateStr(cur.period_from);
  const periodTo = body?.periodTo !== undefined ? requireDate(body.periodTo, "periodTo") : dateStr(cur.period_to);
  if (periodTo < periodFrom) throw new LedgerError("periodTo cannot be before periodFrom", 400);
  const amount = body?.amount !== undefined ? positiveAmount(body.amount, "amount") : dec(cur.amount);
  const spId = body?.salespersonId !== undefined
    ? await resolveSalesperson(db, ctx.companyId, body.salespersonId)
    : cur.salesperson_id;
  const memo = body?.memo !== undefined ? String(body.memo) : cur.memo;
  await db.query(
    `UPDATE sales_targets SET period_from = $1, period_to = $2, salesperson_id = $3, amount = $4, memo = $5
      WHERE id = $6 AND company_id = $7`,
    [periodFrom, periodTo, spId, fmt(amount), memo, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "PUT", entity: "sales_target", entityId: id,
    detail: { periodFrom, periodTo, amount: fmt(amount) },
  });
  return mapTarget(await targetRow(db, ctx.companyId, id));
}

export async function deleteSalesTarget(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await targetRow(db, ctx.companyId, id);
  await db.query(`DELETE FROM sales_targets WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "sales_target", entityId: id,
    detail: { periodFrom: dateStr(cur.period_from), periodTo: dateStr(cur.period_to) },
  });
  return { id, deleted: true };
}

export async function salesTargetReport(db: Queryable, companyId: string) {
  const targets = (await listSalesTargets(db, companyId)).data;
  const data = [];
  for (const t of targets) {
    const params: unknown[] = [companyId, t.periodFrom, t.periodTo];
    let filter = "";
    if (t.salespersonId) {
      params.push(t.salespersonId);
      filter = ` AND salesperson_id = $${params.length}`;
    }
    const r = await db.query<{ total: string | null; cnt: string }>(
      `SELECT COALESCE(SUM(total + tax_amount),0) AS total, COUNT(*) AS cnt
         FROM sales_invoices
        WHERE company_id = $1 AND status <> 'VOID'
          AND date >= $2 AND date <= $3${filter}`,
      params,
    );
    const actual = dec(r.rows[0]?.total ?? "0");
    const target = dec(t.amount);
    const achievement = target > 0n ? Number((actual * 10000n) / target) / 100 : 0;
    data.push({
      ...t,
      actual: fmt(actual),
      invoiceCount: Number(r.rows[0]?.cnt ?? 0),
      achievementPercent: achievement.toFixed(2),
      remaining: fmt(target - actual > 0n ? target - actual : 0n),
    });
  }
  return { data };
}

export async function salesByCategory(
  db: Queryable,
  companyId: string,
  query: { from?: string; to?: string } = {},
) {
  const params: unknown[] = [companyId];
  let filter = "";
  if (query.from) { params.push(requireDate(query.from, "from")); filter += ` AND si.date >= $${params.length}`; }
  if (query.to) { params.push(requireDate(query.to, "to")); filter += ` AND si.date <= $${params.length}`; }
  const r = await db.query<{
    category_id: string | null; code: string | null; name: string | null;
    invoice_count: string; total: string;
  }>(
    `SELECT si.sales_category_id AS category_id, sc.code, sc.name,
            COUNT(*) AS invoice_count, COALESCE(SUM(si.total + si.tax_amount),0) AS total
       FROM sales_invoices si
       LEFT JOIN sales_categories sc ON sc.id = si.sales_category_id
      WHERE si.company_id = $1 AND si.status <> 'VOID'${filter}
      GROUP BY si.sales_category_id, sc.code, sc.name
      ORDER BY total DESC`,
    params,
  );
  return {
    data: r.rows.map((row) => ({
      categoryId: row.category_id,
      code: row.code,
      name: row.name,
      invoiceCount: Number(row.invoice_count),
      total: fmt(dec(row.total)),
    })),
  };
}
