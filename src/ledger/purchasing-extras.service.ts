// F39: Pembelian sisa - Perintah Pembayaran, Transfer Pemasok, Klaim Pemasok,
// dilunasi pihak ketiga, PPN impor valas.
// language: TypeScript, file: src/ledger/purchasing-extras.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import { createPurchasePayment, createPurchaseOrder, payableAccountId, paymentClearingAccountId } from "./purchasing.service.js";
import { stockMinimumReport } from "./inventory.service.js";

const SCALE = 10000n;

function mulAmount(a: bigint, b: bigint): bigint {
  const p = a * b;
  return p >= 0n ? p / SCALE : -((-p) / SCALE);
}

// b adalah persentase (mis. 11 = 11%), bukan pecahan.
function percentOf(amount: bigint, percent: bigint): bigint {
  return mulAmount(amount, percent) / 100n;
}

function requiredDate(v: unknown, label = "date"): string {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new LedgerError(`${label} required (YYYY-MM-DD)`, 400);
  return s;
}

function positiveAmount(v: unknown, label = "amount"): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} must be positive`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be positive`, 400);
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

async function mirrorJournal(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  journalId: string | null,
  memo: string,
) {
  if (!journalId) return;
  const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1`,
    [journalId],
  );
  await postJournal(db, {
    companyId: ctx.companyId,
    date: new Date().toISOString().slice(0, 10),
    memo,
    source: "JV",
    userId: ctx.userId,
    lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
  });
}

async function getInvoice(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{ id: string; number: string; total: string; tax_amount: string; status: string }>(
    `SELECT id, number, total, tax_amount, status FROM purchase_invoices WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Purchase invoice not found", 404);
  if (r.rows[0].status === "VOID") throw new LedgerError("Purchase invoice is VOID", 400);
  return r.rows[0];
}

async function invoiceRemaining(
  db: Queryable,
  companyId: string,
  invoice: { id: string; total: string; tax_amount: string },
): Promise<bigint> {
  const payable = dec(invoice.total) + dec(invoice.tax_amount);
  const p = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM purchase_payments
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoice.id],
  );
  const tp = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM third_party_payments
      WHERE company_id = $1 AND purchase_invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoice.id],
  );
  const cl = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM supplier_claims
      WHERE company_id = $1 AND purchase_invoice_id = $2 AND status = 'POSTED'
        AND settlement = 'AP_REDUCTION'`,
    [companyId, invoice.id],
  );
  const ret = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total + tax_amount - exchange_total - exchange_tax_amount),0) AS total
       FROM purchase_returns WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoice.id],
  );
  const app = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM down_payment_applications
      WHERE company_id = $1 AND kind = 'PURCHASE' AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoice.id],
  );
  const retApp = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM return_applications
      WHERE company_id = $1 AND kind = 'PURCHASE' AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoice.id],
  );
  return (
    payable -
    dec(p.rows[0]?.amount ?? "0") -
    dec(tp.rows[0]?.amount ?? "0") -
    dec(cl.rows[0]?.amount ?? "0") -
    dec(ret.rows[0]?.total ?? "0") -
    dec(app.rows[0]?.amount ?? "0") -
    dec(retApp.rows[0]?.amount ?? "0")
  );
}

async function bankAccountInfo(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{ id: string; account_id: string; name: string }>(
    `SELECT id, account_id, name FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Bank account not found", 404);
  return r.rows[0];
}

// ------------------------------------------------------------ Perintah Pembayaran

interface PaymentOrderRow {
  id: string;
  number: string;
  date: string;
  supplier_name: string;
  bank_account_id: string | null;
  memo: string;
  status: string;
  journal_id: string | null;
  created_at: string;
}

const PO_SELECT = `SELECT id, number, date, supplier_name, bank_account_id, memo, status, journal_id, created_at
                      FROM payment_orders`;

async function mapPaymentOrder(db: Queryable, companyId: string, r: PaymentOrderRow) {
  const lines = await db.query<{
    id: string;
    purchase_invoice_id: string;
    amount: string;
    invoice_number: string | null;
  }>(
    `SELECT l.id, l.purchase_invoice_id, l.amount, pi.number AS invoice_number
       FROM payment_order_lines l
       LEFT JOIN purchase_invoices pi ON pi.id = l.purchase_invoice_id
      WHERE l.payment_order_id = $1 AND l.company_id = $2 ORDER BY l.id`,
    [r.id, companyId],
  );
  return {
    id: r.id,
    number: r.number,
    date: String(r.date).slice(0, 10),
    supplierName: r.supplier_name,
    bankAccountId: r.bank_account_id ?? null,
    memo: r.memo,
    status: r.status,
    journalId: r.journal_id ?? null,
    lines: lines.rows.map((l) => ({
      id: l.id,
      purchaseInvoiceId: l.purchase_invoice_id,
      invoiceNumber: l.invoice_number,
      amount: l.amount,
    })),
    total: fmt(lines.rows.reduce((acc, l) => acc + dec(l.amount), 0n)),
    createdAt: r.created_at,
  };
}

