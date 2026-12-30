import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, getClosedThroughDate, LedgerError, nextNumber, postJournal } from "../ledger.js";
import {
  assertIncomingLots,
  assertVoidIncomingLots,
  deleteMovementsByRef,
  insertItemMovement,
  registerIncomingLots,
  resolveItemId,
  resolveWarehouseId,
  voidIncomingLots,
} from "./inventory.service.js";
import { resolveDueDate } from "./terms.js";
import { itemCategoryAccounts, resolveContact } from "./master-data.service.js";
import { assertModuleEnabled, getModulePreferenceValues } from "./module-preferences.service.js";
import { defaultItemTaxId, getTaxRate, resolveTaxAccount, taxFromRateConfigured } from "./tax.service.js";
import { resolveFobTerm } from "./shipping.service.js";
import {
  normalizeObjectCode,
  pph23ObjectLabel,
  pph23RateFromAmount,
  recordAutoPph23Withholding,
  voidAutoPph23WithholdingBySource,
} from "./pph23.service.js";
import {
  calcWithholdingAmount,
  masterWithholdingRate,
  recordAutoPphFinalWithholding,
} from "./pph-final.service.js";
import { attachLineAttributes, saveLineAttributes } from "./custom-attribute.service.js";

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

async function purchasePrefs(
  db: Queryable,
  companyId: string,
): Promise<{
  purchaseAccount: string;
  purchaseMemo: string;
  accruedPurchaseAccount: string;
  roundingAccount: string;
  differenceAccount: string;
  differenceDateMode: string;
  receiveUpdateMode: string;
  assetInterimAccount: string;
  otherSupplierDifferenceAccount: string;
}> {
  const p = await getModulePreferenceValues(db, companyId, "purchase");
  return {
    purchaseAccount: String(p.defaultPurchaseAccount || "1300"),
    purchaseMemo: String(p.purchaseInvoiceMemo ?? ""),
    accruedPurchaseAccount: String(p.accruedPurchaseAccount || "2150"),
    roundingAccount: String(p.purchaseRoundingAccount || "6900"),
    differenceAccount: String(p.purchaseDifferenceAccount || "5100"),
    differenceDateMode: String(p.purchaseDifferenceDateMode || "INVOICE"),
    receiveUpdateMode: String(p.receiveUpdateMode || "ALWAYS"),
    assetInterimAccount: String(p.purchaseAssetInterimAccount || "1255"),
    otherSupplierDifferenceAccount: String(p.purchaseOtherSupplierDifferenceAccount || "5100"),
  };
}

export async function payableAccountId(db: Queryable, companyId: string): Promise<string> {
  const p = await getModulePreferenceValues(db, companyId, "accounting");
  return accountIdByCode(db, companyId, String(p.payableAccount || "2100"));
}

export async function paymentClearingAccountId(db: Queryable, companyId: string): Promise<string> {
  const p = await getModulePreferenceValues(db, companyId, "purchase");
  return accountIdByCode(db, companyId, String(p.paymentClearingAccount || "1100"));
}

async function earliestReceiptDate(
  db: Queryable,
  companyId: string,
  poId: string,
  fallback: string,
): Promise<string> {
  const r = await db.query<{ date: string | null }>(
    `SELECT min(date)::text AS date
       FROM goods_receipts
      WHERE company_id = $1 AND po_id = $2 AND status = 'POSTED'`,
    [companyId, poId],
  );
  const date = r.rows[0]?.date;
  return date ? String(date).slice(0, 10) : fallback;
}

async function receiptsSamePeriod(
  db: Queryable,
  companyId: string,
  poId: string | undefined,
  date: string,
): Promise<boolean> {
  if (!poId) return true;
  const r = await db.query<{ period: string }>(
    `SELECT DISTINCT to_char(date, 'YYYY-MM') AS period
       FROM goods_receipts
      WHERE company_id = $1 AND po_id = $2 AND status = 'POSTED'`,
    [companyId, poId],
  );
  const period = String(date).slice(0, 7);
  return r.rows.length === 0 || r.rows.every((row) => String(row.period).slice(0, 7) === period);
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

async function accountIdById(db: Queryable, companyId: string, id: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND id = $2`,
    [companyId, id],
  );
  if (!r.rows.length) throw new LedgerError("Account not found", 404);
  return r.rows[0].id;
}

async function reverseJournalLines(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  journalId: string,
  memo: string,
): Promise<string> {
  const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1`,
    [journalId],
  );
  const rev = await postJournal(db, {
    companyId: ctx.companyId,
    date: new Date().toISOString().slice(0, 10),
    memo,
    source: "JV",
    userId: ctx.userId,
    lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
  });
  return rev.number;
}

export interface PurchaseLineInput {
  description: string;
  qty: string | number;
  unitPrice: string | number;
  itemId?: string;
  accountId?: string;
  isAsset?: boolean;
  attributes?: Record<string, string | number | null>;
  pph23ObjectCode?: string;
  pph23Rate?: string | number;
}

function normalizeLines(lines: PurchaseLineInput[] | undefined): {
  description: string; qty: bigint; unitPrice: bigint; amount: bigint; itemId: string | null; accountId: string | null;
  isAsset: boolean;
  attributes: Record<string, string | number | null>;
  pph23ObjectCode: string; pph23Rate: bigint | null; pph23Base: bigint; pph23Amount: bigint;
}[] {
  if (!Array.isArray(lines) || lines.length === 0) throw new LedgerError("lines required", 400);
  return lines.map((l, i) => {
    if (!l) throw new LedgerError(`line ${i + 1} invalid`, 400);
    const qty = positive(l.qty, "qty");
    const unitPrice = positive(l.unitPrice, "unitPrice");
    const amount = mulAmount(qty, unitPrice);
    const itemId = typeof l.itemId === "string" && l.itemId ? l.itemId : null;
    const accountId = typeof l.accountId === "string" && l.accountId ? l.accountId : null;
    const isAsset = Boolean(l.isAsset);
    const attributes = l.attributes && typeof l.attributes === "object" && !Array.isArray(l.attributes) ? l.attributes : {};
    // F229: PPh 23 item-level (objek pajak + tarif) -> basis = nilai baris
    const pph23ObjectCode = normalizeObjectCode(l.pph23ObjectCode);
    let pph23Rate: bigint | null = null;
    if (l.pph23Rate !== undefined && l.pph23Rate !== null && (l.pph23Rate as unknown) !== "") {
      pph23Rate = dec(l.pph23Rate);
      if (!pph23ObjectCode) throw new LedgerError(`line ${i + 1}: pph23ObjectCode required when pph23Rate set`, 400);
      if (pph23Rate <= 0n || pph23Rate > dec("100")) {
        throw new LedgerError(`line ${i + 1}: pph23Rate must be greater than 0 and at most 100`, 400);
      }
    }
    return {
      description: String(l.description ?? ""), qty, unitPrice, amount, itemId, accountId, isAsset, attributes,
      pph23ObjectCode, pph23Rate, pph23Base: 0n, pph23Amount: 0n,
    };
  });
}

// ------------------------------------------------------------------ PO

