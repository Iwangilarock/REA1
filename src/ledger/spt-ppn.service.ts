// F66: SPT Masa PPN Formulir 1111 (Induk + Lampiran A1/A2/B1/B2 + CSV Coretax).
// Sumber data: tax_invoices status POSTED pada masa pajak (YYYY-MM). Klasifikasi baris mengikuti
// kode transaksi e-Faktur: 06 = ekspor, 03 = dipungut pemungut PPN, 07/08 = dibebaskan;
// faktur masukan dengan creditable = false masuk Lampiran B2 (tidak dapat dikreditkan).
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import { parseBranchFilter } from "./tax-branch.js";

export const PPN_1111_SECTIONS = ["A1", "A2", "B1", "B2"] as const;
export type Ppn1111Section = (typeof PPN_1111_SECTIONS)[number];

export const EXPORT_CODE = "06";
export const WITHHOLDER_CODE = "03";
export const EXEMPT_CODES = ["07", "08"] as const;

interface TaxInvoiceRow {
  number: string;
  date: string | Date;
  tax_invoice_no: string;
  direction: string;
  partner_name: string;
  partner_npwp: string;
  transaction_code: string;
  dpp: string;
  ppn: string;
  ppnbm: string;
  description: string;
  creditable: boolean;
}

interface Bucket {
  dpp: bigint;
  ppn: bigint;
  ppnbm: bigint;
}

function emptyBucket(): Bucket {
  return { dpp: 0n, ppn: 0n, ppnbm: 0n };
}

function addTo(bucket: Bucket, row: TaxInvoiceRow): void {
  bucket.dpp += dec(row.dpp);
  bucket.ppn += dec(row.ppn);
  bucket.ppnbm += dec(row.ppnbm);
}

function fmtBucket(b: Bucket): { dpp: string; ppn: string; ppnbm: string } {
  return { dpp: fmt(b.dpp), ppn: fmt(b.ppn), ppnbm: fmt(b.ppnbm) };
}