export async function listPaymentOrders(db: Queryable, companyId: string) {
  const r = await db.query<PaymentOrderRow>(
    `${PO_SELECT} WHERE company_id = $1 ORDER BY date DESC, number DESC`,
    [companyId],
  );
  const data = [];
  for (const row of r.rows) data.push(await mapPaymentOrder(db, companyId, row));
  return { data };
}

export async function getPaymentOrder(db: Queryable, companyId: string, id: string) {
  const r = await db.query<PaymentOrderRow>(
    `${PO_SELECT} WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Payment order not found", 404);
  return mapPaymentOrder(db, companyId, r.rows[0]);
}

export async function createPaymentOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    supplierName?: string;
    bankAccountId?: string;
    memo?: string;
    lines?: { purchaseInvoiceId?: string; amount?: string | number }[];
  },
) {
  const date = requiredDate(body?.date);
  const supplierName = String(body?.supplierName ?? "").trim();
  const linesIn = Array.isArray(body?.lines) ? body.lines : [];
  if (!linesIn.length) throw new LedgerError("lines required", 400);
  if (body?.bankAccountId) await bankAccountInfo(db, ctx.companyId, body.bankAccountId);

  const resolved: { purchaseInvoiceId: string; amount: bigint }[] = [];
  for (const l of linesIn) {
    if (!l?.purchaseInvoiceId) throw new LedgerError("purchaseInvoiceId required", 400);
    const inv = await getInvoice(db, ctx.companyId, l.purchaseInvoiceId);
    const amount = positiveAmount(l.amount);
    const remaining = await invoiceRemaining(db, ctx.companyId, inv);
    if (amount > remaining) {
      throw new LedgerError(`Payment order amount exceeds remaining balance of invoice ${inv.number}`, 400);
    }
    resolved.push({ purchaseInvoiceId: inv.id, amount });
  }

  const id = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "PYO", "payment_orders", undefined, ctx.userId);
  const memo = String(body?.memo ?? `Perintah pembayaran ${number}`);
  await db.query(
    `INSERT INTO payment_orders (id, company_id, number, date, supplier_name, bank_account_id, memo, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'OPEN')`,
    [id, ctx.companyId, number, date, supplierName, body?.bankAccountId ?? null, memo],
  );
  for (const l of resolved) {
    await db.query(
      `INSERT INTO payment_order_lines (id, company_id, payment_order_id, purchase_invoice_id, amount)
       VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), ctx.companyId, id, l.purchaseInvoiceId, fmt(l.amount)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "payment_order.create",
    entity: "payment_order",
    entityId: id,
    detail: { number, lines: resolved.length },
  });
  return getPaymentOrder(db, ctx.companyId, id);
}