async function getPoRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; supplier_name: string; contact_id: string | null; status: string; memo: string; total: string; created_at: string;
  }>(
    `SELECT id, number, date, supplier_name, contact_id, status, memo, total, created_at
       FROM purchase_orders WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const po = r.rows[0];
  if (!po) throw new LedgerError("Purchase order not found", 404);
  return po;
}

async function getPoLines(db: Queryable, companyId: string, poId: string) {
  const r = await db.query<{
    id: string; po_id: string; description: string; qty: string; unit_price: string; amount: string; item_id: string | null;
  }>(
    `SELECT id, po_id, description, qty, unit_price, amount, item_id
       FROM purchase_order_lines WHERE po_id = $1 AND company_id = $2 ORDER BY id`,
    [poId, companyId],
  );
  return r.rows;
}

export async function createPurchaseOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date: string; supplierName?: string; contactId?: string; memo?: string; lines: PurchaseLineInput[] },
) {
  await assertModuleEnabled(db, ctx.companyId, "purchase");

  const contact = body?.contactId
    ? await resolveContact(db, ctx.companyId, body.contactId, "SUPPLIER")
    : null;
  const supplierName = body?.supplierName || contact?.name || "";
  const contactId = contact?.id ?? null;
  if (!body?.date || !supplierName) throw new LedgerError("date and supplierName required", 400);
  const lines = normalizeLines(body.lines);
  for (const l of lines) l.itemId = await resolveItemId(db, ctx.companyId, l.itemId);
  const total = lines.reduce((acc, l) => acc + l.amount, 0n);
  const number = await nextNumber(db, ctx.companyId, "PO", "purchase_orders", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO purchase_orders (id, company_id, number, date, supplier_name, contact_id, status, memo, total)
     VALUES ($1,$2,$3,$4,$5,$6,'DRAFT',$7,$8)`,
    [id, ctx.companyId, number, body.date, supplierName, contactId, body.memo ?? "", fmt(total)],
  );
  for (const l of lines) {
    await db.query(
      `INSERT INTO purchase_order_lines (id, company_id, po_id, description, qty, unit_price, amount, item_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.itemId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "purchase_order",
    entityId: id,
    detail: { number, total: fmt(total) },
  });
  return {
    id,
    number,
    status: "DRAFT",
    supplierName,
    contactId,
    date: body.date,
    memo: body.memo ?? "",
    total: fmt(total),
  };
}

export async function listPurchaseOrders(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT id, number, date, supplier_name, contact_id, status, memo, total, created_at
       FROM purchase_orders WHERE company_id = $1
      ORDER BY date DESC, number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function getPurchaseOrder(db: Queryable, companyId: string, id: string) {
  const po = await getPoRow(db, companyId, id);
  const rawLines = await getPoLines(db, companyId, id);
  const lines = [];
  for (const l of rawLines) {
    const received = await receivedQtyForPoLine(db, companyId, l.id);
    lines.push({
      ...l,
      received_qty: fmt(received),
      remaining_qty: fmt(dec(l.qty) - received),
    });
  }
  const receipts = await db.query(
    `SELECT id, number, date, status, total FROM goods_receipts
      WHERE company_id = $1 AND po_id = $2 ORDER BY date, number`,
    [companyId, id],
  );
  return { ...po, lines, receipts: receipts.rows };
}

export async function updatePurchaseOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string; supplierName?: string; contactId?: string; memo?: string; lines?: PurchaseLineInput[] },
) {
  const po = await getPoRow(db, ctx.companyId, id);
  if (po.status !== "DRAFT") throw new LedgerError("Only DRAFT purchase order can be updated", 400);
  const date = body.date ?? po.date;
  const contact = body.contactId
    ? await resolveContact(db, ctx.companyId, body.contactId, "SUPPLIER")
    : null;
  const supplierName = body.supplierName || contact?.name || po.supplier_name;
  const contactId = contact?.id ?? po.contact_id;
  const memo = body.memo ?? po.memo;
  let total = dec(po.total);
  if (body.lines !== undefined) {
    const lines = normalizeLines(body.lines);
    for (const l of lines) l.itemId = await resolveItemId(db, ctx.companyId, l.itemId);
    total = lines.reduce((acc, l) => acc + l.amount, 0n);
    await db.query(`DELETE FROM purchase_order_lines WHERE po_id = $1 AND company_id = $2`, [id, ctx.companyId]);
    for (const l of lines) {
      await db.query(
        `INSERT INTO purchase_order_lines (id, company_id, po_id, description, qty, unit_price, amount, item_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.itemId],
      );
    }
  }
  await db.query(
    `UPDATE purchase_orders SET date = $1, supplier_name = $2, memo = $3, total = $4, contact_id = $5
      WHERE id = $6 AND company_id = $7`,
    [date, supplierName, memo, fmt(total), contactId, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "purchase_order",
    entityId: id,
    detail: { number: po.number },
  });
  return getPurchaseOrder(db, ctx.companyId, id);
}

export async function confirmPurchaseOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const po = await getPoRow(db, ctx.companyId, id);
  if (po.status !== "DRAFT") throw new LedgerError("Purchase order is not DRAFT", 400);
  await db.query(
    `UPDATE purchase_orders SET status = 'CONFIRMED' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CONFIRM",
    entity: "purchase_order",
    entityId: id,
    detail: { number: po.number },
  });
  return { id, number: po.number, status: "CONFIRMED" };
}

export async function voidPurchaseOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const po = await getPoRow(db, ctx.companyId, id);
  if (po.status === "VOID") throw new LedgerError("Purchase order already void", 400);
  await db.query(
    `UPDATE purchase_orders SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "purchase_order",
    entityId: id,
    detail: { number: po.number },
  });
  return { id, number: po.number, status: "VOID" };
}

// ------------------------------------------------------------- Goods receipt

async function receivedQtyForPoLine(db: Queryable, companyId: string, poLineId: string): Promise<bigint> {
  const r = await db.query<{ qty: string }>(
    `SELECT COALESCE(SUM(grl.qty),0) AS qty
       FROM goods_receipt_lines grl
       JOIN goods_receipts gr ON gr.id = grl.receipt_id
      WHERE grl.company_id = $1 AND grl.po_line_id = $2 AND gr.status = 'POSTED'`,
    [companyId, poLineId],
  );
  return dec(r.rows[0]?.qty ?? "0");
}

async function receivedQtyForPo(db: Queryable, companyId: string, poId: string): Promise<bigint> {
  const r = await db.query<{ qty: string }>(
    `SELECT COALESCE(SUM(grl.qty),0) AS qty
       FROM goods_receipt_lines grl
       JOIN goods_receipts gr ON gr.id = grl.receipt_id
      WHERE grl.company_id = $1 AND gr.po_id = $2 AND gr.status = 'POSTED'`,
    [companyId, poId],
  );
  return dec(r.rows[0]?.qty ?? "0");
}

