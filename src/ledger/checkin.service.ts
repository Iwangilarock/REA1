// F41: Checkin tenaga penjual (riwayat kunjungan sales + transaksi).
// language: TypeScript, file: src/ledger/checkin.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";

interface CheckinRow {
  id: string;
  company_id: string;
  sales_id: string | null;
  sales_name: string;
  customer_id: string | null;
  customer_name: string;
  address: string;
  phone: string;
  contact_name: string;
  branch: string;
  checked_at: Date | string;
  photo_url: string;
  note: string;
  created_at: Date | string;
}

interface CheckinTxRow {
  id: string;
  checkin_id: string;
  doc_type: string;
  doc_id: string | null;
  doc_number: string;
  amount: string;
}

function isoDateTime(v: Date | string): string {
  if (v instanceof Date) return v.toISOString();
  const s = String(v ?? "");
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

async function txByCheckin(db: Queryable, companyId: string, checkinIds: string[]) {
  const map = new Map<string, { id: string; docType: string; docId: string | null; docNumber: string; amount: string }[]>();
  if (checkinIds.length === 0) return map;
  const r = await db.query<CheckinTxRow>(
    `SELECT id, checkin_id, doc_type, doc_id, doc_number, amount
       FROM checkin_transactions
      WHERE company_id = $1 AND checkin_id = ANY($2::uuid[])
      ORDER BY created_at, id`,
    [companyId, checkinIds],
  );
  for (const t of r.rows) {
    const list = map.get(t.checkin_id) ?? [];
    list.push({
      id: t.id,
      docType: t.doc_type,
      docId: t.doc_id,
      docNumber: t.doc_number,
      amount: fmt(dec(t.amount)),
    });
    map.set(t.checkin_id, list);
  }
  return map;
}

function mapCheckin(row: CheckinRow, transactions: { id: string; docType: string; docId: string | null; docNumber: string; amount: string }[]) {
  return {
    id: row.id,
    salesId: row.sales_id,
    salesName: row.sales_name,
    customerId: row.customer_id,
    customerName: row.customer_name,
    address: row.address,
    phone: row.phone,
    contactName: row.contact_name,
    branch: row.branch,
    checkedAt: isoDateTime(row.checked_at),
    photoUrl: row.photo_url,
    note: row.note,
    transactions,
    createdAt: isoDateTime(row.created_at),
  };
}

export async function createCheckin(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    salesId?: string;
    salesName?: string;
    customerId?: string;
    customerName?: string;
    address?: string;
    phone?: string;
    contactName?: string;
    branch?: string;
    checkedAt?: string;
    photoUrl?: string;
    note?: string;
    transactions?: { docType?: string; docId?: string; docNumber?: string; amount?: string | number }[];
  },
) {
  const salesId = body?.salesId ? String(body.salesId) : null;
  let salesName = String(body?.salesName ?? "").trim();
  if (salesId) {
    const r = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM salespersons WHERE id = $1 AND company_id = $2`,
      [salesId, ctx.companyId],
    );
    if (!r.rows[0]) throw new LedgerError("Salesperson not found", 404);
    if (!salesName) salesName = r.rows[0].name;
  }
  if (!salesName) throw new LedgerError("salesName or salesId required", 400);
  const customerName = String(body?.customerName ?? "").trim();
  if (!customerName) throw new LedgerError("customerName required", 400);
  const customerId = body?.customerId ? String(body.customerId) : null;
  if (customerId) {
    const c = await db.query(`SELECT id FROM contacts WHERE id = $1 AND company_id = $2`, [customerId, ctx.companyId]);
    if (!c.rows[0]) throw new LedgerError("Customer not found", 404);
  }
  let checkedAt = new Date();
  if (body?.checkedAt !== undefined && body?.checkedAt !== null && String(body.checkedAt) !== "") {
    checkedAt = new Date(String(body.checkedAt));
    if (Number.isNaN(checkedAt.getTime())) throw new LedgerError("checkedAt invalid", 400);
  }

  const txs = Array.isArray(body?.transactions) ? body.transactions : [];
  const parsedTx = txs.map((t, i) => {
    const docType = String(t?.docType ?? "SALES_ORDER").trim() || "SALES_ORDER";
    const docNumber = String(t?.docNumber ?? "").trim();
    if (!docNumber) throw new LedgerError(`transactions[${i}].docNumber required`, 400);
    const amount = dec(t?.amount ?? "0");
    if (amount < 0n) throw new LedgerError(`transactions[${i}].amount cannot be negative`, 400);
    return { docType, docId: t?.docId ? String(t.docId) : null, docNumber, amount };
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO sales_checkins (id, company_id, sales_id, sales_name, customer_id, customer_name,
            address, phone, contact_name, branch, checked_at, photo_url, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id, ctx.companyId, salesId, salesName, customerId, customerName,
      String(body?.address ?? ""), String(body?.phone ?? ""), String(body?.contactName ?? ""),
      String(body?.branch ?? ""), checkedAt.toISOString(), String(body?.photoUrl ?? ""), String(body?.note ?? ""),
    ],
  );
  for (const t of parsedTx) {
    await db.query(
      `INSERT INTO checkin_transactions (id, company_id, checkin_id, doc_type, doc_id, doc_number, amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), ctx.companyId, id, t.docType, t.docId, t.docNumber, fmt(t.amount)],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "sales_checkin",
    entityId: id,
    detail: { salesName, customerName, transactions: parsedTx.length },
  });
  return getCheckin(db, ctx.companyId, id);
}

export async function getCheckin(db: Queryable, companyId: string, id: string) {
  const r = await db.query<CheckinRow>(
    `SELECT id, company_id, sales_id, sales_name, customer_id, customer_name, address, phone,
            contact_name, branch, checked_at, photo_url, note, created_at
       FROM sales_checkins WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows[0]) throw new LedgerError("Checkin not found", 404);
  const txMap = await txByCheckin(db, companyId, [id]);
  return mapCheckin(r.rows[0], txMap.get(id) ?? []);
}

export async function listCheckins(
  db: Queryable,
  companyId: string,
  filters: { dateFrom?: string; dateTo?: string; salesId?: string; customerId?: string; q?: string } = {},
) {
  const where: string[] = ["company_id = $1"];
  const params: unknown[] = [companyId];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    where.push(sql.split("?").join(`$${params.length}`));
  };
  if (filters.dateFrom) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filters.dateFrom)) throw new LedgerError("dateFrom required (YYYY-MM-DD)", 400);
    add("checked_at >= ?::date", filters.dateFrom);
  }
  if (filters.dateTo) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filters.dateTo)) throw new LedgerError("dateTo required (YYYY-MM-DD)", 400);
    add("checked_at < (?::date + interval '1 day')", filters.dateTo);
  }
  if (filters.salesId) add("sales_id = ?", filters.salesId);
  if (filters.customerId) add("customer_id = ?", filters.customerId);
  if (filters.q) add("(customer_name ILIKE '%' || ? || '%' OR sales_name ILIKE '%' || ? || '%')", filters.q);

  const r = await db.query<CheckinRow>(
    `SELECT id, company_id, sales_id, sales_name, customer_id, customer_name, address, phone,
            contact_name, branch, checked_at, photo_url, note, created_at
       FROM sales_checkins
      WHERE ${where.join(" AND ")}
      ORDER BY checked_at DESC, created_at DESC`,
    params,
  );
  const txMap = await txByCheckin(db, companyId, r.rows.map((x) => x.id));
  return { data: r.rows.map((row) => mapCheckin(row, txMap.get(row.id) ?? [])) };
}
