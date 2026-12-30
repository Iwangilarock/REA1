import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import {
  assertOutgoingLots,
  consumeOutgoingLots,
  consumeStockFifo,
  deleteMovementsByRef,
  divAmount,
  getStockState,
  insertItemMovement,
  resolveItemId,
  resolveWarehouseId,
  restoreOutgoingLots,
} from "./inventory.service.js";
import { resolveDueDate } from "./terms.js";
import { itemCategoryAccounts, resolveContact } from "./master-data.service.js";
import { normalizeFob, resolveDeliveryTerm, resolveFobTerm, resolveShippingMethod } from "./shipping.service.js";
import { resolveSalesperson } from "./sales-advanced.service.js";
import { assertModuleEnabled, getModulePreferenceValues } from "./module-preferences.service.js";
import { defaultItemTaxId, getTaxRate, resolveTaxAccount, taxFromRateConfigured } from "./tax.service.js";
import { applyPriceAdjustments } from "./price-adjustment.service.js";
import { attachLineAttributes, mergeItemAttributes, saveLineAttributes } from "./custom-attribute.service.js";
import { isValidEmail, MailerError, sendMail } from "../mailer.js";
import { renderEmailTemplate } from "./doc-email.service.js";
import {
  normalizeObjectCode,
  pph23ObjectLabel,
  pph23RateFromAmount,
  recordAutoPph23Withholding,
  voidAutoPph23WithholdingBySource,
} from "./pph23.service.js";
import { calcWithholdingAmount, masterWithholdingRate, PPH_FINAL_KINDS, recordAutoPphFinalWithholding } from "./pph-final.service.js";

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

async function salesPrefs(db: Queryable, companyId: string): Promise<{
  salesAccount: string;
  salesMemo: string;
  accruedDeliveryAccount: string;
  discountAccount: string;
  downPaymentAccount: string;
}> {
  const p = await getModulePreferenceValues(db, companyId, "sales");
  return {
    salesAccount: String(p.defaultSalesAccount || "4100"),
    salesMemo: String(p.salesInvoiceMemo ?? ""),
    accruedDeliveryAccount: String(p.accruedDeliveryAccount || "1190"),
    discountAccount: String(p.salesDiscountAccount || "4210"),
    downPaymentAccount: String(p.salesDownPaymentAccount || "2130"),
  };
}

async function receivableAccountId(db: Queryable, companyId: string): Promise<string> {
  const p = await getModulePreferenceValues(db, companyId, "accounting");
  return accountIdByCode(db, companyId, String(p.receivableAccount || "1200"));
}

async function pphPrepaidAccountId(db: Queryable, companyId: string): Promise<string> {
  const p = await getModulePreferenceValues(db, companyId, "tax");
  return accountIdByCode(db, companyId, String(p.pphPrepaidAccount || "1160"));
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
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

export interface SalesLineInput {
  description: string;
  qty: string | number;
  unitPrice?: string | number;
  itemId?: string;
  discount?: string | number;
  attributes?: Record<string, string | number | null>;
  // F221: PPh 23 item-level
  pph23ObjectCode?: string;
  pph23Rate?: string | number;
}

function normalizeLines(lines: SalesLineInput[] | undefined): {
  description: string; qty: bigint; unitPrice: bigint; amount: bigint; discount: bigint; itemId: string | null;
  attributes: Record<string, string | number | null>;
  pph23ObjectCode: string; pph23Rate: bigint | null; pph23Base: bigint; pph23Amount: bigint;
}[] {
  if (!Array.isArray(lines) || lines.length === 0) throw new LedgerError("lines required", 400);
  return lines.map((l, i) => {
    if (!l) throw new LedgerError(`line ${i + 1} invalid`, 400);
    const qty = positive(l.qty, "qty");
    const unitPrice = positive(l.unitPrice, "unitPrice");
    const gross = mulAmount(qty, unitPrice);
    let discount = 0n;
    if (l.discount !== undefined && l.discount !== null && l.discount !== "") {
      discount = dec(l.discount);
      if (discount < 0n) throw new LedgerError("discount cannot be negative", 400);
      if (discount > gross) throw new LedgerError("discount cannot exceed line amount", 400);
    }
    const amount = gross - discount;
    const itemId = typeof l.itemId === "string" && l.itemId ? l.itemId : null;
    const attributes = l.attributes && typeof l.attributes === "object" && !Array.isArray(l.attributes) ? l.attributes : {};
    const pph23ObjectCode = normalizeObjectCode(l.pph23ObjectCode);
    let pph23Rate: bigint | null = null;
    if (l.pph23Rate !== undefined && l.pph23Rate !== null && (l.pph23Rate as unknown) !== "") {
      pph23Rate = dec(l.pph23Rate);
      if (pph23Rate <= 0n || pph23Rate > dec("100")) throw new LedgerError(`line ${i + 1}: pph23Rate must be greater than 0 and at most 100`, 400);
    }
    if (pph23Rate !== null && !pph23ObjectCode) throw new LedgerError(`line ${i + 1}: pph23ObjectCode required`, 400);
    return { description: String(l.description ?? ""), qty, unitPrice, amount, discount, itemId, attributes, pph23ObjectCode, pph23Rate, pph23Base: 0n, pph23Amount: 0n };
  });
}

function normalizeHeaderDiscount(v: unknown, linesTotal: bigint): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const d = dec(v as string | number);
  if (d < 0n) throw new LedgerError("discountAmount cannot be negative", 400);
  if (d > linesTotal) throw new LedgerError("discountAmount cannot exceed lines total", 400);
  return d;
}

// Diskon bertingkat: tiap tingkat berupa persen, diterapkan berurutan setelah diskon header.
function normalizeDiscountTiers(v: unknown): bigint[] {
  if (v === undefined || v === null || v === "") return [];
  const raw = Array.isArray(v) ? v : String(v).split(",");
  if (raw.length > 5) throw new LedgerError("discountTiers max 5 levels", 400);
  const tiers: bigint[] = [];
  for (const t of raw) {
    if (t === undefined || t === null || String(t).trim() === "") continue;
    const pct = dec(String(t).trim());
    if (pct <= 0n || pct > 100n * SCALE) throw new LedgerError("discount tier must be between 0 and 100", 400);
    tiers.push(pct);
  }
  return tiers;
}

function applyDiscountTiers(base: bigint, tiers: bigint[]): { discount: bigint; result: bigint } {
  let running = base;
  let discount = 0n;
  for (const pct of tiers) {
    const d = (running * pct + 50n * SCALE) / (100n * SCALE);
    discount += d;
    running -= d;
  }
  return { discount, result: running };
}

// ------------------------------------------------------------------ SO

async function getSoRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; customer_name: string; contact_id: string | null; status: string; memo: string; total: string; created_at: string;
    delivery_term_id: string | null; fob: string; delivery_term_name: string | null;
    fob_term_id: string | null; fob_term_name: string | null;
    discount_amount: string; salesperson_id: string | null; salesperson_name: string | null;
  }>(
    `SELECT so.id, so.number, so.date, so.customer_name, so.contact_id, so.status, so.memo, so.total, so.created_at,
            so.delivery_term_id, so.fob, dt.name AS delivery_term_name,
            so.fob_term_id, ft.name AS fob_term_name,
            so.discount_amount, so.salesperson_id, sp.name AS salesperson_name
       FROM sales_orders so
       LEFT JOIN delivery_terms dt ON dt.id = so.delivery_term_id
       LEFT JOIN fob_terms ft ON ft.id = so.fob_term_id
       LEFT JOIN salespersons sp ON sp.id = so.salesperson_id
      WHERE so.id = $1 AND so.company_id = $2`,
    [id, companyId],
  );
  const so = r.rows[0];
  if (!so) throw new LedgerError("Sales order not found", 404);
  return so;
}

async function getSoLines(db: Queryable, companyId: string, soId: string) {
  const r = await db.query<{
    id: string; so_id: string; description: string; qty: string; unit_price: string; amount: string;
    discount: string; item_id: string | null;
  }>(
    `SELECT id, so_id, description, qty, unit_price, amount, discount, item_id
       FROM sales_order_lines WHERE so_id = $1 AND company_id = $2 ORDER BY id`,
    [soId, companyId],
  );
  return r.rows;
}

export async function createSalesOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date: string; customerName?: string; contactId?: string; memo?: string;
    deliveryTermId?: string; fob?: string; fobTermId?: string; lines: SalesLineInput[];
    discountAmount?: string | number; salespersonId?: string;
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "sales");

  const contact = body?.contactId
    ? await resolveContact(db, ctx.companyId, body.contactId, "CUSTOMER")
    : null;
  const customerName = body?.customerName || contact?.name || "";
  const contactId = contact?.id ?? null;
  if (!body?.date || !customerName) throw new LedgerError("date and customerName required", 400);
  const deliveryTerm = await resolveDeliveryTerm(db, ctx.companyId, body.deliveryTermId);
  const fobTerm = await resolveFobTerm(db, ctx.companyId, body.fobTermId);
  const fob = fobTerm ? fobTerm.code : normalizeFob(body.fob);
  const salesperson = await resolveSalesperson(db, ctx.companyId, body.salespersonId);
  const lines = normalizeLines(body.lines);
  for (const l of lines) l.itemId = await resolveItemId(db, ctx.companyId, l.itemId);
  const linesTotal = lines.reduce((acc, l) => acc + l.amount, 0n);
  const discountAmount = normalizeHeaderDiscount(body.discountAmount, linesTotal);
  const total = linesTotal - discountAmount;
  const number = await nextNumber(db, ctx.companyId, "SO", "sales_orders", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO sales_orders (id, company_id, number, date, customer_name, contact_id, status, memo, total,
            delivery_term_id, fob, discount_amount, salesperson_id, fob_term_id)
     VALUES ($1,$2,$3,$4,$5,$6,'DRAFT',$7,$8,$9,$10,$11,$12,$13)`,
    [id, ctx.companyId, number, body.date, customerName, contactId, body.memo ?? "", fmt(total),
      deliveryTerm?.id ?? null, fob, fmt(discountAmount), salesperson?.id ?? null, fobTerm?.id ?? null],
  );
  for (const l of lines) {
    await db.query(
      `INSERT INTO sales_order_lines (id, company_id, so_id, description, qty, unit_price, amount, discount, item_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), fmt(l.discount), l.itemId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "sales_order",
    entityId: id,
    detail: { number, total: fmt(total) },
  });
  return {
    id,
    number,
    status: "DRAFT",
    customerName,
    contactId,
    date: body.date,
    memo: body.memo ?? "",
    total: fmt(total),
    discountAmount: fmt(discountAmount),
    salespersonId: salesperson?.id ?? null,
    salespersonName: salesperson?.name ?? null,
    deliveryTermId: deliveryTerm?.id ?? null,
    deliveryTermName: deliveryTerm?.name ?? null,
    fob,
    fobTermId: fobTerm?.id ?? null,
    fobTermName: fobTerm?.name ?? null,
  };
}