async function receivedValueForPo(db: Queryable, companyId: string, poId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total),0) AS total
       FROM goods_receipts
      WHERE company_id = $1 AND po_id = $2 AND status = 'POSTED'`,
    [companyId, poId],
  );
  return dec(r.rows[0]?.total ?? "0");
}

export async function createGoodsReceipt(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    poId: string;
    date: string;
    memo?: string;
    warehouseId?: string;
    lines: {
      poLineId: string; qty: string | number; warehouseId?: string;
      batchNo?: string; expiryDate?: string | null; serials?: string[];
    }[];
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "purchase");

  if (!body?.poId || !body?.date) throw new LedgerError("poId and date required", 400);
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);
  const po = await getPoRow(db, ctx.companyId, body.poId);
  if (po.status !== "CONFIRMED") throw new LedgerError("Purchase order must be CONFIRMED", 400);

  const prepared: {
    poLineId: string; description: string; qty: bigint; unitPrice: bigint; amount: bigint;
    itemId: string | null; warehouseId: string | null;
    batchNo: string; expiryDate: string | null; serials: string[];
  }[] = [];

  for (const l of body.lines) {
    if (!l?.poLineId) throw new LedgerError("poLineId required per line", 400);
    const pl = await db.query<{
      id: string; description: string; qty: string; unit_price: string; item_id: string | null;
    }>(
      `SELECT id, description, qty, unit_price, item_id FROM purchase_order_lines
        WHERE id = $1 AND po_id = $2 AND company_id = $3`,
      [l.poLineId, body.poId, ctx.companyId],
    );
    const poLine = pl.rows[0];
    if (!poLine) throw new LedgerError("Purchase order line not found", 404);
    const qty = positive(l.qty, "qty");
    const ordered = dec(poLine.qty);
    const already = await receivedQtyForPoLine(db, ctx.companyId, poLine.id);
    const remaining = ordered - already;
    if (qty > remaining) {
      throw new LedgerError("Receipt quantity exceeds remaining PO quantity", 400);
    }
    const unitPrice = dec(poLine.unit_price);
    let warehouseId: string | null = null;
    if (poLine.item_id) {
      warehouseId = await resolveWarehouseId(db, ctx.companyId, l.warehouseId ?? body.warehouseId);
    }
    prepared.push({
      poLineId: poLine.id,
      description: poLine.description,
      qty,
      unitPrice,
      amount: mulAmount(qty, unitPrice),
      itemId: poLine.item_id,
      warehouseId,
      batchNo: typeof l.batchNo === "string" ? l.batchNo.trim() : "",
      expiryDate: l.expiryDate ? String(l.expiryDate).trim().slice(0, 10) : null,
      serials: Array.isArray(l.serials) ? l.serials.map((s) => String(s).trim()).filter((s) => s !== "") : [],
    });
  }

  const total = prepared.reduce((acc, l) => acc + l.amount, 0n);
  if (total <= 0n) throw new LedgerError("Receipt total must be greater than 0", 400);
  for (const l of prepared) {
    if (l.itemId && l.warehouseId) {
      await assertIncomingLots(db, ctx.companyId, {
        itemId: l.itemId, warehouseId: l.warehouseId, qty: l.qty, date: body.date,
        refType: "GR", refId: "", batchNo: l.batchNo, expiryDate: l.expiryDate, serials: l.serials,
      });
    }
  }

  const number = await nextNumber(db, ctx.companyId, "GR", "goods_receipts", undefined, ctx.userId);
  const purchasePref = await purchasePrefs(db, ctx.companyId);
  const invAccount = await accountIdByCode(db, ctx.companyId, purchasePref.purchaseAccount);
  const accruedAccount = await accountIdByCode(db, ctx.companyId, purchasePref.accruedPurchaseAccount);

  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo ?? `Penerimaan barang ${number}`,
    source: "GR",
    userId: ctx.userId,
    lines: [
      { accountId: invAccount, debit: fmt(total) },
      { accountId: accruedAccount, credit: fmt(total) },
    ],
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO goods_receipts (id, company_id, number, date, po_id, status, journal_id, memo, total)
     VALUES ($1,$2,$3,$4,$5,'POSTED',$6,$7,$8)`,
    [id, ctx.companyId, number, body.date, body.poId, journal.id, body.memo ?? "", fmt(total)],
  );
  for (const l of prepared) {
    await db.query(
      `INSERT INTO goods_receipt_lines
         (id, company_id, receipt_id, po_line_id, description, qty, unit_price, amount, batch_no, expiry_date, serials)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        randomUUID(), ctx.companyId, id, l.poLineId, l.description,
        fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.batchNo, l.expiryDate, JSON.stringify(l.serials),
      ],
    );
    if (l.itemId && l.warehouseId) {
      await insertItemMovement(db, {
        companyId: ctx.companyId,
        itemId: l.itemId,
        warehouseId: l.warehouseId,
        type: "IN",
        date: body.date,
        qty: l.qty,
        unitCost: l.unitPrice,
        refType: "GR",
        refId: id,
        journalId: journal.id,
        memo: body.memo ?? `Penerimaan ${number}`,
      });
      await registerIncomingLots(db, ctx, {
        itemId: l.itemId, warehouseId: l.warehouseId, qty: l.qty, unitCost: l.unitPrice, date: body.date,
        refType: "GR", refId: id, batchNo: l.batchNo, expiryDate: l.expiryDate, serials: l.serials,
        memo: body.memo ?? `Penerimaan ${number}`,
      });
      if (purchasePref.receiveUpdateMode !== "NEVER") {
        await db.query(`UPDATE items SET last_purchase_price = $1 WHERE id = $2 AND company_id = $3`, [
          fmt(l.unitPrice), l.itemId, ctx.companyId,
        ]);
      }
    }
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "goods_receipt",
    entityId: id,
    detail: { number, journal: journal.number, total: fmt(total) },
  });
  return {
    id,
    number,
    poId: body.poId,
    date: body.date,
    status: "POSTED",
    total: fmt(total),
    journalId: journal.id,
    journalNumber: journal.number,
  };
}

export async function listGoodsReceipts(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT gr.id, gr.number, gr.date, gr.po_id, po.number AS po_number,
            gr.status, gr.journal_id, gr.memo, gr.total, gr.created_at
       FROM goods_receipts gr
       LEFT JOIN purchase_orders po ON po.id = gr.po_id
      WHERE gr.company_id = $1
      ORDER BY gr.date DESC, gr.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function getGoodsReceipt(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; po_id: string; status: string;
    journal_id: string; memo: string; total: string; created_at: string;
  }>(
    `SELECT id, number, date, po_id, status, journal_id, memo, total, created_at
       FROM goods_receipts WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const gr = r.rows[0];
  if (!gr) throw new LedgerError("Goods receipt not found", 404);
  const lines = await db.query(
    `SELECT id, po_line_id, description, qty, unit_price, amount
       FROM goods_receipt_lines WHERE receipt_id = $1 AND company_id = $2 ORDER BY id`,
    [id, companyId],
  );
  return { ...gr, lines: lines.rows };
}

export async function voidGoodsReceipt(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; number: string; journal_id: string; status: string }>(
    `SELECT id, number, journal_id, status FROM goods_receipts WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const gr = r.rows[0];
  if (!gr) throw new LedgerError("Goods receipt not found", 404);
  if (gr.status === "VOID") throw new LedgerError("Goods receipt already void", 400);
  await assertVoidIncomingLots(db, ctx.companyId, "GR", id);

  const revNumber = await reverseJournalLines(db, ctx, gr.journal_id, `Reversal of goods receipt ${gr.number}`);
  await db.query(
    `UPDATE goods_receipts SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await voidIncomingLots(db, ctx.companyId, "GR", id);
  await deleteMovementsByRef(db, ctx.companyId, "GR", id);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "goods_receipt",
    entityId: id,
    detail: { number: gr.number, reversal: revNumber },
  });
  return { id, number: gr.number, status: "VOID", reversalNumber: revNumber };
}

// ---------------------------------------------------------- Purchase invoice

async function paidAmountForInvoice(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const r = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount
       FROM purchase_payments
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  return dec(r.rows[0]?.amount ?? "0");
}

