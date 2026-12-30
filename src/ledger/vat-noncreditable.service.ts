import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";

// F218: Laporan PPN Masukan yang tidak dapat dikreditkan pada faktur pembelian.
export interface NonCreditableVatOpts {
  from?: string;
  to?: string;
}

function checkDate(name: string, v: string | undefined): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new LedgerError(`${name} must be YYYY-MM-DD`, 400);
  return v;
}

function dateIso(v: string | Date): string {
  if (v instanceof Date) {
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${v.getFullYear()}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

export async function nonCreditableVatReport(db: Queryable, companyId: string, opts: NonCreditableVatOpts = {}) {
  const from = checkDate("from", opts.from);
  const to = checkDate("to", opts.to);
  if (from && to && from > to) throw new LedgerError("from must be <= to", 400);
  const where = ["company_id = $1", "status = 'POSTED'", "vat_creditable = false"];
  const params: unknown[] = [companyId];
  if (from) {
    params.push(from);
    where.push(`date >= $${params.length}::date`);
  }
  if (to) {
    params.push(to);
    where.push(`date <= $${params.length}::date`);
  }
  const r = await db.query<{
    number: string; date: string | Date; supplier_name: string; kind: string;
    total: string; tax_amount: string;
  }>(
    `SELECT number, date, supplier_name, kind, total, tax_amount
       FROM purchase_invoices
      WHERE ${where.join(" AND ")}
      ORDER BY date, number`,
    params,
  );
  let sumTotal = 0n;
  let sumTax = 0n;
  const rows = r.rows.map((x) => {
    const total = dec(x.total);
    const tax = dec(x.tax_amount);
    sumTotal += total;
    sumTax += tax;
    return {
      number: x.number,
      date: dateIso(x.date),
      supplierName: x.supplier_name,
      kind: x.kind,
      total: fmt(total),
      taxAmount: fmt(tax),
      grandTotal: fmt(total + tax),
    };
  });
  return {
    filters: { from: from ?? null, to: to ?? null },
    count: rows.length,
    summary: { count: rows.length, total: fmt(sumTotal), taxAmount: fmt(sumTax), grandTotal: fmt(sumTotal + sumTax) },
    rows,
  };
}

export async function nonCreditableVatCsv(db: Queryable, companyId: string, opts: NonCreditableVatOpts = {}) {
  const rep = await nonCreditableVatReport(db, companyId, opts);
  const period = rep.filters.from || rep.filters.to
    ? `-${rep.filters.from ?? "awal"}_${rep.filters.to ?? "akhir"}`
    : "";
  return {
    filename: `ppn-masukan-tidak-dikreditkan${period}.csv`,
    header: ["Nomor", "Tanggal", "Pemasok", "Jenis", "DPP/Nilai", "PPN Tidak Dikreditkan", "Total"],
    rows: [
      ...rep.rows.map((x) => [x.number, x.date, x.supplierName, x.kind, x.total, x.taxAmount, x.grandTotal]),
      ["TOTAL", "", "", "", rep.summary.total, rep.summary.taxAmount, rep.summary.grandTotal],
    ],
  };
}
