import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";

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

function positiveAmount(v: unknown): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError("amount must be positive", 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError("amount must be positive", 400);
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

async function resolveBank(
  db: Queryable,
  companyId: string,
  bankAccountId: string | undefined | null,
  fallbackCode: string,
): Promise<{ id: string | null; accountId: string }> {
  if (bankAccountId) {
    const r = await db.query<{ id: string; account_id: string }>(
      `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
      [bankAccountId, companyId],
    );
    const row = r.rows[0];
    if (!row) throw new LedgerError("Bank account not found", 404);
    return { id: row.id, accountId: row.account_id };
  }
  return { id: null, accountId: await accountIdByCode(db, companyId, fallbackCode) };
}

async function reverseJournalLines(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  journalId: string,
  memo: string,
): Promise<string> {
  const rev = await reverseJournal(db, ctx.companyId, journalId, { userId: ctx.userId, memo });
  return rev.number;
}

// ---------------------------------------------------------- invoice remaining

async function salesReturnSum(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total + tax_amount),0) AS total FROM sales_returns
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  return dec(r.rows[0]?.total ?? "0");
}

async function purchaseReturnSum(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total + tax_amount),0) AS total FROM purchase_returns
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  return dec(r.rows[0]?.total ?? "0");
}

async function dpAppliedSum(
  db: Queryable,
  companyId: string,
  kind: "SALES" | "PURCHASE",
  invoiceId: string,
): Promise<bigint> {
  const r = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM down_payment_applications
      WHERE company_id = $1 AND kind = $2 AND invoice_id = $3 AND status = 'POSTED'`,
    [companyId, kind, invoiceId],
  );
  return dec(r.rows[0]?.amount ?? "0");
}

async function dpAppliedForDp(
  db: Queryable,
  companyId: string,
  kind: "SALES" | "PURCHASE",
  downPaymentId: string,
): Promise<bigint> {
  const r = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM down_payment_applications
      WHERE company_id = $1 AND kind = $2 AND down_payment_id = $3 AND status = 'POSTED'`,
    [companyId, kind, downPaymentId],
  );
  return dec(r.rows[0]?.amount ?? "0");
}

export async function salesInvoiceRemaining(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const inv = await db.query<{ total: string; tax_amount: string }>(
    `SELECT total, tax_amount FROM sales_invoices WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId],
  );
  const row = inv.rows[0];
  if (!row) throw new LedgerError("Sales invoice not found", 404);
  const paid = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM sales_receipts
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const returns = await salesReturnSum(db, companyId, invoiceId);
  const applied = await dpAppliedSum(db, companyId, "SALES", invoiceId);
  return dec(row.total) + dec(row.tax_amount) - dec(paid.rows[0]?.amount ?? "0") - returns - applied;
}