export async function listSalesOrders(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT so.id, so.number, so.date, so.customer_name, so.contact_id, so.status, so.memo, so.total, so.created_at,
            so.delivery_term_id, so.fob, dt.name AS delivery_term_name,
            so.fob_term_id, ft.name AS fob_term_name,
            so.discount_amount, so.salesperson_id, sp.name AS salesperson_name
       FROM sales_orders so
       LEFT JOIN delivery_terms dt ON dt.id = so.delivery_term_id
       LEFT JOIN fob_terms ft ON ft.id = so.fob_term_id
       LEFT JOIN salespersons sp ON sp.id = so.salesperson_id
      WHERE so.company_id = $1
      ORDER BY so.date DESC, so.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

async function deliveredQtyForSoLine(db: Queryable, companyId: string, soLineId: string): Promise<bigint> {
  const r = await db.query<{ qty: string }>(
    `SELECT COALESCE(SUM(dl.qty),0) AS qty
       FROM delivery_lines dl
       JOIN deliveries d ON d.id = dl.delivery_id
      WHERE dl.company_id = $1 AND dl.so_line_id = $2 AND d.status = 'POSTED'`,
    [companyId, soLineId],
  );
  return dec(r.rows[0]?.qty ?? "0");
}

async function deliveredValueForSo(db: Queryable, companyId: string, soId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(total),0) AS total
       FROM deliveries
      WHERE company_id = $1 AND so_id = $2 AND status = 'POSTED'`,
    [companyId, soId],
  );
  return dec(r.rows[0]?.total ?? "0");
}

export async function getSalesOrder(db: Queryable, companyId: string, id: string) {
  const so = await getSoRow(db, companyId, id);
  const rawLines = await getSoLines(db, companyId, id);
  const lines = [];
  for (const l of rawLines) {
    const delivered = await deliveredQtyForSoLine(db, companyId, l.id);
    lines.push({
      ...l,
      delivered_qty: fmt(delivered),
      remaining_qty: fmt(dec(l.qty) - delivered),
    });
  }
  const deliveries = await db.query(
    `SELECT id, number, date, status, total FROM deliveries
      WHERE company_id = $1 AND so_id = $2 ORDER BY date, number`,
    [companyId, id],
  );
  return { ...so, lines, deliveries: deliveries.rows };
}

export async function updateSalesOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    date?: string; customerName?: string; contactId?: string; memo?: string;
    deliveryTermId?: string; fob?: string; fobTermId?: string; lines?: SalesLineInput[];
    discountAmount?: string | number; salespersonId?: string;
  },
) {
  const so = await getSoRow(db, ctx.companyId, id);
  if (so.status !== "DRAFT") throw new LedgerError("Only DRAFT sales order can be updated", 400);
  const date = body.date ?? so.date;
  const contact = body.contactId
    ? await resolveContact(db, ctx.companyId, body.contactId, "CUSTOMER")
    : null;
  const customerName = body.customerName || contact?.name || so.customer_name;
  const contactId = contact?.id ?? so.contact_id;
  const memo = body.memo ?? so.memo;
  const deliveryTermId =
    body.deliveryTermId === undefined
      ? so.delivery_term_id
      : (await resolveDeliveryTerm(db, ctx.companyId, body.deliveryTermId))?.id ?? null;
  const fobTerm =
    body.fobTermId === undefined
      ? (so.fob_term_id ? await resolveFobTerm(db, ctx.companyId, so.fob_term_id) : null)
      : await resolveFobTerm(db, ctx.companyId, body.fobTermId);
  const fob = fobTerm ? fobTerm.code : normalizeFob(body.fob, body.fobTermId === undefined ? so.fob : "");
  const salespersonId =
    body.salespersonId === undefined
      ? so.salesperson_id
      : (await resolveSalesperson(db, ctx.companyId, body.salespersonId))?.id ?? null;
  let linesTotal = dec(so.total) + dec(so.discount_amount);
  if (body.lines !== undefined) {
    const lines = normalizeLines(body.lines);
    for (const l of lines) l.itemId = await resolveItemId(db, ctx.companyId, l.itemId);
    linesTotal = lines.reduce((acc, l) => acc + l.amount, 0n);
    await db.query(`DELETE FROM sales_order_lines WHERE so_id = $1 AND company_id = $2`, [id, ctx.companyId]);
    for (const l of lines) {
      await db.query(
        `INSERT INTO sales_order_lines (id, company_id, so_id, description, qty, unit_price, amount, discount, item_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), fmt(l.discount), l.itemId],
      );
    }
  }
  const discountAmount =
    body.discountAmount === undefined
      ? normalizeHeaderDiscount(so.discount_amount, linesTotal)
      : normalizeHeaderDiscount(body.discountAmount, linesTotal);
  const total = linesTotal - discountAmount;
  await db.query(
    `UPDATE sales_orders SET date = $1, customer_name = $2, memo = $3, total = $4, contact_id = $5,
            delivery_term_id = $6, fob = $7, discount_amount = $8, salesperson_id = $9, fob_term_id = $12
      WHERE id = $10 AND company_id = $11`,
    [date, customerName, memo, fmt(total), contactId, deliveryTermId, fob, fmt(discountAmount), salespersonId, id, ctx.companyId, fobTerm?.id ?? null],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "sales_order",
    entityId: id,
    detail: { number: so.number },
  });
  return getSalesOrder(db, ctx.companyId, id);
}

export async function confirmSalesOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const so = await getSoRow(db, ctx.companyId, id);
  if (so.status !== "DRAFT") throw new LedgerError("Sales order is not DRAFT", 400);
  await db.query(
    `UPDATE sales_orders SET status = 'CONFIRMED' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CONFIRM",
    entity: "sales_order",
    entityId: id,
    detail: { number: so.number },
  });
  return { id, number: so.number, status: "CONFIRMED" };
}

export async function voidSalesOrder(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const so = await getSoRow(db, ctx.companyId, id);
  if (so.status === "VOID") throw new LedgerError("Sales order already void", 400);
  await db.query(
    `UPDATE sales_orders SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "sales_order",
    entityId: id,
    detail: { number: so.number },
  });
  return { id, number: so.number, status: "VOID" };
}

// ------------------------------------------------------------- Delivery (DO)