function dateIso(v: string | Date): string {
  if (v instanceof Date) {
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${v.getFullYear()}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

function validMonth(month: string | undefined): string {
  if (!month || !/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month required (YYYY-MM)", 400);
  return month;
}

function nonNegative(value: string | number | undefined, name: string): bigint {
  if (value === undefined || value === null || value === "") return 0n;
  const v = dec(value);
  if (v < 0n) throw new LedgerError(`${name} must be non-negative`, 400);
  return v;
}

export interface Ppn1111LampiranRow {
  number: string;
  date: string;
  tax_invoice_no: string;
  partner_name: string;
  partner_npwp: string;
  transaction_code: string;
  dpp: string;
  ppn: string;
  ppnbm: string;
  description: string;
}

export interface Ppn1111Report {
  month: string;
  form: "1111";
  branchId: string | null;
  induk: {
    ekspor: { dpp: string; ppn: string; ppnbm: string };
    dnDipungutSendiri: { dpp: string; ppn: string; ppnbm: string };
    dipungutPemungut: { dpp: string; ppn: string; ppnbm: string };
    dibebaskan: { dpp: string; ppn: string; ppnbm: string };
    totalDppKeluaran: string;
    totalPpnKeluaran: string;
    totalPpnbmKeluaran: string;
    pmDikreditkan: { dpp: string; ppn: string; ppnbm: string };
    pmTidakDikreditkan: { dpp: string; ppn: string; ppnbm: string };
    totalDppMasukan: string;
    totalPpnMasukan: string;
    totalPpnbmMasukan: string;
    kurangLebihBayar: string;
    ppnDisetorDimuka: string;
    kreditMasaSebelumnya: string;
    payable: string;
    overpayment: string;
    status: string;
  };
  lampiran: Record<"a1" | "a2" | "b1" | "b2", Ppn1111LampiranRow[]>;
  summary: { a1: number; a2: number; b1: number; b2: number };
}

export async function getSptPpn1111(
  db: Queryable,
  companyId: string,
  month?: string,
  priorCredit?: string | number,
  advancePaid?: string | number,
  branchId?: string,
): Promise<Ppn1111Report> {
  const m = validMonth(month);
  const prior = nonNegative(priorCredit, "priorCredit");
  const advance = nonNegative(advancePaid, "advancePaid");
  const branch = parseBranchFilter(branchId) ?? null;
  const params: unknown[] = [companyId, m];
  let branchSql = "";
  if (branch) {
    params.push(branch);
    branchSql = ` AND branch_id = $${params.length}`;
  }
  const r = await db.query<TaxInvoiceRow>(
    `SELECT number, date, tax_invoice_no, direction, partner_name, partner_npwp,
            transaction_code, dpp, ppn, ppnbm, description, creditable
       FROM tax_invoices
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2${branchSql}
      ORDER BY date, number`,
    params,
  );

  const ekspor = emptyBucket();
  const dnDipungutSendiri = emptyBucket();
  const dipungutPemungut = emptyBucket();
  const dibebaskan = emptyBucket();
  const pmDikreditkan = emptyBucket();
  const pmTidakDikreditkan = emptyBucket();
  const lampiran: Record<"a1" | "a2" | "b1" | "b2", Ppn1111LampiranRow[]> = { a1: [], a2: [], b1: [], b2: [] };

  for (const row of r.rows) {
    const item: Ppn1111LampiranRow = {
      number: row.number,
      date: dateIso(row.date),
      tax_invoice_no: row.tax_invoice_no,
      partner_name: row.partner_name,
      partner_npwp: row.partner_npwp ?? "",
      transaction_code: row.transaction_code ?? "",
      dpp: fmt(dec(row.dpp)),
      ppn: fmt(dec(row.ppn)),
      ppnbm: fmt(dec(row.ppnbm)),
      description: row.description ?? "",
    };
    if (row.direction === "OUT") {
      if (row.transaction_code === WITHHOLDER_CODE) {
        addTo(dipungutPemungut, row);
        lampiran.a2.push(item);
      } else {
        lampiran.a1.push(item);
        if (row.transaction_code === EXPORT_CODE) addTo(ekspor, row);
        else if ((EXEMPT_CODES as readonly string[]).includes(row.transaction_code)) addTo(dibebaskan, row);
        else addTo(dnDipungutSendiri, row);
      }
    } else {
      if (row.creditable === false) {
        addTo(pmTidakDikreditkan, row);
        lampiran.b2.push(item);
      } else {
        addTo(pmDikreditkan, row);
        lampiran.b1.push(item);
      }
    }
  }

  const totalKeluar: Bucket = {
    dpp: ekspor.dpp + dnDipungutSendiri.dpp + dipungutPemungut.dpp + dibebaskan.dpp,
    ppn: ekspor.ppn + dnDipungutSendiri.ppn + dipungutPemungut.ppn + dibebaskan.ppn,
    ppnbm: ekspor.ppnbm + dnDipungutSendiri.ppnbm + dipungutPemungut.ppnbm + dibebaskan.ppnbm,
  };
  const totalMasuk: Bucket = {
    dpp: pmDikreditkan.dpp + pmTidakDikreditkan.dpp,
    ppn: pmDikreditkan.ppn + pmTidakDikreditkan.ppn,
    ppnbm: pmDikreditkan.ppnbm + pmTidakDikreditkan.ppnbm,
  };
  const kurangLebihBayar = totalKeluar.ppn - pmDikreditkan.ppn;
  const payable = kurangLebihBayar - advance - prior;
  const status = payable > 0n ? "KURANG_BAYAR" : payable < 0n ? "LEBIH_BAYAR" : "NOL";

  return {
    month: m,
    form: "1111",
    branchId: branch,
    induk: {
      ekspor: fmtBucket(ekspor),
      dnDipungutSendiri: fmtBucket(dnDipungutSendiri),
      dipungutPemungut: fmtBucket(dipungutPemungut),
      dibebaskan: fmtBucket(dibebaskan),
      totalDppKeluaran: fmt(totalKeluar.dpp),
      totalPpnKeluaran: fmt(totalKeluar.ppn),
      totalPpnbmKeluaran: fmt(totalKeluar.ppnbm),
      pmDikreditkan: fmtBucket(pmDikreditkan),
      pmTidakDikreditkan: fmtBucket(pmTidakDikreditkan),
      totalDppMasukan: fmt(totalMasuk.dpp),
      totalPpnMasukan: fmt(totalMasuk.ppn),
      totalPpnbmMasukan: fmt(totalMasuk.ppnbm),
      kurangLebihBayar: fmt(kurangLebihBayar),
      ppnDisetorDimuka: fmt(advance),
      kreditMasaSebelumnya: fmt(prior),
      payable: fmt(payable),
      overpayment: fmt(payable < 0n ? -payable : 0n),
      status,
    },
    lampiran,
    summary: {
      a1: lampiran.a1.length,
      a2: lampiran.a2.length,
      b1: lampiran.b1.length,
      b2: lampiran.b2.length,
    },
  };
}

export async function sptPpn1111IndukCsv(
  db: Queryable,
  companyId: string,
  month?: string,
  priorCredit?: string | number,
  advancePaid?: string | number,
  branchId?: string,
) {
  const rep = await getSptPpn1111(db, companyId, month, priorCredit, advancePaid, branchId);
  const i = rep.induk;
  return {
    filename: `spt-ppn-1111-induk-${rep.month}.csv`,
    header: ["Kode", "Uraian", "DPP", "PPN", "PPNBM"],
    rows: [
      ["I.A", "Ekspor", i.ekspor.dpp, i.ekspor.ppn, i.ekspor.ppnbm],
      ["I.B", "Penyerahan DN yang PPN-nya dipungut sendiri", i.dnDipungutSendiri.dpp, i.dnDipungutSendiri.ppn, i.dnDipungutSendiri.ppnbm],
      ["I.C", "Penyerahan DN yang PPN-nya dipungut oleh pemungut PPN", i.dipungutPemungut.dpp, i.dipungutPemungut.ppn, i.dipungutPemungut.ppnbm],
      ["I.D", "Penyerahan yang dibebaskan PPN", i.dibebaskan.dpp, i.dibebaskan.ppn, i.dibebaskan.ppnbm],
      ["I.E", "Total PPN Keluaran", i.totalDppKeluaran, i.totalPpnKeluaran, i.totalPpnbmKeluaran],
      ["II.A", "Pajak Masukan yang dapat dikreditkan", i.pmDikreditkan.dpp, i.pmDikreditkan.ppn, i.pmDikreditkan.ppnbm],
      ["II.B", "Pajak Masukan yang tidak dapat dikreditkan", i.pmTidakDikreditkan.dpp, i.pmTidakDikreditkan.ppn, i.pmTidakDikreditkan.ppnbm],
      ["II.C", "Total Pajak Masukan", i.totalDppMasukan, i.totalPpnMasukan, i.totalPpnbmMasukan],
      ["III.1", "PPN Kurang/(Lebih) Bayar (I.E - II.A)", "", i.kurangLebihBayar, ""],
      ["III.2", "PPN Disetor Dimuka", "", i.ppnDisetorDimuka, ""],
      ["III.3", "PPN dapat diperhitungkan dari masa sebelumnya", "", i.kreditMasaSebelumnya, ""],
      ["III.4", "PPN Kurang Bayar yang harus dilunasi", "", i.payable, ""],
    ],
  };
}

const LAMPIRAN_HEADER: Record<Ppn1111Section, string[]> = {
  A1: ["No", "Nomor Faktur", "Tanggal", "NPWP Pembeli", "Nama Pembeli", "Kode Transaksi", "DPP", "PPN", "PPNBM", "Keterangan"],
  A2: ["No", "Nomor Faktur", "Tanggal", "NPWP Pemungut", "Nama Pemungut", "Kode Transaksi", "DPP", "PPN", "PPNBM", "Keterangan"],
  B1: ["No", "Nomor Faktur", "Tanggal", "NPWP Penjual", "Nama Penjual", "Kode Transaksi", "DPP", "PPN", "PPNBM", "Keterangan"],
  B2: ["No", "Nomor Faktur", "Tanggal", "NPWP Penjual", "Nama Penjual", "Kode Transaksi", "DPP", "PPN", "PPNBM", "Keterangan"],
};

function parseSection(section: string | undefined): Ppn1111Section {
  const sec = String(section ?? "").toUpperCase();
  if (!(PPN_1111_SECTIONS as readonly string[]).includes(sec)) {
    throw new LedgerError("section must be A1, A2, B1 or B2", 400);
  }
  return sec as Ppn1111Section;
}

export async function sptPpn1111LampiranCsv(
  db: Queryable,
  companyId: string,
  month: string | undefined,
  section: string | undefined,
  priorCredit?: string | number,
  advancePaid?: string | number,
  branchId?: string,
) {
  const sec = parseSection(section);
  const rep = await getSptPpn1111(db, companyId, month, priorCredit, advancePaid, branchId);
  const list = rep.lampiran[sec.toLowerCase() as "a1" | "a2" | "b1" | "b2"];
  return {
    filename: `spt-ppn-1111-${sec.toLowerCase()}-${rep.month}.csv`,
    header: LAMPIRAN_HEADER[sec],
    rows: list.map((x, idx) => [
      String(idx + 1),
      x.tax_invoice_no,
      x.date,
      x.partner_npwp,
      x.partner_name,
      x.transaction_code,
      x.dpp,
      x.ppn,
      x.ppnbm,
      x.description,
    ]),
  };
}

// CSV lampiran dengan kolom mengikuti contoh skema impor PPN Coretax
// ("Kode Dokumen", "Kode Transaksi", "No. Dokumen", "Tanggal", "NPWP Lawan", "Nama Lawan", "DPP", "PPN", "Keterangan").
export async function sptPpn1111CoretaxCsv(
  db: Queryable,
  companyId: string,
  month: string | undefined,
  section: string | undefined,
  priorCredit?: string | number,
  advancePaid?: string | number,
  branchId?: string,
) {
  const sec = parseSection(section);
  const rep = await getSptPpn1111(db, companyId, month, priorCredit, advancePaid, branchId);
  const list = rep.lampiran[sec.toLowerCase() as "a1" | "a2" | "b1" | "b2"];
  const docKind = sec === "A1" || sec === "A2" ? "Faktur Pajak" : "Faktur Pajak Masukan";
  return {
    filename: `spt-ppn-1111-${sec.toLowerCase()}-coretax-${rep.month}.csv`,
    header: ["Kode Dokumen", "Kode Transaksi", "No. Dokumen", "Tanggal", "NPWP Lawan", "Nama Lawan", "DPP", "PPN", "Keterangan"],
    rows: list.map((x) => [
      docKind,
      x.transaction_code,
      x.tax_invoice_no,
      x.date,
      x.partner_npwp,
      x.partner_name,
      x.dpp,
      x.ppn,
      x.description,
    ]),
  };
}