async function returnsAndAppliedForInvoice(
  db: Queryable,
  companyId: string,
  invoiceId: string,
): Promise<bigint> {
  const ret = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total + tax_amount - exchange_total - exchange_tax_amount),0) AS total FROM purchase_returns
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const app = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM down_payment_applications
      WHERE company_id = $1 AND kind = 'PURCHASE' AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const retApp = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM return_applications
      WHERE company_id = $1 AND kind = 'PURCHASE' AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const tp = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM third_party_payments
      WHERE company_id = $1 AND purchase_invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const claim = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM supplier_claims
      WHERE company_id = $1 AND purchase_invoice_id = $2 AND status = 'POSTED'
        AND settlement = 'AP_REDUCTION'`,
    [companyId, invoiceId],
  );
  return dec(ret.rows[0]?.total ?? "0") + dec(app.rows[0]?.amount ?? "0") + dec(retApp.rows[0]?.amount ?? "0")
    + dec(tp.rows[0]?.amount ?? "0") + dec(claim.rows[0]?.amount ?? "0");
}

async function getInvoiceRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; supplier_name: string; contact_id: string | null; po_id: string | null;
    status: string; tax_amount: string; total: string; journal_id: string; memo: string; created_at: string;
    due_date: string | null; payment_term_id: string | null; kind: string; vat_creditable: boolean;
    fob: string; fob_term_id: string | null; fob_term_name: string | null;
    withholding_amount: string; withholding_number: string;
  }>(
    `SELECT pi.id, pi.number, pi.date, pi.supplier_name, pi.contact_id, pi.po_id, pi.status, pi.tax_amount, pi.total,
            pi.journal_id, pi.memo, pi.created_at, pi.due_date, pi.payment_term_id, pi.kind, pi.vat_creditable,
            pi.withholding_amount, pi.withholding_number,
            pi.fob, pi.fob_term_id, ft.name AS fob_term_name
       FROM purchase_invoices pi
       LEFT JOIN fob_terms ft ON ft.id = pi.fob_term_id
      WHERE pi.id = $1 AND pi.company_id = $2`,
    [id, companyId],
  );
  const inv = r.rows[0];
  if (!inv) throw new LedgerError("Purchase invoice not found", 404);
  return inv;
}

export async function createPurchaseInvoice(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date: string;
    supplierName?: string;
    contactId?: string;
    poId?: string;
    taxAmount?: string | number;
    memo?: string;
    paymentTermId?: string;
    dueDate?: string;
    fobTermId?: string;
    fob?: string;
    extraCosts?: { name?: string; amount: string | number }[];
    roundingAmount?: string | number;
    taxId?: string;
    vatCreditable?: boolean | string;
    lines: PurchaseLineInput[];
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "purchase");

  // F218: PPN Masukan tidak dapat dikreditkan → PPN dikapitalisasi ke persediaan/beban.
  let vatCreditable = true;
  if (body?.vatCreditable !== undefined && body?.vatCreditable !== null && (body.vatCreditable as unknown) !== "") {
    if (typeof body.vatCreditable === "boolean") vatCreditable = body.vatCreditable;
    else if (body.vatCreditable === "true" || body.vatCreditable === "1") vatCreditable = true;
    else if (body.vatCreditable === "false" || body.vatCreditable === "0") vatCreditable = false;
    else throw new LedgerError("vatCreditable must be a boolean", 400);
  }

  const contact = body?.contactId
    ? await resolveContact(db, ctx.companyId, body.contactId, "SUPPLIER")
    : null;
  const supplierName = body?.supplierName || contact?.name || "";
  const contactId = contact?.id ?? null;
  if (!body?.date || !supplierName) throw new LedgerError("date and supplierName required", 400);
  const due = await resolveDueDate(db, ctx.companyId, body.date, body.paymentTermId, body.dueDate);
  const fobTerm = await resolveFobTerm(db, ctx.companyId, body.fobTermId);
  const fob = fobTerm ? fobTerm.code : String(body.fob ?? "").trim();
  const lines = normalizeLines(body.lines);
  for (const l of lines) l.itemId = await resolveItemId(db, ctx.companyId, l.itemId);
  // F229: PPh 23 item-level — baris ber-kode objek dihitung DPP (amount baris) x tarif (eksplisit / master PPh 23).
  if (lines.some((l) => l.pph23ObjectCode)) {
    const defaultPph23Rate = await masterWithholdingRate(db, ctx.companyId, "PPH23");
    for (const l of lines) {
      if (!l.pph23ObjectCode) continue;
      const r = l.pph23Rate ?? defaultPph23Rate;
      if (r <= 0n || r > dec("100")) throw new LedgerError("pph23Rate must be greater than 0 and at most 100", 400);
      l.pph23Rate = r;
      l.pph23Base = l.amount;
      l.pph23Amount = calcWithholdingAmount(l.amount, r);
    }
  }
  for (const l of lines) {
    if (l.isAsset && !l.accountId) throw new LedgerError("asset line requires accountId", 400);
  }
  const expenseAccountIds = [...new Set(lines.map((l) => l.accountId).filter((x): x is string => !!x))];
  for (const accountId of expenseAccountIds) {
    const acc = await db.query<{ id: string; type: string }>(
      `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
      [accountId, ctx.companyId],
    );
    if (!acc.rows[0]) throw new LedgerError("accountId not found", 404);
    const isAssetLine = lines.some((l) => l.accountId === accountId && l.isAsset);
    if (isAssetLine) {
      if (acc.rows[0].type !== "ASSET") throw new LedgerError("Asset line accountId must be an ASSET account", 400);
    } else if (acc.rows[0].type !== "EXPENSE") throw new LedgerError("accountId must be an EXPENSE account", 400);
  }
  const kind =
    expenseAccountIds.length === 0 ? "INVENTORY" : lines.every((l) => l.accountId) ? "EXPENSE" : "MIXED";
  const linesTotal = lines.reduce((acc, l) => acc + l.amount, 0n);
  const extraCosts = (Array.isArray(body.extraCosts) ? body.extraCosts : []).map((c, i) => {
    if (!c) throw new LedgerError(`extra cost ${i + 1} invalid`, 400);
    const amount = dec((c.amount ?? 0) as string | number);
    if (amount < 0n) throw new LedgerError("Extra cost amount cannot be negative", 400);
    return { name: String(c.name ?? "").trim() || `Biaya tambahan ${i + 1}`, amount };
  });
  const extraTotal = extraCosts.reduce((acc, c) => acc + c.amount, 0n);
  let rounding = 0n;
  if (body.roundingAmount !== undefined && body.roundingAmount !== null && body.roundingAmount !== "") {
    rounding = dec(body.roundingAmount);
  }
  const total = linesTotal + extraTotal + rounding;
  if (total <= 0n) throw new LedgerError("Invoice total must be greater than 0", 400);
  const explicitTax = body.taxAmount !== undefined && body.taxAmount !== null && body.taxAmount !== "";
  // F238: fallback pajak default kontak bila item tidak menentukan pajak.
  const taxId = body.taxId || (explicitTax ? null : ((await defaultItemTaxId(db, ctx.companyId, lines.map((l) => l.itemId), "PURCHASE")) ?? contact?.defaultTaxId ?? null));
  let tax = 0n;
  if (explicitTax) {
    tax = dec(body.taxAmount as string | number);
    if (tax < 0n) throw new LedgerError("taxAmount cannot be negative", 400);
  } else if (taxId) {
    tax = await taxFromRateConfigured(db, ctx.companyId, total, await getTaxRate(db, ctx.companyId, taxId, body.date));
  }
  if (total + tax <= 0n) throw new LedgerError("Invoice total must be greater than 0", 400);

  const purchasePref = await purchasePrefs(db, ctx.companyId);
  const accruedAccount = await accountIdByCode(db, ctx.companyId, purchasePref.accruedPurchaseAccount);
  const inventoryAccount = await accountIdByCode(db, ctx.companyId, purchasePref.purchaseAccount);
  const vatAccount = taxId
    ? await resolveTaxAccount(db, ctx.companyId, taxId, "PURCHASE")
    : await accountIdByCode(db, ctx.companyId, "1150");
  const apAccount = await payableAccountId(db, ctx.companyId);
  const roundingAccount = await accountIdByCode(db, ctx.companyId, purchasePref.roundingAccount);
  const differenceAccount = await accountIdByCode(db, ctx.companyId, purchasePref.differenceAccount);

  if (body.poId && expenseAccountIds.length > 0) {
    throw new LedgerError("Expense lines cannot be used with a purchase order", 400);
  }

  let debitAccount = inventoryAccount;
  let receivedValue = 0n;
  let poSupplier: { contactId: string | null; supplierName: string } | null = null;
  if (body.poId) {
    const po = await getPoRow(db, ctx.companyId, body.poId);
    poSupplier = { contactId: po.contact_id, supplierName: po.supplier_name };
    receivedValue = await receivedValueForPo(db, ctx.companyId, body.poId);
    if (receivedValue <= 0n) {
      throw new LedgerError("No goods received for this purchase order", 400);
    }
    const receivedQty = await receivedQtyForPo(db, ctx.companyId, body.poId);
    const invoiceQty = lines.filter((l) => !l.accountId).reduce((acc, l) => acc + l.qty, 0n);
    if (invoiceQty > receivedQty) {
      throw new LedgerError("Invoice quantity exceeds received quantity", 400);
    }
    debitAccount = accruedAccount;
  }
  // ALWAYS: nilai penerimaan diperbarui mengikuti faktur. NEVER: tidak diperbarui.
  // SAME_PERIOD: hanya bila tanggal faktur dan penerimaan barang satu periode.
  let updateReceivedValue = purchasePref.receiveUpdateMode === "ALWAYS";
  if (purchasePref.receiveUpdateMode === "SAME_PERIOD") {
    updateReceivedValue = await receiptsSamePeriod(db, ctx.companyId, body.poId, body.date);
  }

  const goodsTotal = lines.filter((l) => !l.accountId).reduce((acc, l) => acc + l.amount, 0n);
  const expenseByAccount = new Map<string, bigint>();
  let assetTotal = 0n;
  for (const l of lines) {
    if (!l.accountId) continue;
    if (l.isAsset) {
      assetTotal += l.amount;
      continue;
    }
    expenseByAccount.set(l.accountId, (expenseByAccount.get(l.accountId) ?? 0n) + l.amount);
  }
  const assetInterimAccount = assetTotal > 0n
    ? await accountIdByCode(db, ctx.companyId, purchasePref.assetInterimAccount)
    : "";
  const journalLines: { accountId: string; debit?: string; credit?: string }[] = [];
  const priceDifference = body.poId && goodsTotal > 0n ? goodsTotal - receivedValue : 0n;
  // F135: beda pemasok PO vs faktur → selisih biaya ke akun selisih biaya pemasok lain
  const sameSupplier = !poSupplier || (poSupplier.contactId && contactId
    ? poSupplier.contactId === contactId
    : poSupplier.supplierName.trim().toLowerCase() === supplierName.trim().toLowerCase());
  let differenceAccountUsed = updateReceivedValue ? inventoryAccount : differenceAccount;
  if (body.poId && !sameSupplier) {
    differenceAccountUsed = await accountIdByCode(db, ctx.companyId, purchasePref.otherSupplierDifferenceAccount);
  }
  let splitDifference =
    !!body.poId &&
    priceDifference !== 0n &&
    purchasePref.differenceDateMode === "RECEIPT";
  let differenceDate: string | null = null;
  if (splitDifference) {
    differenceDate = await earliestReceiptDate(db, ctx.companyId, body.poId!, body.date);
    if (differenceDate === body.date) splitDifference = false;
  }
  if (splitDifference && differenceDate) {
    const closedThrough = await getClosedThroughDate(db, ctx.companyId);
    if (closedThrough && differenceDate <= closedThrough) {
      throw new LedgerError("Period is closed", 409);
    }
  }
  if (body.poId && goodsTotal > 0n) {
    // Pelunasan Utang Belum Ditagih sebesar nilai penerimaan; selisih harga masuk persediaan
    // (bila penerimaan diperbarui) atau akun selisih biaya pembelian.
    if (splitDifference) {
      const accruedDebit = priceDifference < 0n ? receivedValue + priceDifference : receivedValue;
      if (accruedDebit > 0n) journalLines.push({ accountId: accruedAccount, debit: fmt(accruedDebit) });
    } else {
      if (receivedValue > 0n) journalLines.push({ accountId: accruedAccount, debit: fmt(receivedValue) });
      if (priceDifference > 0n) {
        journalLines.push({ accountId: differenceAccountUsed, debit: fmt(priceDifference) });
      } else if (priceDifference < 0n) {
        journalLines.push({ accountId: differenceAccountUsed, credit: fmt(-priceDifference) });
      }
    }
  } else if (goodsTotal > 0n) {
    if (debitAccount === inventoryAccount) {
      // F120: akun pembelian/persediaan per kategori barang (fallback ke preferensi modul)
      const catAccounts = await itemCategoryAccounts(db, ctx.companyId, lines.map((l) => l.itemId));
      const goodsByAccount = new Map<string, bigint>();
      for (const l of lines) {
        if (l.accountId) continue;
        const cat = l.itemId ? catAccounts.get(l.itemId) : undefined;
        const acc = cat?.purchaseAccountId ?? cat?.inventoryAccountId ?? debitAccount;
        goodsByAccount.set(acc, (goodsByAccount.get(acc) ?? 0n) + l.amount);
      }
      for (const [accountId, amount] of goodsByAccount) {
        if (amount > 0n) journalLines.push({ accountId, debit: fmt(amount) });
      }
    } else {
      journalLines.push({ accountId: debitAccount, debit: fmt(goodsTotal) });
    }
  }
  for (const [accountId, amount] of expenseByAccount) {
    journalLines.push({ accountId, debit: fmt(amount) });
  }
  // F135: baris aset tetap dibeli lewat faktur pembelian didebit ke akun perantara pembelian aset
  if (assetTotal > 0n) journalLines.push({ accountId: assetInterimAccount, debit: fmt(assetTotal) });
  if (extraTotal > 0n) {
    // landed cost: biaya tambahan dikapitalisasi ke persediaan (masuk HPP saat barang terjual)
    if (debitAccount === inventoryAccount && goodsTotal > 0n && journalLines[0].accountId === inventoryAccount) {
      journalLines[0].debit = fmt(dec(journalLines[0].debit as string) + extraTotal);
    } else {
      journalLines.push({ accountId: inventoryAccount, debit: fmt(extraTotal) });
    }
  }
  if (rounding > 0n) journalLines.push({ accountId: roundingAccount, debit: fmt(rounding) });
  if (rounding < 0n) journalLines.push({ accountId: roundingAccount, credit: fmt(-rounding) });
  if (tax > 0n) {
    if (vatCreditable) {
      journalLines.push({ accountId: vatAccount, debit: fmt(tax) });
    } else {
      // F218: PPN Masukan tidak dapat dikreditkan → dibebankan ke akun beban (kind EXPENSE)
      // atau dikapitalisasi ke persediaan (kind INVENTORY/MIXED).
      const expenseAcc = [...expenseByAccount.keys()][0];
      const target = kind === "EXPENSE" && expenseAcc ? expenseAcc : inventoryAccount;
      const existing = journalLines.find((l) => l.accountId === target && l.debit);
      if (existing) existing.debit = fmt(dec(existing.debit as string) + tax);
      else journalLines.push({ accountId: target, debit: fmt(tax) });
    }
  }
  const mainApCredit = splitDifference
    ? (priceDifference < 0n ? receivedValue + priceDifference : receivedValue) + extraTotal + rounding + tax
    : total + tax;
  const itemWithholding = lines.reduce((acc, l) => acc + l.pph23Amount, 0n);
  if (itemWithholding > 0n) {
    if (itemWithholding >= mainApCredit) {
      throw new LedgerError("PPh 23 withholding must be less than invoice amount", 400);
    }
    const taxPrefs = await getModulePreferenceValues(db, ctx.companyId, "tax");
    const pphPayable = await accountIdByCode(db, ctx.companyId, String(taxPrefs.pphPayableAccount || "2200"));
    journalLines.push({ accountId: pphPayable, credit: fmt(itemWithholding) });
  }
  journalLines.push({ accountId: apAccount, credit: fmt(mainApCredit - itemWithholding) });

  const number = await nextNumber(db, ctx.companyId, "PI", "purchase_invoices", undefined, ctx.userId);
  const withholdingNumber = itemWithholding > 0n ? `BP23-${number}` : "";
  const memo = body.memo === undefined ? purchasePref.purchaseMemo : body.memo;
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: memo || `Tagihan pembelian ${number}`,
    source: "PI",
    userId: ctx.userId,
    lines: journalLines,
  });
  let differenceJournal: { id: string; number: string } | null = null;
  if (splitDifference && differenceDate) {
    const diffLines = priceDifference > 0n
      ? [
          { accountId: differenceAccountUsed, debit: fmt(priceDifference) },
          { accountId: apAccount, credit: fmt(priceDifference) },
        ]
      : [
          { accountId: accruedAccount, debit: fmt(-priceDifference) },
          { accountId: differenceAccountUsed, credit: fmt(-priceDifference) },
        ];
    differenceJournal = await postJournal(db, {
      companyId: ctx.companyId,
      date: differenceDate,
      memo: `Selisih biaya pembelian ${number}`,
      source: "PI",
      userId: ctx.userId,
      lines: diffLines,
    });
  }

  const id = randomUUID();
  await db.query(
    `INSERT INTO purchase_invoices
       (id, company_id, number, date, supplier_name, contact_id, po_id, status, tax_amount, total, journal_id, memo,
        due_date, payment_term_id, extra_costs, extra_cost_total, rounding_amount, kind, fob_term_id, fob, vat_creditable,
        withholding_amount, withholding_number)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'POSTED',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
    [
      id, ctx.companyId, number, body.date, supplierName, contactId,
      body.poId ?? null, fmt(tax), fmt(total), journal.id, memo,
      due.dueDate, due.paymentTermId,
      JSON.stringify(extraCosts.map((c) => ({ name: c.name, amount: fmt(c.amount) }))),
      fmt(extraTotal), fmt(rounding), kind, fobTerm?.id ?? null, fob, vatCreditable,
      fmt(itemWithholding), withholdingNumber,
    ],
  );
  for (const l of lines) {
    const lineId = randomUUID();
    await db.query(
      `INSERT INTO purchase_invoice_lines
         (id, company_id, invoice_id, description, qty, unit_price, amount, item_id, account_id, is_asset,
          pph23_object_code, pph23_rate, pph23_base, pph23_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [lineId, ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.itemId, l.accountId, l.isAsset,
       l.pph23ObjectCode, l.pph23Rate === null ? null : fmt(l.pph23Rate), fmt(l.pph23Base), fmt(l.pph23Amount)],
    );
    await saveLineAttributes(db, ctx, "PURCHASE_INVOICE", id, lineId, l.attributes);
    if (updateReceivedValue && l.itemId) {
      await db.query(`UPDATE items SET last_purchase_price = $1 WHERE id = $2 AND company_id = $3`, [
        fmt(l.unitPrice), l.itemId, ctx.companyId,
      ]);
    }
  }
  // F230: potongan PPh 23 pada faktur pembelian otomatis menghasilkan bukti potong (type WITHHELD).
  let pph23WithholdingId: string | null = null;
  if (itemWithholding > 0n) {
    const whBase = lines.reduce((acc, l) => acc + l.pph23Base, 0n);
    const label = pph23ObjectLabel(lines.filter((l) => l.pph23ObjectCode).map((l) => l.pph23ObjectCode as string));
    pph23WithholdingId = await recordAutoPph23Withholding(db, ctx, {
      date: body.date,
      type: "WITHHELD",
      counterpartName: supplierName,
      contactId,
      taxObject: label.taxObject,
      taxObjectCode: label.taxObjectCode,
      baseAmount: whBase,
      rate: pph23RateFromAmount(whBase, itemWithholding),
      amount: itemWithholding,
      bankAccountId: null,
      journalId: journal.id,
      note: `Faktur pembelian ${number}`,
      certificateNumber: withholdingNumber,
      sourceType: "PURCHASE_INVOICE",
      sourceId: id,
    });
    await db.query(
      `UPDATE purchase_invoices SET pph23_withholding_id = $1 WHERE id = $2 AND company_id = $3`,
      [pph23WithholdingId, id, ctx.companyId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "purchase_invoice",
    entityId: id,
    detail: {
      number,
      journal: journal.number,
      differenceJournal: differenceJournal?.number ?? null,
      total: fmt(total),
      tax: fmt(tax),
      priceDifference: fmt(priceDifference),
    },
  });
  return {
    id,
    number,
    supplierName,
    contactId,
    date: body.date,
    poId: body.poId ?? null,
    kind,
    status: "POSTED",
    fob,
    fobTermId: fobTerm?.id ?? null,
    fobTermName: fobTerm?.name ?? null,
    dueDate: due.dueDate,
    paymentTermId: due.paymentTermId,
    extraCosts: extraCosts.map((c) => ({ name: c.name, amount: fmt(c.amount) })),
    extraCostTotal: fmt(extraTotal),
    roundingAmount: fmt(rounding),
    taxAmount: fmt(tax),
    total: fmt(total),
    vatCreditable,
    withholdingAmount: fmt(itemWithholding),
    withholdingNumber,
    pph23WithholdingId,
    totalPayable: fmt(total + tax - itemWithholding),
    priceDifference: fmt(priceDifference),
    journalId: journal.id,
    journalNumber: journal.number,
    differenceJournalId: differenceJournal?.id ?? null,
    differenceJournalNumber: differenceJournal?.number ?? null,
  };
}