export async function createDelivery(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    soId: string;
    date: string;
    memo?: string;
    warehouseId?: string;
    lines: {
      soLineId: string; qty: string | number; warehouseId?: string;
      batchNo?: string; serials?: string[];
    }[];
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "sales");

  if (!body?.soId || !body?.date) throw new LedgerError("soId and date required", 400);
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);
  const so = await getSoRow(db, ctx.companyId, body.soId);
  if (so.status !== "CONFIRMED") throw new LedgerError("Sales order must be CONFIRMED", 400);

  const prepared: {
    soLineId: string; description: string; qty: bigint; unitPrice: bigint; amount: bigint;
    itemId: string | null; warehouseId: string | null; costUnit: bigint; costAmount: bigint;
    serials: string[]; batchNo: string;
  }[] = [];
  const stockCache = new Map<string, { qty: bigint; value: bigint }>();
  const fifoCache = new Map<string, { qty: bigint; cost: bigint }>();


  for (const l of body.lines) {
    if (!l?.soLineId) throw new LedgerError("soLineId required per line", 400);
    const pl = await db.query<{
      id: string; description: string; qty: string; unit_price: string;
      item_id: string | null; item_code: string | null; cost_method: string | null;
    }>(
      `SELECT sol.id, sol.description, sol.qty, sol.unit_price, sol.item_id, i.code AS item_code,
              i.cost_method
         FROM sales_order_lines sol
         LEFT JOIN items i ON i.id = sol.item_id
        WHERE sol.id = $1 AND sol.so_id = $2 AND sol.company_id = $3`,
      [l.soLineId, body.soId, ctx.companyId],
    );
    const soLine = pl.rows[0];
    if (!soLine) throw new LedgerError("Sales order line not found", 404);
    const qty = positive(l.qty, "qty");
    const ordered = dec(soLine.qty);
    const already = await deliveredQtyForSoLine(db, ctx.companyId, soLine.id);
    const remaining = ordered - already;
    if (qty > remaining) {
      throw new LedgerError("Delivery quantity exceeds remaining SO quantity", 400);
    }
    const unitPrice = dec(soLine.unit_price);
    let itemId: string | null = null;
    let warehouseId: string | null = null;
    let costUnit = 0n;
    let costAmount = 0n;
    if (soLine.item_id) {
      itemId = soLine.item_id;
      warehouseId = await resolveWarehouseId(db, ctx.companyId, l.warehouseId ?? body.warehouseId);
      const key = `${itemId}:${warehouseId}`;
      if (soLine.cost_method === "FIFO") {
        const cur = await getStockState(db, ctx.companyId, itemId, warehouseId);
        const prev = fifoCache.get(key) ?? { qty: 0n, cost: 0n };
        const available = cur.qty - prev.qty;
        if (qty > available) {
          throw new LedgerError(
            `Insufficient stock for item ${soLine.item_code ?? soLine.description}; available ${fmt(available)}, requested ${fmt(qty)}`,
            400,
          );
        }
        const total = (await consumeStockFifo(db, ctx.companyId, itemId, warehouseId, prev.qty + qty)).totalCost;
        costAmount = total - prev.cost;
        costUnit = divAmount(costAmount, qty);
        fifoCache.set(key, { qty: prev.qty + qty, cost: total });
      } else {
        let st = stockCache.get(key);
        if (!st) {
          const cur = await getStockState(db, ctx.companyId, itemId, warehouseId);
          st = { qty: cur.qty, value: cur.value };
        }
        if (qty > st.qty) {
          throw new LedgerError(
            `Insufficient stock for item ${soLine.item_code ?? soLine.description}; available ${fmt(st.qty)}, requested ${fmt(qty)}`,
            400,
          );
        }
        costUnit = st.qty > 0n ? divAmount(st.value, st.qty) : 0n;
        costAmount = mulAmount(qty, costUnit);
        st.qty -= qty;
        st.value -= costAmount;
        stockCache.set(key, st);
      }
    }
    prepared.push({
      soLineId: soLine.id,
      description: soLine.description,
      qty,
      unitPrice,
      amount: mulAmount(qty, unitPrice),
      itemId,
      warehouseId,
      costUnit,
      costAmount,
      serials: Array.isArray(l.serials) ? l.serials.map((s) => String(s).trim()).filter((s) => s !== "") : [],
      batchNo: typeof l.batchNo === "string" ? l.batchNo.trim() : "",
    });
  }

  const total = prepared.reduce((acc, l) => acc + l.amount, 0n);
  if (total <= 0n) throw new LedgerError("Delivery total must be greater than 0", 400);
  const totalHpp = prepared.reduce((acc, l) => acc + l.costAmount, 0n);
  for (const l of prepared) {
    if (l.itemId && l.warehouseId) {
      await assertOutgoingLots(db, ctx.companyId, {
        itemId: l.itemId, warehouseId: l.warehouseId, qty: l.qty, date: body.date,
        refType: "DO", refId: "", serials: l.serials, batchNo: l.batchNo,
      });
    }
  }

  const number = await nextNumber(db, ctx.companyId, "DO", "deliveries", undefined, ctx.userId);
  const salesPref = await salesPrefs(db, ctx.companyId);
  const accruedAccount = await accountIdByCode(db, ctx.companyId, salesPref.accruedDeliveryAccount);
  const revenueAccount = await accountIdByCode(db, ctx.companyId, salesPref.salesAccount);
  // F120: akun penjualan/persediaan/HPP per kategori barang (fallback ke preferensi modul)
  const catAccounts = await itemCategoryAccounts(db, ctx.companyId, prepared.map((l) => l.itemId));
  const revenueByAccount = new Map<string, bigint>();
  for (const l of prepared) {
    const accountId = (l.itemId ? catAccounts.get(l.itemId)?.salesAccountId : null) ?? revenueAccount;
    revenueByAccount.set(accountId, (revenueByAccount.get(accountId) ?? 0n) + l.amount);
  }
  const journalLines: { accountId: string; debit?: string; credit?: string }[] = [
    { accountId: accruedAccount, debit: fmt(total) },
    ...[...revenueByAccount].map(([accountId, amount]) => ({ accountId, credit: fmt(amount) })),
  ];
  if (totalHpp > 0n) {
    const invPref = await getModulePreferenceValues(db, ctx.companyId, "inventory");
    const accPref = await getModulePreferenceValues(db, ctx.companyId, "accounting");
    const cogsAccount = await accountIdByCode(db, ctx.companyId, String(accPref.cogsAccount || "5100"));
    const invAccount = await accountIdByCode(db, ctx.companyId, String(invPref.inventoryAccount || "1300"));
    const cogsByAccount = new Map<string, bigint>();
    const invByAccount = new Map<string, bigint>();
    for (const l of prepared) {
      const cat = l.itemId ? catAccounts.get(l.itemId) : undefined;
      const cogsAcc = cat?.cogsAccountId ?? cogsAccount;
      const invAcc = cat?.inventoryAccountId ?? invAccount;
      cogsByAccount.set(cogsAcc, (cogsByAccount.get(cogsAcc) ?? 0n) + l.costAmount);
      invByAccount.set(invAcc, (invByAccount.get(invAcc) ?? 0n) + l.costAmount);
    }
    for (const [accountId, amount] of cogsByAccount) {
      if (amount > 0n) journalLines.push({ accountId, debit: fmt(amount) });
    }
    for (const [accountId, amount] of invByAccount) {
      if (amount > 0n) journalLines.push({ accountId, credit: fmt(amount) });
    }
  }
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo ?? `Pengiriman penjualan ${number}`,
    source: "DO",
    userId: ctx.userId,
    lines: journalLines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO deliveries (id, company_id, number, date, so_id, status, journal_id, memo, total)
     VALUES ($1,$2,$3,$4,$5,'POSTED',$6,$7,$8)`,
    [id, ctx.companyId, number, body.date, body.soId, journal.id, body.memo ?? "", fmt(total)],
  );
  for (const l of prepared) {
    await db.query(
      `INSERT INTO delivery_lines
         (id, company_id, delivery_id, so_line_id, description, qty, unit_price, amount, warehouse_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        randomUUID(), ctx.companyId, id, l.soLineId, l.description,
        fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.warehouseId,
      ],
    );
    if (l.itemId && l.warehouseId) {
      await insertItemMovement(db, {
        companyId: ctx.companyId,
        itemId: l.itemId,
        warehouseId: l.warehouseId,
        type: "OUT",
        date: body.date,
        qty: l.qty,
        unitCost: l.costUnit,
        amount: l.costAmount,
        refType: "DO",
        refId: id,
        journalId: journal.id,
        memo: body.memo ?? `Pengiriman ${number}`,
      });
      await consumeOutgoingLots(db, ctx, {
        itemId: l.itemId, warehouseId: l.warehouseId, qty: l.qty, unitCost: l.costUnit, date: body.date,
        refType: "DO", refId: id, serials: l.serials, batchNo: l.batchNo,
        memo: body.memo ?? `Pengiriman ${number}`,
      });
    }
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "delivery",
    entityId: id,
    detail: { number, journal: journal.number, total: fmt(total) },
  });
  return {
    id,
    number,
    soId: body.soId,
    date: body.date,
    status: "POSTED",
    total: fmt(total),
    journalId: journal.id,
    journalNumber: journal.number,
  };
}