export async function approvePaymentOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ number: string; date: string | Date; status: string }>(
    `SELECT number, date, status FROM payment_orders WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("Payment order not found", 404);
  if (r.rows[0].status !== "OPEN") throw new LedgerError(`Payment order is ${r.rows[0].status}`, 400);
  const lines = await db.query<{ amount: string }>(
    `SELECT amount FROM payment_order_lines WHERE payment_order_id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const total = lines.rows.reduce((acc, l) => acc + dec(l.amount), 0n);
  const apAccount = await payableAccountId(db, ctx.companyId);
  const clearingAccount = await paymentClearingAccountId(db, ctx.companyId);
  const date = r.rows[0].date instanceof Date
    ? r.rows[0].date.toISOString().slice(0, 10)
    : String(r.rows[0].date).slice(0, 10);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: `Perintah pembayaran ${r.rows[0].number}`,
    source: "PYO",
    userId: ctx.userId,
    lines: [
      { accountId: apAccount, debit: fmt(total) },
      { accountId: clearingAccount, credit: fmt(total) },
    ],
  });
  await db.query(
    `UPDATE payment_orders SET status = 'APPROVED', journal_id = $3 WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId, journal.id],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "payment_order.approve",
    entity: "payment_order",
    entityId: id,
    detail: { number: r.rows[0].number, journal: journal.number, total: fmt(total) },
  });
  return getPaymentOrder(db, ctx.companyId, id);
}

export async function voidPaymentOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ status: string; number: string; journal_id: string | null; date: string | Date }>(
    `SELECT status, number, journal_id, date FROM payment_orders WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("Payment order not found", 404);
  if (r.rows[0].status !== "OPEN" && r.rows[0].status !== "APPROVED") {
    throw new LedgerError(`Payment order is ${r.rows[0].status}`, 400);
  }
  let reversalNumber: string | null = null;
  if (r.rows[0].journal_id) {
    // Mirror lines instead of reverseJournal(): that helper marks the original journal VOID,
    // dropping it from reports while leaving the reversal posted (reports filter status = 'POSTED').
    const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
      `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1`,
      [r.rows[0].journal_id],
    );
    const date = r.rows[0].date instanceof Date
      ? r.rows[0].date.toISOString().slice(0, 10)
      : String(r.rows[0].date).slice(0, 10);
    const rev = await postJournal(db, {
      companyId: ctx.companyId,
      date,
      memo: `Reversal of payment order ${r.rows[0].number}`,
      source: "JV",
      userId: ctx.userId,
      lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
    });
    reversalNumber = rev.number;
  }
  await db.query(
    `UPDATE payment_orders SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "payment_order.void",
    entity: "payment_order",
    entityId: id,
    detail: { number: r.rows[0].number, reversal: reversalNumber },
  });
  return getPaymentOrder(db, ctx.companyId, id);
}

// ------------------------------------------------------------ Transfer Pemasok

interface TransferRow {
  id: string; number: string; date: string; payment_order_id: string | null;
  purchase_invoice_id: string; bank_account_id: string; amount: string; reference: string;
  memo: string; purchase_payment_id: string | null; journal_id: string | null; status: string;
  created_at: string;
}

const TRANSFER_SELECT = `SELECT id, number, date, payment_order_id, purchase_invoice_id, bank_account_id,
                                  amount, reference, memo, purchase_payment_id, journal_id, status, created_at
                             FROM supplier_transfers`;

function mapTransfer(r: TransferRow) {
  return {
    id: r.id,
    number: r.number,
    date: String(r.date).slice(0, 10),
    paymentOrderId: r.payment_order_id ?? null,
    purchaseInvoiceId: r.purchase_invoice_id,
    bankAccountId: r.bank_account_id,
    amount: r.amount,
    reference: r.reference,
    memo: r.memo,
    purchasePaymentId: r.purchase_payment_id ?? null,
    journalId: r.journal_id ?? null,
    status: r.status,
    createdAt: r.created_at,
  };
}

export async function listSupplierTransfers(db: Queryable, companyId: string) {
  const r = await db.query<TransferRow>(
    `${TRANSFER_SELECT} WHERE company_id = $1 ORDER BY date DESC, number DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapTransfer) };
}