export async function listPurchaseInvoices(db: Queryable, companyId: string) {
  const r = await db.query<{
    id: string; number: string; date: string; supplier_name: string; contact_id: string | null; po_id: string | null;
    status: string; tax_amount: string; total: string; journal_id: string; memo: string; created_at: string;
    fob: string; fob_term_id: string | null; fob_term_name: string | null; vat_creditable: boolean;
    withholding_amount: string; withholding_number: string;
  }>(
    `SELECT pi.id, pi.number, pi.date, pi.supplier_name, pi.contact_id, pi.po_id, pi.status, pi.tax_amount, pi.total,
            pi.journal_id, pi.memo, pi.created_at, pi.vat_creditable, pi.withholding_amount, pi.withholding_number,
            pi.due_date, pi.payment_term_id, pi.extra_costs, pi.extra_cost_total, pi.rounding_amount, pi.kind,
            pi.fob, pi.fob_term_id, ft.name AS fob_term_name
       FROM purchase_invoices pi
       LEFT JOIN fob_terms ft ON ft.id = pi.fob_term_id
      WHERE pi.company_id = $1
      ORDER BY pi.date DESC, pi.number DESC`,
    [companyId],
  );
  const data = [];
  for (const inv of r.rows) {
    const total = dec(inv.total);
    const tax = dec(inv.tax_amount);
    const payable = total + tax - dec(inv.withholding_amount);
    const paid = await paidAmountForInvoice(db, companyId, inv.id);
    const deducted = await returnsAndAppliedForInvoice(db, companyId, inv.id);
    data.push({
      ...inv,
      total_payable: fmt(payable),
      paid_amount: fmt(paid),
      remaining: fmt(payable - paid - deducted),
    });
  }
  return { data };
}

