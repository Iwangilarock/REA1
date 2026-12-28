import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber } from "../ledger.js";
import { createPurchaseOrder } from "./purchasing.service.js";

const SCALE = 10000n;

function mulAmount(qty: bigint, unitPrice: bigint): bigint {
  const p = qty * unitPrice;
  return p >= 0n ? p / SCALE : -((-p) / SCALE);
}

function nonNegative(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError(`${label} cannot be negative`, 400);
  return n;
}

function positive(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

function isValidDate(s: string | undefined): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export interface RequisitionLineInput {
  description?: string;
  qty: string | number;
  unitPrice?: string | number;
  itemId?: string;
}

async function normalizeLines(
  db: Queryable,
  companyId: string,
  lines: RequisitionLineInput[] | undefined,
): Promise<{ description: string; qty: bigint; unitPrice: bigint; amount: bigint; itemId: string | null }[]> {
  if (!Array.isArray(lines) || lines.length === 0) throw new LedgerError("lines required", 400);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l) throw new LedgerError(`line ${i + 1} invalid`, 400);
    const qty = positive(l.qty, "qty");
    const unitPrice = nonNegative(l.unitPrice, "unitPrice");
    const itemId = typeof l.itemId === "string" && l.itemId ? l.itemId : null;
    if (itemId) {
      const it = await db.query<{ id: string }>(
        `SELECT id FROM items WHERE id = $1 AND company_id = $2`,
        [itemId, companyId],
      );
      if (!it.rows.length) throw new LedgerError("Item not found", 404);
    }
    out.push({ description: String(l.description ?? ""), qty, unitPrice, amount: mulAmount(qty, unitPrice), itemId });
  }
  return out;
}

interface ReqRow {
  id: string; number: string; date: string | Date; requestor: string;
  needed_date: string | Date | null; status: string; po_id: string | null;
  po_number: string | null; total: string; memo: string; created_at: string | Date;
}

async function getRow(db: Queryable, companyId: string, id: string): Promise<ReqRow> {
  const r = await db.query<ReqRow>(
    `SELECT r.id, r.number, r.date, r.requestor, r.needed_date, r.status, r.po_id,
            po.number AS po_number, r.total, r.memo, r.created_at
       FROM purchase_requisitions r
       LEFT JOIN purchase_orders po ON po.id = r.po_id AND po.company_id = r.company_id
      WHERE r.id = $1 AND r.company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Purchase requisition not found", 404);
  return row;
}

async function getLines(db: Queryable, companyId: string, requisitionId: string) {
  const r = await db.query<{
    id: string; description: string; qty: string; unit_price: string; amount: string;
    item_id: string | null; item_code: string | null; item_name: string | null;
  }>(
    `SELECT pl.id, pl.description, pl.qty, pl.unit_price, pl.amount, pl.item_id,
            i.code AS item_code, i.name AS item_name
       FROM purchase_requisition_lines pl
       LEFT JOIN items i ON i.id = pl.item_id AND i.company_id = pl.company_id
      WHERE pl.requisition_id = $1 AND pl.company_id = $2
      ORDER BY pl.id`,
    [requisitionId, companyId],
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

async function reqJson(db: Queryable, companyId: string, row: ReqRow) {
  return {
    id: row.id,
    number: row.number,
    date: row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10),
    requestor: row.requestor,
    neededDate: row.needed_date
      ? (row.needed_date instanceof Date ? row.needed_date.toISOString().slice(0, 10) : String(row.needed_date).slice(0, 10))
      : null,
    status: row.status,
    poId: row.po_id,
    poNumber: row.po_number,
    total: row.total,
    memo: row.memo,
    lines: await getLines(db, companyId, row.id),
  };
}

export async function createPurchaseRequisition(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date: string;
    requestor?: string;
    neededDate?: string;
    memo?: string;
    lines: RequisitionLineInput[];
  },
) {
  if (!body?.date) throw new LedgerError("date required", 400);
  if (!isValidDate(body.date)) throw new LedgerError("Invalid date", 400);
  if (body.neededDate && !isValidDate(body.neededDate)) throw new LedgerError("Invalid neededDate", 400);
  const lines = await normalizeLines(db, ctx.companyId, body.lines);
  const total = lines.reduce((acc, l) => acc + l.amount, 0n);
  const number = await nextNumber(db, ctx.companyId, "PRQ", "purchase_requisitions", body.date, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO purchase_requisitions
       (id, company_id, number, date, requestor, needed_date, status, total, memo)
     VALUES ($1,$2,$3,$4,$5,$6,'DRAFT',$7,$8)`,
    [id, ctx.companyId, number, body.date, String(body.requestor ?? ""), body.neededDate || null, fmt(total), String(body.memo ?? "")],
  );
  for (const l of lines) {
    await db.query(
      `INSERT INTO purchase_requisition_lines
         (id, company_id, requisition_id, description, qty, unit_price, amount, item_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.itemId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "purchase_requisition",
    entityId: id,
    detail: { number, total: fmt(total) },
  });
  return reqJson(db, ctx.companyId, await getRow(db, ctx.companyId, id));
}

export async function listPurchaseRequisitions(db: Queryable, companyId: string, status?: string) {
  const params: unknown[] = [companyId];
  let cond = "r.company_id = $1";
  if (status) {
    params.push(status);
    cond += ` AND r.status = $${params.length}`;
  }
  const r = await db.query<{
    id: string; number: string; date: string; requestor: string; needed_date: string | null;
    status: string; po_id: string | null; po_number: string | null; total: string; memo: string;
  }>(
    `SELECT r.id, r.number, r.date, r.requestor, r.needed_date, r.status, r.po_id,
            po.number AS po_number, r.total, r.memo
       FROM purchase_requisitions r
       LEFT JOIN purchase_orders po ON po.id = r.po_id AND po.company_id = r.company_id
      WHERE ${cond}
      ORDER BY r.date DESC, r.number DESC`,
    params,
  );
  return { data: r.rows };
}

export async function getPurchaseRequisition(db: Queryable, companyId: string, id: string) {
  return reqJson(db, companyId, await getRow(db, companyId, id));
}

export async function updatePurchaseRequisition(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    date?: string;
    requestor?: string;
    neededDate?: string | null;
    memo?: string;
    lines?: RequisitionLineInput[];
  },
) {
  const row = await getRow(db, ctx.companyId, id);
  if (row.status !== "DRAFT") throw new LedgerError("Only DRAFT purchase requisition can be updated", 400);
  const b = body ?? {};
  const date = b.date ?? (row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10));
  if (!isValidDate(date)) throw new LedgerError("Invalid date", 400);
  const neededDate = b.neededDate === undefined
    ? (row.needed_date ? (row.needed_date instanceof Date ? row.needed_date.toISOString().slice(0, 10) : String(row.needed_date).slice(0, 10)) : null)
    : (b.neededDate || null);
  if (neededDate && !isValidDate(neededDate)) throw new LedgerError("Invalid neededDate", 400);
  const requestor = b.requestor === undefined ? row.requestor : String(b.requestor ?? "");
  const memo = b.memo === undefined ? row.memo : String(b.memo ?? "");

  let total: bigint;
  if (b.lines !== undefined) {
    const lines = await normalizeLines(db, ctx.companyId, b.lines);
    total = lines.reduce((acc, l) => acc + l.amount, 0n);
    await db.query(`DELETE FROM purchase_requisition_lines WHERE requisition_id = $1 AND company_id = $2`, [id, ctx.companyId]);
    for (const l of lines) {
      await db.query(
        `INSERT INTO purchase_requisition_lines
           (id, company_id, requisition_id, description, qty, unit_price, amount, item_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), ctx.companyId, id, l.description, fmt(l.qty), fmt(l.unitPrice), fmt(l.amount), l.itemId],
      );
    }
  } else {
    const cur = await getLines(db, ctx.companyId, id);
    total = cur.reduce((acc, l) => acc + dec(l.amount), 0n);
  }
  await db.query(
    `UPDATE purchase_requisitions
        SET date = $1, requestor = $2, needed_date = $3, total = $4, memo = $5
      WHERE id = $6 AND company_id = $7`,
    [date, requestor, neededDate, fmt(total), memo, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "purchase_requisition",
    entityId: id,
    detail: { number: row.number },
  });
  return reqJson(db, ctx.companyId, await getRow(db, ctx.companyId, id));
}

