// F34: Tukar Faktur, Klaim Pelanggan, Pengepakan Barang.
// language: TypeScript, file: src/ledger/sales-extras.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

function requiredDate(v: unknown, label = "date"): string {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new LedgerError(`${label} required (YYYY-MM-DD)`, 400);
  return s;
}

function dateStr(v: string | Date): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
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

// ------------------------------------------------------------ Tukar Faktur

interface ExchangeRow {
  id: string;
  number: string;
  date: string | Date;
  sales_invoice_id: string;
  purchase_invoice_id: string;
  amount: string;
  memo: string;
  journal_id: string | null;
  status: string;
  created_at: string | Date;
  sales_invoice_number?: string | null;
  purchase_invoice_number?: string | null;
}

function mapExchange(r: ExchangeRow) {
  return {
    id: r.id,
    number: r.number,
    date: dateStr(r.date),
    salesInvoiceId: r.sales_invoice_id,
    purchaseInvoiceId: r.purchase_invoice_id,
    salesInvoiceNumber: r.sales_invoice_number ?? null,
    purchaseInvoiceNumber: r.purchase_invoice_number ?? null,
    amount: fmt(dec(r.amount)),
    memo: r.memo,
    journalId: r.journal_id,
    status: r.status,
  };
}

const EXCHANGE_SELECT = `SELECT x.id, x.number, x.date, x.sales_invoice_id, x.purchase_invoice_id, x.amount,
       x.memo, x.journal_id, x.status, x.created_at,
       si.number AS sales_invoice_number, pi.number AS purchase_invoice_number
  FROM invoice_exchanges x
  LEFT JOIN sales_invoices si ON si.id = x.sales_invoice_id
  LEFT JOIN purchase_invoices pi ON pi.id = x.purchase_invoice_id`;

async function exchangeRow(db: Queryable, companyId: string, id: string): Promise<ExchangeRow> {
  const r = await db.query<ExchangeRow>(`${EXCHANGE_SELECT} WHERE x.id = $1 AND x.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Invoice exchange not found", 404);
  return r.rows[0];
}

export async function listInvoiceExchanges(db: Queryable, companyId: string) {
  const r = await db.query<ExchangeRow>(
    `${EXCHANGE_SELECT} WHERE x.company_id = $1 ORDER BY x.date DESC, x.created_at DESC, x.number DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapExchange) };
}

export async function getInvoiceExchange(db: Queryable, companyId: string, id: string) {
  return mapExchange(await exchangeRow(db, companyId, id));
}

export async function createInvoiceExchange(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    salesInvoiceId?: string;
    purchaseInvoiceId?: string;
    amount?: string | number;
    memo?: string;
  },
) {
  const date = requiredDate(body?.date);
  if (!body?.salesInvoiceId || !body?.purchaseInvoiceId) {
    throw new LedgerError("salesInvoiceId and purchaseInvoiceId required", 400);
  }
  const si = await db.query<{ id: string; number: string; total: string; status: string }>(
    `SELECT id, number, total, status FROM sales_invoices WHERE id = $1 AND company_id = $2`,
    [body.salesInvoiceId, ctx.companyId],
  );
  if (!si.rows.length) throw new LedgerError("Sales invoice not found", 404);
  if (si.rows[0].status === "VOID") throw new LedgerError("Sales invoice is void", 400);
  const pi = await db.query<{ id: string; number: string; total: string; status: string }>(
    `SELECT id, number, total, status FROM purchase_invoices WHERE id = $1 AND company_id = $2`,
    [body.purchaseInvoiceId, ctx.companyId],
  );
  if (!pi.rows.length) throw new LedgerError("Purchase invoice not found", 404);
  if (pi.rows[0].status === "VOID") throw new LedgerError("Purchase invoice is void", 400);

  const amount = body.amount === undefined || body.amount === null || body.amount === ""
    ? (dec(si.rows[0].total) < dec(pi.rows[0].total) ? dec(si.rows[0].total) : dec(pi.rows[0].total))
    : positiveAmount(body.amount);
  if (amount <= 0n) throw new LedgerError("amount must be positive", 400);

  const used = await db.query<{ s: string; p: string }>(
    `SELECT
       COALESCE((SELECT SUM(amount) FROM invoice_exchanges WHERE company_id = $1 AND status = 'POSTED' AND sales_invoice_id = $2), 0) AS s,
       COALESCE((SELECT SUM(amount) FROM invoice_exchanges WHERE company_id = $1 AND status = 'POSTED' AND purchase_invoice_id = $3), 0) AS p`,
    [ctx.companyId, body.salesInvoiceId, body.purchaseInvoiceId],
  );
  if (dec(used.rows[0].s) + amount > dec(si.rows[0].total)) {
    throw new LedgerError("Exchange amount exceeds sales invoice total", 400);
  }
  if (dec(used.rows[0].p) + amount > dec(pi.rows[0].total)) {
    throw new LedgerError("Exchange amount exceeds purchase invoice total", 400);
  }

  const id = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "IFX", "invoice_exchanges", undefined, ctx.userId);
  const memo = String(body.memo ?? `Tukar faktur ${number}`);
  const ar = await accountIdByCode(db, ctx.companyId, "1200");
  const ap = await accountIdByCode(db, ctx.companyId, "2100");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: "JV",
    userId: ctx.userId,
    lines: [
      { accountId: ap, debit: fmt(amount) },
      { accountId: ar, credit: fmt(amount) },
    ],
  });
  await db.query(
    `INSERT INTO invoice_exchanges (id, company_id, number, date, sales_invoice_id, purchase_invoice_id, amount, memo, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'POSTED')`,
    [id, ctx.companyId, number, date, body.salesInvoiceId, body.purchaseInvoiceId, fmt(amount), memo, journal.id],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "invoice_exchange.create",
    entity: "invoice_exchange",
    entityId: id,
    detail: { number, amount: fmt(amount) },
  });
  return getInvoiceExchange(db, ctx.companyId, id);
}