export async function createSupplierTransfer(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    paymentOrderId?: string;
    purchaseInvoiceId?: string;
    bankAccountId?: string;
    amount?: string | number;
    reference?: string;
    memo?: string;
  },
) {
  const date = requiredDate(body?.date);
  const bank = await bankAccountInfo(db, ctx.companyId, String(body?.bankAccountId ?? ""));
  const reference = String(body?.reference ?? "").trim();
  const created: Record<string, unknown>[] = [];

  if (body?.paymentOrderId) {
    const po = await db.query<PaymentOrderRow>(
      `${PO_SELECT} WHERE id = $1 AND company_id = $2`,
      [body.paymentOrderId, ctx.companyId],
    );
    if (!po.rows.length) throw new LedgerError("Payment order not found", 404);
    if (po.rows[0].status !== "APPROVED") {
      throw new LedgerError(`Payment order must be APPROVED (current: ${po.rows[0].status})`, 400);
    }
    const clearingAccount = await paymentClearingAccountId(db, ctx.companyId);
    const lines = await db.query<{ purchase_invoice_id: string; amount: string }>(
      `SELECT purchase_invoice_id, amount FROM payment_order_lines
        WHERE payment_order_id = $1 AND company_id = $2 ORDER BY id`,
      [body.paymentOrderId, ctx.companyId],
    );
    for (const l of lines.rows) {
      const inv = await getInvoice(db, ctx.companyId, l.purchase_invoice_id);
      const remaining = await invoiceRemaining(db, ctx.companyId, inv);
      const amount = dec(l.amount);
      if (amount > remaining) {
        throw new LedgerError(`Transfer amount exceeds remaining balance of invoice ${inv.number}`, 400);
      }
      const payment = await createPurchasePayment(db, ctx, {
        invoiceId: inv.id,
        bankAccountId: bank.id,
        date,
        amount: fmt(amount),
        memo: body?.memo ?? `Transfer pemasok ${po.rows[0].number}`,
        debitAccountId: clearingAccount,
      });
      const trId = randomUUID();
      const number = await nextNumber(db, ctx.companyId, "SPT", "supplier_transfers", undefined, ctx.userId);
      await db.query(
        `INSERT INTO supplier_transfers
           (id, company_id, number, date, payment_order_id, purchase_invoice_id, bank_account_id,
            amount, reference, memo, purchase_payment_id, journal_id, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'POSTED')`,
        [
          trId, ctx.companyId, number, date, body.paymentOrderId, inv.id, bank.id,
          fmt(amount), reference, body?.memo ?? "", payment.id, payment.journalId,
        ],
      );
      created.push({ id: trId, number, amount: fmt(amount), invoiceId: inv.id, paymentNumber: payment.number });
    }
    await db.query(
      `UPDATE payment_orders SET status = 'PAID' WHERE id = $1 AND company_id = $2`,
      [body.paymentOrderId, ctx.companyId],
    );
    await audit(db, {
      companyId: ctx.companyId,
      userId: ctx.userId,
      action: "supplier_transfer.create",
      entity: "supplier_transfer",
      entityId: body.paymentOrderId,
      detail: { transfers: created.length },
    });
    return { paymentOrderId: body.paymentOrderId, paymentOrderStatus: "PAID", transfers: created };
  }

  if (!body?.purchaseInvoiceId) throw new LedgerError("paymentOrderId or purchaseInvoiceId required", 400);
  const inv = await getInvoice(db, ctx.companyId, body.purchaseInvoiceId);
  const amount = positiveAmount(body.amount);
  const remaining = await invoiceRemaining(db, ctx.companyId, inv);
  if (amount > remaining) {
    throw new LedgerError(`Transfer amount exceeds remaining balance of invoice ${inv.number}`, 400);
  }
  const payment = await createPurchasePayment(db, ctx, {
    invoiceId: inv.id,
    bankAccountId: bank.id,
    date,
    amount: fmt(amount),
    memo: body?.memo ?? `Transfer pemasok ${inv.number}`,
  });
  const trId = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "SPT", "supplier_transfers", undefined, ctx.userId);
  await db.query(
    `INSERT INTO supplier_transfers
       (id, company_id, number, date, payment_order_id, purchase_invoice_id, bank_account_id,
        amount, reference, memo, purchase_payment_id, journal_id, status)
     VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,'POSTED')`,
    [
      trId, ctx.companyId, number, date, inv.id, bank.id,
      fmt(amount), reference, body?.memo ?? "", payment.id, payment.journalId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "supplier_transfer.create",
    entity: "supplier_transfer",
    entityId: trId,
    detail: { number, amount: fmt(amount) },
  });
  return { id: trId, number, amount: fmt(amount), invoiceId: inv.id, paymentNumber: payment.number };
}

// ------------------------------------------------------------ Klaim Pemasok

interface ClaimRow {
  id: string; number: string; date: string; supplier_name: string; purchase_invoice_id: string | null;
  item_id: string | null; description: string; qty: string; amount: string; settlement: string;
  memo: string; journal_id: string | null; status: string; created_at: string;
}

const CLAIM_SELECT = `SELECT id, number, date, supplier_name, purchase_invoice_id, item_id, description,
                              qty, amount, settlement, memo, journal_id, status, created_at
                         FROM supplier_claims`;

function mapClaim(r: ClaimRow) {
  return {
    id: r.id,
    number: r.number,
    date: String(r.date).slice(0, 10),
    supplierName: r.supplier_name,
    purchaseInvoiceId: r.purchase_invoice_id ?? null,
    itemId: r.item_id ?? null,
    description: r.description,
    qty: r.qty,
    amount: r.amount,
    settlement: r.settlement,
    memo: r.memo,
    journalId: r.journal_id ?? null,
    status: r.status,
    createdAt: r.created_at,
  };
}