export async function getPurchaseInvoice(db: Queryable, companyId: string, id: string) {
  const inv = await getInvoiceRow(db, companyId, id);
  const lines = await db.query(
    `SELECT l.id, l.description, l.qty, l.unit_price, l.amount, l.account_id, l.is_asset,
            l.pph23_object_code, l.pph23_rate, l.pph23_base, l.pph23_amount,
            a.code AS account_code, a.name AS account_name
       FROM purchase_invoice_lines l
       LEFT JOIN accounts a ON a.id = l.account_id
      WHERE l.invoice_id = $1 AND l.company_id = $2 ORDER BY l.id`,
    [id, companyId],
  );
  const payments = await db.query(
    `SELECT id, number, date, amount, status FROM purchase_payments
      WHERE company_id = $1 AND invoice_id = $2 ORDER BY date, number`,
    [companyId, id],
  );
  const total = dec(inv.total);
  const tax = dec(inv.tax_amount);
  const payable = total + tax - dec(inv.withholding_amount);
  const paid = await paidAmountForInvoice(db, companyId, id);
  const deducted = await returnsAndAppliedForInvoice(db, companyId, id);
  return {
    ...inv,
    lines: await attachLineAttributes(db, companyId, "PURCHASE_INVOICE", lines.rows),
    payments: payments.rows,
    total_payable: fmt(payable),
    paid_amount: fmt(paid),
    remaining: fmt(payable - paid - deducted),
  };
}