export async function voidInvoiceExchange(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const row = await exchangeRow(db, ctx.companyId, id);
  if (row.status === "VOID") throw new LedgerError("Invoice exchange already void", 400);
  await mirrorJournal(db, ctx, row.journal_id, `Void tukar faktur ${row.number}`);
  await db.query(`UPDATE invoice_exchanges SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "invoice_exchange.void", entity: "invoice_exchange", entityId: id, detail: { number: row.number } });
  return getInvoiceExchange(db, ctx.companyId, id);
}

// ------------------------------------------------------------ Klaim Pelanggan

interface ClaimRow {
  id: string;
  number: string;
  date: string | Date;
  customer_name: string;
  sales_invoice_id: string | null;
  item_id: string | null;
  description: string;
  qty: string;
  amount: string;
  settlement: string;
  memo: string;
  journal_id: string | null;
  status: string;
  created_at: string | Date;
  invoice_number?: string | null;
}

function mapClaim(r: ClaimRow) {
  return {
    id: r.id,
    number: r.number,
    date: dateStr(r.date),
    customerName: r.customer_name,
    salesInvoiceId: r.sales_invoice_id,
    invoiceNumber: r.invoice_number ?? null,
    itemId: r.item_id,
    description: r.description,
    qty: fmt(dec(r.qty)),
    amount: fmt(dec(r.amount)),
    settlement: r.settlement,
    memo: r.memo,
    journalId: r.journal_id,
    status: r.status,
  };
}

const CLAIM_SELECT = `SELECT c.id, c.number, c.date, c.customer_name, c.sales_invoice_id, c.item_id, c.description,
       c.qty, c.amount, c.settlement, c.memo, c.journal_id, c.status, c.created_at,
       si.number AS invoice_number
  FROM customer_claims c
  LEFT JOIN sales_invoices si ON si.id = c.sales_invoice_id`;

async function claimRow(db: Queryable, companyId: string, id: string): Promise<ClaimRow> {
  const r = await db.query<ClaimRow>(`${CLAIM_SELECT} WHERE c.id = $1 AND c.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Customer claim not found", 404);
  return r.rows[0];
}

export async function listCustomerClaims(db: Queryable, companyId: string) {
  const r = await db.query<ClaimRow>(
    `${CLAIM_SELECT} WHERE c.company_id = $1 ORDER BY c.date DESC, c.created_at DESC, c.number DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapClaim) };
}

export async function getCustomerClaim(db: Queryable, companyId: string, id: string) {
  return mapClaim(await claimRow(db, companyId, id));
}

export async function createCustomerClaim(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    customerName?: string;
    salesInvoiceId?: string;
    itemId?: string;
    description?: string;
    qty?: string | number;
    amount?: string | number;
    settlement?: string;
    memo?: string;
  },
) {
  const date = requiredDate(body?.date);
  const customerName = String(body?.customerName ?? "").trim();
  if (!customerName) throw new LedgerError("customerName required", 400);
  const amount = positiveAmount(body.amount);
  const settlement = body.settlement === "CASH" ? "CASH" : "CREDIT_NOTE";
  const description = String(body?.description ?? "").trim();
  const qty = body?.qty === undefined || body?.qty === null || body?.qty === "" ? 0n : dec(body.qty as string | number);
  if (qty < 0n) throw new LedgerError("qty must be non-negative", 400);

  if (body?.salesInvoiceId) {
    const inv = await db.query(
      `SELECT id FROM sales_invoices WHERE id = $1 AND company_id = $2`,
      [body.salesInvoiceId, ctx.companyId],
    );
    if (!inv.rows.length) throw new LedgerError("Sales invoice not found", 404);
  }

  const id = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "CCL", "customer_claims", undefined, ctx.userId);
  const memo = String(body.memo ?? `Klaim pelanggan ${number}`);
  const claimPrefs = await getModulePreferenceValues(db, ctx.companyId, "sales");
  const claimAccount = await accountIdByCode(db, ctx.companyId, String(claimPrefs.customerClaimAccount || "4210"));
  const creditAccount = await accountIdByCode(db, ctx.companyId, settlement === "CASH" ? "1100" : "1200");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: "JV",
    userId: ctx.userId,
    lines: [
      { accountId: claimAccount, debit: fmt(amount) },
      { accountId: creditAccount, credit: fmt(amount) },
    ],
  });
  await db.query(
    `INSERT INTO customer_claims (id, company_id, number, date, customer_name, sales_invoice_id, item_id, description, qty, amount, settlement, memo, journal_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'POSTED')`,
    [id, ctx.companyId, number, date, customerName, body.salesInvoiceId ?? null, body.itemId ?? null, description, fmt(qty), fmt(amount), settlement, memo, journal.id],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "customer_claim.create",
    entity: "customer_claim",
    entityId: id,
    detail: { number, amount: fmt(amount), settlement },
  });
  return getCustomerClaim(db, ctx.companyId, id);
}

export async function voidCustomerClaim(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const row = await claimRow(db, ctx.companyId, id);
  if (row.status === "VOID") throw new LedgerError("Customer claim already void", 400);
  await mirrorJournal(db, ctx, row.journal_id, `Void klaim pelanggan ${row.number}`);
  await db.query(`UPDATE customer_claims SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "customer_claim.void", entity: "customer_claim", entityId: id, detail: { number: row.number } });
  return getCustomerClaim(db, ctx.companyId, id);
}

