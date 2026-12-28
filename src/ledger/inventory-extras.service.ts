// F40: Persediaan sisa — Pekerjaan Pesanan / Penyelesaian Pesanan (assembly),
// Penambahan Bahan Baku, alert stok minimum.
// language: TypeScript, file: src/ledger/inventory-extras.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import {
  divAmount,
  getItemRow,
  getStockState,
  insertItemMovement,
  mulAmount,
  resolveWarehouseId,
  stockMinimumReport,
} from "./inventory.service.js";

function requiredDate(v: unknown, label = "date"): string {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new LedgerError(`${label} required (YYYY-MM-DD)`, 400);
  return s;
}

function isoDate(v: unknown): string {
  if (v instanceof Date) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  }
  const s = String(v ?? "");
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "";
}

function positiveQty(v: unknown, label = "qty"): bigint {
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
  date: string,
  memo: string,
) {
  if (!journalId) return;
  const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1`,
    [journalId],
  );
  await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: "JV",
    userId: ctx.userId,
    lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
  });
}

interface OrderWorkLineInput {
  itemId?: string;
  description?: string;
  qty?: string | number;
}

async function normalizeMaterialLines(
  db: Queryable,
  companyId: string,
  lines: OrderWorkLineInput[],
): Promise<{ itemId: string; description: string; qty: bigint }[]> {
  if (!Array.isArray(lines) || lines.length === 0) throw new LedgerError("lines required", 400);
  const out: { itemId: string; description: string; qty: bigint }[] = [];
  for (const l of lines) {
    if (!l?.itemId) throw new LedgerError("itemId required per material line", 400);
    const item = await getItemRow(db, companyId, l.itemId);
    out.push({
      itemId: item.id,
      description: typeof l.description === "string" && l.description.trim() !== "" ? l.description.trim() : item.name,
      qty: positiveQty(l.qty, "material qty"),
    });
  }
  return out;
}

async function getWorkRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; sales_order_id: string | null; item_id: string;
    description: string; qty: string; warehouse_id: string; status: string;
    journal_id: string | null; memo: string; created_at: string;
  }>(
    `SELECT id, number, date, sales_order_id, item_id, description, qty, warehouse_id,
            status, journal_id, memo, created_at
       FROM order_works WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Order work not found", 404);
  return r.rows[0];
}

async function getLines(db: Queryable, companyId: string, workId: string) {
  const r = await db.query<{
    id: string; item_id: string; description: string; qty: string; unit_cost: string; amount: string;
  }>(
    `SELECT id, item_id, description, qty, unit_cost, amount
       FROM order_work_lines WHERE order_work_id = $1 AND company_id = $2
      ORDER BY description, id`,
    [workId, companyId],
  );
  return r.rows;
}

function lineJson(l: {
  id: string; item_id: string; description: string; qty: string; unit_cost: string; amount: string;
}) {
  return {
    id: l.id,
    itemId: l.item_id,
    description: l.description,
    qty: l.qty,
    unitCost: l.unit_cost,
    amount: l.amount,
  };
}

export async function getOrderWork(db: Queryable, companyId: string, id: string) {
  const w = await getWorkRow(db, companyId, id);
  const lines = await getLines(db, companyId, id);
  return {
    id: w.id,
    number: w.number,
    date: isoDate(w.date),
    salesOrderId: w.sales_order_id,
    itemId: w.item_id,
    description: w.description,
    qty: w.qty,
    warehouseId: w.warehouse_id,
    status: w.status,
    journalId: w.journal_id,
    memo: w.memo,
    lines: lines.map(lineJson),
  };
}

export async function listOrderWorks(db: Queryable, companyId: string, filters: { status?: string } = {}) {
  const params: unknown[] = [companyId];
  let where = "WHERE company_id = $1";
  if (filters.status) {
    params.push(filters.status);
    where += ` AND status = $${params.length}`;
  }
  const r = await db.query<{ id: string }>(
    `SELECT id FROM order_works ${where} ORDER BY date DESC, created_at DESC`,
    params,
  );
  const data = [];
  for (const row of r.rows) data.push(await getOrderWork(db, companyId, row.id));
  return { data };
}

