import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber } from "../ledger.js";
import { agingPayable, agingReceivable } from "./reports.service.js";
import { stockMinimumReport } from "./inventory.service.js";
import { createSalesOrder, type SalesLineInput } from "./sales.service.js";
import { isValidDateStr } from "./terms.js";

const SCALE = 10000n;

function mulAmount(qty: bigint, unitPrice: bigint): bigint {
  const p = qty * unitPrice;
  return p >= 0n ? p / SCALE : -((-p) / SCALE);
}

function positive(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function isPeriod(p: string | undefined | null): p is string {
  return !!p && /^\d{4}-(0[1-9]|1[0-2])$/.test(p);
}

function requirePeriod(p: string | undefined | null): string {
  if (!p) throw new LedgerError("period required", 400);
  if (!isPeriod(p)) throw new LedgerError("Invalid period", 400);
  return p;
}

function periodRange(period: string): { from: string; to: string } {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, "0")}` };
}

// ------------------------------------------------------------ Quotations

type QuoteLineIn = { description?: string; qty: string | number; unitPrice: string | number; itemId?: string };

function normalizeQuoteLines(lines: QuoteLineIn[] | undefined) {
  if (!Array.isArray(lines) || lines.length === 0) throw new LedgerError("lines required", 400);
  return lines.map((l, i) => {
    if (!l) throw new LedgerError(`line ${i + 1} invalid`, 400);
    const qty = positive(l.qty, "qty");
    const unitPrice = positive(l.unitPrice, "unitPrice");
    return {
      description: String(l.description ?? ""),
      qty,
      unitPrice,
      amount: mulAmount(qty, unitPrice),
      itemId: typeof l.itemId === "string" && l.itemId ? l.itemId : null,
    };
  });
}

function quoteTax(v: string | number | undefined | null): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const t = dec(v);
  if (t < 0n) throw new LedgerError("taxAmount cannot be negative", 400);
  return t;
}

interface QuoteRow {
  id: string; number: string; date: string | Date; valid_until: string | Date | null;
  customer_id: string | null; customer_name: string; status: string;
  tax_amount: string; total: string; memo: string; so_id: string | null; created_at: string | Date;
}

async function getQuoteRow(db: Queryable, companyId: string, id: string): Promise<QuoteRow> {
  const r = await db.query<QuoteRow>(
    `SELECT id, number, date, valid_until, customer_id, customer_name, status,
            tax_amount, total, memo, so_id, created_at
       FROM quotations WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Quotation not found", 404);
  return row;
}

async function quoteLines(db: Queryable, companyId: string, quoteId: string) {
  const r = await db.query<{
    id: string; description: string; qty: string; unit_price: string; amount: string;
    item_id: string | null; item_code: string | null; item_name: string | null;
  }>(
    `SELECT ql.id, ql.description, ql.qty, ql.unit_price, ql.amount, ql.item_id,
            i.code AS item_code, i.name AS item_name
       FROM quotation_lines ql
       LEFT JOIN items i ON i.id = ql.item_id
      WHERE ql.quotation_id = $1 AND ql.company_id = $2
      ORDER BY ql.id`,
    [quoteId, companyId],
  );
  return r.rows.map((l) => ({
    id: l.id,
    description: l.description,
    qty: l.qty,
    unitPrice: l.unit_price,
    amount: l.amount,
    itemId: l.item_id,
    itemCode: l.item_code,
    itemName: l.item_name,
  }));
}

async function quoteJson(db: Queryable, companyId: string, row: QuoteRow) {
  return {
    id: row.id,
    number: row.number,
    date: dateOnly(row.date),
    validUntil: dateOnly(row.valid_until),
    customerId: row.customer_id,
    customerName: row.customer_name,
    status: row.status,
    taxAmount: row.tax_amount,
    total: row.total,
    memo: row.memo,
    soId: row.so_id,
    lines: await quoteLines(db, companyId, row.id),
  };
}

