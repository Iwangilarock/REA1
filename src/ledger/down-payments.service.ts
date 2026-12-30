import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";
import { getTaxRate, resolveTaxAccount, taxFromRateConfigured } from "./tax.service.js";
import { calcWithholdingAmount, masterWithholdingRate } from "./pph-final.service.js";
import { recordAutoPph23Withholding, voidAutoPph23WithholdingBySource } from "./pph23.service.js";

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

async function downPaymentAccountId(db: Queryable, companyId: string, kind: "SALES" | "PURCHASE"): Promise<string> {
  const pref = await getModulePreferenceValues(db, companyId, kind === "SALES" ? "sales" : "purchase");
  const code = kind === "SALES" ? String(pref.salesDownPaymentAccount || "2130") : String(pref.purchaseDownPaymentAccount || "1250");
  return accountIdByCode(db, companyId, code);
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
  // Mirror lines instead of reverseJournal(): that helper also marks the original journal VOID,
  // which drops it from reports while leaving the reversal posted (reports filter status = 'POSTED').
  const lines = await db.query<{
    account_id: string; debit: string; credit: string;
    branch_id: string | null; department_id: string | null; project_id: string | null;
  }>(
    `SELECT account_id, debit, credit, branch_id, department_id, project_id FROM journal_lines WHERE journal_id = $1`,
    [journalId],
  );
  const res = await postJournal(db, {
    companyId: ctx.companyId,
    date: new Date().toISOString().slice(0, 10),
    memo,
    source: "JV",
    userId: ctx.userId,
    lines: lines.rows.map((l) => ({
      accountId: l.account_id,
      debit: l.credit,
      credit: l.debit,
      branchId: l.branch_id,
      departmentId: l.department_id,
      projectId: l.project_id,
    })),
  });
  return res.number;
}

// ---------------------------------------------------------- invoice remaining

async function salesReturnSum(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total + tax_amount - exchange_total - exchange_tax_amount),0) AS total FROM sales_returns
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  return dec(r.rows[0]?.total ?? "0");
}

async function purchaseReturnSum(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total + tax_amount - exchange_total - exchange_tax_amount),0) AS total FROM purchase_returns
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

async function returnApplicationSum(
  db: Queryable,
  companyId: string,
  kind: "SALES" | "PURCHASE",
  invoiceId: string,
): Promise<bigint> {
  const r = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM return_applications
      WHERE company_id = $1 AND kind = $2 AND invoice_id = $3 AND status = 'POSTED'`,
    [companyId, kind, invoiceId],
  );
  return dec(r.rows[0]?.amount ?? "0");
}

async function dpRefundForDp(
  db: Queryable,
  companyId: string,
  kind: "SALES" | "PURCHASE",
  downPaymentId: string,
): Promise<bigint> {
  const r = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM down_payment_refunds
      WHERE company_id = $1 AND kind = $2 AND down_payment_id = $3 AND status = 'POSTED'`,
    [companyId, kind, downPaymentId],
  );
  return dec(r.rows[0]?.amount ?? "0");
}