export async function createOrderWork(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date: string;
    itemId: string;
    qty: string | number;
    soId?: string;
    warehouseId?: string;
    description?: string;
    memo?: string;
    lines: OrderWorkLineInput[];
  },
) {
  const date = requiredDate(body?.date);
  if (!body?.itemId) throw new LedgerError("itemId required", 400);
  const item = await getItemRow(db, ctx.companyId, body.itemId);
  const qty = positiveQty(body.qty, "qty");
  const warehouseId = await resolveWarehouseId(db, ctx.companyId, body.warehouseId);
  const materials = await normalizeMaterialLines(db, ctx.companyId, body.lines);

  let soId: string | null = null;
  if (body.soId) {
    const so = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM sales_orders WHERE id = $1 AND company_id = $2`,
      [body.soId, ctx.companyId],
    );
    if (!so.rows.length) throw new LedgerError("Sales order not found", 404);
    if (so.rows[0].status === "VOID") throw new LedgerError("Sales order is VOID", 400);
    soId = so.rows[0].id;
  }

  const number = await nextNumber(db, ctx.companyId, "OWK", "order_works", undefined, ctx.userId);
  const id = randomUUID();
  const description = typeof body.description === "string" && body.description.trim() !== ""
    ? body.description.trim()
    : item.name;
  await db.query(
    `INSERT INTO order_works
       (id, company_id, number, date, sales_order_id, item_id, description, qty, warehouse_id, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'OPEN',$10)`,
    [id, ctx.companyId, number, date, soId, item.id, description, fmt(qty), warehouseId, body.memo ?? ""],
  );
  for (const m of materials) {
    await db.query(
      `INSERT INTO order_work_lines (id, company_id, order_work_id, item_id, description, qty)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), ctx.companyId, id, m.itemId, m.description, fmt(m.qty)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "order_work",
    entityId: id,
    detail: { number, itemId: item.id, qty: fmt(qty), lines: materials.length },
  });
  return getOrderWork(db, ctx.companyId, id);
}

// Penambahan Bahan Baku: tambah baris material ke Pekerjaan Pesanan berstatus OPEN.
export async function addOrderWorkMaterials(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { lines: OrderWorkLineInput[] },
) {
  const w = await getWorkRow(db, ctx.companyId, id);
  if (w.status !== "OPEN") throw new LedgerError("Order work is not OPEN", 400);
  const materials = await normalizeMaterialLines(db, ctx.companyId, body?.lines ?? []);
  for (const m of materials) {
    await db.query(
      `INSERT INTO order_work_lines (id, company_id, order_work_id, item_id, description, qty)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), ctx.companyId, id, m.itemId, m.description, fmt(m.qty)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "order_work",
    entityId: id,
    detail: { number: w.number, addedMaterials: materials.length },
  });
  return getOrderWork(db, ctx.companyId, id);
}

// Penyelesaian Pesanan: konsumsi bahan baku (OUT) dan tambah barang hasil (IN).
export async function completeOrderWork(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string } = {},
) {
  const w = await getWorkRow(db, ctx.companyId, id);
  if (w.status !== "OPEN") throw new LedgerError("Order work is not OPEN", 400);
  const date = body?.date ? requiredDate(body.date) : isoDate(w.date);
  const lines = await getLines(db, ctx.companyId, id);
  if (lines.length === 0) throw new LedgerError("Order work has no materials", 400);

  const finishedQty = dec(w.qty);
  if (finishedQty <= 0n) throw new LedgerError("qty must be positive", 400);

  let totalCost = 0n;
  for (const l of lines) {
    const qty = dec(l.qty);
    const item = await getItemRow(db, ctx.companyId, l.item_id);
    const stock = await getStockState(db, ctx.companyId, l.item_id, w.warehouse_id);
    if (qty > stock.qty) {
      throw new LedgerError(
        `Insufficient stock for item ${item.code}; available ${fmt(stock.qty)}, requested ${fmt(qty)}`,
        400,
      );
    }
    const unitCost = stock.avg;
    const amount = mulAmount(qty, unitCost);
    totalCost += amount;
    await insertItemMovement(db, {
      companyId: ctx.companyId,
      itemId: l.item_id,
      warehouseId: w.warehouse_id,
      type: "OUT",
      date,
      qty,
      unitCost,
      amount,
      refType: "OWK",
      refId: id,
      memo: `${w.number} ${w.description}`.trim(),
    });
    await db.query(
      `UPDATE order_work_lines SET unit_cost = $1, amount = $2 WHERE id = $3 AND company_id = $4`,
      [fmt(unitCost), fmt(amount), l.id, ctx.companyId],
    );
  }

  const finishedUnitCost = totalCost > 0n ? divAmount(totalCost, finishedQty) : 0n;
  await insertItemMovement(db, {
    companyId: ctx.companyId,
    itemId: w.item_id,
    warehouseId: w.warehouse_id,
    type: "IN",
    date,
    qty: finishedQty,
    unitCost: finishedUnitCost,
    amount: totalCost,
    refType: "OWK",
    refId: id,
    memo: `${w.number} ${w.description}`.trim(),
  });

  let journalId: string | null = null;
  if (totalCost > 0n) {
    const inventoryAccount = await accountIdByCode(db, ctx.companyId, "1300");
    const journal = await postJournal(db, {
      companyId: ctx.companyId,
      date,
      memo: `Penyelesaian pesanan ${w.number}`,
      source: "OWK",
      userId: ctx.userId,
      lines: [
        { accountId: inventoryAccount, debit: fmt(totalCost) },
        { accountId: inventoryAccount, credit: fmt(totalCost) },
      ],
    });
    journalId = journal.id;
  }

  await db.query(
    `UPDATE order_works SET status = 'COMPLETED', journal_id = $1 WHERE id = $2 AND company_id = $3`,
    [journalId, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "order_work",
    entityId: id,
    detail: { number: w.number, totalCost: fmt(totalCost), journal: journalId },
  });
  return { ...(await getOrderWork(db, ctx.companyId, id)), totalCost: fmt(totalCost) };
}

export async function voidOrderWork(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const w = await getWorkRow(db, ctx.companyId, id);
  if (w.status === "VOID") throw new LedgerError("Order work already void", 400);
  const date = new Date().toISOString().slice(0, 10);
  if (w.status === "COMPLETED") {
    const lines = await getLines(db, ctx.companyId, id);
    let totalCost = 0n;
    for (const l of lines) {
      const qty = dec(l.qty);
      const amount = dec(l.amount);
      totalCost += amount;
      await insertItemMovement(db, {
        companyId: ctx.companyId,
        itemId: l.item_id,
        warehouseId: w.warehouse_id,
        type: "IN",
        date,
        qty,
        unitCost: dec(l.unit_cost),
        amount,
        refType: "OWKVOID",
        refId: id,
        memo: `Void pekerjaan pesanan ${w.number}`,
      });
    }
    await insertItemMovement(db, {
      companyId: ctx.companyId,
      itemId: w.item_id,
      warehouseId: w.warehouse_id,
      type: "OUT",
      date,
      qty: dec(w.qty),
      unitCost: totalCost > 0n ? divAmount(totalCost, dec(w.qty)) : 0n,
      amount: totalCost,
      refType: "OWKVOID",
      refId: id,
      memo: `Void pekerjaan pesanan ${w.number}`,
    });
    await mirrorJournal(db, ctx, w.journal_id, date, `Reversal of order work ${w.number}`);
  }
  await db.query(`UPDATE order_works SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "order_work",
    entityId: id,
    detail: { number: w.number },
  });
  return { id, number: w.number, status: "VOID" };
}