export async function createQuotation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date: string;
    validUntil?: string;
    customerId?: string;
    customerName?: string;
    memo?: string;
    taxAmount?: string | number;
    lines: QuoteLineIn[];
  },
) {
  if (!body?.date) throw new LedgerError("date required", 400);
  if (!isValidDateStr(body.date)) throw new LedgerError("Invalid date", 400);
  if (body.validUntil !== undefined && body.validUntil !== null && body.validUntil !== "" && !isValidDateStr(body.validUntil)) {
    throw new LedgerError("Invalid validUntil", 400);
  }
  const lines = normalizeQuoteLines(body.lines);
  const tax = quoteTax(body.taxAmount);
  const subtotal = lines.reduce((acc, l) => acc + l.amount, 0n);
  const total = subtotal + tax;
  const number = await nextNumber(db, ctx.companyId, "QT", "quotations", undefined, ctx.userId);
  const id = randomUUID();
  const customerId = typeof body.customerId === "string" && body.customerId ? body.customerId : null;
  const customerName = String(body.customerName ?? "");
  await db.query(
    `INSERT INTO quotations
       (id, company_id, number, date, valid_until, customer_id, customer_name, status, tax_amount, total, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT',$8,$9,$10)`,
    [
      id, ctx.companyId, number, body.date, body.validUntil || null, customerId, customerName,
      fmt(tax), fmt(total), body.memo ?? "",
    ],
  );
  for (const l of lines) {
    await db.query(
      `INSERT INTO quotation_lines
         (id, company_id, quotation_id, description, qty, unit_price, amount, item_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.itemId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "quotation", entityId: id,
    detail: { number, total: fmt(total) },
  });
  return quoteJson(db, ctx.companyId, await getQuoteRow(db, ctx.companyId, id));
}

export async function listQuotations(db: Queryable, companyId: string, status?: string) {
  const params: unknown[] = [companyId];
  let cond = "company_id = $1";
  if (status) { params.push(status); cond += ` AND status = $${params.length}`; }
  const r = await db.query(
    `SELECT id, number, date, valid_until, customer_id, customer_name, status,
            tax_amount, total, memo, so_id, created_at
       FROM quotations WHERE ${cond}
      ORDER BY date DESC, number DESC`,
    params,
  );
  return { data: r.rows };
}

export async function getQuotation(db: Queryable, companyId: string, id: string) {
  return quoteJson(db, companyId, await getQuoteRow(db, companyId, id));
}

export async function updateQuotation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    date?: string;
    validUntil?: string | null;
    customerId?: string | null;
    customerName?: string;
    memo?: string;
    taxAmount?: string | number;
    lines?: QuoteLineIn[];
  },
) {
  const row = await getQuoteRow(db, ctx.companyId, id);
  if (row.status !== "DRAFT") throw new LedgerError("Only DRAFT quotation can be updated", 400);
  const b = body ?? {};
  const date = b.date ?? dateOnly(row.date)!;
  if (!isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  const validUntil = b.validUntil === undefined ? dateOnly(row.valid_until) : b.validUntil || null;
  if (validUntil && !isValidDateStr(validUntil)) throw new LedgerError("Invalid validUntil", 400);
  const customerId = b.customerId === undefined ? row.customer_id : (b.customerId || null);
  const customerName = b.customerName === undefined ? row.customer_name : String(b.customerName ?? "");
  const memo = b.memo === undefined ? row.memo : String(b.memo ?? "");
  const tax = b.taxAmount === undefined ? dec(row.tax_amount) : quoteTax(b.taxAmount);

  let subtotal: bigint;
  if (b.lines !== undefined) {
    const lines = normalizeQuoteLines(b.lines);
    subtotal = lines.reduce((acc, l) => acc + l.amount, 0n);
    await db.query(`DELETE FROM quotation_lines WHERE quotation_id = $1 AND company_id = $2`, [id, ctx.companyId]);
    for (const l of lines) {
      await db.query(
        `INSERT INTO quotation_lines
           (id, company_id, quotation_id, description, qty, unit_price, amount, item_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.itemId],
      );
    }
  } else {
    const cur = await quoteLines(db, ctx.companyId, id);
    subtotal = cur.reduce((acc, l) => acc + dec(l.amount), 0n);
  }
  const total = subtotal + tax;
  await db.query(
    `UPDATE quotations
        SET date = $1, valid_until = $2, customer_id = $3, customer_name = $4,
            tax_amount = $5, total = $6, memo = $7
      WHERE id = $8 AND company_id = $9`,
    [date, validUntil, customerId, customerName, fmt(tax), fmt(total), memo, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "quotation", entityId: id,
    detail: { number: row.number },
  });
  return getQuotation(db, ctx.companyId, id);
}

