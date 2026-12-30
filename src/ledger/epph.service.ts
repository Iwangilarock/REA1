// F55: ekspor CSV ePPh 2326 (bukti potong PPh 23/26 yang dipotong) dan ePPh 1771 (Lampiran III kredit pajak PPh 23)
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_RE = /^\d{4}$/;

function digits(v: unknown): string {
  return String(v ?? "").replace(/\D/g, "");
}

function dateOn(v: unknown): string {
  if (v === null || v === undefined) return "";
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function ddmmyyyy(v: unknown): string {
  const s = String(v ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : "";
}

// angka bulat tanpa pemisah ribuan/desimal untuk berkas impor DJP
function rupiah(v: unknown): string {
  return fmt(dec(v as string)).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

async function companyName(db: Queryable, companyId: string): Promise<string> {
  const r = await db.query<{ name: string }>(`SELECT name FROM companies WHERE id = $1`, [companyId]);
  return r.rows[0]?.name ?? "";
}

// Kode Jenis Penghasilan Lampiran III SPT 1771 (Tahun Pajak 2022+):
// 19 Dividen, 20 Bunga, 21 Royalti, 22 Hadiah dan Penghargaan, 23 Bunga Simpanan Koperasi,
// 24 Imbalan/Jasa Lainnya, 25 Sewa dan Penghasilan Lain Sehubungan dengan Penggunaan Harta.
export function jenisPenghasilan1771(taxObject: string): string {
  const o = (taxObject || "").toLowerCase();
  if (o.includes("sewa")) return "25";
  if (o.includes("royalti")) return "21";
  if (o.includes("dividen")) return "19";
  if (o.includes("bunga")) return "20";
  if (o.includes("hadiah")) return "22";
  return "24";
}

export const EPPH2326_HEADER = [
  "No",
  "Jenis Pajak",
  "Masa Pajak",
  "Tahun Pajak",
  "Tgl Pemotongan (dd/MM/yyyy)",
  "Ber-NPWP ? (Y/N)",
  "NPWP (tanpa format/tanda baca)",
  "NIK (tanpa format/tanda baca)",
  "Nama WP Terpotong",
  "Kode Negara",
  "Tgl Lahir WP Terpotong (dd/MM/yyyy)",
  "No Paspor WP Terpotong",
  "No Kitas WP Terpotong",
  "Kode Objek Pajak",
  "Nama Objek Pajak",
  "Penanda tangan",
  "Penghasilan Bruto",
  "Tarif (%)",
  "PPh Dipotong",
  "Nomor Bukti Potong",
  "Jenis Dokumen",
  "Nomor Dokumen",
  "Tgl Dokumen (dd/MM/yyyy)",
];

export const EPPH1771_HEADER = [
  "Nama Pemotong/Pemungut",
  "NPWP",
  "Jenis PPh",
  "Jenis Penghasilan",
  "Objek Potput (Rupiah)",
  "PPh Potput",
  "No Bukti",
  "Tanggal Bukti",
  "Alamat Pemotong/Pemungut",
  "NTPN",
];

interface Epph2326Row {
  no: number;
  taxType: string;
  period: string;
  date: string;
  hasNpwp: boolean;
  npwp: string;
  nik: string;
  counterpartName: string;
  country: string;
  dob: string | null;
  passport: string;
  kitas: string;
  objectCode: string;
  objectName: string;
  signer: string;
  grossAmount: string;
  rate: string;
  amount: string;
  number: string;
  documentType: string;
  documentNumber: string;
  documentDate: string | null;
}

interface Pph23Row {
  number: string;
  date: string | Date;
  counterpart_name: string;
  npwp: string;
  tax_object: string;
  tax_object_code: string;
  base_amount: string;
  rate: string;
  amount: string;
}

interface Pph26Row {
  number: string;
  date: string | Date;
  counterpart_name: string;
  counterpart_tin: string;
  counterpart_country: string;
  counterpart_dob: string | Date | null;
  counterpart_passport: string;
  counterpart_kitas: string;
  tax_object_code: string;
  tax_object: string;
  gross_amount: string;
  rate: string;
  amount: string;
  document_type: string;
  document_number: string;
  document_date: string | Date | null;
}

export async function epph2326(db: Queryable, companyId: string, month: string) {
  if (!MONTH_RE.test(month || "")) throw new LedgerError("month must be YYYY-MM", 400);
  const signer = await companyName(db, companyId);
  const p23 = await db.query<Pph23Row>(
    `SELECT w.number, w.date, w.counterpart_name, COALESCE(c.npwp, '') AS npwp,
            w.tax_object, w.tax_object_code, w.base_amount, w.rate, w.amount
       FROM pph23_withholdings w
       LEFT JOIN contacts c ON c.id = w.contact_id
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND to_char(w.date, 'YYYY-MM') = $2
      ORDER BY w.date, w.number`,
    [companyId, month],
  );
  const p26 = await db.query<Pph26Row>(
    `SELECT w.number, w.date, w.counterpart_name, w.counterpart_tin, w.counterpart_country,
            w.counterpart_dob, w.counterpart_passport, w.counterpart_kitas, w.tax_object_code,
            w.tax_object, w.gross_amount, w.rate, w.amount,
            w.document_type, w.document_number, w.document_date
       FROM pph21_withholdings w
      WHERE w.company_id = $1 AND w.tax_kind = 'PPH_26' AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND to_char(w.date, 'YYYY-MM') = $2
      ORDER BY w.date, w.number`,
    [companyId, month],
  );

  const items: { sortKey: string; row: Omit<Epph2326Row, "no"> }[] = [];
  for (const r of p23.rows) {
    const date = dateOn(r.date);
    const npwp = digits(r.npwp);
    items.push({
      sortKey: `${date}|${r.number}|23`,
      row: {
        taxType: "23",
        period: month,
        date,
        hasNpwp: npwp.length > 0,
        npwp,
        nik: "",
        counterpartName: r.counterpart_name,
        country: "",
        dob: null,
        passport: "",
        kitas: "",
        objectCode: r.tax_object_code || "",
        objectName: r.tax_object,
        signer,
        grossAmount: fmt(dec(r.base_amount)),
        rate: fmt(dec(r.rate)),
        amount: fmt(dec(r.amount)),
        number: r.number,
        documentType: "",
        documentNumber: "",
        documentDate: null,
      },
    });
  }
  for (const r of p26.rows) {
    const date = dateOn(r.date);
    const npwp = digits(r.counterpart_tin);
    items.push({
      sortKey: `${date}|${r.number}|26`,
      row: {
        taxType: "26",
        period: month,
        date,
        hasNpwp: npwp.length >= 15,
        npwp: npwp.length >= 15 ? npwp : "",
        nik: "",
        counterpartName: r.counterpart_name,
        country: r.counterpart_country || "",
        dob: r.counterpart_dob ? dateOn(r.counterpart_dob) : null,
        passport: r.counterpart_passport || "",
        kitas: r.counterpart_kitas || "",
        objectCode: r.tax_object_code || "",
        objectName: r.tax_object,
        signer,
        grossAmount: fmt(dec(r.gross_amount)),
        rate: fmt(dec(r.rate)),
        amount: fmt(dec(r.amount)),
        number: r.number,
        documentType: r.document_type || "",
        documentNumber: r.document_number || "",
        documentDate: r.document_date ? dateOn(r.document_date) : null,
      },
    });
  }
  items.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
  const rows: Epph2326Row[] = items.map((it, i) => ({ no: i + 1, ...it.row }));

  const sum = (list: Epph2326Row[], f: (r: Epph2326Row) => string) =>
    fmt(list.reduce((acc, r) => acc + dec(f(r)), 0n));
  const pph26 = rows.filter((r) => r.taxType === "26");
  const pph23 = rows.filter((r) => r.taxType === "23");
  return {
    month,
    rows,
    totals: {
      count: rows.length,
      grossAmount: sum(rows, (r) => r.grossAmount),
      amount: sum(rows, (r) => r.amount),
      pph23Amount: sum(pph23, (r) => r.amount),
      pph26Amount: sum(pph26, (r) => r.amount),
    },
  };
}

export async function epph2326Csv(db: Queryable, companyId: string, month: string) {
  const rep = await epph2326(db, companyId, month);
  const [, mm] = rep.month.split("-");
  const yyyy = rep.month.slice(0, 4);
  return {
    filename: `epph-2326-${rep.month}.csv`,
    header: EPPH2326_HEADER,
    rows: rep.rows.map((r) => [
      String(r.no),
      r.taxType,
      mm,
      yyyy,
      ddmmyyyy(r.date),
      r.hasNpwp ? "Y" : "N",
      r.npwp,
      r.nik,
      r.counterpartName,
      r.country,
      r.dob ? ddmmyyyy(r.dob) : "",
      r.passport,
      r.kitas,
      r.objectCode,
      r.objectName,
      r.signer,
      rupiah(r.grossAmount),
      rupiah(r.rate),
      rupiah(r.amount),
      r.number,
      r.documentType,
      r.documentNumber,
      r.documentDate ? ddmmyyyy(r.documentDate) : "",
    ]),
  };
}

interface Pph23ReceivedRow {
  number: string;
  date: string | Date;
  counterpart_name: string;
  npwp: string;
  address: string;
  tax_object: string;
  base_amount: string;
  amount: string;
}

export async function epph1771(db: Queryable, companyId: string, year: string) {
  if (!YEAR_RE.test(year || "")) throw new LedgerError("year must be YYYY", 400);
  const r = await db.query<Pph23ReceivedRow>(
    `SELECT w.number, w.date, w.counterpart_name,
            COALESCE(c.npwp, '') AS npwp, COALESCE(c.address, '') AS address,
            w.tax_object, w.base_amount, w.amount
       FROM pph23_withholdings w
       LEFT JOIN contacts c ON c.id = w.contact_id
      WHERE w.company_id = $1 AND w.type = 'RECEIVED' AND w.status = 'POSTED'
        AND to_char(w.date, 'YYYY') = $2
      ORDER BY w.date, w.number`,
    [companyId, year],
  );
  const rows = r.rows.map((w, i) => ({
    no: i + 1,
    name: w.counterpart_name,
    npwp: digits(w.npwp),
    taxType: "23",
    incomeType: jenisPenghasilan1771(w.tax_object),
    objectAmount: fmt(dec(w.base_amount)),
    amount: fmt(dec(w.amount)),
    receiptNumber: w.number,
    receiptDate: dateOn(w.date),
    address: w.address || "",
    ntpn: "",
  }));
  const totalAmount = fmt(rows.reduce((acc, w) => acc + dec(w.amount), 0n));
  const totalObject = fmt(rows.reduce((acc, w) => acc + dec(w.objectAmount), 0n));
  return {
    year,
    rows,
    totals: { count: rows.length, objectAmount: totalObject, amount: totalAmount },
  };
}

export async function epph1771Csv(db: Queryable, companyId: string, year: string) {
  const rep = await epph1771(db, companyId, year);
  return {
    filename: `epph-1771-${rep.year}.csv`,
    header: EPPH1771_HEADER,
    rows: rep.rows.map((r) => [
      r.name,
      r.npwp,
      r.taxType,
      r.incomeType,
      rupiah(r.objectAmount),
      rupiah(r.amount),
      r.receiptNumber,
      ddmmyyyy(r.receiptDate),
      r.address,
      r.ntpn,
    ]),
  };
}
