import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import { parseBranchFilter } from "./tax-branch.js";

// F213: Daftar PPN Keluaran & Masukan (laporan pajak bulanan per faktur pajak, status kredit,
// opsional rentang tanggal). Melengkapi SPT Masa PPN 1111 yang hanya merangkum per masa.
export type VatListType = "ALL" | "OUTPUT" | "INPUT";
export type VatListCreditable = "ALL" | "CREDITED" | "NOT_CREDITED";

export interface VatListOpts {
  type?: string;
  month?: string;
  from?: string;
  to?: string;
  creditable?: string;
  branchId?: string;
}

export interface VatListRow {
  direction: "OUT" | "IN";
  typeLabel: string;
  number: string;
  date: string;
  taxInvoiceNo: string;
  partnerName: string;
  partnerNpwp: string;
  transactionCode: string;
  dpp: string;
  ppn: string;
  ppnbm: string;
  creditable: boolean;
  creditableStatus: string;
  description: string;
  coretaxStatus: string;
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

function normalizeType(type: string | undefined): VatListType {
  const t = (type ?? "ALL").trim().toUpperCase();
  if (t === "OUT") return "OUTPUT";
  if (t !== "ALL" && t !== "OUTPUT" && t !== "INPUT") {
    throw new LedgerError("type must be ALL, OUTPUT, or INPUT", 400);
  }
  return t;
}

function normalizeCreditable(v: string | undefined): VatListCreditable {
  const c = (v ?? "ALL").trim().toUpperCase();
  if (c !== "ALL" && c !== "CREDITED" && c !== "NOT_CREDITED") {
    throw new LedgerError("creditable must be ALL, CREDITED, or NOT_CREDITED", 400);
  }
  return c;
}

function checkDate(name: string, v: string | undefined): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new LedgerError(`${name} must be YYYY-MM-DD`, 400);
  return v;
}

interface Bucket { count: number; dpp: bigint; ppn: bigint; ppnbm: bigint }
function emptyBucket(): Bucket {
  return { count: 0, dpp: 0n, ppn: 0n, ppnbm: 0n };
}
function fmtBucket(b: Bucket) {
  return { count: b.count, dpp: fmt(b.dpp), ppn: fmt(b.ppn), ppnbm: fmt(b.ppnbm) };
}

export async function vatInvoiceList(db: Queryable, companyId: string, opts: VatListOpts = {}) {
  const type = normalizeType(opts.type);
  const creditable = normalizeCreditable(opts.creditable);
  const month = opts.month && opts.month.trim() !== "" ? opts.month.trim() : undefined;
  if (month !== undefined && !/^\d{4}-\d{2}$/.test(month)) {
    throw new LedgerError("month must be YYYY-MM", 400);
  }
  const from = checkDate("from", opts.from);
  const to = checkDate("to", opts.to);
  if (month !== undefined && (from !== undefined || to !== undefined)) {
    throw new LedgerError("use month or from/to, not both", 400);
  }
  if (from !== undefined && to !== undefined && from > to) {
    throw new LedgerError("from must be <= to", 400);
  }

  const where = ["company_id = $1", "status = 'POSTED'"];
  const params: unknown[] = [companyId];
  if (type === "OUTPUT") where.push("direction = 'OUT'");
  if (type === "INPUT") where.push("direction = 'IN'");
  if (month !== undefined) {
    params.push(month);
    where.push(`to_char(date,'YYYY-MM') = $${params.length}`);
  }
  if (from !== undefined) {
    params.push(from);
    where.push(`date >= $${params.length}::date`);
  }
  if (to !== undefined) {
    params.push(to);
    where.push(`date <= $${params.length}::date`);
  }
  if (creditable === "CREDITED") where.push("creditable = true");
  if (creditable === "NOT_CREDITED") where.push("creditable = false");
  const branchId = parseBranchFilter(opts.branchId);
  if (branchId) {
    params.push(branchId);
    where.push(`branch_id = $${params.length}`);
  }

  const r = await db.query<{
    number: string; date: string | Date; tax_invoice_no: string; direction: "OUT" | "IN";
    partner_name: string; partner_npwp: string; transaction_code: string;
    dpp: string; ppn: string; ppnbm: string; creditable: boolean;
    description: string; coretax_status: string;
  }>(
    `SELECT number, date, tax_invoice_no, direction, partner_name, partner_npwp, transaction_code,
            dpp, ppn, ppnbm, creditable, description, coretax_status
       FROM tax_invoices
      WHERE ${where.join(" AND ")}
      ORDER BY date, number`,
    params,
  );

  const rows: VatListRow[] = [];
  const total = emptyBucket();
  const outBucket = emptyBucket();
  const inBucket = emptyBucket();
  for (const row of r.rows) {
    const dpp = dec(row.dpp);
    const ppn = dec(row.ppn);
    const ppnbm = dec(row.ppnbm);
    const isCreditable = Boolean(row.creditable);
    const bucket = row.direction === "OUT" ? outBucket : inBucket;
    for (const b of [total, bucket]) {
      b.count += 1;
      b.dpp += dpp;
      b.ppn += ppn;
      b.ppnbm += ppnbm;
    }
    rows.push({
      direction: row.direction,
      typeLabel: row.direction === "OUT" ? "Keluaran" : "Masukan",
      number: row.number,
      date: dateIso(row.date),
      taxInvoiceNo: row.tax_invoice_no,
      partnerName: row.partner_name,
      partnerNpwp: row.partner_npwp,
      transactionCode: row.transaction_code,
      dpp: fmt(dpp),
      ppn: fmt(ppn),
      ppnbm: fmt(ppnbm),
      creditable: isCreditable,
      creditableStatus: isCreditable ? "DIKREDITKAN" : "TIDAK_DIKREDITKAN",
      description: row.description,
      coretaxStatus: row.coretax_status,
    });
  }

  return {
    filters: {
      type,
      month: month ?? null,
      from: from ?? null,
      to: to ?? null,
      creditable,
      branchId: branchId ?? null,
    },
    count: rows.length,
    summary: fmtBucket(total),
    byDirection: { output: fmtBucket(outBucket), input: fmtBucket(inBucket) },
    rows,
  };
}

export async function vatInvoiceListCsv(db: Queryable, companyId: string, opts: VatListOpts = {}) {
  const rep = await vatInvoiceList(db, companyId, opts);
  const t = rep.filters.type === "OUTPUT" ? "keluaran" : rep.filters.type === "INPUT" ? "masukan" : "semua";
  const period = rep.filters.month
    ? `-${rep.filters.month}`
    : rep.filters.from || rep.filters.to
      ? `-${rep.filters.from ?? "awal"}_${rep.filters.to ?? "akhir"}`
      : "";
  return {
    filename: `daftar-ppn-${t}${period}.csv`,
    header: [
      "Tipe", "Tanggal", "No Internal", "Nomor Faktur Pajak", "NPWP Lawan", "Nama Lawan",
      "Kode Transaksi", "DPP", "PPN", "PPNBM", "Dapat Dikreditkan", "Status Coretax", "Keterangan",
    ],
    rows: rep.rows.map((r) => [
      r.typeLabel, r.date, r.number, r.taxInvoiceNo, r.partnerNpwp, r.partnerName,
      r.transactionCode, r.dpp, r.ppn, r.ppnbm, r.creditable ? "Ya" : "Tidak",
      r.coretaxStatus, r.description,
    ]),
  };
}