export async function acceptQuotation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await getQuoteRow(db, ctx.companyId, id);
  if (row.status !== "DRAFT") throw new LedgerError("Only DRAFT quotation can be accepted", 400);
  await db.query(`UPDATE quotations SET status = 'ACCEPTED' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "ACCEPT", entity: "quotation", entityId: id,
    detail: { number: row.number },
  });
  return quoteJson(db, ctx.companyId, await getQuoteRow(db, ctx.companyId, id));
}

export async function voidQuotation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await getQuoteRow(db, ctx.companyId, id);
  if (row.status === "CONVERTED") throw new LedgerError("Converted quotation cannot be void", 400);
  if (row.status === "VOID") throw new LedgerError("Quotation already void", 400);
  await db.query(`UPDATE quotations SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "VOID", entity: "quotation", entityId: id,
    detail: { number: row.number },
  });
  return quoteJson(db, ctx.companyId, await getQuoteRow(db, ctx.companyId, id));
}

export async function convertQuotation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string } = {},
) {
  const row = await getQuoteRow(db, ctx.companyId, id);
  if (row.status === "CONVERTED") throw new LedgerError("Quotation already converted", 400);
  if (row.status !== "ACCEPTED") throw new LedgerError("Only ACCEPTED quotation can be converted", 400);
  const date = body?.date ?? dateOnly(row.date)!;
  if (!isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  if (!row.customer_name && !row.customer_id) {
    throw new LedgerError("customerName required to convert", 400);
  }
  const lines = await quoteLines(db, ctx.companyId, id);
  const soLines: SalesLineInput[] = lines.map((l) => ({
    description: l.description,
    qty: l.qty,
    unitPrice: l.unitPrice,
    itemId: l.itemId ?? undefined,
  }));
  const so = await createSalesOrder(db, ctx, {
    date,
    customerName: row.customer_name,
    memo: row.memo,
    lines: soLines,
  });
  await db.query(
    `UPDATE quotations SET status = 'CONVERTED', so_id = $1 WHERE id = $2 AND company_id = $3`,
    [so.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "CONVERT", entity: "quotation", entityId: id,
    detail: { number: row.number, salesOrderId: so.id, salesOrderNumber: so.number },
  });
  return {
    id,
    number: row.number,
    status: "CONVERTED",
    salesOrderId: so.id,
    salesOrderNumber: so.number,
  };
}

// -------------------------------------------------------------- Budgets

const BUDGET_DIM_TABLES: Record<string, string> = { branch: "branches", department: "departments", project: "projects" };
const BUDGET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function upsertBudget(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    accountId?: string; period?: string; amount?: string | number; memo?: string;
    dimensionType?: string | null; dimensionId?: string | null;
  },
) {
  const accountId = String(body?.accountId ?? "");
  if (!accountId) throw new LedgerError("accountId required", 400);
  const period = requirePeriod(body?.period);
  if (body?.amount === undefined || body?.amount === null || body?.amount === "") {
    throw new LedgerError("amount required", 400);
  }
  const amount = dec(body.amount);
  if (amount < 0n) throw new LedgerError("amount cannot be negative", 400);
  const acc = await db.query<{ id: string; type: string; code: string; name: string }>(
    `SELECT id, type, code, name FROM accounts WHERE id = $1 AND company_id = $2`,
    [accountId, ctx.companyId],
  );
  const account = acc.rows[0];
  if (!account) throw new LedgerError("Account not found", 404);
  if (account.type !== "EXPENSE") throw new LedgerError("Budget account must be EXPENSE", 400);
  const memo = String(body.memo ?? "");

  const rawDimType = body?.dimensionType;
  const rawDimId = body?.dimensionId;
  const dimensionType = rawDimType === undefined || rawDimType === null || rawDimType === "" ? null : String(rawDimType);
  const dimensionId = rawDimId === undefined || rawDimId === null || rawDimId === "" ? null : String(rawDimId);
  if ((dimensionType === null) !== (dimensionId === null)) {
    throw new LedgerError("dimensionType and dimensionId must be provided together", 400);
  }
  let dimensionName = "";
  if (dimensionType !== null && dimensionId !== null) {
    const table = BUDGET_DIM_TABLES[dimensionType];
    if (!table) throw new LedgerError("Invalid dimension type", 400);
    if (!BUDGET_UUID_RE.test(dimensionId)) throw new LedgerError("Invalid dimension id", 400);
    const dim = await db.query<{ name: string }>(`SELECT name FROM ${table} WHERE id = $1 AND company_id = $2`, [
      dimensionId, ctx.companyId,
    ]);
    if (!dim.rows.length) throw new LedgerError("Dimension not found", 404);
    dimensionName = dim.rows[0].name;
  }

  const existing = await db.query<{ id: string }>(
    `SELECT id FROM budgets
      WHERE company_id = $1 AND account_id = $2 AND period = $3
        AND dimension_type IS NOT DISTINCT FROM $4 AND dimension_id IS NOT DISTINCT FROM $5::uuid`,
    [ctx.companyId, accountId, period, dimensionType, dimensionId],
  );
  let id = existing.rows[0]?.id;
  if (id) {
    await db.query(
      `UPDATE budgets SET amount = $1, memo = $2 WHERE id = $3 AND company_id = $4`,
      [fmt(amount), memo, id, ctx.companyId],
    );
    await audit(db, {
      companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "budget", entityId: id,
      detail: { period, amount: fmt(amount), dimensionType, dimensionId },
    });
  } else {
    id = randomUUID();
    await db.query(
      `INSERT INTO budgets (id, company_id, account_id, period, amount, memo, dimension_type, dimension_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::uuid)`,
      [id, ctx.companyId, accountId, period, fmt(amount), memo, dimensionType, dimensionId],
    );
    await audit(db, {
      companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "budget", entityId: id,
      detail: { period, amount: fmt(amount), dimensionType, dimensionId },
    });
  }
  return {
    id,
    accountId,
    accountCode: account.code,
    accountName: account.name,
    period,
    amount: fmt(amount),
    memo,
    dimensionType,
    dimensionId,
    dimensionName,
  };
}