export async function purchaseInvoiceRemaining(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const inv = await db.query<{ total: string; tax_amount: string }>(
    `SELECT total, tax_amount FROM purchase_invoices WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId],
  );
  const row = inv.rows[0];
  if (!row) throw new LedgerError("Purchase invoice not found", 404);
  const paid = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM purchase_payments
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const returns = await purchaseReturnSum(db, companyId, invoiceId);
  const applied = await dpAppliedSum(db, companyId, "PURCHASE", invoiceId);
  return dec(row.total) + dec(row.tax_amount) - dec(paid.rows[0]?.amount ?? "0") - returns - applied;
}

// ---------------------------------------------------------- down payments

interface DpRow {
  id: string; number: string; date: string; party_name: string; amount: string;
  bank_account_id: string | null; journal_id: string | null; status: string;
  memo: string; created_at: string; bank_name: string | null; applied: string;
}

function dpListQuery(kind: "SALES" | "PURCHASE") {
  const table = kind === "SALES" ? "sales_down_payments" : "purchase_down_payments";
  const party = kind === "SALES" ? "customer_name" : "supplier_name";
  return `SELECT t.id, t.number, t.date, t.${party} AS party_name, t.amount, t.bank_account_id,
                 ba.name AS bank_name, t.journal_id, t.status, t.memo, t.created_at,
                 COALESCE((SELECT SUM(a.amount) FROM down_payment_applications a
                            WHERE a.company_id = t.company_id AND a.kind = '${kind}'
                              AND a.down_payment_id = t.id AND a.status = 'POSTED'), 0) AS applied
            FROM ${table} t
            LEFT JOIN bank_accounts ba ON ba.id = t.bank_account_id`;
}

function mapDpRow(row: DpRow, kind: "SALES" | "PURCHASE") {
  const amount = dec(row.amount);
  const applied = dec(row.applied);
  const partyKey = kind === "SALES" ? "customer_name" : "supplier_name";
  const { party_name, applied: _applied, ...rest } = row;
  return {
    ...rest,
    [partyKey]: party_name,
    applied_amount: fmt(applied),
    remaining: fmt(amount - applied),
  };
}

async function createDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  body: { date: string; customerName?: string; supplierName?: string; amount: string | number; bankAccountId?: string; memo?: string },
) {
  const partyName = kind === "SALES" ? body?.customerName : body?.supplierName;
  if (!body?.date || !partyName) throw new LedgerError("date and name required", 400);
  const amount = positiveAmount(body.amount);

  const bank = await resolveBank(db, ctx.companyId, body.bankAccountId, "1100");
  const dpAccount = await accountIdByCode(db, ctx.companyId, kind === "SALES" ? "2130" : "1250");
  const table = kind === "SALES" ? "sales_down_payments" : "purchase_down_payments";
  const partyCol = kind === "SALES" ? "customer_name" : "supplier_name";
  const prefix = kind === "SALES" ? "SDP" : "PDP";
  const number = await nextNumber(db, ctx.companyId, prefix, table);
  const memo = body.memo ?? `Uang muka ${number}`;

  const lines =
    kind === "SALES"
      ? [
          { accountId: bank.accountId, debit: fmt(amount) },
          { accountId: dpAccount, credit: fmt(amount) },
        ]
      : [
          { accountId: dpAccount, debit: fmt(amount) },
          { accountId: bank.accountId, credit: fmt(amount) },
        ];
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo,
    source: number,
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO ${table} (id, company_id, number, date, ${partyCol}, amount, bank_account_id, journal_id, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'POSTED',$9)`,
    [id, ctx.companyId, number, body.date, partyName, fmt(amount), bank.id, journal.id, body.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: kind === "SALES" ? "sales_down_payment" : "purchase_down_payment",
    entityId: id,
    detail: { number, journal: journal.number, amount: fmt(amount) },
  });
  return {
    id,
    number,
    date: body.date,
    ...(kind === "SALES" ? { customerName: partyName } : { supplierName: partyName }),
    amount: fmt(amount),
    bankAccountId: bank.id,
    memo: body.memo ?? "",
    status: "POSTED",
    journalId: journal.id,
    journalNumber: journal.number,
  };
}

export async function createSalesDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date: string; customerName: string; amount: string | number; bankAccountId?: string; memo?: string },
) {
  return createDownPayment(db, ctx, "SALES", body);
}

export async function createPurchaseDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date: string; supplierName: string; amount: string | number; bankAccountId?: string; memo?: string },
) {
  return createDownPayment(db, ctx, "PURCHASE", body);
}

export async function listSalesDownPayments(db: Queryable, companyId: string) {
  const r = await db.query<DpRow>(`${dpListQuery("SALES")} WHERE t.company_id = $1 ORDER BY t.date DESC, t.number DESC`, [companyId]);
  return { data: r.rows.map((row) => mapDpRow(row, "SALES")) };
}

export async function listPurchaseDownPayments(db: Queryable, companyId: string) {
  const r = await db.query<DpRow>(`${dpListQuery("PURCHASE")} WHERE t.company_id = $1 ORDER BY t.date DESC, t.number DESC`, [companyId]);
  return { data: r.rows.map((row) => mapDpRow(row, "PURCHASE")) };
}