// Pemenuhan Pesanan: sisa pesanan penjualan per baris (dipesan - dikirim) + pekerjaan pesanan terkait.
export async function salesOrderFulfillment(db: Queryable, companyId: string, soId: string) {
  const so = await db.query<{ id: string; number: string; date: string; customer_name: string; status: string }>(
    `SELECT id, number, date, customer_name, status FROM sales_orders WHERE id = $1 AND company_id = $2`,
    [soId, companyId],
  );
  if (!so.rows.length) throw new LedgerError("Sales order not found", 404);
  const lines = await db.query<{
    id: string; description: string; qty: string; item_id: string | null; delivered: string;
  }>(
    `SELECT sol.id, sol.description, sol.qty, sol.item_id,
            COALESCE((SELECT SUM(dl.qty) FROM delivery_lines dl
                        JOIN deliveries d ON d.id = dl.delivery_id
                       WHERE dl.company_id = $1 AND dl.so_line_id = sol.id AND d.status = 'POSTED'),0) AS delivered
       FROM sales_order_lines sol
      WHERE sol.so_id = $2 AND sol.company_id = $1
      ORDER BY sol.id`,
    [companyId, soId],
  );
  const works = await db.query<{ id: string }>(
    `SELECT id FROM order_works WHERE company_id = $1 AND sales_order_id = $2 ORDER BY date DESC, created_at DESC`,
    [companyId, soId],
  );
  const workData = [];
  for (const row of works.rows) workData.push(await getOrderWork(db, companyId, row.id));
  const data = lines.rows.map((l) => {
    const ordered = dec(l.qty);
    const delivered = dec(l.delivered);
    const remaining = ordered - delivered > 0n ? ordered - delivered : 0n;
    return {
      id: l.id,
      itemId: l.item_id,
      description: l.description,
      orderedQty: fmt(ordered),
      deliveredQty: fmt(delivered),
      remainingQty: fmt(remaining),
      fulfilled: remaining === 0n,
    };
  });
  const pending = data.filter((l) => !l.fulfilled).length;
  return {
    salesOrder: {
      id: so.rows[0].id,
      number: so.rows[0].number,
      date: isoDate(so.rows[0].date),
      customerName: so.rows[0].customer_name,
      status: so.rows[0].status,
    },
    lines: data,
    pendingLines: pending,
    fulfilled: pending === 0,
    orderWorks: workData,
  };
}

// Alert stok minimum: daftar barang di bawah minimum + ringkasan.
export async function stockAlertReport(db: Queryable, companyId: string) {
  const report = await stockMinimumReport(db, companyId);
  const items = report.rows;
  return {
    hasAlert: items.length > 0,
    count: items.length,
    items,
  };
}