export async function salesInvoiceRemaining(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const inv = await db.query<{ total: string; tax_amount: string; withholding_amount: string; other_cost_amount: string }>(
    `SELECT total, tax_amount, withholding_amount, other_cost_amount FROM sales_invoices WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId],
  );
  const row = inv.rows[0];
  if (!row) throw new LedgerError("Sales invoice not found", 404);
  const paid = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(CASE WHEN currency_code = 'IDR' AND base_amount = 0 AND base_withholding = 0
                               THEN amount ELSE base_amount + base_withholding END),0) AS amount
       FROM sales_receipts
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const returns = await salesReturnSum(db, companyId, invoiceId);
  const applied = await dpAppliedSum(db, companyId, "SALES", invoiceId);
  const retApplied = await returnApplicationSum(db, companyId, "SALES", invoiceId);
  return dec(row.total) + dec(row.tax_amount) + dec(row.other_cost_amount) - dec(row.withholding_amount)
    - dec(paid.rows[0]?.amount ?? "0") - returns - applied - retApplied;
}

export async function purchaseInvoiceRemaining(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const inv = await db.query<{ total: string; tax_amount: string; withholding_amount: string }>(
    `SELECT total, tax_amount, withholding_amount FROM purchase_invoices WHERE id = $1 AND company_id = $2`,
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
  const retApplied = await returnApplicationSum(db, companyId, "PURCHASE", invoiceId);
  return dec(row.total) + dec(row.tax_amount) - dec(row.withholding_amount) - dec(paid.rows[0]?.amount ?? "0") - returns - applied - retApplied;
}

// ---------------------------------------------------------- down payments

interface DpRow {
  id: string; number: string; date: string; party_name: string; amount: string;
  bank_account_id: string | null; journal_id: string | null; status: string;
  memo: string; created_at: string; bank_name: string | null; applied: string; refunded: string;
  kind: string;
  tax_amount?: string; tax_id?: string | null;
  withholding_amount?: string; withholding_number?: string; pph23_withholding_id?: string | null;
  so_id?: string | null; po_id?: string | null; order_number?: string | null;
  has_tax_invoice?: boolean;
}

function dpListQuery(kind: "SALES" | "PURCHASE") {
  const table = kind === "SALES" ? "sales_down_payments" : "purchase_down_payments";
  const party = kind === "SALES" ? "customer_name" : "supplier_name";
  const orderCol = kind === "SALES" ? "so_id" : "po_id";
  const orderTable = kind === "SALES" ? "sales_orders" : "purchase_orders";
  return `SELECT t.id, t.number, t.date, t.${party} AS party_name, t.amount, t.tax_amount, t.tax_id, t.withholding_amount, t.withholding_number, t.pph23_withholding_id, t.bank_account_id, t.kind,
                 t.${orderCol} AS ${orderCol}, o.number AS order_number,
                 ba.name AS bank_name, t.journal_id, t.status, t.memo, t.created_at,
                 COALESCE((SELECT SUM(a.amount) FROM down_payment_applications a
                            WHERE a.company_id = t.company_id AND a.kind = '${kind}'
                              AND a.down_payment_id = t.id AND a.status = 'POSTED'), 0) AS applied,
                 COALESCE((SELECT SUM(rf.amount) FROM down_payment_refunds rf
                            WHERE rf.company_id = t.company_id AND rf.kind = '${kind}'
                              AND rf.down_payment_id = t.id AND rf.status = 'POSTED'), 0) AS refunded,
                 EXISTS(SELECT 1 FROM tax_invoices ti WHERE ti.company_id = t.company_id
                          AND ti.down_payment_id = t.id AND ti.is_down_payment = true AND ti.status = 'POSTED') AS has_tax_invoice
            FROM ${table} t
            LEFT JOIN bank_accounts ba ON ba.id = t.bank_account_id
            LEFT JOIN ${orderTable} o ON o.id = t.${orderCol}`;
}

function mapDpRow(row: DpRow, kind: "SALES" | "PURCHASE") {
  const amount = dec(row.amount);
  const tax = dec(row.tax_amount ?? "0");
  const applied = dec(row.applied);
  const refunded = dec(row.refunded ?? "0");
  const partyKey = kind === "SALES" ? "customer_name" : "supplier_name";
  const { party_name, applied: _applied, refunded: _refunded, so_id, po_id, order_number, ...rest } = row;
  return {
    ...rest,
    [partyKey]: party_name,
    orderId: (kind === "SALES" ? so_id : po_id) ?? null,
    orderNumber: order_number ?? null,
    taxAmount: fmt(tax),
    total: fmt(amount + tax),
    taxId: row.tax_id ?? null,
    withholdingAmount: fmt(dec(row.withholding_amount ?? "0")),
    withholdingNumber: row.withholding_number ?? "",
    pph23WithholdingId: row.pph23_withholding_id ?? null,
    hasTaxInvoice: !!row.has_tax_invoice,
    applied_amount: fmt(applied),
    refunded_amount: fmt(refunded),
    remaining: fmt(amount + tax - applied - refunded),
  };
}

interface DpItemInput {
  itemId?: string;
  description?: string;
  qty: string | number;
  unitPrice: string | number;
}

interface DpBody {
  date: string;
  customerName?: string;
  supplierName?: string;
  amount?: string | number;
  bankAccountId?: string;
  memo?: string;
  opening?: boolean;
  items?: DpItemInput[];
  soId?: string;
  poId?: string;
  taxId?: string;
  taxAmount?: string | number;
  withholdingAmount?: string | number;
  withholdingBase?: string | number;
  withholdingRate?: string | number;
  taxObject?: string;
  taxObjectCode?: string;
}

async function createDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  body: DpBody,
) {
  const partyName = kind === "SALES" ? body?.customerName : body?.supplierName;
  if (!body?.date || !partyName) throw new LedgerError("date and name required", 400);

  const orderCol = kind === "SALES" ? "so_id" : "po_id";
  const orderTable = kind === "SALES" ? "sales_orders" : "purchase_orders";
  const orderId = kind === "SALES" ? (body.soId ? String(body.soId) : null) : (body.poId ? String(body.poId) : null);
  if (orderId) {
    const ord = await db.query(`SELECT 1 FROM ${orderTable} WHERE id = $1 AND company_id = $2`, [orderId, ctx.companyId]);
    if (!ord.rows.length) {
      throw new LedgerError(kind === "SALES" ? "Sales order not found" : "Purchase order not found", 404);
    }
  }

  const dpAccount = await downPaymentAccountId(db, ctx.companyId, kind);
  const table = kind === "SALES" ? "sales_down_payments" : "purchase_down_payments";
  const partyCol = kind === "SALES" ? "customer_name" : "supplier_name";
  const prefix = kind === "SALES" ? "SDP" : "PDP";
  const number = await nextNumber(db, ctx.companyId, prefix, table, undefined, ctx.userId);
  const memo = body.memo ?? `Uang muka ${number}`;

  let amount: bigint;
  let dpKind: "CASH" | "GOODS" | "OPENING" = "CASH";
  let bank: { id: string | null; accountId: string | null } = { id: null, accountId: null };
  let goods: { itemId: string | null; description: string; qty: bigint; unitPrice: bigint; amount: bigint }[] = [];
  let lines: { accountId: string; debit?: string; credit?: string }[];

  if (body.opening) {
    dpKind = "OPENING";
    amount = positiveAmount(body.amount);
    const equityPref = await getModulePreferenceValues(db, ctx.companyId, "accounting");
    const equity = await accountIdByCode(db, ctx.companyId, String(equityPref.openingBalanceEquityAccount || "3200"));
    lines =
      kind === "SALES"
        ? [
            { accountId: equity, debit: fmt(amount) },
            { accountId: dpAccount, credit: fmt(amount) },
          ]
        : [
            { accountId: dpAccount, debit: fmt(amount) },
            { accountId: equity, credit: fmt(amount) },
          ];
  } else if (Array.isArray(body.items) && body.items.length) {
    dpKind = "GOODS";
    let total = 0n;
    goods = body.items.map((it) => {
      const qty = dec(it?.qty ?? "0");
      const unitPrice = dec(it?.unitPrice ?? "0");
      if (qty <= 0n || unitPrice <= 0n) throw new LedgerError("item qty and unitPrice must be greater than 0", 400);
      const lineAmount = mulAmount(qty, unitPrice);
      total += lineAmount;
      return {
        itemId: it?.itemId ? String(it.itemId) : null,
        description: String(it?.description ?? ""),
        qty,
        unitPrice,
        amount: lineAmount,
      };
    });
    if (total <= 0n) throw new LedgerError("amount must be positive", 400);
    amount = total;
    const inventory = await accountIdByCode(db, ctx.companyId, "1300");
    lines =
      kind === "SALES"
        ? [
            { accountId: inventory, debit: fmt(amount) },
            { accountId: dpAccount, credit: fmt(amount) },
          ]
        : [
            { accountId: dpAccount, debit: fmt(amount) },
            { accountId: inventory, credit: fmt(amount) },
          ];
  } else {
    amount = positiveAmount(body.amount);
    const b = await resolveBank(db, ctx.companyId, body.bankAccountId, "1100");
    bank = { id: b.id, accountId: b.accountId };
    lines =
      kind === "SALES"
        ? [
            { accountId: b.accountId, debit: fmt(amount) },
            { accountId: dpAccount, credit: fmt(amount) },
          ]
        : [
            { accountId: dpAccount, debit: fmt(amount) },
            { accountId: b.accountId, credit: fmt(amount) },
          ];
  }
  // F223: PPN atas uang muka — amount = DPP, tax_amount = PPN; kas/bank menerima/membayar bruto.
  let taxId: string | null = body.taxId ? String(body.taxId) : null;
  let tax = 0n;
  let vatAccountId: string | null = null;
  if (taxId) {
    if (dpKind !== "CASH") throw new LedgerError("Tax only supported for cash down payments", 400);
    const rate = await getTaxRate(db, ctx.companyId, taxId, body.date);
    tax = body.taxAmount !== undefined && body.taxAmount !== null && body.taxAmount !== ""
      ? dec(body.taxAmount)
      : await taxFromRateConfigured(db, ctx.companyId, amount, rate);
    if (tax < 0n) throw new LedgerError("taxAmount must be non-negative", 400);
    if (tax > 0n) {
      const vatAccount = await resolveTaxAccount(db, ctx.companyId, taxId, kind === "SALES" ? "SALES" : "PURCHASE");
      vatAccountId = vatAccount;
      const gross = amount + tax;
      lines =
        kind === "SALES"
          ? [
              { accountId: bank.accountId as string, debit: fmt(gross) },
              { accountId: dpAccount, credit: fmt(amount) },
              { accountId: vatAccount, credit: fmt(tax) },
            ]
          : [
              { accountId: dpAccount, debit: fmt(amount) },
              { accountId: vatAccount, debit: fmt(tax) },
              { accountId: bank.accountId as string, credit: fmt(gross) },
            ];
    }
  } else if (body.taxAmount !== undefined && body.taxAmount !== null && body.taxAmount !== "" && dec(body.taxAmount) !== 0n) {
    throw new LedgerError("taxId required when taxAmount provided", 400);
  }

  // F235: pemotongan PPh 23 atas uang muka jasa (DP tunai).
  const hasWithholdingInput =
    (body.withholdingAmount !== undefined && body.withholdingAmount !== null && body.withholdingAmount !== "") ||
    (body.withholdingBase !== undefined && body.withholdingBase !== null && body.withholdingBase !== "");
  let withholding = 0n;
  let withholdingRate: bigint | null = null;
  let withholdingDpp = amount;
  if (hasWithholdingInput) {
    if (dpKind !== "CASH") throw new LedgerError("Withholding only supported for cash down payments", 400);
    if (body.withholdingAmount !== undefined && body.withholdingAmount !== null && body.withholdingAmount !== "") {
      withholding = dec(body.withholdingAmount);
    } else {
      const wbase = dec(body.withholdingBase as string | number);
      if (wbase <= 0n) throw new LedgerError("withholdingBase must be greater than 0", 400);
      const ratePct = body.withholdingRate !== undefined && body.withholdingRate !== null && body.withholdingRate !== ""
        ? dec(body.withholdingRate)
        : await masterWithholdingRate(db, ctx.companyId, "PPH23");
      if (ratePct <= 0n || ratePct > dec("100")) {
        throw new LedgerError("withholdingRate must be greater than 0 and at most 100", 400);
      }
      withholdingRate = ratePct;
      withholdingDpp = wbase;
      withholding = calcWithholdingAmount(wbase, ratePct);
    }
    if (withholding < 0n) throw new LedgerError("withholdingAmount cannot be negative", 400);
    if (withholding >= amount + tax) throw new LedgerError("withholdingAmount must be less than total", 400);
  }
  if (withholding > 0n) {
    const taxPrefs = await getModulePreferenceValues(db, ctx.companyId, "tax");
    const whtAccount = kind === "SALES"
      ? await accountIdByCode(db, ctx.companyId, String(taxPrefs.pphPrepaidAccount || "1160"))
      : await accountIdByCode(db, ctx.companyId, String(taxPrefs.pphPayableAccount || "2200"));
    const net = amount + tax - withholding;
    lines =
      kind === "SALES"
        ? [
            { accountId: bank.accountId as string, debit: fmt(net) },
            { accountId: whtAccount, debit: fmt(withholding) },
            { accountId: dpAccount, credit: fmt(amount) },
            ...(vatAccountId ? [{ accountId: vatAccountId, credit: fmt(tax) }] : []),
          ]
        : [
            { accountId: dpAccount, debit: fmt(amount) },
            ...(vatAccountId ? [{ accountId: vatAccountId, debit: fmt(tax) }] : []),
            { accountId: whtAccount, credit: fmt(withholding) },
            { accountId: bank.accountId as string, credit: fmt(net) },
          ];
  }
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo,
    source: number,
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  const withholdingNumber = withholding > 0n ? `BP23-${number}` : "";
  await db.query(
    `INSERT INTO ${table} (id, company_id, number, date, ${partyCol}, amount, tax_id, tax_amount, bank_account_id, journal_id, status, memo, kind, ${orderCol}, withholding_amount, withholding_number)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'POSTED',$11,$12,$13,$14,$15)`,
    [id, ctx.companyId, number, body.date, partyName, fmt(amount), taxId, fmt(tax), bank.id, journal.id, body.memo ?? "", dpKind, orderId, fmt(withholding), withholdingNumber],
  );
  let pph23WithholdingId: string | null = null;
  if (withholding > 0n) {
    pph23WithholdingId = await recordAutoPph23Withholding(db, ctx, {
      date: body.date,
      type: kind === "SALES" ? "RECEIVED" : "WITHHELD",
      counterpartName: partyName,
      taxObject: body.taxObject,
      taxObjectCode: body.taxObjectCode,
      baseAmount: withholdingDpp,
      rate: withholdingRate,
      amount: withholding,
      bankAccountId: bank.id,
      journalId: journal.id,
      note: `Uang muka ${number}`,
      certificateNumber: withholdingNumber,
      sourceType: kind === "SALES" ? "SALES_DOWN_PAYMENT" : "PURCHASE_DOWN_PAYMENT",
      sourceId: id,
    });
    await db.query(`UPDATE ${table} SET pph23_withholding_id = $1 WHERE id = $2 AND company_id = $3`, [pph23WithholdingId, id, ctx.companyId]);
  }
  for (const g of goods) {
    await db.query(
      `INSERT INTO down_payment_items (id, company_id, kind, down_payment_id, item_id, description, qty, unit_price, amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [randomUUID(), ctx.companyId, kind, id, g.itemId, g.description, fmt(g.qty), fmt(g.unitPrice), fmt(g.amount)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: kind === "SALES" ? "sales_down_payment" : "purchase_down_payment",
    entityId: id,
    detail: { number, journal: journal.number, amount: fmt(amount), tax: fmt(tax) },
  });
  return {
    id,
    number,
    date: body.date,
    ...(kind === "SALES" ? { customerName: partyName } : { supplierName: partyName }),
    amount: fmt(amount),
    taxId,
    taxAmount: fmt(tax),
    withholdingAmount: fmt(withholding),
    withholdingNumber,
    pph23WithholdingId,
    total: fmt(amount + tax),
    remaining: fmt(amount + tax),
    kind: dpKind,
    orderId,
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
  body: DpBody & { customerName: string },
) {
  return createDownPayment(db, ctx, "SALES", body);
}

export async function createPurchaseDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: DpBody & { supplierName: string },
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

export async function listDownPaymentsByOrder(
  db: Queryable,
  companyId: string,
  kind: "SALES" | "PURCHASE",
  orderId: string,
) {
  const orderCol = kind === "SALES" ? "so_id" : "po_id";
  const orderTable = kind === "SALES" ? "sales_orders" : "purchase_orders";
  const ord = await db.query(`SELECT 1 FROM ${orderTable} WHERE id = $1 AND company_id = $2`, [orderId, companyId]);
  if (!ord.rows.length) {
    throw new LedgerError(kind === "SALES" ? "Sales order not found" : "Purchase order not found", 404);
  }
  const r = await db.query<DpRow>(
    `${dpListQuery(kind)} WHERE t.company_id = $1 AND t.${orderCol} = $2 ORDER BY t.date DESC, t.number DESC`,
    [companyId, orderId],
  );
  return { data: r.rows.map((row) => mapDpRow(row, kind)) };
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
  const refunds = await db.query(
    `SELECT rf.id, rf.number, rf.date, rf.amount, rf.bank_account_id, ba.name AS bank_name,
            rf.journal_id, j.number AS journal_number, rf.status, rf.memo, rf.created_at
       FROM down_payment_refunds rf
       LEFT JOIN bank_accounts ba ON ba.id = rf.bank_account_id
       LEFT JOIN journals j ON j.id = rf.journal_id
      WHERE rf.company_id = $1 AND rf.kind = $2 AND rf.down_payment_id = $3
      ORDER BY rf.date, rf.created_at`,
    [companyId, kind, id],
  );
  const items = await db.query(
    `SELECT di.id, di.item_id, di.description, di.qty, di.unit_price, di.amount
       FROM down_payment_items di
      WHERE di.company_id = $1 AND di.kind = $2 AND di.down_payment_id = $3
      ORDER BY di.created_at`,
    [companyId, kind, id],
  );
  return { ...mapDpRow(row, kind), applications: apps.rows, refunds: refunds.rows, items: items.rows };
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
  const refunded = await dpRefundForDp(db, ctx.companyId, kind, id);
  if (refunded > 0n) throw new LedgerError("Down payment has refunds", 400);
  const dpTi = await db.query(
    `SELECT 1 FROM tax_invoices WHERE company_id = $1 AND down_payment_id = $2 AND is_down_payment = true AND status = 'POSTED' LIMIT 1`,
    [ctx.companyId, id],
  );
  if (dpTi.rows[0]) throw new LedgerError("Down payment has a tax invoice", 400);

  const revNumber = await reverseJournalLines(db, ctx, dp.journal_id, `Reversal of down payment ${dp.number}`);
  await db.query(`UPDATE ${table} SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await voidAutoPph23WithholdingBySource(
    db,
    ctx.companyId,
    kind === "SALES" ? "SALES_DOWN_PAYMENT" : "PURCHASE_DOWN_PAYMENT",
    id,
  );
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
  const dp = await db.query<{ id: string; number: string; date: string; amount: string; tax_amount: string; status: string }>(
    `SELECT id, number, date, amount, tax_amount, status FROM ${table} WHERE id = $1 AND company_id = $2`,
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
  const dpRefunded = await dpRefundForDp(db, ctx.companyId, kind, id);
  const dpRemaining = dec(dpRow.amount) + dec(dpRow.tax_amount ?? "0") - dpApplied - dpRefunded;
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
  const dpAccount = await downPaymentAccountId(db, ctx.companyId, kind);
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
  accountId?: string;
}

function normalizeReturnLines(lines: ReturnLineInput[] | undefined) {
  if (!Array.isArray(lines) || lines.length === 0) throw new LedgerError("lines required", 400);
  return lines.map((l, i) => {
    if (!l) throw new LedgerError(`line ${i + 1} invalid`, 400);
    const qty = positive(l.qty, "qty");
    const unitPrice = positive(l.unitPrice, "unitPrice");
    const amount = mulAmount(qty, unitPrice);
    const accountId = typeof l.accountId === "string" && l.accountId ? l.accountId : null;
    return { description: String(l.description ?? ""), qty, unitPrice, amount, accountId };
  });
}

function classifyPurchaseReturnType(
  lines: { accountId: string | null }[],
  exchangeLines: { accountId: string | null }[],
): "GOODS" | "EXPENSE" | "MIXED" {
  const all = [...lines, ...exchangeLines];
  const expenseCount = all.filter((l) => l.accountId).length;
  if (expenseCount === 0) return "GOODS";
  if (expenseCount === all.length) return "EXPENSE";
  return "MIXED";
}

async function applyReturnCredit(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  returnId: string,
  returnNumber: string,
  invoiceId: string,
  date: string,
  available: bigint,
  requestedAmount?: string | number,
): Promise<{ id: string; invoiceId: string; invoiceNumber: string; amount: string; journalId: string; journalNumber: string }> {
  const targetTable = kind === "SALES" ? "sales_invoices" : "purchase_invoices";
  const t = await db.query<{ id: string; number: string; status: string }>(
    `SELECT id, number, status FROM ${targetTable} WHERE id = $1 AND company_id = $2`,
    [invoiceId, ctx.companyId],
  );
  const target = t.rows[0];
  if (!target) {
    throw new LedgerError(kind === "SALES" ? "Sales invoice not found" : "Purchase invoice not found", 404);
  }
  if (target.status !== "POSTED" && target.status !== "PAID") {
    throw new LedgerError("Invoice is not POSTED", 400);
  }
  const targetRemaining =
    kind === "SALES"
      ? await salesInvoiceRemaining(db, ctx.companyId, invoiceId)
      : await purchaseInvoiceRemaining(db, ctx.companyId, invoiceId);
  let amount: bigint;
  if (requestedAmount === undefined || requestedAmount === null || requestedAmount === "") {
    amount = available < targetRemaining ? available : targetRemaining;
  } else {
    amount = positiveAmount(requestedAmount);
  }
  if (amount <= 0n) throw new LedgerError("Amount exceeds return credit", 400);
  if (amount > available) throw new LedgerError("Amount exceeds return credit", 400);
  if (amount > targetRemaining) throw new LedgerError("Amount exceeds invoice remaining", 400);

  const control = await accountIdByCode(db, ctx.companyId, kind === "SALES" ? "1200" : "2100");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: `Potong faktur ${returnNumber} ke ${target.number}`,
    source: "RTA",
    userId: ctx.userId,
    lines: [
      { accountId: control, debit: fmt(amount) },
      { accountId: control, credit: fmt(amount) },
    ],
  });
  const id = randomUUID();
  await db.query(
    `INSERT INTO return_applications (id, company_id, kind, return_id, invoice_id, date, amount, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'POSTED')`,
    [id, ctx.companyId, kind, returnId, invoiceId, date, fmt(amount), journal.id],
  );
  return {
    id,
    invoiceId,
    invoiceNumber: target.number,
    amount: fmt(amount),
    journalId: journal.id,
    journalNumber: journal.number,
  };
}

async function createReturn(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  body: {
    invoiceId: string; date: string; lines: ReturnLineInput[];
    taxAmount?: string | number; refundBankAccountId?: string; memo?: string; refNo?: string;
    exchangeLines?: ReturnLineInput[]; exchangeTaxAmount?: string | number;
    applyToInvoiceId?: string; applyAmount?: string | number;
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
  if (kind === "SALES" && body.taxAmount === undefined) {
    const salesPref = await getModulePreferenceValues(db, ctx.companyId, "sales");
    if (salesPref.salesReturnTaxMode === "INCLUDE") {
      const invoiceTax = dec((invRow as { tax_amount?: string }).tax_amount ?? "0");
      const invoiceTotal = dec((invRow as { total?: string }).total ?? "0");
      if (invoiceTax > 0n && invoiceTotal > 0n) tax = invoiceTax * total / invoiceTotal;
    }
  }
  if (total + tax <= 0n) throw new LedgerError("Return total must be greater than 0", 400);

  const exchangeLines = Array.isArray(body.exchangeLines) && body.exchangeLines.length > 0
    ? normalizeReturnLines(body.exchangeLines)
    : [];
  const exchangeTotal = exchangeLines.reduce((acc, l) => acc + l.amount, 0n);
  let exchangeTax = 0n;
  if (body.exchangeTaxAmount !== undefined && body.exchangeTaxAmount !== null && body.exchangeTaxAmount !== "") {
    exchangeTax = dec(body.exchangeTaxAmount);
    if (exchangeTax < 0n) throw new LedgerError("exchangeTaxAmount cannot be negative", 400);
  }
  const hasExchange = exchangeLines.length > 0;
  if (hasExchange && exchangeTotal + exchangeTax <= 0n) {
    throw new LedgerError("exchangeLines total must be greater than 0", 400);
  }

  let returnType: "GOODS" | "EXPENSE" | "MIXED" = "GOODS";
  if (kind === "PURCHASE") {
    const invExpense = await db.query<{ account_id: string }>(
      `SELECT DISTINCT account_id FROM purchase_invoice_lines
        WHERE company_id = $1 AND invoice_id = $2 AND account_id IS NOT NULL`,
      [ctx.companyId, body.invoiceId],
    );
    const allowedAccounts = new Set(invExpense.rows.map((r) => r.account_id));
    for (const l of lines) {
      if (l.accountId && !allowedAccounts.has(l.accountId)) {
        throw new LedgerError("accountId is not an expense account on this purchase invoice", 400);
      }
    }
    const exchangeAccounts = new Set<string>();
    for (const l of exchangeLines) {
      if (!l.accountId) continue;
      if (!exchangeAccounts.has(l.accountId)) {
        const acc = await db.query<{ id: string; type: string }>(
          `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
          [l.accountId, ctx.companyId],
        );
        if (!acc.rows[0]) throw new LedgerError("accountId not found", 404);
        if (acc.rows[0].type !== "EXPENSE") throw new LedgerError("accountId must be an EXPENSE account", 400);
        exchangeAccounts.add(l.accountId);
      }
    }
    returnType = classifyPurchaseReturnType(lines, exchangeLines);
  } else if ([...lines, ...exchangeLines].some((l) => l.accountId)) {
    throw new LedgerError("accountId is only supported for purchase returns", 400);
  }

  const remaining =
    kind === "SALES"
      ? await salesInvoiceRemaining(db, ctx.companyId, body.invoiceId)
      : await purchaseInvoiceRemaining(db, ctx.companyId, body.invoiceId);
  if (total + tax > remaining) throw new LedgerError("Return exceeds invoice remaining", 400);

  if (body.applyToInvoiceId && body.applyToInvoiceId === body.invoiceId) {
    throw new LedgerError("Cannot apply return to the same invoice", 400);
  }

  const returnGross = total + tax;
  const exchangeGross = exchangeTotal + exchangeTax;
  const diff = returnGross - exchangeGross;
  if (hasExchange && diff < 0n && body.refundBankAccountId) {
    throw new LedgerError("Cannot refund when exchange value exceeds return value", 400);
  }

  const needRefundBank = body.refundBankAccountId && (!hasExchange || diff > 0n);
  const refund = needRefundBank
    ? await resolveBank(db, ctx.companyId, body.refundBankAccountId, "1100")
    : null;

  const table = kind === "SALES" ? "sales_returns" : "purchase_returns";
  const partyCol = kind === "SALES" ? "customer_name" : "supplier_name";
  const partyName = (kind === "SALES" ? invRow.customer_name : invRow.supplier_name) ?? "";
  const prefix = kind === "SALES" ? "SR" : "PR";
  const number = await nextNumber(db, ctx.companyId, prefix, table, undefined, ctx.userId);

  let settlementType: string;
  let settlementAmount: bigint;
  if (hasExchange) {
    if (diff > 0n) {
      settlementType = refund ? "REFUND" : "CREDIT";
      settlementAmount = diff;
    } else if (diff < 0n) {
      settlementType = "CHARGE";
      settlementAmount = -diff;
    } else {
      settlementType = "NONE";
      settlementAmount = 0n;
    }
  } else {
    settlementType = refund ? "REFUND" : "CREDIT";
    settlementAmount = refund ? returnGross : 0n;
  }

  const journalLines: { accountId: string; debit?: string; credit?: string }[] = [];
  if (kind === "SALES") {
    const salesPref = await getModulePreferenceValues(db, ctx.companyId, "sales");
    const taxPref = await getModulePreferenceValues(db, ctx.companyId, "tax");
    const revenue = await accountIdByCode(db, ctx.companyId, String(salesPref.defaultSalesAccount || "4100"));
    const vatOut = await accountIdByCode(db, ctx.companyId, String(taxPref.vatOutputAccount || "2110"));
    const ar = await accountIdByCode(db, ctx.companyId, "1200");
    if (!hasExchange) {
      const creditAccount = refund ? refund.accountId : ar;
      journalLines.push({ accountId: revenue, debit: fmt(total) });
      if (tax > 0n) journalLines.push({ accountId: vatOut, debit: fmt(tax) });
      journalLines.push({ accountId: creditAccount, credit: fmt(returnGross) });
    } else {
      journalLines.push({ accountId: revenue, debit: fmt(total) });
      if (tax > 0n) journalLines.push({ accountId: vatOut, debit: fmt(tax) });
      journalLines.push({ accountId: revenue, credit: fmt(exchangeTotal) });
      if (exchangeTax > 0n) journalLines.push({ accountId: vatOut, credit: fmt(exchangeTax) });
      if (diff > 0n) {
        journalLines.push({ accountId: refund ? refund.accountId : ar, credit: fmt(diff) });
      } else if (diff < 0n) {
        journalLines.push({ accountId: ar, debit: fmt(-diff) });
      }
    }
  } else {
    const inventory = await accountIdByCode(db, ctx.companyId, "1300");
    // F218: bila PPN Masukan faktur asal tidak dapat dikreditkan (dikapitalisasi ke persediaan),
    // retur mengkredit persediaan, bukan akun PPN Masukan 1150.
    const vatCreditable = (invRow as { vat_creditable?: boolean }).vat_creditable !== false;
    const vatIn = await accountIdByCode(db, ctx.companyId, vatCreditable ? "1150" : "1300");
    const ap = await accountIdByCode(db, ctx.companyId, "2100");
    const byAccount = (src: typeof lines) => {
      const m = new Map<string, bigint>();
      for (const l of src) {
        const acc = l.accountId ?? inventory;
        m.set(acc, (m.get(acc) ?? 0n) + l.amount);
      }
      return m;
    };
    if (!hasExchange) {
      const debitAccount = refund ? refund.accountId : ap;
      journalLines.push({ accountId: debitAccount, debit: fmt(returnGross) });
      for (const [acc, amount] of byAccount(lines)) {
        journalLines.push({ accountId: acc, credit: fmt(amount) });
      }
      if (tax > 0n) journalLines.push({ accountId: vatIn, credit: fmt(tax) });
    } else {
      for (const [acc, amount] of byAccount(exchangeLines)) {
        journalLines.push({ accountId: acc, debit: fmt(amount) });
      }
      if (exchangeTax > 0n) journalLines.push({ accountId: vatIn, debit: fmt(exchangeTax) });
      for (const [acc, amount] of byAccount(lines)) {
        journalLines.push({ accountId: acc, credit: fmt(amount) });
      }
      if (tax > 0n) journalLines.push({ accountId: vatIn, credit: fmt(tax) });
      if (diff > 0n) {
        journalLines.push({ accountId: refund ? refund.accountId : ap, debit: fmt(diff) });
      } else if (diff < 0n) {
        journalLines.push({ accountId: ap, credit: fmt(-diff) });
      }
    }
  }
  for (const l of journalLines) {
    if (l.debit && dec(l.debit) === 0n) delete l.debit;
    if (l.credit && dec(l.credit) === 0n) delete l.credit;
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
        refund_bank_account_id, journal_id, status, memo,
        exchange_total, exchange_tax_amount, settlement_type, settlement_amount)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'POSTED',$12,$13,$14,$15,$16)`,
    [
      id, ctx.companyId, number, body.date, body.invoiceId, partyName, body.refNo ?? "",
      fmt(total), fmt(tax), refund?.id ?? null, journal.id, body.memo ?? "",
      fmt(exchangeTotal), fmt(exchangeTax), settlementType, fmt(settlementAmount),
    ],
  );
  const lineTable = kind === "SALES" ? "sales_return_lines" : "purchase_return_lines";
  for (const l of lines) {
    if (kind === "PURCHASE") {
      await db.query(
        `INSERT INTO purchase_return_lines
           (id, company_id, return_id, description, qty, unit_price, amount, account_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.accountId],
      );
    } else {
      await db.query(
        `INSERT INTO ${lineTable} (id, company_id, return_id, description, qty, unit_price, amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount)],
      );
    }
  }
  const exLineTable = kind === "SALES" ? "sales_return_exchange_lines" : "purchase_return_exchange_lines";
  for (const l of exchangeLines) {
    if (kind === "PURCHASE") {
      await db.query(
        `INSERT INTO purchase_return_exchange_lines
           (id, company_id, return_id, description, qty, unit_price, amount, account_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.accountId],
      );
    } else {
      await db.query(
        `INSERT INTO ${exLineTable} (id, company_id, return_id, description, qty, unit_price, amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount)],
      );
    }
  }

  let application: { id: string; invoiceId: string; invoiceNumber: string; amount: string; journalId: string; journalNumber: string } | null = null;
  if (body.applyToInvoiceId) {
    let available = 0n;
    if (!hasExchange && !refund) available = returnGross;
    else if (hasExchange && !refund && diff > 0n) available = diff;
    if (available <= 0n) throw new LedgerError("No return credit available to apply", 400);
    application = await applyReturnCredit(
      db, ctx, kind, id, number, body.applyToInvoiceId, body.date, available, body.applyAmount,
    );
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: kind === "SALES" ? "sales_return" : "purchase_return",
    entityId: id,
    detail: {
      number, journal: journal.number, total: fmt(total), tax: fmt(tax),
      exchangeTotal: fmt(exchangeTotal), exchangeTax: fmt(exchangeTax),
      settlementType, settlementAmount: fmt(settlementAmount),
      applyToInvoiceId: body.applyToInvoiceId ?? null,
    },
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
    exchangeTotal: fmt(exchangeTotal),
    exchangeTaxAmount: fmt(exchangeTax),
    exchangeTotalWithTax: fmt(exchangeGross),
    settlementType,
    settlementAmount: fmt(settlementAmount),
    refundBankAccountId: refund?.id ?? null,
    memo: body.memo ?? "",
    status: "POSTED",
    ...(kind === "PURCHASE" ? { returnType } : {}),
    journalId: journal.id,
    journalNumber: journal.number,
    lines: lines.map((l) => ({
      description: l.description,
      qty: fmt(l.qty),
      unit_price: fmt(l.unitPrice),
      amount: fmt(l.amount),
      ...(kind === "PURCHASE" ? { account_id: l.accountId } : {}),
    })),
    exchangeLines: exchangeLines.map((l) => ({
      description: l.description,
      qty: fmt(l.qty),
      unit_price: fmt(l.unitPrice),
      amount: fmt(l.amount),
      ...(kind === "PURCHASE" ? { account_id: l.accountId } : {}),
    })),
    application,
  };
}

export async function createSalesReturn(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    invoiceId: string; date: string; lines: ReturnLineInput[];
    taxAmount?: string | number; refundBankAccountId?: string; memo?: string; refNo?: string;
    exchangeLines?: ReturnLineInput[]; exchangeTaxAmount?: string | number;
    applyToInvoiceId?: string; applyAmount?: string | number;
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
    exchangeLines?: ReturnLineInput[]; exchangeTaxAmount?: string | number;
    applyToInvoiceId?: string; applyAmount?: string | number;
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
  const returnTypeExpr =
    kind === "PURCHASE"
      ? `,
            CASE
              WHEN NOT EXISTS (
                SELECT 1 FROM purchase_return_lines rl
                 WHERE rl.company_id = r.company_id AND rl.return_id = r.id AND rl.account_id IS NOT NULL)
               AND NOT EXISTS (
                SELECT 1 FROM purchase_return_exchange_lines ex
                 WHERE ex.company_id = r.company_id AND ex.return_id = r.id AND ex.account_id IS NOT NULL)
              THEN 'GOODS'
              WHEN NOT EXISTS (
                SELECT 1 FROM purchase_return_lines rl
                 WHERE rl.company_id = r.company_id AND rl.return_id = r.id AND rl.account_id IS NULL)
               AND NOT EXISTS (
                SELECT 1 FROM purchase_return_exchange_lines ex
                 WHERE ex.company_id = r.company_id AND ex.return_id = r.id AND ex.account_id IS NULL)
              THEN 'EXPENSE'
              ELSE 'MIXED'
            END AS return_type`
      : "";
  const r = await db.query(
    `SELECT r.id, r.number, r.date, r.invoice_id, i.number AS invoice_number,
            r.${kind === "SALES" ? "customer_name" : "supplier_name"}, r.ref_no,
            r.total, r.tax_amount, r.refund_bank_account_id, r.journal_id, r.status,
            r.memo, r.created_at, r.exchange_total, r.exchange_tax_amount,
            r.settlement_type, r.settlement_amount${returnTypeExpr}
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
  const lineCols =
    kind === "PURCHASE"
      ? `l.id, l.description, l.qty, l.unit_price, l.amount, l.account_id, a.code AS account_code, a.name AS account_name`
      : `l.id, l.description, l.qty, l.unit_price, l.amount`;
  const lineJoin = kind === "PURCHASE" ? `LEFT JOIN accounts a ON a.id = l.account_id` : "";
  const lines = await db.query(
    `SELECT ${lineCols} FROM ${lineTable} l ${lineJoin}
      WHERE l.return_id = $1 AND l.company_id = $2 ORDER BY l.id`,
    [id, companyId],
  );
  const exTable = kind === "SALES" ? "sales_return_exchange_lines" : "purchase_return_exchange_lines";
  const exchangeLines = await db.query(
    `SELECT ${lineCols} FROM ${exTable} l ${lineJoin}
      WHERE l.return_id = $1 AND l.company_id = $2 ORDER BY l.id`,
    [id, companyId],
  );
  const applications = await db.query(
    `SELECT ra.id, ra.invoice_id, i.number AS invoice_number, ra.date, ra.amount,
            ra.journal_id, j.number AS journal_number, ra.status, ra.created_at
       FROM return_applications ra
       LEFT JOIN ${table === "sales_returns" ? "sales_invoices" : "purchase_invoices"} i ON i.id = ra.invoice_id
       LEFT JOIN journals j ON j.id = ra.journal_id
      WHERE ra.company_id = $1 AND ra.kind = $2 AND ra.return_id = $3
      ORDER BY ra.created_at`,
    [companyId, kind, id],
  );
  const returnType =
    kind === "PURCHASE"
      ? classifyPurchaseReturnType(
          lines.rows.map((l) => ({ accountId: (l as { account_id: string | null }).account_id ?? null })),
          exchangeLines.rows.map((l) => ({ accountId: (l as { account_id: string | null }).account_id ?? null })),
        )
      : undefined;
  return {
    ...row,
    ...(kind === "PURCHASE" ? { returnType } : {}),
    lines: lines.rows,
    exchangeLines: exchangeLines.rows,
    applications: applications.rows,
  };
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
  const app = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount),0) AS total FROM return_applications
      WHERE company_id = $1 AND kind = $2 AND return_id = $3 AND status = 'POSTED'`,
    [ctx.companyId, kind, id],
  );
  if (dec(app.rows[0]?.total ?? "0") > 0n) throw new LedgerError("Return has applied credits", 400);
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

async function refundDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: "SALES" | "PURCHASE",
  id: string,
  body: { date?: string; amount?: string | number; bankAccountId?: string; memo?: string },
) {
  const table = kind === "SALES" ? "sales_down_payments" : "purchase_down_payments";
  const dp = await db.query<{
    id: string; number: string; date: string; amount: string; bank_account_id: string | null; status: string;
  }>(
    `SELECT id, number, date, amount, bank_account_id, status FROM ${table} WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const dpRow = dp.rows[0];
  if (!dpRow) {
    throw new LedgerError(kind === "SALES" ? "Sales down payment not found" : "Purchase down payment not found", 404);
  }
  if (dpRow.status !== "POSTED") throw new LedgerError("Down payment is not POSTED", 400);

  const applied = await dpAppliedForDp(db, ctx.companyId, kind, id);
  const refunded = await dpRefundForDp(db, ctx.companyId, kind, id);
  const remaining = dec(dpRow.amount) - applied - refunded;
  if (remaining <= 0n) throw new LedgerError("No refundable down payment remaining", 400);

  const amount =
    body?.amount === undefined || body.amount === null || body.amount === ""
      ? remaining
      : positiveAmount(body.amount);
  if (amount > remaining) throw new LedgerError("Amount exceeds down payment remaining", 400);

  const bank = await resolveBank(db, ctx.companyId, body?.bankAccountId ?? dpRow.bank_account_id ?? undefined, "1100");
  const dpAccount = await downPaymentAccountId(db, ctx.companyId, kind);
  const date = body?.date ?? dpRow.date;
  const number = await nextNumber(db, ctx.companyId, kind === "SALES" ? "SDPR" : "PDPR", "down_payment_refunds", undefined, ctx.userId);
  const memo = body?.memo ?? `Refund uang muka ${dpRow.number}`;
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: number,
    userId: ctx.userId,
    lines:
      kind === "SALES"
        ? [
            { accountId: dpAccount, debit: fmt(amount) },
            { accountId: bank.accountId, credit: fmt(amount) },
          ]
        : [
            { accountId: bank.accountId, debit: fmt(amount) },
            { accountId: dpAccount, credit: fmt(amount) },
          ],
  });
  const refundId = randomUUID();
  await db.query(
    `INSERT INTO down_payment_refunds
       (id, company_id, kind, down_payment_id, number, date, amount, bank_account_id, journal_id, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'POSTED',$10)`,
    [refundId, ctx.companyId, kind, id, number, date, fmt(amount), bank.id, journal.id, body?.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "REFUND",
    entity: kind === "SALES" ? "sales_down_payment" : "purchase_down_payment",
    entityId: id,
    detail: { number, downPayment: dpRow.number, journal: journal.number, amount: fmt(amount) },
  });
  return {
    id: refundId,
    number,
    kind,
    date,
    downPaymentId: id,
    downPaymentNumber: dpRow.number,
    amount: fmt(amount),
    bankAccountId: bank.id,
    memo: body?.memo ?? "",
    status: "POSTED",
    journalId: journal.id,
    journalNumber: journal.number,
    downPaymentRemaining: fmt(remaining - amount),
  };
}

export async function refundSalesDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string; amount?: string | number; bankAccountId?: string; memo?: string },
) {
  return refundDownPayment(db, ctx, "SALES", id, body);
}

export async function refundPurchaseDownPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string; amount?: string | number; bankAccountId?: string; memo?: string },
) {
  return refundDownPayment(db, ctx, "PURCHASE", id, body);
}