export async function transferBudget(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { period?: string; fromAccountId?: string; toAccountId?: string; amount?: string | number; memo?: string },
) {
  const period = requirePeriod(body?.period);
  const fromAccountId = String(body?.fromAccountId ?? "");
  const toAccountId = String(body?.toAccountId ?? "");
  if (!fromAccountId || !toAccountId) {
    throw new LedgerError("fromAccountId and toAccountId required", 400);
  }
  if (fromAccountId === toAccountId) {
    throw new LedgerError("Source and destination account must differ", 400);
  }
  if (body?.amount === undefined || body?.amount === null || body?.amount === "") {
    throw new LedgerError("amount required", 400);
  }
  const amount = dec(body.amount);
  if (amount <= 0n) throw new LedgerError("amount must be greater than 0", 400);
  const memo = String(body?.memo ?? "");

  const accRes = await db.query<{ id: string; type: string; code: string; name: string }>(
    `SELECT id, type, code, name FROM accounts WHERE company_id = $1 AND id = ANY($2::uuid[])`,
    [ctx.companyId, [fromAccountId, toAccountId]],
  );
  const accMap = new Map(accRes.rows.map((a) => [a.id, a]));
  if (!accMap.has(fromAccountId)) throw new LedgerError("Source account not found", 404);
  if (!accMap.has(toAccountId)) throw new LedgerError("Destination account not found", 404);
  if (accMap.get(fromAccountId)!.type !== "EXPENSE" || accMap.get(toAccountId)!.type !== "EXPENSE") {
    throw new LedgerError("Budget accounts must be EXPENSE", 400);
  }

  const budRes = await db.query<{ id: string; account_id: string; amount: string }>(
    `SELECT id, account_id, amount FROM budgets
      WHERE company_id = $1 AND period = $2 AND account_id = ANY($3::uuid[])
        AND dimension_type IS NULL`,
    [ctx.companyId, period, [fromAccountId, toAccountId]],
  );
  const budMap = new Map(budRes.rows.map((b) => [b.account_id, b]));
  const fromBud = budMap.get(fromAccountId);
  const toBud = budMap.get(toAccountId);
  if (!fromBud) throw new LedgerError("Source budget not found", 404);
  if (!toBud) throw new LedgerError("Destination budget not found", 404);
  const fromAmount = dec(fromBud.amount);
  if (fromAmount < amount) throw new LedgerError("Insufficient source budget", 400);
  const toAmount = dec(toBud.amount);

  await db.query(`UPDATE budgets SET amount = $1 WHERE id = $2 AND company_id = $3`, [
    fmt(fromAmount - amount), fromBud.id, ctx.companyId,
  ]);
  await db.query(`UPDATE budgets SET amount = $1 WHERE id = $2 AND company_id = $3`, [
    fmt(toAmount + amount), toBud.id, ctx.companyId,
  ]);

  const number = await nextNumber(db, ctx.companyId, "BT", "budget_transfers", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO budget_transfers (id, company_id, number, period, from_account_id, to_account_id, amount, memo, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, ctx.companyId, number, period, fromAccountId, toAccountId, fmt(amount), memo, ctx.userId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "budget_transfer", entityId: id,
    detail: { number, period, fromAccountId, toAccountId, amount: fmt(amount) },
  });
  return {
    id,
    number,
    period,
    fromAccountId,
    fromAccountCode: accMap.get(fromAccountId)!.code,
    fromAccountName: accMap.get(fromAccountId)!.name,
    toAccountId,
    toAccountCode: accMap.get(toAccountId)!.code,
    toAccountName: accMap.get(toAccountId)!.name,
    amount: fmt(amount),
    fromBalance: fmt(fromAmount - amount),
    toBalance: fmt(toAmount + amount),
    memo,
  };
}