export async function listSupplierClaims(db: Queryable, companyId: string) {
  const r = await db.query<ClaimRow>(
    `${CLAIM_SELECT} WHERE company_id = $1 ORDER BY date DESC, number DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapClaim) };
}

export async function getSupplierClaim(db: Queryable, companyId: string, id: string) {
  const r = await db.query<ClaimRow>(`${CLAIM_SELECT} WHERE id = $1 AND company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Supplier claim not found", 404);
  return mapClaim(r.rows[0]);
}

export async function createSupplierClaim(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    supplierName?: string;
    purchaseInvoiceId?: string;
    itemId?: string;
    description?: string;
    qty?: string | number;
    amount?: string | number;
    settlement?: string;
    memo?: string;
  },
) {
  const date = requiredDate(body?.date);
  const supplierName = String(body?.supplierName ?? "").trim();
  if (!supplierName) throw new LedgerError("supplierName required", 400);
  const amount = positiveAmount(body?.amount);
  const settlement = body?.settlement === "CASH_REFUND" ? "CASH_REFUND" : "AP_REDUCTION";
  const qty =
    body?.qty === undefined || body?.qty === null || body?.qty === ""
      ? 0n
      : dec(body.qty as string | number);
  if (qty < 0n) throw new LedgerError("qty must be non-negative", 400);

  if (body?.purchaseInvoiceId) {
    const inv = await getInvoice(db, ctx.companyId, body.purchaseInvoiceId);
    if (settlement === "AP_REDUCTION") {
      const remaining = await invoiceRemaining(db, ctx.companyId, inv);
      if (amount > remaining) {
        throw new LedgerError(`Claim amount exceeds remaining balance of invoice ${inv.number}`, 400);
      }
    }
  }

  const id = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "SCL", "supplier_claims", undefined, ctx.userId);
  const memo = String(body?.memo ?? `Klaim pemasok ${number}`);
  const apAccount = await accountIdByCode(db, ctx.companyId, "2100");
  const invAccount = await accountIdByCode(db, ctx.companyId, "1300");
  const creditAccount =
    settlement === "CASH_REFUND" ? await accountIdByCode(db, ctx.companyId, "1100") : apAccount;
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: "JV",
    userId: ctx.userId,
    lines: [
      { accountId: creditAccount, debit: fmt(amount) },
      { accountId: invAccount, credit: fmt(amount) },
    ],
  });
  await db.query(
    `INSERT INTO supplier_claims
       (id, company_id, number, date, supplier_name, purchase_invoice_id, item_id, description,
        qty, amount, settlement, memo, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'POSTED')`,
    [
      id, ctx.companyId, number, date, supplierName, body?.purchaseInvoiceId ?? null,
      body?.itemId ?? null, String(body?.description ?? "").trim(), fmt(qty), fmt(amount),
      settlement, memo, journal.id,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "supplier_claim.create",
    entity: "supplier_claim",
    entityId: id,
    detail: { number, amount: fmt(amount), settlement },
  });
  return getSupplierClaim(db, ctx.companyId, id);
}

export async function voidSupplierClaim(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await getSupplierClaim(db, ctx.companyId, id);
  if (row.status === "VOID") throw new LedgerError("Supplier claim already void", 400);
  await mirrorJournal(db, ctx, row.journalId, `Void klaim pemasok ${row.number}`);
  await db.query(
    `UPDATE supplier_claims SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "supplier_claim.void",
    entity: "supplier_claim",
    entityId: id,
    detail: { number: row.number },
  });
  return getSupplierClaim(db, ctx.companyId, id);
}

// ------------------------------------------------------------ Dilunasi Pihak Ketiga

interface ThirdPartyRow {
  id: string; number: string; date: string; purchase_invoice_id: string; party_name: string;
  amount: string; memo: string; journal_id: string | null; status: string; created_at: string;
}

const TP_SELECT = `SELECT id, number, date, purchase_invoice_id, party_name, amount, memo,
                           journal_id, status, created_at FROM third_party_payments`;

function mapThirdParty(r: ThirdPartyRow) {
  return {
    id: r.id,
    number: r.number,
    date: String(r.date).slice(0, 10),
    purchaseInvoiceId: r.purchase_invoice_id,
    partyName: r.party_name,
    amount: r.amount,
    memo: r.memo,
    journalId: r.journal_id ?? null,
    status: r.status,
    createdAt: r.created_at,
  };
}

export async function listThirdPartyPayments(db: Queryable, companyId: string) {
  const r = await db.query<ThirdPartyRow>(
    `${TP_SELECT} WHERE company_id = $1 ORDER BY date DESC, number DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapThirdParty) };
}