// ------------------------------------------------------------ Pengepakan Barang

interface PackingRow {
  id: string;
  number: string;
  date: string | Date;
  customer_name: string;
  sales_invoice_id: string | null;
  address: string;
  courier: string;
  tracking_no: string;
  memo: string;
  status: string;
  created_at: string | Date;
  invoice_number?: string | null;
}

interface PackingLineRow {
  id: string;
  item_id: string | null;
  description: string;
  qty: string;
  note: string;
}

function mapPacking(r: PackingRow) {
  return {
    id: r.id,
    number: r.number,
    date: dateStr(r.date),
    customerName: r.customer_name,
    salesInvoiceId: r.sales_invoice_id,
    invoiceNumber: r.invoice_number ?? null,
    address: r.address,
    courier: r.courier,
    trackingNo: r.tracking_no,
    memo: r.memo,
    status: r.status,
  };
}

const PACKING_SELECT = `SELECT p.id, p.number, p.date, p.customer_name, p.sales_invoice_id, p.address,
       p.courier, p.tracking_no, p.memo, p.status, p.created_at,
       si.number AS invoice_number
  FROM packings p
  LEFT JOIN sales_invoices si ON si.id = p.sales_invoice_id`;

async function packingRow(db: Queryable, companyId: string, id: string): Promise<PackingRow> {
  const r = await db.query<PackingRow>(`${PACKING_SELECT} WHERE p.id = $1 AND p.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Packing not found", 404);
  return r.rows[0];
}

async function packingDetail(db: Queryable, companyId: string, id: string) {
  const row = await packingRow(db, companyId, id);
  const lines = await db.query<PackingLineRow>(
    `SELECT id, item_id, description, qty, note FROM packing_lines WHERE company_id = $1 AND packing_id = $2 ORDER BY created_at`,
    [companyId, id],
  );
  return {
    ...mapPacking(row),
    items: lines.rows.map((l) => ({
      id: l.id,
      itemId: l.item_id,
      description: l.description,
      qty: fmt(dec(l.qty)),
      note: l.note,
    })),
  };
}

export async function listPackings(db: Queryable, companyId: string) {
  const r = await db.query<PackingRow>(
    `${PACKING_SELECT} WHERE p.company_id = $1 ORDER BY p.date DESC, p.created_at DESC, p.number DESC`,
    [companyId],
  );
  return { data: r.rows.map(mapPacking) };
}

export async function getPacking(db: Queryable, companyId: string, id: string) {
  return packingDetail(db, companyId, id);
}

interface PackingItemInput {
  itemId?: string;
  description?: string;
  qty?: string | number;
  note?: string;
}

export async function createPacking(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    customerName?: string;
    salesInvoiceId?: string;
    address?: string;
    courier?: string;
    trackingNo?: string;
    memo?: string;
    items?: PackingItemInput[];
  },
) {
  const date = requiredDate(body?.date);
  const customerName = String(body?.customerName ?? "").trim();
  if (!customerName) throw new LedgerError("customerName required", 400);
  if (body?.salesInvoiceId) {
    const inv = await db.query(`SELECT id FROM sales_invoices WHERE id = $1 AND company_id = $2`, [body.salesInvoiceId, ctx.companyId]);
    if (!inv.rows.length) throw new LedgerError("Sales invoice not found", 404);
  }
  const items = Array.isArray(body?.items) ? body.items : [];
  const id = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "PCK", "packings", undefined, ctx.userId);
  await db.query(
    `INSERT INTO packings (id, company_id, number, date, customer_name, sales_invoice_id, address, courier, tracking_no, memo, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'DRAFT')`,
    [id, ctx.companyId, number, date, customerName, body.salesInvoiceId ?? null,
     String(body.address ?? ""), String(body.courier ?? ""), String(body.trackingNo ?? ""), String(body.memo ?? "")],
  );
  for (const it of items) {
    const qty = dec(it?.qty ?? "0");
    if (qty <= 0n) throw new LedgerError("item qty must be greater than 0", 400);
    await db.query(
      `INSERT INTO packing_lines (id, company_id, packing_id, item_id, description, qty, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), ctx.companyId, id, it?.itemId ?? null, String(it?.description ?? ""), fmt(qty), String(it?.note ?? "")],
    );
  }
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "packing.create", entity: "packing", entityId: id, detail: { number } });
  return packingDetail(db, ctx.companyId, id);
}