export async function listBudgetTransfers(db: Queryable, companyId: string, period?: string) {
  const params: unknown[] = [companyId];
  let cond = "t.company_id = $1";
  if (period) {
    requirePeriod(period);
    params.push(period);
    cond += ` AND t.period = $${params.length}`;
  }
  const r = await db.query<{
    id: string; number: string; period: string; amount: string; memo: string; created_at: string | Date;
    from_account_id: string; from_code: string; from_name: string;
    to_account_id: string; to_code: string; to_name: string;
  }>(
    `SELECT t.id, t.number, t.period, t.amount, t.memo, t.created_at,
            t.from_account_id, fa.code AS from_code, fa.name AS from_name,
            t.to_account_id, ta.code AS to_code, ta.name AS to_name
       FROM budget_transfers t
       JOIN accounts fa ON fa.id = t.from_account_id
       JOIN accounts ta ON ta.id = t.to_account_id
      WHERE ${cond}
      ORDER BY t.created_at DESC, t.number DESC`,
    params,
  );
  return {
    data: r.rows.map((x) => ({
      id: x.id,
      number: x.number,
      period: x.period,
      fromAccountId: x.from_account_id,
      fromAccountCode: x.from_code,
      fromAccountName: x.from_name,
      toAccountId: x.to_account_id,
      toAccountCode: x.to_code,
      toAccountName: x.to_name,
      amount: x.amount,
      memo: x.memo,
      createdAt: x.created_at,
    })),
  };
}