export async function voidPurchaseInvoice(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const inv = await getInvoiceRow(db, ctx.companyId, id);
  if (inv.status === "VOID") throw new LedgerError("Purchase invoice already void", 400);
  const paid = await paidAmountForInvoice(db, ctx.companyId, id);
  if (paid > 0n) throw new LedgerError("Void payments first", 400);

  const revNumber = await reverseJournalLines(db, ctx, inv.journal_id, `Reversal of purchase invoice ${inv.number}`);
  await db.query(
    `UPDATE purchase_invoices SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await voidAutoPph23WithholdingBySource(db, ctx.companyId, "PURCHASE_INVOICE", id);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "purchase_invoice",
    entityId: id,
    detail: { number: inv.number, reversal: revNumber },
  });
  return { id, number: inv.number, status: "VOID", reversalNumber: revNumber };
}

// --------------------------------------------------------- Purchase payment

export async function createPurchasePayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    invoiceId: string; bankAccountId: string; date: string; amount: string | number;
    memo?: string; debitAccountId?: string;
    withholdingAmount?: string | number; withholdingNumber?: string;
    withholdingBase?: string | number;
    taxObject?: string; taxObjectCode?: string; withholdingRate?: string | number;
    withholdingKind?: string;
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "purchase");

  if (!body?.invoiceId || !body?.bankAccountId || !body?.date) {
    throw new LedgerError("invoiceId, bankAccountId and date required", 400);
  }
  const inv = await getInvoiceRow(db, ctx.companyId, body.invoiceId);
  if (inv.status === "VOID") throw new LedgerError("Purchase invoice is VOID", 400);

  const payable = dec(inv.total) + dec(inv.tax_amount) - dec(inv.withholding_amount);
  const paid = await paidAmountForInvoice(db, ctx.companyId, body.invoiceId);
  const remaining = payable - paid;
  const amount = positive(body.amount, "amount");
  if (amount > remaining) throw new LedgerError("Payment amount exceeds remaining invoice balance", 400);

  // F201: withholdingKind menentukan jenis PPh; default PPh 23 (perilaku lama).
  const withholdingKind = body.withholdingKind !== undefined && body.withholdingKind !== null && body.withholdingKind !== ""
    ? String(body.withholdingKind)
    : "PPH23";
  if (!["PPH23", "PPH_4_2", "PPH_22", "PPH_15", "PPH_FINAL", "PPH_24", "PPH_26"].includes(withholdingKind)) {
    throw new LedgerError("Invalid withholding kind", 400);
  }
  // F204: hitung otomatis PPh 23/PPh 26 dari DPP x tarif (master atau override) bila withholdingAmount kosong.
  let withholdingRate: bigint | null = body.withholdingRate !== undefined && body.withholdingRate !== null && body.withholdingRate !== ""
    ? dec(body.withholdingRate)
    : null;
  let withholding: bigint;
  let withholdingDpp = amount;
  if (body.withholdingAmount !== undefined && body.withholdingAmount !== null && body.withholdingAmount !== "") {
    withholding = dec(body.withholdingAmount);
  } else if (body.withholdingBase !== undefined && body.withholdingBase !== null && body.withholdingBase !== "") {
    const base = dec(body.withholdingBase);
    if (base <= 0n) throw new LedgerError("withholdingBase must be greater than 0", 400);
    const rate = withholdingRate ?? await masterWithholdingRate(db, ctx.companyId, withholdingKind);
    if (rate <= 0n || rate > dec("100")) throw new LedgerError("withholdingRate must be greater than 0 and at most 100", 400);
    withholdingRate = rate;
    withholdingDpp = base;
    withholding = calcWithholdingAmount(base, rate);
  } else {
    withholding = 0n;
  }
  if (withholding < 0n) throw new LedgerError("withholdingAmount cannot be negative", 400);
  if (withholding > 0n) {
    if (withholding >= amount) throw new LedgerError("withholdingAmount must be less than amount", 400);
    if (!body.withholdingNumber || !String(body.withholdingNumber).trim()) {
      throw new LedgerError("withholdingNumber required", 400);
    }
  }

  const bank = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  const bankRow = bank.rows[0];
  if (!bankRow) throw new LedgerError("Bank account not found", 404);

  const apAccount = body.debitAccountId
    ? await accountIdById(db, ctx.companyId, body.debitAccountId)
    : await payableAccountId(db, ctx.companyId);
  const lines: { accountId: string; debit?: string; credit?: string }[] = [
    { accountId: apAccount, debit: fmt(amount) },
  ];
  if (withholding > 0n) {
    const taxPrefs = await getModulePreferenceValues(db, ctx.companyId, "tax");
    const pphPayable = await accountIdByCode(db, ctx.companyId, String(taxPrefs.pphPayableAccount || "2200"));
    lines.push({ accountId: pphPayable, credit: fmt(withholding) });
  }
  lines.push({ accountId: bankRow.account_id, credit: fmt(amount - withholding) });

  const number = await nextNumber(db, ctx.companyId, "PPY", "purchase_payments", undefined, ctx.userId);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo ?? `Pembayaran tagihan ${number}`,
    source: "PPY",
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO purchase_payments
       (id, company_id, number, date, invoice_id, bank_account_id, amount, journal_id, status, memo,
        withholding_amount, withholding_number)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'POSTED',$9,$10,$11)`,
    [
      id, ctx.companyId, number, body.date, body.invoiceId,
      bankRow.id, fmt(amount), journal.id, body.memo ?? "",
      fmt(withholding), withholding > 0n ? String(body.withholdingNumber).trim() : "",
    ],
  );

  let pph23WithholdingId: string | null = null;
  let pphFinalWithholdingId: string | null = null;
  if (withholding > 0n && withholdingKind !== "PPH23") {
    pphFinalWithholdingId = await recordAutoPphFinalWithholding(db, ctx, {
      date: body.date,
      taxKind: withholdingKind,
      type: "WITHHELD",
      counterpartName: inv.supplier_name,
      contactId: inv.contact_id,
      taxObject: body.taxObject,
      baseAmount: withholdingDpp,
      rate: withholdingRate,
      amount: withholding,
      bankAccountId: bankRow.id,
      journalId: journal.id,
      note: `Pembayaran pembelian ${number}`,
      certificateNumber: String(body.withholdingNumber).trim(),
      sourceType: "PURCHASE_PAYMENT",
      sourceId: id,
    });
    await db.query(
      `UPDATE purchase_payments SET pph_final_withholding_id = $1 WHERE id = $2 AND company_id = $3`,
      [pphFinalWithholdingId, id, ctx.companyId],
    );
  } else if (withholding > 0n) {
    pph23WithholdingId = await recordAutoPph23Withholding(db, ctx, {
      date: body.date,
      type: "WITHHELD",
      counterpartName: inv.supplier_name,
      contactId: inv.contact_id,
      taxObject: body.taxObject,
      taxObjectCode: body.taxObjectCode,
      baseAmount: withholdingDpp,
      rate: withholdingRate,
      amount: withholding,
      bankAccountId: bankRow.id,
      journalId: journal.id,
      note: `Pembayaran pembelian ${number}`,
      certificateNumber: String(body.withholdingNumber).trim(),
      sourceType: "PURCHASE_PAYMENT",
      sourceId: id,
    });
    await db.query(
      `UPDATE purchase_payments SET pph23_withholding_id = $1 WHERE id = $2 AND company_id = $3`,
      [pph23WithholdingId, id, ctx.companyId],
    );
  }

  const newPaid = paid + amount;
  let invoiceStatus = inv.status;
  if (newPaid >= payable) {
    await db.query(
      `UPDATE purchase_invoices SET status = 'PAID' WHERE id = $1 AND company_id = $2`,
      [body.invoiceId, ctx.companyId],
    );
    invoiceStatus = "PAID";
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "purchase_payment",
    entityId: id,
    detail: { number, journal: journal.number, amount: fmt(amount), withholding: fmt(withholding), invoiceStatus },
  });
  return {
    id,
    number,
    invoiceId: body.invoiceId,
    bankAccountId: bankRow.id,
    date: body.date,
    amount: fmt(amount),
    withholdingAmount: fmt(withholding),
    withholdingNumber: withholding > 0n ? String(body.withholdingNumber).trim() : "",
    pph23WithholdingId,
    pphFinalWithholdingId,
    withholdingKind,
    status: "POSTED",
    invoiceStatus,
    journalId: journal.id,
    journalNumber: journal.number,
  };
}