export async function createThirdPartyPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    purchaseInvoiceId?: string;
    partyName?: string;
    amount?: string | number;
    memo?: string;
  },
) {
  const date = requiredDate(body?.date);
  if (!body?.purchaseInvoiceId) throw new LedgerError("purchaseInvoiceId required", 400);
  const partyName = String(body?.partyName ?? "").trim();
  if (!partyName) throw new LedgerError("partyName required", 400);
  const inv = await getInvoice(db, ctx.companyId, body.purchaseInvoiceId);
  const amount = positiveAmount(body?.amount);
  const remaining = await invoiceRemaining(db, ctx.companyId, inv);
  if (amount > remaining) {
    throw new LedgerError(`Amount exceeds remaining balance of invoice ${inv.number}`, 400);
  }
  const apAccount = await accountIdByCode(db, ctx.companyId, "2100");
  const payableAccount = await accountIdByCode(db, ctx.companyId, "2160");
  const id = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "TPP", "third_party_payments", undefined, ctx.userId);
  const memo = String(body?.memo ?? `Dilunasi pihak ketiga ${partyName} untuk ${inv.number}`);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: "JV",
    userId: ctx.userId,
    lines: [
      { accountId: apAccount, debit: fmt(amount) },
      { accountId: payableAccount, credit: fmt(amount) },
    ],
  });
  await db.query(
    `INSERT INTO third_party_payments
       (id, company_id, number, date, purchase_invoice_id, party_name, amount, memo, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'POSTED')`,
    [id, ctx.companyId, number, date, inv.id, partyName, fmt(amount), memo, journal.id],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "third_party_payment.create",
    entity: "third_party_payment",
    entityId: id,
    detail: { number, amount: fmt(amount), partyName },
  });
  const r = await db.query<ThirdPartyRow>(`${TP_SELECT} WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  return mapThirdParty(r.rows[0]);
}

export async function voidThirdPartyPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<ThirdPartyRow>(`${TP_SELECT} WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  if (!r.rows.length) throw new LedgerError("Third party payment not found", 404);
  if (r.rows[0].status === "VOID") throw new LedgerError("Third party payment already void", 400);
  await mirrorJournal(db, ctx, r.rows[0].journal_id, `Void pelunasan pihak ketiga ${r.rows[0].number}`);
  await db.query(
    `UPDATE third_party_payments SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const out = await db.query<ThirdPartyRow>(`${TP_SELECT} WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  return mapThirdParty(out.rows[0]);
}

// ------------------------------------------------------------ PPN Impor Valas

interface ImportVatRow {
  id: string; number: string; date: string; purchase_invoice_id: string; currency_code: string;
  foreign_amount: string; exchange_rate: string; tax_exchange_rate: string; vat_rate: string; dpp: string; vat_amount: string;
  pph22_rate: string; pph22_amount: string; has_api: boolean;
  journal_id: string | null; memo: string; status: string; created_at: string;
}

const IV_SELECT = `SELECT id, number, date, purchase_invoice_id, currency_code, foreign_amount,
                           exchange_rate, tax_exchange_rate, vat_rate, dpp, vat_amount, pph22_rate, pph22_amount, has_api,
                           journal_id, memo, status, created_at
                      FROM purchase_invoice_import_vats`;

function mapImportVat(r: ImportVatRow) {
  return {
    id: r.id,
    number: r.number,
    date: String(r.date).slice(0, 10),
    purchaseInvoiceId: r.purchase_invoice_id,
    currencyCode: r.currency_code,
    foreignAmount: r.foreign_amount,
    exchangeRate: r.exchange_rate,
    taxExchangeRate: r.tax_exchange_rate,
    vatRate: r.vat_rate,
    dpp: r.dpp,
    vatAmount: r.vat_amount,
    pph22Rate: r.pph22_rate,
    pph22Amount: r.pph22_amount,
    hasApi: r.has_api,
    journalId: r.journal_id ?? null,
    memo: r.memo,
    status: r.status,
    createdAt: r.created_at,
  };
}

export async function listImportVats(db: Queryable, companyId: string) {
  const r = await db.query<ImportVatRow>(
    `${IV_SELECT} WHERE company_id = $1 ORDER BY date DESC, number DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapImportVat) };
}

export async function createImportVat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    purchaseInvoiceId?: string;
    currencyCode?: string;
    foreignAmount?: string | number;
    exchangeRate?: string | number;
    taxExchangeRate?: string | number;
    vatRate?: string | number;
    bankAccountId?: string;
    pph22?: boolean | string;
    hasApi?: boolean | string;
    pph22Rate?: string | number;
    memo?: string;
  },
) {
  const date = requiredDate(body?.date);
  if (!body?.purchaseInvoiceId) throw new LedgerError("purchaseInvoiceId required", 400);
  const inv = await getInvoice(db, ctx.companyId, body.purchaseInvoiceId);
  const currencyCode = String(body?.currencyCode ?? "USD").trim().toUpperCase();
  const foreignAmount = positiveAmount(body?.foreignAmount, "foreignAmount");
  const exchangeRate = positiveAmount(body?.exchangeRate, "exchangeRate");
  // F217: kurs pajak (KMK) terpisah untuk DPP PPN/PPh 22 impor; default = kurs transaksi.
  const taxExchangeRate =
    body?.taxExchangeRate === undefined || body?.taxExchangeRate === null || body?.taxExchangeRate === ""
      ? exchangeRate
      : positiveAmount(body.taxExchangeRate, "taxExchangeRate");
  const vatRate =
    body?.vatRate === undefined || body?.vatRate === null || body?.vatRate === ""
      ? dec(10)
      : dec(body.vatRate as string | number);
  if (vatRate <= 0n) throw new LedgerError("vatRate must be positive", 400);
  const dpp = mulAmount(foreignAmount, taxExchangeRate);
  if (dpp <= 0n) throw new LedgerError("dpp must be positive", 400);
  const vatAmount = percentOf(dpp, vatRate);
  if (vatAmount <= 0n) throw new LedgerError("vatAmount must be positive", 400);

  // F216: PPh 22 impor. Default nonaktif; aktif bila pph22=true atau pph22Rate > 0.
  // Tarif default: 2,5% (punya API) / 3,5% (tanpa API); pph22Rate eksplisit menimpa.
  const truthy = (v: unknown) => v === true || String(v ?? "").toLowerCase() === "true" || v === 1 || v === "1";
  const hasApi = truthy(body?.hasApi);
  const explicitRate =
    body?.pph22Rate === undefined || body?.pph22Rate === null || body?.pph22Rate === "" ? null : dec(body.pph22Rate as string | number);
  const pph22Enabled = truthy(body?.pph22) || (explicitRate !== null && explicitRate > 0n);
  let pph22Rate = 0n;
  if (pph22Enabled) {
    pph22Rate = explicitRate !== null ? explicitRate : hasApi ? dec(2.5) : dec(3.5);
    if (pph22Rate <= 0n || pph22Rate > dec(100)) throw new LedgerError("pph22Rate must be between 0 and 100", 400);
  }
  const pph22Amount = pph22Rate > 0n ? percentOf(dpp, pph22Rate) : 0n;

  const vatInAccount = await accountIdByCode(db, ctx.companyId, "1150");
  const creditAccount = body?.bankAccountId
    ? (await bankAccountInfo(db, ctx.companyId, body.bankAccountId)).account_id
    : await accountIdByCode(db, ctx.companyId, "2100");
  const lines: { accountId: string; debit?: string; credit?: string }[] = [
    { accountId: vatInAccount, debit: fmt(vatAmount) },
    { accountId: creditAccount, credit: fmt(vatAmount) },
  ];
  if (pph22Amount > 0n) {
    const inventoryAccount = await accountIdByCode(db, ctx.companyId, "1300");
    const pph22Payable = await accountIdByCode(db, ctx.companyId, "2200");
    lines.push({ accountId: inventoryAccount, debit: fmt(pph22Amount) });
    lines.push({ accountId: pph22Payable, credit: fmt(pph22Amount) });
  }
  const id = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "PIV", "purchase_invoice_import_vats", undefined, ctx.userId);
  const memo = String(body?.memo ?? `PPN impor valas ${currencyCode} ${inv.number}`);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: "JV",
    userId: ctx.userId,
    lines,
  });
  await db.query(
    `INSERT INTO purchase_invoice_import_vats
       (id, company_id, number, date, purchase_invoice_id, currency_code, foreign_amount,
        exchange_rate, tax_exchange_rate, vat_rate, dpp, vat_amount, pph22_rate, pph22_amount, has_api,
        journal_id, memo, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'POSTED')`,
    [
      id, ctx.companyId, number, date, inv.id, currencyCode, fmt(foreignAmount),
      fmt(exchangeRate), fmt(taxExchangeRate), fmt(vatRate), fmt(dpp), fmt(vatAmount),
      fmt(pph22Rate), fmt(pph22Amount),
      hasApi, journal.id, memo,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "purchase_import_vat.create",
    entity: "purchase_import_vat",
    entityId: id,
    detail: { number, currencyCode, dpp: fmt(dpp), vatAmount: fmt(vatAmount), pph22Amount: fmt(pph22Amount) },
  });
  const r = await db.query<ImportVatRow>(`${IV_SELECT} WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  return mapImportVat(r.rows[0]);
}

export async function voidImportVat(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<ImportVatRow>(`${IV_SELECT} WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  if (!r.rows.length) throw new LedgerError("Import VAT not found", 404);
  if (r.rows[0].status === "VOID") throw new LedgerError("Import VAT already void", 400);
  await mirrorJournal(db, ctx, r.rows[0].journal_id, `Void PPN impor ${r.rows[0].number}`);
  await db.query(
    `UPDATE purchase_invoice_import_vats SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const out = await db.query<ImportVatRow>(`${IV_SELECT} WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  return mapImportVat(out.rows[0]);
}

// Beli otomatis: buat PO DRAFT per pemasok pilihan dari laporan stok minimum.
export async function generatePurchaseOrdersFromMinimum(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date?: string; memo?: string } = {},
) {
  const date = body?.date ? requiredDate(body.date) : new Date().toISOString().slice(0, 10);
  const report = await stockMinimumReport(db, ctx.companyId);
  if (report.rows.length === 0) throw new LedgerError("No items below minimum stock", 400);

  const groups = new Map<string, {
    supplierName: string;
    contactId?: string;
    lines: { description: string; qty: string; unitPrice: string; itemId: string }[];
  }>();
  for (const row of report.rows) {
    const last = await db.query<{ unit_cost: string }>(
      `SELECT unit_cost FROM item_movements
        WHERE company_id = $1 AND item_id = $2 AND type IN ('IN', 'ADJUSTMENT') AND unit_cost > 0
        ORDER BY date DESC, created_at DESC LIMIT 1`,
      [ctx.companyId, row.itemId],
    );
    const unitPrice = last.rows[0]?.unit_cost ?? "0.0001";
    const key = row.preferredSupplierId ?? "__none__";
    if (!groups.has(key)) {
      groups.set(key, {
        supplierName: row.preferredSupplierName ?? "Belum ditentukan",
        contactId: row.preferredSupplierId ?? undefined,
        lines: [],
      });
    }
    groups.get(key)!.lines.push({
      description: row.name,
      qty: row.suggestedQty,
      unitPrice,
      itemId: row.itemId,
    });
  }

  const purchaseOrders = [];
  for (const g of groups.values()) {
    const po = await createPurchaseOrder(db, ctx, {
      date,
      supplierName: g.supplierName,
      contactId: g.contactId,
      memo: body?.memo ?? "Auto PO: stok minimum",
      lines: g.lines,
    });
    purchaseOrders.push(po);
  }
  return { purchaseOrders, totalItems: report.rows.length };
}

// F216: Laporan PPh 22 Impor dari dokumen PPN Impor Valas (POSTED, pph22 > 0).
export async function pph22ImportReport(
  db: Queryable,
  companyId: string,
  opts: { from?: string; to?: string } = {},
) {
  const from = opts.from ? requiredDate(opts.from, "from") : null;
  const to = opts.to ? requiredDate(opts.to, "to") : null;
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const cond: string[] = ["company_id = $1", "status = 'POSTED'", "pph22_amount > 0"];
  const params: unknown[] = [companyId];
  if (from) { params.push(from); cond.push(`date >= $${params.length}`); }
  if (to) { params.push(to); cond.push(`date <= $${params.length}`); }
  const r = await db.query<ImportVatRow>(
    `${IV_SELECT} WHERE ${cond.join(" AND ")} ORDER BY date, number`,
    params,
  );
  let totalDpp = 0n;
  let totalPph22 = 0n;
  const rows = r.rows.map((x) => {
    totalDpp += dec(x.dpp);
    totalPph22 += dec(x.pph22_amount);
    return {
      number: x.number,
      date: String(x.date).slice(0, 10),
      purchaseInvoiceId: x.purchase_invoice_id,
      currencyCode: x.currency_code,
      foreignAmount: x.foreign_amount,
      exchangeRate: x.exchange_rate,
      taxExchangeRate: x.tax_exchange_rate,
      dpp: x.dpp,
      vatAmount: x.vat_amount,
      hasApi: x.has_api,
      pph22Rate: x.pph22_rate,
      pph22Amount: x.pph22_amount,
      memo: x.memo,
    };
  });
  return {
    filters: { from, to },
    count: rows.length,
    summary: { count: rows.length, dpp: fmt(totalDpp), pph22Amount: fmt(totalPph22) },
    rows,
  };
}

export async function pph22ImportCsv(db: Queryable, companyId: string, opts: { from?: string; to?: string } = {}) {
  const rep = await pph22ImportReport(db, companyId, opts);
  const period = rep.filters.from || rep.filters.to ? `-${rep.filters.from ?? "awal"}_${rep.filters.to ?? "akhir"}` : "";
  return {
    filename: `pph22-import${period}.csv`,
    header: ["No Dokumen", "Tanggal", "Tagihan", "Valuta", "Nilai Valas", "Kurs", "DPP", "PPN", "Punya API", "Tarif PPh 22 (%)", "PPh 22 Impor", "Keterangan"],
    rows: rep.rows.map((r) => [
      r.number, r.date, r.purchaseInvoiceId, r.currencyCode, r.foreignAmount, r.exchangeRate,
      r.dpp, r.vatAmount, r.hasApi ? "Ya" : "Tidak", r.pph22Rate, r.pph22Amount, r.memo,
    ]),
  };
}