export async function listBudgets(db: Queryable, companyId: string, period?: string, dimensionType?: string) {
  const params: unknown[] = [companyId];
  let cond = "b.company_id = $1";
  if (period) {
    requirePeriod(period);
    params.push(period);
    cond += ` AND b.period = $${params.length}`;
  }
  if (dimensionType) {
    if (!BUDGET_DIM_TABLES[dimensionType]) throw new LedgerError("Invalid dimension type", 400);
    params.push(dimensionType);
    cond += ` AND b.dimension_type = $${params.length}`;
  }
  const r = await db.query<{
    id: string; account_id: string; account_code: string; account_name: string;
    period: string; amount: string; memo: string;
    dimension_type: string | null; dimension_id: string | null; dimension_name: string | null;
  }>(
    `SELECT b.id, b.account_id, a.code AS account_code, a.name AS account_name,
            b.period, b.amount, b.memo, b.dimension_type, b.dimension_id,
            COALESCE(br.name, dp.name, pj.name) AS dimension_name
       FROM budgets b JOIN accounts a ON a.id = b.account_id
       LEFT JOIN branches br ON br.id = b.dimension_id AND b.dimension_type = 'branch'
       LEFT JOIN departments dp ON dp.id = b.dimension_id AND b.dimension_type = 'department'
       LEFT JOIN projects pj ON pj.id = b.dimension_id AND b.dimension_type = 'project'
      WHERE ${cond}
      ORDER BY b.period DESC, a.code`,
    params,
  );
  return {
    data: r.rows.map((x) => ({
      id: x.id,
      accountId: x.account_id,
      accountCode: x.account_code,
      accountName: x.account_name,
      period: x.period,
      amount: x.amount,
      memo: x.memo,
      dimensionType: x.dimension_type,
      dimensionId: x.dimension_id,
      dimensionName: x.dimension_name,
    })),
  };
}

export async function deleteBudget(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const r = await db.query<{ id: string; period: string }>(
    `DELETE FROM budgets WHERE id = $1 AND company_id = $2 RETURNING id, period`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("Budget not found", 404);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "budget", entityId: id,
    detail: { period: r.rows[0].period },
  });
  return { deleted: true };
}

export async function budgetVariance(db: Queryable, companyId: string, periodRaw: string | undefined) {
  const period = requirePeriod(periodRaw);
  const { from, to } = periodRange(period);
  const r = await db.query<{
    account_id: string; code: string; name: string; budget: string; actual: string;
  }>(
    `SELECT b.account_id, a.code, a.name, b.amount AS budget,
            COALESCE((SELECT SUM(jl.debit) - SUM(jl.credit)
                        FROM journal_lines jl
                        JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
                       WHERE jl.company_id = b.company_id AND jl.account_id = b.account_id
                         AND j.date >= $2 AND j.date <= $3), 0) AS actual
       FROM budgets b JOIN accounts a ON a.id = b.account_id
      WHERE b.company_id = $1 AND b.period = $4 AND b.dimension_type IS NULL
      ORDER BY a.code`,
    [companyId, from, to, period],
  );
  let totBudget = 0n;
  let totActual = 0n;
  const rows = r.rows.map((x) => {
    const budget = dec(x.budget);
    const actual = dec(x.actual);
    const variance = budget - actual;
    totBudget += budget;
    totActual += actual;
    // ponytail: variancePct = variance*100/actual approximated with 2 decimals via BigInt; fine for display
    const pct = actual > 0n ? Number((variance * 10000n) / actual) / 100 : null;
    return {
      accountId: x.account_id,
      accountCode: x.code,
      accountName: x.name,
      budget: fmt(budget),
      actual: fmt(actual),
      variance: fmt(variance),
      variancePct: pct === null ? null : pct.toFixed(2),
      overBudget: actual > budget,
    };
  });
  return {
    period,
    rows,
    totals: {
      budget: fmt(totBudget),
      actual: fmt(totActual),
      variance: fmt(totBudget - totActual),
    },
  };
}

// ------------------------------------------------------------ Dashboard