export async function listPurchasePayments(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT pp.id, pp.number, pp.date, pp.invoice_id, pi.number AS invoice_number,
            pp.bank_account_id, ba.name AS bank_account_name,
            pp.amount, pp.journal_id, pp.status, pp.memo, pp.created_at,
            pp.withholding_amount, pp.withholding_number, pp.pph23_withholding_id, pp.pph_final_withholding_id
       FROM purchase_payments pp
       LEFT JOIN purchase_invoices pi ON pi.id = pp.invoice_id
       LEFT JOIN bank_accounts ba ON ba.id = pp.bank_account_id
      WHERE pp.company_id = $1
      ORDER BY pp.date DESC, pp.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function getPurchasePayment(db: Queryable, companyId: string, id: string) {
  const r = await db.query(
    `SELECT pp.id, pp.number, pp.date, pp.invoice_id, pi.number AS invoice_number,
            pp.bank_account_id, ba.name AS bank_account_name,
            pp.amount, pp.journal_id, pp.status, pp.memo, pp.created_at,
            pp.withholding_amount, pp.withholding_number, pp.pph23_withholding_id, pp.pph_final_withholding_id
       FROM purchase_payments pp
       LEFT JOIN purchase_invoices pi ON pi.id = pp.invoice_id
       LEFT JOIN bank_accounts ba ON ba.id = pp.bank_account_id
      WHERE pp.id = $1 AND pp.company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Purchase payment not found", 404);
  return row;
}

export async function voidPurchasePayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{
    id: string; number: string; invoice_id: string; journal_id: string; status: string;
    pph23_withholding_id: string | null; pph_final_withholding_id: string | null;
  }>(
    `SELECT id, number, invoice_id, journal_id, status, pph23_withholding_id, pph_final_withholding_id
       FROM purchase_payments WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const pay = r.rows[0];
  if (!pay) throw new LedgerError("Purchase payment not found", 404);
  if (pay.status === "VOID") throw new LedgerError("Purchase payment already void", 400);

  const revNumber = await reverseJournalLines(db, ctx, pay.journal_id, `Reversal of purchase payment ${pay.number}`);
  await db.query(
    `UPDATE purchase_payments SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (pay.pph23_withholding_id) {
    await db.query(
      `UPDATE pph23_withholdings SET status = 'VOID' WHERE id = $1 AND company_id = $2 AND status = 'POSTED'`,
      [pay.pph23_withholding_id, ctx.companyId],
    );
  }
  if (pay.pph_final_withholding_id) {
    await db.query(
      `UPDATE pph_final_withholdings SET status = 'VOID' WHERE id = $1 AND company_id = $2 AND status = 'POSTED'`,
      [pay.pph_final_withholding_id, ctx.companyId],
    );
  }

  const inv = await getInvoiceRow(db, ctx.companyId, pay.invoice_id);
  let invoiceStatus = inv.status;
  if (inv.status !== "VOID") {
    const payable = dec(inv.total) + dec(inv.tax_amount);
    const paid = await paidAmountForInvoice(db, ctx.companyId, pay.invoice_id);
    const next = paid >= payable ? "PAID" : "POSTED";
    if (next !== inv.status) {
      await db.query(
        `UPDATE purchase_invoices SET status = $1 WHERE id = $2 AND company_id = $3`,
        [next, pay.invoice_id, ctx.companyId],
      );
    }
    invoiceStatus = next;
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "purchase_payment",
    entityId: id,
    detail: { number: pay.number, reversal: revNumber, invoiceStatus },
  });
  return {
    id,
    number: pay.number,
    status: "VOID",
    invoiceId: pay.invoice_id,
    invoiceStatus,
    reversalNumber: revNumber,
  };
}