async function getDpDetail(db: Queryable, companyId: string, kind: "SALES" | "PURCHASE", id: string) {
  const r = await db.query<DpRow>(`${dpListQuery(kind)} WHERE t.id = $1 AND t.company_id = $2`, [id, companyId]);
  const row = r.rows[0];
  if (!row) {
    throw new LedgerError(kind === "SALES" ? "Sales down payment not found" : "Purchase down payment not found", 404);
  }
  const apps = await db.query(
    `SELECT a.id, j.number, a.kind, a.down_payment_id, a.invoice_id, a.date, a.amount,
            a.journal_id, a.status, a.created_at
       FROM down_payment_applications a
       LEFT JOIN journals j ON j.id = a.journal_id
      WHERE a.company_id = $1 AND a.kind = $2 AND a.down_payment_id = $3
      ORDER BY a.date, a.created_at`,
    [companyId, kind, id],
  );
  return { ...mapDpRow(row, kind), applications: apps.rows };
}

export async function getSalesDownPayment(db: Queryable, companyId: string, id: string) {
  return getDpDetail(db, companyId, "SALES", id);
}

export async function getPurchaseDownPayment(db: Queryable, companyId: string, id: string) {
  return getDpDetail(db, companyId, "PURCHASE", id);
}

async function voidDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  id: string,
) {
  const table = kind === "SALES" ? "sales_down_payments" : "purchase_down_payments";
  const r = await db.query<{ id: string; number: string; journal_id: string; status: string }>(
    `SELECT id, number, journal_id, status FROM ${table} WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const dp = r.rows[0];
  if (!dp) {
    throw new LedgerError(kind === "SALES" ? "Sales down payment not found" : "Purchase down payment not found", 404);
  }
  if (dp.status === "VOID") {
    throw new LedgerError(kind === "SALES" ? "Sales down payment already void" : "Purchase down payment already void", 400);
  }
  const applied = await dpAppliedForDp(db, ctx.companyId, kind, id);
  if (applied > 0n) throw new LedgerError("Down payment has applied amounts", 400);

  const revNumber = await reverseJournalLines(db, ctx, dp.journal_id, `Reversal of down payment ${dp.number}`);
  await db.query(`UPDATE ${table} SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: kind === "SALES" ? "sales_down_payment" : "purchase_down_payment",
    entityId: id,
    detail: { number: dp.number, reversal: revNumber },
  });
  return { id, number: dp.number, status: "VOID", reversalNumber: revNumber };
}

export async function voidSalesDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  return voidDownPayment(db, ctx, "SALES", id);
}

export async function voidPurchaseDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  return voidDownPayment(db, ctx, "PURCHASE", id);
}