export async function getDashboard(db: Queryable, companyId: string, asOfRaw?: string) {
  const asOf = asOfRaw ?? new Date().toISOString().slice(0, 10);
  if (!isValidDateStr(asOf)) throw new LedgerError("Invalid date", 400);

  const banks = await db.query<{ account_id: string; code: string; name: string; balance: string }>(
    `SELECT ba.account_id, a.code, ba.name,
            COALESCE((SELECT SUM(jl.debit) - SUM(jl.credit)
                        FROM journal_lines jl
                        JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
                       WHERE jl.company_id = ba.company_id AND jl.account_id = ba.account_id
                         AND j.date <= $2), 0) AS balance
       FROM bank_accounts ba JOIN accounts a ON a.id = ba.account_id
      WHERE ba.company_id = $1
      ORDER BY ba.name`,
    [companyId, asOf],
  );
  let bankTotal = 0n;
  const accounts = banks.rows.map((b) => {
    const balance = dec(b.balance);
    bankTotal += balance;
    return { accountId: b.account_id, code: b.code, name: b.name, balance: fmt(balance) };
  });

  const ar = await agingReceivable(db, companyId, asOf);
  const ap = await agingPayable(db, companyId, asOf);

  const period = asOf.slice(0, 7);
  const { from, to } = periodRange(period);
  const pl = await db.query<{ revenue: string; expense: string }>(
    `SELECT
       COALESCE(SUM(CASE WHEN a.code LIKE '4%' THEN jl.credit - jl.debit ELSE 0 END),0) AS revenue,
       COALESCE(SUM(CASE WHEN a.code LIKE '5%' OR a.code LIKE '6%' THEN jl.debit - jl.credit ELSE 0 END),0) AS expense
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND j.date >= $2 AND j.date <= $3 AND j.source <> 'CLOSE'`,
    [companyId, from, to],
  );
  const revenue = dec(pl.rows[0]?.revenue ?? "0");
  const expense = dec(pl.rows[0]?.expense ?? "0");

  const stock = await db.query<{ value: string }>(
    `SELECT COALESCE(SUM(CASE WHEN type = 'OUT' THEN -amount ELSE amount END),0) AS value
       FROM item_movements WHERE company_id = $1`,
    [companyId],
  );
  const stockValue = dec(stock.rows[0]?.value ?? "0");

  const low = await stockMinimumReport(db, companyId);

  const salesMonth = await db.query<{ total: string; n: number }>(
    `SELECT COALESCE(SUM(total),0) AS total, count(*)::int AS n
       FROM sales_invoices
      WHERE company_id = $1 AND status <> 'VOID' AND date >= $2 AND date <= $3`,
    [companyId, from, to],
  );
  const purchaseMonth = await db.query<{ total: string; n: number }>(
    `SELECT COALESCE(SUM(total),0) AS total, count(*)::int AS n
       FROM purchase_invoices
      WHERE company_id = $1 AND status <> 'VOID' AND date >= $2 AND date <= $3`,
    [companyId, from, to],
  );
  const topCustomers = await db.query<{ customer_name: string; total: string; n: number }>(
    `SELECT customer_name, COALESCE(SUM(total),0) AS total, count(*)::int AS n
       FROM sales_invoices
      WHERE company_id = $1 AND status <> 'VOID' AND date <= $2
      GROUP BY customer_name
      ORDER BY total DESC, customer_name
      LIMIT 5`,
    [companyId, asOf],
  );

  const recent = await db.query<{ id: string; number: string; date: string | Date; memo: string; total: string }>(
    `SELECT j.id, j.number, j.date, j.memo,
            COALESCE((SELECT SUM(jl.debit) FROM journal_lines jl WHERE jl.journal_id = j.id), 0) AS total
       FROM journals j
      WHERE j.company_id = $1 AND j.status = 'POSTED' AND j.date <= $2
      ORDER BY j.date DESC, j.created_at DESC, j.number DESC
      LIMIT 5`,
    [companyId, asOf],
  );

  return {
    asOf,
    cash: { bankTotal: fmt(bankTotal), accounts },
    receivable: { total: ar.totals.total, count: ar.rows.length },
    payable: { total: ap.totals.total, count: ap.rows.length },
    month: {
      period,
      revenue: fmt(revenue),
      expense: fmt(expense),
      netProfit: fmt(revenue - expense),
      salesTotal: fmt(dec(salesMonth.rows[0]?.total ?? "0")),
      salesCount: salesMonth.rows[0]?.n ?? 0,
      purchaseTotal: fmt(dec(purchaseMonth.rows[0]?.total ?? "0")),
      purchaseCount: purchaseMonth.rows[0]?.n ?? 0,
    },
    stockValue: fmt(stockValue),
    lowStockCount: low.rows.length,
    lowStockItems: low.rows.slice(0, 5).map((x) => ({
      itemId: x.itemId, code: x.code, name: x.name, unit: x.unit,
      minQty: x.minQty, stockQty: x.stockQty, shortfall: x.shortfall,
    })),
    topCustomers: topCustomers.rows.map((x) => ({
      customerName: x.customer_name,
      total: fmt(dec(x.total)),
      count: x.n,
    })),
    recentJournals: recent.rows.map((j) => ({
      id: j.id,
      number: j.number,
      date: dateOnly(j.date),
      memo: j.memo,
      total: fmt(dec(j.total)),
    })),
  };
}

