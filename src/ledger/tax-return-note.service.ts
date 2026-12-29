import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber } from "../ledger.js";
import { isValidDateStr } from "./terms.js";

export type TaxReturnNoteDirection = "OUTPUT" | "INPUT";
export type TaxReturnNoteReturnType = "SALES" | "PURCHASE";

export interface TaxReturnNoteRow {
  id: string;
  number: string;
  date: string;
  direction: TaxReturnNoteDirection;
  returnType: TaxReturnNoteReturnType;
  returnId: string;
  returnNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  counterpartName: string;
  counterpartNpwp: string;
  dpp: string;
  ppn: string;
  status: string;
  memo: string;
  createdAt: string;
}

export interface TaxReturnNoteFilters {
  direction?: string;
  returnType?: string;
  returnId?: string;
  status?: string;
  from?: string;
  to?: string;
}

const SELECT = `
  SELECT n.id, n.number, n.date, n.direction, n.return_type, n.return_id,
         COALESCE(sr.number, pr.number, '') AS return_number,
         n.invoice_id, n.invoice_number, n.counterpart_name, n.counterpart_npwp,
         n.dpp, n.ppn, n.status, n.memo, n.created_at
    FROM tax_return_notes n
    LEFT JOIN sales_returns sr
      ON n.return_type = 'SALES' AND sr.id = n.return_id AND sr.company_id = n.company_id
    LEFT JOIN purchase_returns pr
      ON n.return_type = 'PURCHASE' AND pr.id = n.return_id AND pr.company_id = n.company_id`;

function isoDate(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v ?? "").slice(0, 10);
}