async function applyDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  id: string,
  body: { invoiceId: string; date?: string; amount?: string | number },
) {
  if (!body?.invoiceId) throw new LedgerError("invoiceId required", 400);
  const table = kind === "SALES" ? "sales_down_payments" : "purchase_down_payments";
  const invTable = kind === "SALES" ? "sales_invoices" : "purchase_invoices";
  const dp = await db.query<{ id: string; number: string; date: string; amount: string; status: string }>(
    `SELECT id, number, date, amount, status FROM ${table} WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const dpRow = dp.rows[0];
  if (!dpRow) {
    throw new LedgerError(kind === "SALES" ? "Sales down payment not found" : "Purchase down payment not found", 404);
  }
  if (dpRow.status !== "POSTED") throw new LedgerError("Down payment is not POSTED", 400);

  const inv = await db.query<{ id: string; status: string }>(
    `SELECT id, status FROM ${invTable} WHERE id = $1 AND company_id = $2`,
    [body.invoiceId, ctx.companyId],
  );
  const invRow = inv.rows[0];
  if (!invRow) {
    throw new LedgerError(kind === "SALES" ? "Sales invoice not found" : "Purchase invoice not found", 404);
  }
  if (invRow.status !== "POSTED" && invRow.status !== "PAID") {
    throw new LedgerError("Invoice is not POSTED", 400);
  }

  const dpApplied = await dpAppliedForDp(db, ctx.companyId, kind, id);
  const dpRemaining = dec(dpRow.amount) - dpApplied;
  const invRemaining =
    kind === "SALES"
      ? await salesInvoiceRemaining(db, ctx.companyId, body.invoiceId)
      : await purchaseInvoiceRemaining(db, ctx.companyId, body.invoiceId);

  let amount: bigint;
  if (body.amount === undefined || body.amount === null || body.amount === "") {
    amount = dpRemaining < invRemaining ? dpRemaining : invRemaining;
    if (amount <= 0n) throw new LedgerError("Amount exceeds invoice remaining", 400);
  } else {
    amount = positiveAmount(body.amount);
    if (amount > dpRemaining) throw new LedgerError("Amount exceeds down payment remaining", 400);
    if (amount > invRemaining) throw new LedgerError("Amount exceeds invoice remaining", 400);
  }

  const date = body.date ?? dpRow.date;
  const dpAccount = await accountIdByCode(db, ctx.companyId, kind === "SALES" ? "2130" : "1250");
  const controlAccount = await accountIdByCode(db, ctx.companyId, kind === "SALES" ? "1200" : "2100");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: `Aplikasi uang muka ${dpRow.number} ke ${body.invoiceId}`,
    source: "APP",
    userId: ctx.userId,
    lines:
      kind === "SALES"
        ? [
            { accountId: dpAccount, debit: fmt(amount) },
            { accountId: controlAccount, credit: fmt(amount) },
          ]
        : [
            { accountId: controlAccount, debit: fmt(amount) },
            { accountId: dpAccount, credit: fmt(amount) },
          ],
  });

  const appId = randomUUID();
  await db.query(
    `INSERT INTO down_payment_applications
       (id, company_id, kind, down_payment_id, invoice_id, date, amount, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'POSTED')`,
    [appId, ctx.companyId, kind, id, body.invoiceId, date, fmt(amount), journal.id],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "APPLY",
    entity: "down_payment_application",
    entityId: appId,
    detail: { number: journal.number, kind, downPayment: dpRow.number, amount: fmt(amount) },
  });
  return {
    id: appId,
    number: journal.number,
    kind,
    downPaymentId: id,
    invoiceId: body.invoiceId,
    date,
    amount: fmt(amount),
    status: "POSTED",
    journalId: journal.id,
    journalNumber: journal.number,
    downPaymentRemaining: fmt(dpRemaining - amount),
    invoiceRemaining: fmt(invRemaining - amount),
  };
}

export async function applySalesDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { invoiceId: string; date?: string; amount?: string | number },
) {
  return applyDownPayment(db, ctx, "SALES", id, body);
}

export async function applyPurchaseDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { invoiceId: string; date?: string; amount?: string | number },
) {
  return applyDownPayment(db, ctx, "PURCHASE", id, body);
}

// ---------------------------------------------------------- returns

interface ReturnLineInput {
  description?: string;
  qty: string | number;
  unitPrice: string | number;
}

function normalizeReturnLines(lines: ReturnLineInput[] | undefined) {
  if (!Array.isArray(lines) || lines.length === 0) throw new LedgerError("lines required", 400);
  return lines.map((l, i) => {
    if (!l) throw new LedgerError(`line ${i + 1} invalid`, 400);
    const qty = positive(l.qty, "qty");
    const unitPrice = positive(l.unitPrice, "unitPrice");
    const amount = mulAmount(qty, unitPrice);
    return { description: String(l.description ?? ""), qty, unitPrice, amount };
  });
}

async function createReturn(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  body: {
    invoiceId: string; date: string; lines: ReturnLineInput[];
    taxAmount?: string | number; refundBankAccountId?: string; memo?: string; refNo?: string;
  },
) {
  if (!body?.invoiceId || !body?.date) throw new LedgerError("invoiceId and date required", 400);
  const invTable = kind === "SALES" ? "sales_invoices" : "purchase_invoices";
  const inv = await db.query<{
    id: string; number: string; status: string; customer_name?: string; supplier_name?: string;
  }>(
    `SELECT * FROM ${invTable} WHERE id = $1 AND company_id = $2`,
    [body.invoiceId, ctx.companyId],
  );
  const invRow = inv.rows[0];
  if (!invRow) {
    throw new LedgerError(kind === "SALES" ? "Sales invoice not found" : "Purchase invoice not found", 404);
  }
  if (invRow.status !== "POSTED" && invRow.status !== "PAID") {
    throw new LedgerError("Invoice is not POSTED", 400);
  }

  const lines = normalizeReturnLines(body.lines);
  const total = lines.reduce((acc, l) => acc + l.amount, 0n);
  let tax = 0n;
  if (body.taxAmount !== undefined && body.taxAmount !== null && body.taxAmount !== "") {
    tax = dec(body.taxAmount);
    if (tax < 0n) throw new LedgerError("taxAmount cannot be negative", 400);
  }
  if (total + tax <= 0n) throw new LedgerError("Return total must be greater than 0", 400);

  const remaining =
    kind === "SALES"
      ? await salesInvoiceRemaining(db, ctx.companyId, body.invoiceId)
      : await purchaseInvoiceRemaining(db, ctx.companyId, body.invoiceId);
  if (total + tax > remaining) throw new LedgerError("Return exceeds invoice remaining", 400);

  const refund = body.refundBankAccountId
    ? await resolveBank(db, ctx.companyId, body.refundBankAccountId, "1100")
    : null;

  const table = kind === "SALES" ? "sales_returns" : "purchase_returns";
  const partyCol = kind === "SALES" ? "customer_name" : "supplier_name";
  const partyName = (kind === "SALES" ? invRow.customer_name : invRow.supplier_name) ?? "";
  const prefix = kind === "SALES" ? "SR" : "PR";
  const number = await nextNumber(db, ctx.companyId, prefix, table);

  let journalLines: { accountId: string; debit?: string; credit?: string }[];
  if (kind === "SALES") {
    const revenue = await accountIdByCode(db, ctx.companyId, "4100");
    const vatOut = await accountIdByCode(db, ctx.companyId, "2110");
    const creditAccount = refund ? refund.accountId : await accountIdByCode(db, ctx.companyId, "1200");
    journalLines = [{ accountId: revenue, debit: fmt(total) }];
    if (tax > 0n) journalLines.push({ accountId: vatOut, debit: fmt(tax) });
    journalLines.push({ accountId: creditAccount, credit: fmt(total + tax) });
  } else {
    const inventory = await accountIdByCode(db, ctx.companyId, "1300");
    const vatIn = await accountIdByCode(db, ctx.companyId, "1150");
    const debitAccount = refund ? refund.accountId : await accountIdByCode(db, ctx.companyId, "2100");
    journalLines = [{ accountId: debitAccount, debit: fmt(total + tax) }];
    journalLines.push({ accountId: inventory, credit: fmt(total) });
    if (tax > 0n) journalLines.push({ accountId: vatIn, credit: fmt(tax) });
  }

  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo ?? `Retur ${kind === "SALES" ? "penjualan" : "pembelian"} ${number}`,
    source: prefix,
    userId: ctx.userId,
    lines: journalLines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO ${table}
       (id, company_id, number, date, invoice_id, ${partyCol}, ref_no, total, tax_amount,
        refund_bank_account_id, journal_id, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'POSTED',$12)`,
    [
      id, ctx.companyId, number, body.date, body.invoiceId, partyName, body.refNo ?? "",
      fmt(total), fmt(tax), refund?.id ?? null, journal.id, body.memo ?? "",
    ],
  );
  const lineTable = kind === "SALES" ? "sales_return_lines" : "purchase_return_lines";
  for (const l of lines) {
    await db.query(
      `INSERT INTO ${lineTable} (id, company_id, return_id, description, qty, unit_price, amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: kind === "SALES" ? "sales_return" : "purchase_return",
    entityId: id,
    detail: { number, journal: journal.number, total: fmt(total), tax: fmt(tax) },
  });
  return {
    id,
    number,
    date: body.date,
    invoiceId: body.invoiceId,
    ...(kind === "SALES" ? { customerName: partyName } : { supplierName: partyName }),
    refNo: body.refNo ?? "",
    total: fmt(total),
    taxAmount: fmt(tax),
    totalReturn: fmt(total + tax),
    refundBankAccountId: refund?.id ?? null,
    memo: body.memo ?? "",
    status: "POSTED",
    journalId: journal.id,
    journalNumber: journal.number,
    lines: lines.map((l) => ({
      description: l.description,
      qty: fmt(l.qty),
      unit_price: fmt(l.unitPrice),
      amount: fmt(l.amount),
    })),
  };
}

export async function createSalesReturn(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    invoiceId: string; date: string; lines: ReturnLineInput[];
    taxAmount?: string | number; refundBankAccountId?: string; memo?: string; refNo?: string;
  },
) {
  return createReturn(db, ctx, "SALES", body);
}

export async function createPurchaseReturn(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    invoiceId: string; date: string; lines: ReturnLineInput[];
    taxAmount?: string | number; refundBankAccountId?: string; memo?: string; refNo?: string;
  },
) {
  return createReturn(db, ctx, "PURCHASE", body);
}

async function listReturns(
  db: Queryable,
  companyId: string,
  kind: "SALES" | "PURCHASE",
  invoiceId?: string,
) {
  const table = kind === "SALES" ? "sales_returns" : "purchase_returns";
  const invTable = kind === "SALES" ? "sales_invoices" : "purchase_invoices";
  const params: unknown[] = [companyId];
  let where = "r.company_id = $1";
  if (invoiceId) {
    params.push(invoiceId);
    where += ` AND r.invoice_id = $${params.length}`;
  }
  const r = await db.query(
    `SELECT r.id, r.number, r.date, r.invoice_id, i.number AS invoice_number,
            r.${kind === "SALES" ? "customer_name" : "supplier_name"}, r.ref_no,
            r.total, r.tax_amount, r.refund_bank_account_id, r.journal_id, r.status,
            r.memo, r.created_at
       FROM ${table} r
       LEFT JOIN ${invTable} i ON i.id = r.invoice_id
      WHERE ${where}
      ORDER BY r.date DESC, r.number DESC`,
    params,
  );
  return { data: r.rows };
}

export async function listSalesReturns(db: Queryable, companyId: string, invoiceId?: string) {
  return listReturns(db, companyId, "SALES", invoiceId);
}

export async function listPurchaseReturns(db: Queryable, companyId: string, invoiceId?: string) {
  return listReturns(db, companyId, "PURCHASE", invoiceId);
}

async function getReturnDetail(
  db: Queryable,
  companyId: string,
  kind: "SALES" | "PURCHASE",
  id: string,
) {
  const table = kind === "SALES" ? "sales_returns" : "purchase_returns";
  const lineTable = kind === "SALES" ? "sales_return_lines" : "purchase_return_lines";
  const r = await db.query(
    `SELECT r.* FROM ${table} r WHERE r.id = $1 AND r.company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) {
    throw new LedgerError(kind === "SALES" ? "Sales return not found" : "Purchase return not found", 404);
  }
  const lines = await db.query(
    `SELECT id, description, qty, unit_price, amount FROM ${lineTable}
      WHERE return_id = $1 AND company_id = $2 ORDER BY id`,
    [id, companyId],
  );
  return { ...row, lines: lines.rows };
}

export async function getSalesReturn(db: Queryable, companyId: string, id: string) {
  return getReturnDetail(db, companyId, "SALES", id);
}

export async function getPurchaseReturn(db: Queryable, companyId: string, id: string) {
  return getReturnDetail(db, companyId, "PURCHASE", id);
}

async function voidReturn(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  id: string,
) {
  const table = kind === "SALES" ? "sales_returns" : "purchase_returns";
  const r = await db.query<{ id: string; number: string; journal_id: string; status: string }>(
    `SELECT id, number, journal_id, status FROM ${table} WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = r.rows[0];
  if (!row) {
    throw new LedgerError(kind === "SALES" ? "Sales return not found" : "Purchase return not found", 404);
  }
  if (row.status === "VOID") {
    throw new LedgerError(kind === "SALES" ? "Sales return already void" : "Purchase return already void", 400);
  }
  const revNumber = await reverseJournalLines(db, ctx, row.journal_id, `Reversal of return ${row.number}`);
  await db.query(`UPDATE ${table} SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: kind === "SALES" ? "sales_return" : "purchase_return",
    entityId: id,
    detail: { number: row.number, reversal: revNumber },
  });
  return { id, number: row.number, status: "VOID", reversalNumber: revNumber };
}

export async function voidSalesReturn(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  return voidReturn(db, ctx, "SALES", id);
}

export async function voidPurchaseReturn(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  return voidReturn(db, ctx, "PURCHASE", id);
}