export async function updatePacking(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    date?: string;
    customerName?: string;
    salesInvoiceId?: string | null;
    address?: string;
    courier?: string;
    trackingNo?: string;
    memo?: string;
    items?: PackingItemInput[];
  },
) {
  const row = await packingRow(db, ctx.companyId, id);
  if (row.status !== "DRAFT") throw new LedgerError("Only draft packing can be updated", 400);
  const b = body ?? {};
  const date = b.date === undefined ? dateStr(row.date) : requiredDate(b.date);
  const customerName = b.customerName === undefined ? row.customer_name : String(b.customerName ?? "").trim();
  if (!customerName) throw new LedgerError("customerName required", 400);
  const salesInvoiceId = b.salesInvoiceId === undefined ? row.sales_invoice_id : (b.salesInvoiceId || null);
  if (salesInvoiceId && salesInvoiceId !== row.sales_invoice_id) {
    const inv = await db.query(`SELECT id FROM sales_invoices WHERE id = $1 AND company_id = $2`, [salesInvoiceId, ctx.companyId]);
    if (!inv.rows.length) throw new LedgerError("Sales invoice not found", 404);
  }
  await db.query(
    `UPDATE packings SET date = $1, customer_name = $2, sales_invoice_id = $3, address = $4,
            courier = $5, tracking_no = $6, memo = $7
      WHERE id = $8 AND company_id = $9`,
    [date, customerName, salesInvoiceId,
     b.address === undefined ? row.address : String(b.address ?? ""),
     b.courier === undefined ? row.courier : String(b.courier ?? ""),
     b.trackingNo === undefined ? row.tracking_no : String(b.trackingNo ?? ""),
     b.memo === undefined ? row.memo : String(b.memo ?? ""),
     id, ctx.companyId],
  );
  if (Array.isArray(b.items)) {
    await db.query(`DELETE FROM packing_lines WHERE company_id = $1 AND packing_id = $2`, [ctx.companyId, id]);
    for (const it of b.items) {
      const qty = dec(it?.qty ?? "0");
      if (qty <= 0n) throw new LedgerError("item qty must be greater than 0", 400);
      await db.query(
        `INSERT INTO packing_lines (id, company_id, packing_id, item_id, description, qty, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [randomUUID(), ctx.companyId, id, it?.itemId ?? null, String(it?.description ?? ""), fmt(qty), String(it?.note ?? "")],
      );
    }
  }
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "packing.update", entity: "packing", entityId: id, detail: { number: row.number } });
  return packingDetail(db, ctx.companyId, id);
}

export async function postPacking(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const row = await packingRow(db, ctx.companyId, id);
  if (row.status !== "DRAFT") throw new LedgerError("Only draft packing can be posted", 400);
  await db.query(`UPDATE packings SET status = 'POSTED' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "packing.post", entity: "packing", entityId: id, detail: { number: row.number } });
  return packingDetail(db, ctx.companyId, id);
}

export async function voidPacking(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const row = await packingRow(db, ctx.companyId, id);
  if (row.status === "VOID") throw new LedgerError("Packing already void", 400);
  await db.query(`UPDATE packings SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "packing.void", entity: "packing", entityId: id, detail: { number: row.number } });
  return packingDetail(db, ctx.companyId, id);
}