export async function confirmPurchaseRequisition(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await getRow(db, ctx.companyId, id);
  if (row.status !== "DRAFT") throw new LedgerError("Only DRAFT purchase requisition can be confirmed", 400);
  await db.query(`UPDATE purchase_requisitions SET status = 'CONFIRMED' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CONFIRM",
    entity: "purchase_requisition",
    entityId: id,
    detail: { number: row.number },
  });
  return reqJson(db, ctx.companyId, await getRow(db, ctx.companyId, id));
}

export async function voidPurchaseRequisition(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await getRow(db, ctx.companyId, id);
  if (row.status === "VOID") throw new LedgerError("Purchase requisition already void", 400);
  if (row.status === "PROCESSED") throw new LedgerError("Processed purchase requisition cannot be void", 400);
  await db.query(`UPDATE purchase_requisitions SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "purchase_requisition",
    entityId: id,
    detail: { number: row.number },
  });
  return reqJson(db, ctx.companyId, await getRow(db, ctx.companyId, id));
}

export async function convertPurchaseRequisition(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string; supplierName?: string; contactId?: string; memo?: string } = {},
) {
  const row = await getRow(db, ctx.companyId, id);
  if (row.status === "PROCESSED") throw new LedgerError("Purchase requisition already processed", 400);
  if (row.status !== "CONFIRMED") throw new LedgerError("Only CONFIRMED purchase requisition can be converted", 400);
  const date = body?.date ?? (row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10));
  if (!isValidDate(date)) throw new LedgerError("Invalid date", 400);
  if (!body?.supplierName && !body?.contactId) {
    throw new LedgerError("supplierName or contactId required to convert", 400);
  }
  const lines = await getLines(db, ctx.companyId, id);
  if (lines.length === 0) throw new LedgerError("Purchase requisition has no lines", 400);
  if (lines.some((l) => dec(l.unitPrice) <= 0n)) {
    throw new LedgerError("unitPrice must be greater than 0 to convert to purchase order", 400);
  }
  const po = await createPurchaseOrder(db, ctx, {
    date,
    supplierName: body.supplierName,
    contactId: body.contactId,
    memo: body.memo ?? row.memo,
    lines: lines.map((l) => ({
      description: l.description,
      qty: l.qty,
      unitPrice: l.unitPrice,
      itemId: l.itemId ?? undefined,
    })),
  });
  await db.query(
    `UPDATE purchase_requisitions SET status = 'PROCESSED', po_id = $1 WHERE id = $2 AND company_id = $3`,
    [po.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CONVERT",
    entity: "purchase_requisition",
    entityId: id,
    detail: { number: row.number, purchaseOrderId: po.id, purchaseOrderNumber: po.number },
  });
  return {
    id,
    number: row.number,
    status: "PROCESSED",
    purchaseOrderId: po.id,
    purchaseOrderNumber: po.number,
  };
}