export async function listDeliveries(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT d.id, d.number, d.date, d.so_id, so.number AS so_number,
            d.status, d.journal_id, d.memo, d.total, d.created_at
       FROM deliveries d
       LEFT JOIN sales_orders so ON so.id = d.so_id
      WHERE d.company_id = $1
      ORDER BY d.date DESC, d.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function getDelivery(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; so_id: string; status: string;
    journal_id: string; memo: string; total: string; created_at: string;
  }>(
    `SELECT id, number, date, so_id, status, journal_id, memo, total, created_at
       FROM deliveries WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const d = r.rows[0];
  if (!d) throw new LedgerError("Delivery not found", 404);
  const lines = await db.query(
    `SELECT id, so_line_id, description, qty, unit_price, amount
       FROM delivery_lines WHERE delivery_id = $1 AND company_id = $2 ORDER BY id`,
    [id, companyId],
  );
  return { ...d, lines: lines.rows };
}

export async function voidDelivery(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; number: string; journal_id: string; status: string }>(
    `SELECT id, number, journal_id, status FROM deliveries WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const d = r.rows[0];
  if (!d) throw new LedgerError("Delivery not found", 404);
  if (d.status === "VOID") throw new LedgerError("Delivery already void", 400);

  const revNumber = await reverseJournalLines(db, ctx, d.journal_id, `Reversal of delivery ${d.number}`);
  await db.query(
    `UPDATE deliveries SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await restoreOutgoingLots(db, ctx.companyId, "DO", id);
  await deleteMovementsByRef(db, ctx.companyId, "DO", id);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "delivery",
    entityId: id,
    detail: { number: d.number, reversal: revNumber },
  });
  return { id, number: d.number, status: "VOID", reversalNumber: revNumber };
}

// -------------------------------------------------------- Sales invoice (SI)

async function receivedAmountForInvoice(db: Queryable, companyId: string, invoiceId: string): Promise<bigint> {
  const r = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(CASE WHEN currency_code = 'IDR' AND base_amount = 0 AND base_withholding = 0
                               THEN amount ELSE base_amount + base_withholding END),0) AS amount
       FROM sales_receipts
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
    `SELECT COALESCE(SUM(total + tax_amount - exchange_total - exchange_tax_amount),0) AS total FROM sales_returns
      WHERE company_id = $1 AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const app = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM down_payment_applications
      WHERE company_id = $1 AND kind = 'SALES' AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  const retApp = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM return_applications
      WHERE company_id = $1 AND kind = 'SALES' AND invoice_id = $2 AND status = 'POSTED'`,
    [companyId, invoiceId],
  );
  return dec(ret.rows[0]?.total ?? "0") + dec(app.rows[0]?.amount ?? "0") + dec(retApp.rows[0]?.amount ?? "0");
}

async function getInvoiceRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; customer_name: string; contact_id: string | null; so_id: string | null;
    status: string; tax_amount: string; total: string; journal_id: string; memo: string; created_at: string;
    due_date: string | null; payment_term_id: string | null; project_id: string | null;
    delivery_term_id: string | null; fob: string; delivery_term_name: string | null;
    fob_term_id: string | null; fob_term_name: string | null;
    discount_amount: string; salesperson_id: string | null; salesperson_name: string | null;
    gift_voucher_amount: string; sales_category_id: string | null;
    sales_category_code: string | null; sales_category_name: string | null;
    discount_tiers: unknown; withholding_amount: string; withholding_number: string;
    currency_code: string; exchange_rate: string; foreign_total: string; foreign_tax_amount: string;
    foreign_discount_amount: string; foreign_gift_voucher_amount: string; foreign_withholding_amount: string;
    emailed_at: string | Date | null; emailed_to: string | null;
    other_cost_amount: string; other_cost_tax_allocated: string;
  }>(
    `SELECT si.id, si.number, si.date, si.customer_name, si.contact_id, si.so_id, si.status, si.tax_amount, si.total,
            si.journal_id, si.memo, si.created_at, si.due_date, si.payment_term_id, si.project_id,
            si.delivery_term_id, si.fob, dt.name AS delivery_term_name,
            si.fob_term_id, ft.name AS fob_term_name,
            si.discount_amount, si.salesperson_id, sp.name AS salesperson_name,
            si.gift_voucher_amount, si.sales_category_id,
            sc.code AS sales_category_code, sc.name AS sales_category_name,
            si.discount_tiers, si.withholding_amount, si.withholding_number,
            si.currency_code, si.exchange_rate, si.foreign_total, si.foreign_tax_amount,
            si.foreign_discount_amount, si.foreign_gift_voucher_amount, si.foreign_withholding_amount,
            si.emailed_at, si.emailed_to, si.other_cost_amount, si.other_cost_tax_allocated
       FROM sales_invoices si
       LEFT JOIN delivery_terms dt ON dt.id = si.delivery_term_id
       LEFT JOIN fob_terms ft ON ft.id = si.fob_term_id
       LEFT JOIN salespersons sp ON sp.id = si.salesperson_id
       LEFT JOIN sales_categories sc ON sc.id = si.sales_category_id
      WHERE si.id = $1 AND si.company_id = $2`,
    [id, companyId],
  );
  const inv = r.rows[0];
  if (!inv) throw new LedgerError("Sales invoice not found", 404);
  return inv;
}

export async function createSalesInvoice(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date: string;
    customerName?: string;
    contactId?: string;
    soId?: string;
    projectId?: string;
    taxAmount?: string | number;
    memo?: string;
    paymentTermId?: string;
    dueDate?: string;
    deliveryTermId?: string;
    shippingMethodId?: string;
    fob?: string;
    fobTermId?: string;
    discountAmount?: string | number;
    discountTiers?: (string | number)[];
    withholdingAmount?: string | number;
    withholdingNumber?: string;
    currencyCode?: string;
    exchangeRate?: string | number;
    salespersonId?: string;
    salesCategoryId?: string;
    giftVoucherCodes?: string[];
    giftVoucherCode?: string;
    taxId?: string;
    otherCosts?: { accountId: string; description?: string; amount: string | number; allocateToTax?: boolean }[];
    lines: SalesLineInput[];
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "sales");

  const contact = body?.contactId
    ? await resolveContact(db, ctx.companyId, body.contactId, "CUSTOMER")
    : null;
  const customerName = body?.customerName || contact?.name || "";
  const contactId = contact?.id ?? null;
  if (!body?.date || !customerName) throw new LedgerError("date and customerName required", 400);
  const due = await resolveDueDate(db, ctx.companyId, body.date, body.paymentTermId, body.dueDate);
  const deliveryTerm = await resolveDeliveryTerm(db, ctx.companyId, body.deliveryTermId);
  const shippingMethod = await resolveShippingMethod(db, ctx.companyId, body.shippingMethodId);
  const fobTerm = await resolveFobTerm(db, ctx.companyId, body.fobTermId);
  const fob = fobTerm ? fobTerm.code : normalizeFob(body.fob);
  const salesperson = await resolveSalesperson(db, ctx.companyId, body.salespersonId);

  let salesCategoryId: string | null = null;
  if (body.salesCategoryId) {
    const cat = await db.query(
      `SELECT 1 FROM sales_categories WHERE id = $1 AND company_id = $2`,
      [body.salesCategoryId, ctx.companyId],
    );
    if (!cat.rows.length) throw new LedgerError("Sales category not found", 404);
    salesCategoryId = body.salesCategoryId;
  }

  // F70: bila faktur memakai kategori penjualan, isi harga/diskon baris yang belum diisi
  // dari Penyesuaian Harga/Diskon aktif kategori tsb (harga eksplisit tidak ditimpa).
  const rawLines: SalesLineInput[] = Array.isArray(body.lines) ? body.lines.map((l) => ({ ...l })) : [];
  if (salesCategoryId) await applyPriceAdjustments(db, ctx.companyId, salesCategoryId, rawLines);
  // F71: harga grosir per kuantitas — bila baris belum punya harga setelah penyesuaian kategori,
  // pakai tier SALES (min_qty <= qty, min_qty terbesar menang), fallback harga jual master.
  // Urutan harga: eksplisit > penyesuaian kategori > tier SALES > harga jual master.
  for (const l of rawLines) {
    if (!l || !l.itemId) continue;
    const hasPrice = l.unitPrice !== undefined && l.unitPrice !== null && (l.unitPrice as unknown) !== "";
    if (hasPrice) continue;
    const qty = dec(l.qty ?? 0);
    if (qty <= 0n) continue;
    const tier = await db.query<{ unit_price: string }>(
      `SELECT unit_price FROM item_price_tiers
        WHERE company_id = $1 AND item_id = $2 AND tier_type = 'SALES' AND min_qty <= $3
        ORDER BY min_qty DESC LIMIT 1`,
      [ctx.companyId, l.itemId, fmt(qty)],
    );
    if (tier.rows.length) {
      l.unitPrice = tier.rows[0].unit_price;
    } else {
      const item = await db.query<{ selling_price: string }>(
        `SELECT selling_price FROM items WHERE id = $1 AND company_id = $2`,
        [l.itemId, ctx.companyId],
      );
      if (item.rows.length && dec(item.rows[0].selling_price) > 0n) {
        l.unitPrice = fmt(dec(item.rows[0].selling_price));
      }
    }
  }

  // F71: penyesuaian kategori dipakai lagi setelah harga terisi agar diskon dihitung dari
  // harga final (tier/master). Bila sudah dihitung pada pass pertama, pass ini tidak mengubah.
  if (salesCategoryId) await applyPriceAdjustments(db, ctx.companyId, salesCategoryId, rawLines);
  const lines = normalizeLines(rawLines);
  for (const l of lines) l.itemId = await resolveItemId(db, ctx.companyId, l.itemId);
  // F221: PPh 23 item-level — baris ber-kode objek dihitung DPP (amount baris) x tarif (eksplisit / master PPh 23).
  let itemWithholding = 0n;
  if (lines.some((l) => l.pph23ObjectCode)) {
    const defaultPph23Rate = await masterWithholdingRate(db, ctx.companyId, "PPH23");
    for (const l of lines) {
      if (!l.pph23ObjectCode) continue;
      const r = l.pph23Rate ?? defaultPph23Rate;
      if (r <= 0n || r > dec("100")) throw new LedgerError("pph23Rate must be greater than 0 and at most 100", 400);
      l.pph23Rate = r;
      l.pph23Base = l.amount;
      l.pph23Amount = calcWithholdingAmount(l.amount, r);
      itemWithholding += l.pph23Amount;
    }
  }
  const linesTotal = lines.reduce((acc, l) => acc + l.amount, 0n);
  const discountAmount = normalizeHeaderDiscount(body.discountAmount, linesTotal);
  const discountTiers = normalizeDiscountTiers(body.discountTiers);
  const tiered = applyDiscountTiers(linesTotal - discountAmount, discountTiers);
  const discountTotal = discountAmount + tiered.discount;

  const voucherCodes = [...new Set([
    ...(Array.isArray(body.giftVoucherCodes) ? body.giftVoucherCodes : []),
    ...(body.giftVoucherCode ? [body.giftVoucherCode] : []),
  ].map((c) => String(c).trim()).filter(Boolean))];
  let voucherTotal = 0n;
  const vouchers: { id: string; code: string; amount: bigint }[] = [];
  for (const code of voucherCodes) {
    const vr = await db.query<{
      id: string; code: string; amount: string; expiry_date: string | Date | null; status: string;
    }>(
      `SELECT id, code, amount, expiry_date, status FROM gift_vouchers
        WHERE company_id = $1 AND code = $2`,
      [ctx.companyId, code],
    );
    const v = vr.rows[0];
    if (!v) throw new LedgerError(`Gift voucher not found: ${code}`, 404);
    if (v.status !== "ACTIVE") throw new LedgerError(`Gift voucher ${code} is not active`, 400);
    const exp = v.expiry_date
      ? (v.expiry_date instanceof Date ? v.expiry_date.toISOString().slice(0, 10) : String(v.expiry_date).slice(0, 10))
      : null;
    if (exp && exp < body.date) throw new LedgerError(`Gift voucher ${code} is expired`, 400);
    const amt = dec(v.amount);
    voucherTotal += amt;
    vouchers.push({ id: v.id, code, amount: amt });
  }
  const grossTotal = linesTotal - discountTotal;
  const total = grossTotal - voucherTotal;
  if (total < 0n) throw new LedgerError("Gift voucher amount exceeds invoice total", 400);
  const explicitTax = body.taxAmount !== undefined && body.taxAmount !== null && body.taxAmount !== "";
  // F238: fallback pajak default kontak bila item tidak menentukan pajak.
  const taxId = body.taxId || (explicitTax ? null : ((await defaultItemTaxId(db, ctx.companyId, lines.map((l) => l.itemId), "SALES")) ?? contact?.defaultTaxId ?? null));
  let tax = 0n;
  if (explicitTax) {
    tax = dec(body.taxAmount as string | number);
    if (tax < 0n) throw new LedgerError("taxAmount cannot be negative", 400);
  } else if (taxId) {
    tax = await taxFromRateConfigured(db, ctx.companyId, grossTotal, await getTaxRate(db, ctx.companyId, taxId, body.date));
  }
  if (total + tax <= 0n) throw new LedgerError("Invoice total must be greater than 0", 400);

  // F224: Biaya Lainnya — allocateToTax mengurangi PPN Keluaran yang dijurnal (alokasi ke pajak);
  // non-alokasi menambah piutang dan dikreditkan ke akun biaya lain.
  const rawOtherCosts = Array.isArray(body.otherCosts) ? body.otherCosts : [];
  if (rawOtherCosts.length > 20) throw new LedgerError("otherCosts max 20 rows", 400);
  const otherCosts: { accountId: string; description: string; amount: bigint; allocateToTax: boolean }[] = [];
  let otherCostTotal = 0n;
  let otherCostTaxAlloc = 0n;
  for (const oc of rawOtherCosts) {
    if (!oc?.accountId) throw new LedgerError("otherCosts accountId required", 400);
    const acc = await db.query(
      `SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`,
      [oc.accountId, ctx.companyId],
    );
    if (!acc.rows.length) throw new LedgerError("Other cost account not found", 404);
    const amt = dec(oc.amount ?? 0);
    if (amt <= 0n) throw new LedgerError("otherCosts amount must be greater than 0", 400);
    const allocateToTax = oc.allocateToTax === true;
    if (allocateToTax) otherCostTaxAlloc += amt;
    else otherCostTotal += amt;
    otherCosts.push({
      accountId: oc.accountId,
      description: String(oc.description ?? "").trim().slice(0, 200),
      amount: amt,
      allocateToTax,
    });
  }
  if (otherCostTaxAlloc > tax) {
    throw new LedgerError("Other cost tax allocation exceeds tax amount", 400);
  }

  let withholding = 0n;
  if (body.withholdingAmount !== undefined && body.withholdingAmount !== null && body.withholdingAmount !== "") {
    withholding = dec(body.withholdingAmount);
    if (withholding < 0n) throw new LedgerError("withholdingAmount cannot be negative", 400);
  } else if (itemWithholding > 0n) {
    withholding = itemWithholding;
  }
  let withholdingNumber = String(body.withholdingNumber ?? "").trim();
  if (withholding > 0n && !withholdingNumber && itemWithholding === 0n) throw new LedgerError("withholdingNumber required", 400);
  if (withholding > total + tax + otherCostTotal) throw new LedgerError("withholdingAmount cannot exceed invoice total", 400);

  const currencyCode = String(body.currencyCode ?? "IDR").trim().toUpperCase() || "IDR";
  let rate = dec("1");
  if (body.exchangeRate !== undefined && body.exchangeRate !== null && body.exchangeRate !== "") {
    rate = positive(body.exchangeRate, "exchangeRate");
  }
  if (currencyCode !== "IDR" && (body.exchangeRate === undefined || body.exchangeRate === null || body.exchangeRate === "")) {
    throw new LedgerError("exchangeRate required for foreign currency", 400);
  }
  const cur = await db.query(`SELECT 1 FROM currencies WHERE code = $1`, [currencyCode]);
  if (!cur.rows.length) throw new LedgerError(`Currency not found: ${currencyCode}`, 400);

  // Konversi ke IDR (basis jurnal). AR = total + PPN - PPh 23 dipotong.
  const baseGross = mulAmount(grossTotal, rate);
  const baseVoucher = mulAmount(voucherTotal, rate);
  const baseTax = mulAmount(tax, rate);
  const baseWithholding = mulAmount(withholding, rate);
  const baseDiscount = mulAmount(discountTotal, rate);
  const baseTotal = baseGross - baseVoucher;
  const baseOtherCost = mulAmount(otherCostTotal, rate);
  const baseOtherCostTaxAlloc = mulAmount(otherCostTaxAlloc, rate);
  const baseReceivable = baseTotal + baseTax + baseOtherCost - baseWithholding;

  const salesPref = await salesPrefs(db, ctx.companyId);
  const revenueAccount = await accountIdByCode(db, ctx.companyId, salesPref.salesAccount);
  const accruedAccount = await accountIdByCode(db, ctx.companyId, salesPref.accruedDeliveryAccount);
  const vatAccount = taxId
    ? await resolveTaxAccount(db, ctx.companyId, taxId, "SALES")
    : await accountIdByCode(db, ctx.companyId, "2110");
  const arAccount = await receivableAccountId(db, ctx.companyId);

  let creditAccount = revenueAccount;
  if (body.soId) {
    const so = await getSoRow(db, ctx.companyId, body.soId);
    if (so.status === "VOID") throw new LedgerError("Sales order is VOID", 400);
    const deliveredValue = await deliveredValueForSo(db, ctx.companyId, body.soId);
    if (deliveredValue <= 0n) {
      throw new LedgerError("No deliveries for this sales order", 400);
    }
    if (total > deliveredValue) {
      throw new LedgerError("Invoice total exceeds delivered goods value", 400);
    }
    creditAccount = accruedAccount;
  }

  let projectId: string | null = null;
  if (body.projectId) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.projectId)) {
      throw new LedgerError("Project not found", 404);
    }
    const proj = await db.query(
      `SELECT 1 FROM projects WHERE id = $1 AND company_id = $2`,
      [body.projectId, ctx.companyId],
    );
    if (!proj.rows.length) throw new LedgerError("Project not found", 404);
    projectId = body.projectId;
  }

  // F120: kredit penjualan per akun kategori barang (proporsional bila ada diskon/voucher/kurs)
  const revenueCredits = new Map<string, bigint>();
  if (!body.soId && baseGross > 0n) {
    const catAccounts = await itemCategoryAccounts(db, ctx.companyId, lines.map((l) => l.itemId));
    let allocated = 0n;
    lines.forEach((l, idx) => {
      const accountId = (l.itemId ? catAccounts.get(l.itemId)?.salesAccountId : null) ?? revenueAccount;
      const amount = idx === lines.length - 1
        ? baseGross - allocated
        : linesTotal > 0n ? (baseGross * l.amount) / linesTotal : 0n;
      allocated += amount;
      revenueCredits.set(accountId, (revenueCredits.get(accountId) ?? 0n) + amount);
    });
  } else {
    revenueCredits.set(creditAccount, baseGross);
  }
  const baseLines: { accountId: string; debit?: string; credit?: string }[] = [
    { accountId: arAccount, debit: fmt(baseReceivable) },
    ...[...revenueCredits].map(([accountId, amount]) => ({ accountId, credit: fmt(amount) })),
  ];
  if (baseVoucher > 0n) {
    const voucherAccount = await accountIdByCode(db, ctx.companyId, salesPref.discountAccount);
    baseLines.push({ accountId: voucherAccount, debit: fmt(baseVoucher) });
  }
  const postedTax = baseTax - baseOtherCostTaxAlloc;
  if (postedTax > 0n) baseLines.push({ accountId: vatAccount, credit: fmt(postedTax) });
  const otherCostCredits = new Map<string, bigint>();
  for (const oc of otherCosts) {
    const baseAmt = mulAmount(oc.amount, rate);
    otherCostCredits.set(oc.accountId, (otherCostCredits.get(oc.accountId) ?? 0n) + baseAmt);
  }
  for (const [accountId, amount] of otherCostCredits) {
    if (amount > 0n) baseLines.push({ accountId, credit: fmt(amount) });
  }
  if (baseWithholding > 0n) {
    const whtAccount = await pphPrepaidAccountId(db, ctx.companyId);
    baseLines.push({ accountId: whtAccount, debit: fmt(baseWithholding) });
  }
  const journalLines = projectId ? baseLines.map((l) => ({ ...l, projectId })) : baseLines;

  const number = await nextNumber(db, ctx.companyId, "SI", "sales_invoices", undefined, ctx.userId);
  if (withholding > 0n && !withholdingNumber) withholdingNumber = `BP23-${number}`;
  const memo = body.memo === undefined ? salesPref.salesMemo : body.memo;
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: memo || `Faktur penjualan ${number}`,
    source: "SI",
    userId: ctx.userId,
    lines: journalLines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO sales_invoices
       (id, company_id, number, date, customer_name, contact_id, so_id, status, tax_amount, total, journal_id, memo,
        due_date, payment_term_id, project_id, delivery_term_id, shipping_method_id, fob, discount_amount, salesperson_id,
        sales_category_id, gift_voucher_amount, discount_tiers, withholding_amount, withholding_number,
        currency_code, exchange_rate, foreign_total, foreign_tax_amount, foreign_discount_amount,
        foreign_gift_voucher_amount, foreign_withholding_amount, fob_term_id,
        other_cost_amount, other_cost_tax_allocated)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'POSTED',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,
             $22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34)`,
    [
      id, ctx.companyId, number, body.date, customerName, contactId,
      body.soId ?? null, fmt(baseTax), fmt(baseTotal), journal.id, memo,
      due.dueDate, due.paymentTermId, projectId, deliveryTerm?.id ?? null, shippingMethod?.id ?? null, fob,
      fmt(baseDiscount), salesperson?.id ?? null,
      salesCategoryId, fmt(baseVoucher),
      JSON.stringify(discountTiers.map((p) => fmt(p))), fmt(baseWithholding), withholdingNumber,
      currencyCode, fmt(rate), fmt(total), fmt(tax), fmt(discountTotal),
      fmt(voucherTotal), fmt(withholding), fobTerm?.id ?? null,
      fmt(baseOtherCost), fmt(baseOtherCostTaxAlloc),
    ],
  );
  for (let i = 0; i < otherCosts.length; i++) {
    const oc = otherCosts[i];
    await db.query(
      `INSERT INTO sales_invoice_other_costs
         (id, company_id, invoice_id, account_id, description, amount, allocate_to_tax, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), ctx.companyId, id, oc.accountId, oc.description, fmt(oc.amount), oc.allocateToTax, i],
    );
  }
  for (const v of vouchers) {
    await db.query(
      `UPDATE gift_vouchers SET status = 'USED', invoice_id = $1
        WHERE id = $2 AND company_id = $3 AND status = 'ACTIVE'`,
      [id, v.id, ctx.companyId],
    );
  }
  for (const l of lines) {
    const lineId = randomUUID();
    await db.query(
      `INSERT INTO sales_invoice_lines
         (id, company_id, invoice_id, description, qty, unit_price, amount, discount, item_id,
          pph23_object_code, pph23_rate, pph23_base, pph23_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [lineId, ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), fmt(l.discount), l.itemId,
       l.pph23ObjectCode, l.pph23Rate !== null ? fmt(l.pph23Rate) : null, fmt(l.pph23Base), fmt(l.pph23Amount)],
    );
    await saveLineAttributes(db, ctx, "SALES_INVOICE", id, lineId, l.attributes);
  }
  // F230: potongan PPh 23 pada faktur otomatis menghasilkan bukti potong (type RECEIVED).
  let pph23WithholdingId: string | null = null;
  if (baseWithholding > 0n) {
    const itemBase = lines.reduce((acc, l) => acc + (l.pph23ObjectCode ? l.pph23Base : 0n), 0n);
    const whBase = itemWithholding > 0n && itemBase > 0n ? itemBase : baseTotal;
    const label = pph23ObjectLabel(lines.filter((l) => l.pph23ObjectCode).map((l) => l.pph23ObjectCode as string));
    pph23WithholdingId = await recordAutoPph23Withholding(db, ctx, {
      date: body.date,
      type: "RECEIVED",
      counterpartName: customerName,
      contactId,
      taxObject: label.taxObject,
      taxObjectCode: label.taxObjectCode,
      baseAmount: whBase,
      rate: pph23RateFromAmount(whBase, baseWithholding),
      amount: baseWithholding,
      bankAccountId: null,
      journalId: journal.id,
      note: `Faktur penjualan ${number}`,
      certificateNumber: withholdingNumber,
      sourceType: "SALES_INVOICE",
      sourceId: id,
    });
    await db.query(
      `UPDATE sales_invoices SET pph23_withholding_id = $1 WHERE id = $2 AND company_id = $3`,
      [pph23WithholdingId, id, ctx.companyId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "sales_invoice",
    entityId: id,
    detail: { number, journal: journal.number, total: fmt(baseTotal), tax: fmt(baseTax), currency: currencyCode, withholding: fmt(baseWithholding) },
  });
  const emailPrefs = await getModulePreferenceValues(db, ctx.companyId, "email");
  let emailedAt: string | Date | null = null;
  let emailedTo: string | null = null;
  if (emailPrefs.sendInvoiceEmail === true && contactId) {
    try {
      const sent = await sendSalesInvoiceEmail(db, ctx, id, {});
      emailedAt = sent.emailedAt;
      emailedTo = sent.to;
    } catch {
      // kegagalan SMTP tidak membatalkan faktur yang sudah terposting
    }
  }
  return {
    id,
    number,
    customerName,
    contactId,
    date: body.date,
    soId: body.soId ?? null,
    projectId,
    status: "POSTED",
    dueDate: due.dueDate,
    paymentTermId: due.paymentTermId,
    deliveryTermId: deliveryTerm?.id ?? null,
    deliveryTermName: deliveryTerm?.name ?? null,
    fob,
    fobTermId: fobTerm?.id ?? null,
    fobTermName: fobTerm?.name ?? null,
    discountAmount: fmt(baseDiscount),
    discountTiers: discountTiers.map((p) => fmt(p)),
    salespersonId: salesperson?.id ?? null,
    salespersonName: salesperson?.name ?? null,
    salesCategoryId,
    giftVoucherAmount: fmt(baseVoucher),
    giftVoucherCodes: vouchers.map((v) => v.code),
    taxAmount: fmt(baseTax),
    total: fmt(baseTotal),
    withholdingAmount: fmt(baseWithholding),
    withholdingNumber,
    pph23WithholdingId,
    currencyCode,
    exchangeRate: fmt(rate),
    foreignTotal: fmt(total),
    foreignTaxAmount: fmt(tax),
    foreignDiscountAmount: fmt(discountTotal),
    foreignGiftVoucherAmount: fmt(voucherTotal),
    foreignWithholdingAmount: fmt(withholding),
    otherCostAmount: fmt(baseOtherCost),
    otherCostTaxAllocated: fmt(baseOtherCostTaxAlloc),
    otherCosts: otherCosts.map((oc) => ({
      accountId: oc.accountId, description: oc.description, amount: fmt(oc.amount), allocateToTax: oc.allocateToTax,
    })),
    totalReceivable: fmt(baseReceivable),
    journalId: journal.id,
    journalNumber: journal.number,
    emailedAt,
    emailedTo,
  };
}

export async function listSalesInvoices(db: Queryable, companyId: string) {
  const r = await db.query<{
    id: string; number: string; date: string; customer_name: string; contact_id: string | null; so_id: string | null;
    status: string; tax_amount: string; total: string; journal_id: string; memo: string; created_at: string;
    delivery_term_id: string | null; fob: string; delivery_term_name: string | null;
    discount_amount: string; salesperson_id: string | null; salesperson_name: string | null;
    gift_voucher_amount: string; sales_category_id: string | null;
    sales_category_code: string | null; sales_category_name: string | null;
    discount_tiers: unknown; withholding_amount: string; withholding_number: string;
    currency_code: string; exchange_rate: string; foreign_total: string; foreign_tax_amount: string;
    foreign_discount_amount: string; foreign_gift_voucher_amount: string; foreign_withholding_amount: string;
    emailed_at: string | Date | null; emailed_to: string | null;
    other_cost_amount: string; other_cost_tax_allocated: string;
  }>(
    `SELECT si.id, si.number, si.date, si.customer_name, si.contact_id, si.so_id, si.status, si.tax_amount, si.total,
            si.journal_id, si.memo, si.created_at, si.due_date, si.payment_term_id, si.project_id,
            si.delivery_term_id, si.fob, dt.name AS delivery_term_name,
            si.fob_term_id, ft.name AS fob_term_name,
            si.discount_amount, si.salesperson_id, sp.name AS salesperson_name,
            si.gift_voucher_amount, si.sales_category_id,
            sc.code AS sales_category_code, sc.name AS sales_category_name,
            si.discount_tiers, si.withholding_amount, si.withholding_number,
            si.currency_code, si.exchange_rate, si.foreign_total, si.foreign_tax_amount,
            si.foreign_discount_amount, si.foreign_gift_voucher_amount, si.foreign_withholding_amount,
            si.emailed_at, si.emailed_to, si.other_cost_amount, si.other_cost_tax_allocated
       FROM sales_invoices si
       LEFT JOIN delivery_terms dt ON dt.id = si.delivery_term_id
       LEFT JOIN fob_terms ft ON ft.id = si.fob_term_id
       LEFT JOIN salespersons sp ON sp.id = si.salesperson_id
       LEFT JOIN sales_categories sc ON sc.id = si.sales_category_id
      WHERE si.company_id = $1
      ORDER BY si.date DESC, si.number DESC`,
    [companyId],
  );
  const data = [];
  for (const inv of r.rows) {
    const receivable = dec(inv.total) + dec(inv.tax_amount) + dec(inv.other_cost_amount) - dec(inv.withholding_amount);
    const paid = await receivedAmountForInvoice(db, companyId, inv.id);
    const deducted = await returnsAndAppliedForInvoice(db, companyId, inv.id);
    data.push({
      ...inv,
      total_receivable: fmt(receivable),
      paid_amount: fmt(paid),
      remaining: fmt(receivable - paid - deducted),
    });
  }
  return { data };
}

export async function getSalesInvoice(db: Queryable, companyId: string, id: string) {
  const inv = await getInvoiceRow(db, companyId, id);
  const lines = await db.query(
    `SELECT id, description, qty, unit_price, amount, discount, item_id,
            pph23_object_code, pph23_rate, pph23_base, pph23_amount
       FROM sales_invoice_lines WHERE invoice_id = $1 AND company_id = $2 ORDER BY id`,
    [id, companyId],
  );
  const receipts = await db.query(
    `SELECT id, number, date, amount, status FROM sales_receipts
      WHERE company_id = $1 AND invoice_id = $2 ORDER BY date, number`,
    [companyId, id],
  );
  const total = dec(inv.total);
  const tax = dec(inv.tax_amount);
  const receivable = total + tax + dec(inv.other_cost_amount) - dec(inv.withholding_amount);
  const otherCosts = await db.query(
    `SELECT oc.id, oc.account_id, a.code AS account_code, a.name AS account_name, oc.description,
            oc.amount, oc.allocate_to_tax, oc.sort_order
       FROM sales_invoice_other_costs oc
       JOIN accounts a ON a.id = oc.account_id
      WHERE oc.company_id = $1 AND oc.invoice_id = $2 ORDER BY oc.sort_order, oc.id`,
    [companyId, id],
  );
  const paid = await receivedAmountForInvoice(db, companyId, id);
  const deducted = await returnsAndAppliedForInvoice(db, companyId, id);
  const linesWithAttrs = await attachLineAttributes(db, companyId, "SALES_INVOICE", lines.rows);
  return {
    ...inv,
    lines: await mergeItemAttributes(db, companyId, linesWithAttrs),
    receipts: receipts.rows,
    otherCosts: otherCosts.rows,
    total_receivable: fmt(receivable),
    paid_amount: fmt(paid),
    remaining: fmt(receivable - paid - deducted),
  };
}

export async function sendSalesInvoiceEmail(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { to?: string } = {},
) {
  const inv = await getSalesInvoice(db, ctx.companyId, id);
  if (inv.status === "VOID") throw new LedgerError("Sales invoice is void", 400);

  let to = String(body?.to ?? "").trim();
  if (!to && inv.contact_id) {
    const c = await db.query<{ email: string }>(
      "SELECT email FROM contacts WHERE id = $1 AND company_id = $2",
      [inv.contact_id, ctx.companyId],
    );
    to = String(c.rows[0]?.email ?? "").trim();
  }
  if (!to) throw new LedgerError("Recipient email required", 400);
  if (!isValidEmail(to)) throw new LedgerError("Invalid recipient email", 400);

  const st = await db.query<{
    company_name: string; smtp_host: string; smtp_port: number; smtp_secure: boolean;
    smtp_user: string; smtp_pass: string; smtp_from: string;
  }>(
    `SELECT c.name AS company_name, s.smtp_host, s.smtp_port, s.smtp_secure, s.smtp_user, s.smtp_pass, s.smtp_from
       FROM companies c LEFT JOIN company_settings s ON s.company_id = c.id
      WHERE c.id = $1`,
    [ctx.companyId],
  );
  const cfgRow = st.rows[0];
  if (!cfgRow?.smtp_host) throw new LedgerError("SMTP not configured", 400);

  const emailPrefs = await getModulePreferenceValues(db, ctx.companyId, "email");
  const from = String(emailPrefs.smtpFrom || cfgRow.smtp_from || "").trim();
  if (!from) throw new LedgerError("SMTP from address not configured", 400);
  const fromName = String(emailPrefs.senderName ?? "").replace(/[\r\n]+/g, " ").trim();

  const companyName = cfgRow.company_name ?? "";
  const subjectBase = String(emailPrefs.invoiceSubject || "Faktur Penjualan");
  const subject = `${subjectBase} ${inv.number}`;
  let text = [
    `Faktur Penjualan: ${inv.number}`,
    `Perusahaan: ${companyName}`,
    `Tanggal: ${dateIso(inv.date)}`,
    `Pelanggan: ${inv.customer_name}`,
    ...(inv.lines as Array<{ description: string; qty: string; unit_price: string; amount: string }>).map((l) =>
      `- ${l.description}: ${fmt(dec(l.qty))} x ${fmt(dec(l.unit_price))} = ${fmt(dec(l.amount))}`),
    `Total: ${fmt(dec(inv.total))}`,
    `Pajak: ${fmt(dec(inv.tax_amount))}`,
    `Total Tagihan: ${fmt(dec(inv.total_receivable))}`,
    inv.memo ? `Memo: ${inv.memo}` : "",
  ].filter(Boolean).join("\n");
  const lineRows = (inv.lines as Array<{ description: string; qty: string; unit_price: string; amount: string }>).map((l) =>
    `<tr><td>${escapeHtml(l.description)}</td><td align="right">${fmt(dec(l.qty))}</td><td align="right">${fmt(dec(l.unit_price))}</td><td align="right">${fmt(dec(l.amount))}</td></tr>`,
  ).join("");
  let html = `<h3>Faktur Penjualan ${escapeHtml(inv.number)}</h3>
<p><b>Perusahaan:</b> ${escapeHtml(companyName)}<br/>
<b>Tanggal:</b> ${escapeHtml(dateIso(inv.date))}<br/>
<b>Pelanggan:</b> ${escapeHtml(inv.customer_name)}</p>
<table border="1" cellpadding="4" cellspacing="0">
<tr><th>Deskripsi</th><th>Qty</th><th>Harga</th><th>Jumlah</th></tr>
${lineRows}
<tr><th colspan="3" align="left">Total</th><td align="right">${fmt(dec(inv.total))}</td></tr>
<tr><th colspan="3" align="left">Pajak</th><td align="right">${fmt(dec(inv.tax_amount))}</td></tr>
<tr><th colspan="3" align="left">Total Tagihan</th><td align="right">${fmt(dec(inv.total_receivable))}</td></tr>
</table>
${inv.memo ? `<p><b>Memo:</b> ${escapeHtml(inv.memo)}</p>` : ""}`;

  // F184: template isi email dari preferensi `email.bodyTemplate` (placeholder {{number}} dll).
  const bodyTemplate = String(emailPrefs.bodyTemplate ?? "").trim();
  if (bodyTemplate) {
    text = renderEmailTemplate(bodyTemplate, {
      number: inv.number,
      company: companyName,
      partner: inv.customer_name ?? "",
      date: dateIso(inv.date),
      total: fmt(dec(inv.total_receivable)),
      memo: inv.memo ?? "",
    });
    html = `<p>${escapeHtml(text).replace(/\r?\n/g, "<br/>")}</p>`;
  }

  try {
    await sendMail(
      {
        host: cfgRow.smtp_host,
        port: Number(cfgRow.smtp_port ?? 587),
        secure: Boolean(cfgRow.smtp_secure),
        user: cfgRow.smtp_user ?? "",
        pass: cfgRow.smtp_pass ?? "",
        from,
        fromName,
      },
      { to, subject, text, html },
    );
  } catch (e) {
    if (e instanceof MailerError) throw new LedgerError(`Failed to send email: ${e.message}`, 400);
    throw e;
  }

  const upd = await db.query<{ emailed_at: string | Date }>(
    `UPDATE sales_invoices SET emailed_at = now(), emailed_to = $1
      WHERE id = $2 AND company_id = $3 RETURNING emailed_at`,
    [to, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "EMAIL",
    entity: "sales_invoice",
    entityId: id,
    detail: { to, number: inv.number, subject },
  });
  return {
    id,
    number: inv.number,
    to,
    subject,
    emailedAt: upd.rows[0]?.emailed_at ?? null,
  };
}

function dateIso(v: string | Date | null): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) {
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${v.getFullYear()}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

function escapeHtml(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

export async function voidSalesInvoice(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const inv = await getInvoiceRow(db, ctx.companyId, id);
  if (inv.status === "VOID") throw new LedgerError("Sales invoice already void", 400);
  const paid = await receivedAmountForInvoice(db, ctx.companyId, id);
  if (paid > 0n) throw new LedgerError("Void receipts first", 400);

  const revNumber = await reverseJournalLines(db, ctx, inv.journal_id, `Reversal of sales invoice ${inv.number}`);
  await db.query(
    `UPDATE sales_invoices SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await voidAutoPph23WithholdingBySource(db, ctx.companyId, "SALES_INVOICE", id);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "sales_invoice",
    entityId: id,
    detail: { number: inv.number, reversal: revNumber },
  });
  return { id, number: inv.number, status: "VOID", reversalNumber: revNumber };
}

// ---------------------------------------------------------- Sales receipt (SPY)

export async function createSalesReceipt(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    invoiceId: string; bankAccountId: string; date: string; amount: string | number; memo?: string;
    currencyCode?: string; exchangeRate?: string | number;
    withholdingAmount?: string | number; withholdingNumber?: string;
    withholdingBase?: string | number;
    taxObject?: string; taxObjectCode?: string; withholdingRate?: string | number; withholdingKind?: string;
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "sales");

  if (!body?.invoiceId || !body?.bankAccountId || !body?.date) {
    throw new LedgerError("invoiceId, bankAccountId and date required", 400);
  }
  const inv = await getInvoiceRow(db, ctx.companyId, body.invoiceId);
  if (inv.status === "VOID") throw new LedgerError("Sales invoice is VOID", 400);

  const receivable = dec(inv.total) + dec(inv.tax_amount) + dec(inv.other_cost_amount) - dec(inv.withholding_amount);
  const paid = await receivedAmountForInvoice(db, ctx.companyId, body.invoiceId);
  const deducted = await returnsAndAppliedForInvoice(db, ctx.companyId, body.invoiceId);
  const remaining = receivable - paid - deducted;
  if (remaining <= 0n) throw new LedgerError("Invoice has no remaining balance", 400);
  const amount = positive(body.amount, "amount");
  const currencyCode = String(body.currencyCode ?? "IDR").trim().toUpperCase() || "IDR";
  let rate = dec("1");
  if (body.exchangeRate !== undefined && body.exchangeRate !== null && body.exchangeRate !== "") {
    rate = positive(body.exchangeRate, "exchangeRate");
  }
  if (currencyCode !== "IDR" && (body.exchangeRate === undefined || body.exchangeRate === null || body.exchangeRate === "")) {
    throw new LedgerError("exchangeRate required for foreign currency", 400);
  }
  const cur = await db.query(`SELECT 1 FROM currencies WHERE code = $1`, [currencyCode]);
  if (!cur.rows.length) throw new LedgerError(`Currency not found: ${currencyCode}`, 400);
  const baseAmount = mulAmount(amount, rate);
  // F205: jenis pemotongan oleh pelanggan; default PPh 23 (perilaku lama).
  const withholdingKind = body.withholdingKind !== undefined && body.withholdingKind !== null && body.withholdingKind !== ""
    ? String(body.withholdingKind).trim()
    : "PPH23";
  if (!["PPH23", ...PPH_FINAL_KINDS].includes(withholdingKind)) {
    throw new LedgerError("Invalid withholding kind", 400);
  }
  // F204: hitung otomatis PPh 23 dari DPP x tarif (null = pakai tarif master) bila withholdingAmount kosong.
  let withholdingRate: bigint | null = body.withholdingRate !== undefined && body.withholdingRate !== null && body.withholdingRate !== ""
    ? dec(body.withholdingRate)
    : null;
  let withholding: bigint;
  let withholdingDpp = amount;
  if (body.withholdingAmount !== undefined && body.withholdingAmount !== null && body.withholdingAmount !== "") {
    withholding = dec(body.withholdingAmount);
  } else if (body.withholdingBase !== undefined && body.withholdingBase !== null && body.withholdingBase !== "") {
    const wbase = dec(body.withholdingBase);
    if (wbase <= 0n) throw new LedgerError("withholdingBase must be greater than 0", 400);
    const ratePct = withholdingRate ?? await masterWithholdingRate(db, ctx.companyId, withholdingKind);
    if (ratePct <= 0n || ratePct > dec("100")) throw new LedgerError("withholdingRate must be greater than 0 and at most 100", 400);
    withholdingRate = ratePct;
    withholdingDpp = wbase;
    withholding = calcWithholdingAmount(wbase, ratePct);
  } else {
    withholding = 0n;
  }
  if (withholding < 0n) throw new LedgerError("withholdingAmount cannot be negative", 400);
  const withholdingNumber = String(body.withholdingNumber ?? "").trim();
  if (withholding > 0n && !withholdingNumber) throw new LedgerError("withholdingNumber required", 400);
  const baseWithholding = mulAmount(withholding, rate);
  const applied = baseAmount + baseWithholding;
  const excess = applied > remaining ? applied - remaining : 0n;
  const arSettled = applied - excess;

  const bank = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  const bankRow = bank.rows[0];
  if (!bankRow) throw new LedgerError("Bank account not found", 404);

  const arAccount = await receivableAccountId(db, ctx.companyId);
  const number = await nextNumber(db, ctx.companyId, "SPY", "sales_receipts", undefined, ctx.userId);
  const lines: { accountId: string; debit?: string; credit?: string }[] = [
    { accountId: bankRow.account_id, debit: fmt(baseAmount) },
  ];
  if (baseWithholding > 0n) {
    const whtAccount = await pphPrepaidAccountId(db, ctx.companyId);
    lines.push({ accountId: whtAccount, debit: fmt(baseWithholding) });
  }
  if (arSettled > 0n) lines.push({ accountId: arAccount, credit: fmt(arSettled) });
  if (excess > 0n) {
    const dpAccount = await accountIdByCode(db, ctx.companyId, (await salesPrefs(db, ctx.companyId)).downPaymentAccount);
    lines.push({ accountId: dpAccount, credit: fmt(excess) });
  }
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo ?? `Penerimaan pembayaran faktur ${number}`,
    source: "SPY",
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO sales_receipts
       (id, company_id, number, date, invoice_id, bank_account_id, amount, journal_id, status, memo,
        overpayment, withholding_amount, withholding_number, currency_code, exchange_rate,
        base_amount, base_withholding)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'POSTED',$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      id, ctx.companyId, number, body.date, body.invoiceId,
      bankRow.id, fmt(amount), journal.id, body.memo ?? "",
      fmt(excess), fmt(withholding), withholdingNumber, currencyCode, fmt(rate),
      fmt(baseAmount), fmt(baseWithholding),
    ],
  );

  let pph23WithholdingId: string | null = null;
  let pphFinalWithholdingId: string | null = null;
  if (baseWithholding > 0n && withholdingKind === "PPH23") {
    pph23WithholdingId = await recordAutoPph23Withholding(db, ctx, {
      date: body.date,
      type: "RECEIVED",
      counterpartName: inv.customer_name,
      contactId: inv.contact_id,
      taxObject: body.taxObject,
      taxObjectCode: body.taxObjectCode,
      baseAmount: applied,
      rate: withholdingRate,
      amount: baseWithholding,
      bankAccountId: bankRow.id,
      journalId: journal.id,
      note: `Penerimaan penjualan ${number}`,
      certificateNumber: withholdingNumber,
      sourceType: "SALES_RECEIPT",
      sourceId: id,
    });
    await db.query(
      `UPDATE sales_receipts SET pph23_withholding_id = $1 WHERE id = $2 AND company_id = $3`,
      [pph23WithholdingId, id, ctx.companyId],
    );
  } else if (baseWithholding > 0n) {
    // F205: PPh 4(2)/22/15/24/26/final dipotong pelanggan -> bukti potong diterima (RECEIVED).
    pphFinalWithholdingId = await recordAutoPphFinalWithholding(db, ctx, {
      date: body.date,
      taxKind: withholdingKind,
      type: "RECEIVED",
      counterpartName: inv.customer_name,
      contactId: inv.contact_id,
      taxObject: body.taxObject,
      baseAmount: withholdingDpp,
      rate: withholdingRate,
      amount: baseWithholding,
      bankAccountId: bankRow.id,
      journalId: journal.id,
      note: `Penerimaan penjualan ${number}`,
      certificateNumber: withholdingNumber,
      sourceType: "SALES_RECEIPT",
      sourceId: id,
    });
    await db.query(
      `UPDATE sales_receipts SET pph_final_withholding_id = $1 WHERE id = $2 AND company_id = $3`,
      [pphFinalWithholdingId, id, ctx.companyId],
    );
  }

  const newPaid = paid + deducted + arSettled;
  let invoiceStatus = inv.status;
  if (newPaid >= receivable) {
    await db.query(
      `UPDATE sales_invoices SET status = 'PAID' WHERE id = $1 AND company_id = $2`,
      [body.invoiceId, ctx.companyId],
    );
    invoiceStatus = "PAID";
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "sales_receipt",
    entityId: id,
    detail: {
      number, journal: journal.number, amount: fmt(amount), baseAmount: fmt(baseAmount),
      withholdingAmount: fmt(withholding), withholdingKind, overpayment: fmt(excess), invoiceStatus,
    },
  });
  return {
    id,
    number,
    invoiceId: body.invoiceId,
    bankAccountId: bankRow.id,
    date: body.date,
    amount: fmt(amount),
    currencyCode,
    exchangeRate: fmt(rate),
    baseAmount: fmt(baseAmount),
    withholdingAmount: fmt(withholding),
    withholdingKind,
    withholdingNumber,
    pph23WithholdingId,
    pphFinalWithholdingId,
    overpayment: fmt(excess),
    status: "POSTED",
    invoiceStatus,
    journalId: journal.id,
    journalNumber: journal.number,
  };
}

export async function listSalesReceipts(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT sr.id, sr.number, sr.date, sr.invoice_id, si.number AS invoice_number,
            sr.bank_account_id, ba.name AS bank_account_name,
            sr.amount, sr.journal_id, sr.status, sr.memo, sr.created_at,
            sr.overpayment, sr.withholding_amount, sr.withholding_number,
            sr.currency_code, sr.exchange_rate, sr.base_amount, sr.base_withholding,
            sr.pph23_withholding_id, sr.pph_final_withholding_id
       FROM sales_receipts sr
       LEFT JOIN sales_invoices si ON si.id = sr.invoice_id
       LEFT JOIN bank_accounts ba ON ba.id = sr.bank_account_id
      WHERE sr.company_id = $1
      ORDER BY sr.date DESC, sr.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function getSalesReceipt(db: Queryable, companyId: string, id: string) {
  const r = await db.query(
    `SELECT sr.id, sr.number, sr.date, sr.invoice_id, si.number AS invoice_number,
            sr.bank_account_id, ba.name AS bank_account_name,
            sr.amount, sr.journal_id, sr.status, sr.memo, sr.created_at,
            sr.overpayment, sr.withholding_amount, sr.withholding_number,
            sr.currency_code, sr.exchange_rate, sr.base_amount, sr.base_withholding,
            sr.pph23_withholding_id, sr.pph_final_withholding_id
       FROM sales_receipts sr
       LEFT JOIN sales_invoices si ON si.id = sr.invoice_id
       LEFT JOIN bank_accounts ba ON ba.id = sr.bank_account_id
      WHERE sr.id = $1 AND sr.company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Sales receipt not found", 404);
  return row;
}

export async function voidSalesReceipt(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{
    id: string; number: string; invoice_id: string; journal_id: string; status: string;
    pph23_withholding_id: string | null; pph_final_withholding_id: string | null;
  }>(
    `SELECT id, number, invoice_id, journal_id, status, pph23_withholding_id, pph_final_withholding_id
       FROM sales_receipts WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const pay = r.rows[0];
  if (!pay) throw new LedgerError("Sales receipt not found", 404);
  if (pay.status === "VOID") throw new LedgerError("Sales receipt already void", 400);

  const revNumber = await reverseJournalLines(db, ctx, pay.journal_id, `Reversal of sales receipt ${pay.number}`);
  await db.query(
    `UPDATE sales_receipts SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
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
    const receivable = dec(inv.total) + dec(inv.tax_amount);
    const paid = await receivedAmountForInvoice(db, ctx.companyId, pay.invoice_id);
    const deducted = await returnsAndAppliedForInvoice(db, ctx.companyId, pay.invoice_id);
    const next = paid + deducted >= receivable ? "PAID" : "POSTED";
    if (next !== inv.status) {
      await db.query(
        `UPDATE sales_invoices SET status = $1 WHERE id = $2 AND company_id = $3`,
        [next, pay.invoice_id, ctx.companyId],
      );
    }
    invoiceStatus = next;
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "sales_receipt",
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