// ------------------------------------------------------------ Audit logs

export async function listAuditLogs(
  db: Queryable,
  companyId: string,
  q: {
    entity?: string;
    action?: string;
    userId?: string;
    from?: string;
    to?: string;
    limit?: string;
    offset?: string;
  },
) {
  const limitRaw = Number(q.limit ?? 50);
  const offsetRaw = Number(q.offset ?? 0);
  if (!Number.isInteger(limitRaw) || limitRaw < 1) throw new LedgerError("Invalid limit", 400);
  if (!Number.isInteger(offsetRaw) || offsetRaw < 0) throw new LedgerError("Invalid offset", 400);
  const limit = Math.min(500, limitRaw);
  const offset = offsetRaw;

  const params: unknown[] = [companyId];
  const where: string[] = ["a.company_id = $1"];
  if (q.entity) { params.push(q.entity); where.push(`a.entity = $${params.length}`); }
  if (q.action) { params.push(q.action); where.push(`a.action = $${params.length}`); }
  if (q.userId) { params.push(q.userId); where.push(`a.user_id = $${params.length}`); }
  if (q.from) {
    if (!isValidDateStr(q.from)) throw new LedgerError("Invalid date", 400);
    params.push(q.from);
    where.push(`a.created_at::date >= $${params.length}::date`);
  }
  if (q.to) {
    if (!isValidDateStr(q.to)) throw new LedgerError("Invalid date", 400);
    params.push(q.to);
    where.push(`a.created_at::date <= $${params.length}::date`);
  }
  const cond = where.join(" AND ");

  const total = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_log a WHERE ${cond}`,
    params,
  );
  const rows = await db.query<{
    id: string; created_at: string | Date; user_id: string | null; user_email: string | null;
    action: string; entity: string; entity_id: string | null; detail: Record<string, unknown>;
  }>(
    `SELECT a.id, a.created_at, a.user_id, u.email AS user_email, a.action, a.entity, a.entity_id, a.detail
       FROM audit_log a
       LEFT JOIN users u ON u.id = a.user_id
      WHERE ${cond}
      ORDER BY a.created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  const distinct = await db.query<{ entity: string | null; action: string | null }>(
    `SELECT DISTINCT entity, action FROM audit_log WHERE company_id = $1`,
    [companyId],
  );
  const entities = [...new Set(distinct.rows.map((r) => r.entity).filter((x): x is string => !!x))].sort();
  const actions = [...new Set(distinct.rows.map((r) => r.action).filter((x): x is string => !!x))].sort();

  return {
    data: rows.rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      userId: r.user_id,
      userEmail: r.user_email,
      userName: r.user_email,
      action: r.action,
      entity: r.entity,
      entityId: r.entity_id,
      detail: r.detail,
    })),
    total: total.rows[0]?.n ?? 0,
    limit,
    offset,
    entities,
    actions,
  };
}