function mapRow(r: Record<string, any>): TaxReturnNoteRow {
  return {
    id: r.id,
    number: r.number,
    date: isoDate(r.date),
    direction: r.direction,
    returnType: r.return_type,
    returnId: r.return_id,
    returnNumber: r.return_number ?? "",
    invoiceId: r.invoice_id,
    invoiceNumber: r.invoice_number ?? "",
    counterpartName: r.counterpart_name ?? "",
    counterpartNpwp: r.counterpart_npwp ?? "",
    dpp: r.dpp,
    ppn: r.ppn,
    status: r.status,
    memo: r.memo ?? "",
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

function validateFilters(f: TaxReturnNoteFilters): void {
  if (f.direction && !["OUTPUT", "INPUT"].includes(f.direction.toUpperCase())) {
    throw new LedgerError("Invalid direction", 400);
  }
  if (f.returnType && !["SALES", "PURCHASE"].includes(f.returnType.toUpperCase())) {
    throw new LedgerError("Invalid returnType", 400);
  }
  if (f.status && !["POSTED", "VOID"].includes(f.status.toUpperCase())) {
    throw new LedgerError("Invalid status", 400);
  }
  if (f.from && !isValidDateStr(f.from)) throw new LedgerError("Invalid from date", 400);
  if (f.to && !isValidDateStr(f.to)) throw new LedgerError("Invalid to date", 400);
  if (f.from && f.to && f.from > f.to) throw new LedgerError("from cannot be after to", 400);
}

function buildWhere(companyId: string, f: TaxReturnNoteFilters): { where: string; params: unknown[] } {
  validateFilters(f);
  const params: unknown[] = [companyId];
  const clauses = ["n.company_id = $1"];
  if (f.direction) {
    params.push(f.direction.toUpperCase());
    clauses.push(`n.direction = $${params.length}`);
  }
  if (f.returnType) {
    params.push(f.returnType.toUpperCase());
    clauses.push(`n.return_type = $${params.length}`);
  }
  if (f.returnId) {
    params.push(f.returnId);
    clauses.push(`n.return_id = $${params.length}`);
  }
  if (f.status) {
    params.push(f.status.toUpperCase());
    clauses.push(`n.status = $${params.length}`);
  }
  if (f.from) {
    params.push(f.from);
    clauses.push(`n.date >= $${params.length}`);
  }
  if (f.to) {
    params.push(f.to);
    clauses.push(`n.date <= $${params.length}`);
  }
  return { where: clauses.join(" AND "), params };
}

export async function listTaxReturnNotes(
  db: Queryable,
  companyId: string,
  filters: TaxReturnNoteFilters = {},
) {
  const { where, params } = buildWhere(companyId, filters);
  const r = await db.query(`${SELECT} WHERE ${where} ORDER BY n.date DESC, n.number DESC`, params);
  return { data: r.rows.map(mapRow) };
}

export async function getTaxReturnNote(db: Queryable, companyId: string, id: string): Promise<TaxReturnNoteRow> {
  const r = await db.query(`${SELECT} WHERE n.id = $1 AND n.company_id = $2`, [id, companyId]);
  if (!r.rows[0]) throw new LedgerError("Tax return note not found", 404);
  return mapRow(r.rows[0]);
}

export async function createTaxReturnNote(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    returnType?: string;
    returnId?: string;
    date?: string;
    number?: string;
    counterpartNpwp?: string;
    memo?: string;
  },
) {
  const returnTypeRaw = String(body?.returnType ?? "").trim().toUpperCase();
  if (returnTypeRaw !== "SALES" && returnTypeRaw !== "PURCHASE") {
    throw new LedgerError("returnType must be SALES or PURCHASE", 400);
  }
  const returnType = returnTypeRaw as TaxReturnNoteReturnType;
  const returnId = typeof body?.returnId === "string" ? body.returnId.trim() : "";
  if (!returnId) throw new LedgerError("returnId required", 400);

  const retTable = returnType === "SALES" ? "sales_returns" : "purchase_returns";
  const invTable = returnType === "SALES" ? "sales_invoices" : "purchase_invoices";
  const partyCol = returnType === "SALES" ? "customer_name" : "supplier_name";
  const ret = await db.query<{
    id: string; number: string; date: string | Date; invoice_id: string;
    status: string; total: string; tax_amount: string; party_name: string;
  }>(
    `SELECT r.id, r.number, r.date, r.invoice_id, r.status, r.total, r.tax_amount,
            r.${partyCol} AS party_name
       FROM ${retTable} r
      WHERE r.id = $1 AND r.company_id = $2`,
    [returnId, ctx.companyId],
  );
  const retRow = ret.rows[0];
  if (!retRow) throw new LedgerError("Return not found", 404);
  if (retRow.status !== "POSTED") throw new LedgerError("Return is not POSTED", 400);

  const ppn = dec(retRow.tax_amount ?? "0");
  if (ppn <= 0n) throw new LedgerError("Return has no VAT; no tax return note needed", 400);
  const dpp = dec(retRow.total ?? "0");

  const inv = await db.query<{ number: string; date: string | Date }>(
    `SELECT number, date FROM ${invTable} WHERE id = $1 AND company_id = $2`,
    [retRow.invoice_id, ctx.companyId],
  );
  const invoiceNumber = inv.rows[0]?.number ?? "";
  const invoiceDate = inv.rows[0] ? isoDate(inv.rows[0].date) : isoDate(retRow.date);

  const dup = await db.query(
    `SELECT id FROM tax_return_notes
      WHERE company_id = $1 AND return_type = $2 AND return_id = $3 AND status = 'POSTED'`,
    [ctx.companyId, returnType, returnId],
  );
  if (dup.rows[0]) throw new LedgerError("Tax return note already exists for this return", 400);

  const returnDate = isoDate(retRow.date);
  const date = body?.date === undefined || body?.date === null || body?.date === ""
    ? returnDate
    : body.date;
  if (!isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  if (date < invoiceDate) {
    throw new LedgerError("Tax return note date cannot be earlier than the original invoice date", 400);
  }

  const direction: TaxReturnNoteDirection = returnType === "SALES" ? "OUTPUT" : "INPUT";
  const prefix = direction === "OUTPUT" ? "NR" : "NRI";
  let number = typeof body?.number === "string" ? body.number.trim() : "";
  if (number) {
    if (number.length > 60) throw new LedgerError("number too long", 400);
    const numDup = await db.query(
      `SELECT 1 FROM tax_return_notes WHERE company_id = $1 AND number = $2`,
      [ctx.companyId, number],
    );
    if (numDup.rows[0]) throw new LedgerError("Tax return note number already exists", 400);
  } else {
    number = await nextNumber(db, ctx.companyId, prefix, "tax_return_notes", date, ctx.userId);
  }

  const counterpartNpwp = typeof body?.counterpartNpwp === "string" ? body.counterpartNpwp.trim() : "";
  const memo = typeof body?.memo === "string" ? body.memo.trim() : "";

  const id = randomUUID();
  await db.query(
    `INSERT INTO tax_return_notes
       (id, company_id, number, date, direction, return_type, return_id, invoice_id,
        invoice_number, counterpart_name, counterpart_npwp, dpp, ppn, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'POSTED',$14)`,
    [
      id, ctx.companyId, number, date, direction, returnType, returnId, retRow.invoice_id,
      invoiceNumber, retRow.party_name ?? "", counterpartNpwp, fmt(dpp), fmt(ppn), memo,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "tax_return_note",
    entityId: id,
    detail: { number, direction, returnType, returnId, dpp: fmt(dpp), ppn: fmt(ppn) },
  });
  return getTaxReturnNote(db, ctx.companyId, id);
}

export async function voidTaxReturnNote(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; status: string }>(
    `SELECT id, status FROM tax_return_notes WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!r.rows[0]) throw new LedgerError("Tax return note not found", 404);
  if (r.rows[0].status !== "POSTED") throw new LedgerError("Tax return note is not POSTED", 400);
  await db.query(
    `UPDATE tax_return_notes SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "tax_return_note",
    entityId: id,
  });
  return getTaxReturnNote(db, ctx.companyId, id);
}

export async function taxReturnNoteCsv(
  db: Queryable,
  companyId: string,
  filters: TaxReturnNoteFilters = {},
) {
  const { data } = await listTaxReturnNotes(db, companyId, filters);
  const parts: string[] = [];
  if (filters.direction) parts.push(filters.direction.toLowerCase());
  if (filters.from) parts.push(filters.from);
  if (filters.to) parts.push(filters.to);
  return {
    filename: `nota-retur${parts.length ? `-${parts.join("-")}` : ""}.csv`,
    header: ["Nomor", "Tanggal", "Arah", "Jenis Retur", "No Retur", "No Faktur Asal", "Lawan Transaksi", "NPWP", "DPP", "PPN", "Status", "Keterangan"],
    rows: data.map((x) => [
      x.number,
      x.date,
      x.direction === "OUTPUT" ? "Keluaran" : "Masukan",
      x.returnType === "SALES" ? "Retur Penjualan" : "Retur Pembelian",
      x.returnNumber,
      x.invoiceNumber,
      x.counterpartName,
      x.counterpartNpwp,
      x.dpp,
      x.ppn,
      x.status,
      x.memo,
    ]),
  };
}
