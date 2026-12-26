// F56: e-PPh 2126 (berkas impor e-Bupot 21/26: sheet 21 & sheet 26) dan daftar Formulir 1721-VI
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function digits(v: unknown): string {
  return String(v ?? "").replace(/\D/g, "");
}

export function dateOn(v: unknown): string {
  if (v === null || v === undefined) return "";
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

export function ddmmyyyy(v: unknown): string {
  const s = String(v ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : "";
}

// angka tanpa pemisah ribuan/desimal untuk berkas impor DJP
export function rupiah(v: unknown): string {
  return fmt(dec(v as string)).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

// Klasifikasi identitas penerima sesuai template impor e-Bupot 21/26:
// NPWP = tepat 15 digit; NIK = tepat 16 digit (wajib nama + alamat sesuai KTP).
export function classifyTin(v: unknown): { type: "" | "NPWP" | "NIK"; npwp: string; nik: string } {
  const d = digits(v);
  if (d.length === 15) return { type: "NPWP", npwp: d, nik: "" };
  if (d.length === 16) return { type: "NIK", npwp: "", nik: d };
  return { type: "", npwp: "", nik: "" };
}

function certificateNo(v: unknown): string {
  const s = String(v ?? "").trim();
  return s && s.toUpperCase() !== "N/A" ? s : "";
}

// Nama objek pajak resmi (sheet "Ref Daftar Objek Pajak" template e-Bupot 21/26)
export const KOP_NAMES: Record<string, string> = {
  "21-100-01": "Pegawai Tetap",
  "21-100-02": "Penerima Pensiun Berkala",
  "21-100-03": "Pegawai Tidak Tetap",
  "21-100-04": "Distributor Pemasaran Berjenjang",
  "21-100-05": "Agen Asuransi",
  "21-100-06": "Penjaja Barang Dagangan",
  "21-100-07": "Tenaga Ahli",
  "21-100-09": "Bukan Pegawai Lainnya",
  "21-100-10": "Anggota Dewan Komisaris atau Dewan Pengawas yang Menerima Imbalan Secara Tidak Teratur",
  "21-100-11": "Mantan Pegawai yang Menerima Jasa Produksi, Tantiem, Bonus atau Imbalan Kepada Mantan Pegawai",
  "21-100-12": "Pegawai yang Melakukan Penarikan Uang Pensiun",
  "21-100-13": "Peserta Kegiatan",
  "21-401-01": "Uang Pesangon yang Dibayarkan Sekaligus",
  "21-401-02": "Penerima Uang Manfaat Pensiun, Tunjangan Hari Tua, atau Jaminan Hari Tua yang Dibayarkan Sekaligus",
};

// Kop yang bukti potongnya bukan Formulir 1721-VI: pegawai tetap/pensiun berkala (1721-A1/A2) dan final (21-401-*)
export const PERMANENT_KOP = new Set(["21-100-01", "21-100-02"]);

export const EPPH2126_SHEET21_HEADER = [
  "No",
  "Tanggal Pemotongan (dd/mm/yyyy)",
  "Penerima Penghasilan? (NPWP/NIK)",
  "NPWP (Tanpa format/Tanda Baca)",
  "NIK (Tanpa format/Tanda Baca)",
  "Nama Penerima Penghasilan Sesuai NIK",
  "Alamat Penerima Penghasilan Sesuai NIK",
  "Kode Objek Pajak",
  "Penandatangan Menggunakan? (NIK/NPWP)",
  "NPWP Penandatangan (Tanpa format/Tanda Baca)",
  "NIK Penandatangan (Tanpa format/Tanda Baca)",
  "Kode PTKP",
  "Pegawai Harian? (Ya/Tidak)",
  "Menggunakan Gross Up? (Ya/Tidak)",
  "Penghasilan Bruto",
  "Terdapat Akumulasi Penghasilan Bruto Sebelumnya? (Ya/Tidak)",
  "Akumulasi Penghasilan Bruto Sebelumnya",
  "Mendapatkan Fasilitas? (N/SKB/DTP)",
  "Nomor SKB/DTP",
];

export const EPPH2126_SHEET26_HEADER = [
  "No",
  "Tanggal Pemotongan (dd/mm/yyyy)",
  "TIN (dengan format/tanda baca)",
  "Nama Penerima Penghasilan",
  "Alamat Penerima Penghasilan",
  "Nomor Passpor Penerima Penghasilan",
  "Kode Negara",
  "Penandatangan Menggunakan? (NIK/NPWP)",
  "NPWP Penandatangan (Tanpa format/Tanda Baca)",
  "NIK Penandatangan (Tanpa format/Tanda Baca)",
  "Penghasilan Bruto",
  "Mendapatkan Fasilitas? (N/SKD)",
  "Nomor Tanda Terima SKD",
  "Tarif SKD",
];

export const FORM1721VI_HEADER = [
  "No",
  "Nomor Bukti Potong",
  "Tanggal Bukti Potong",
  "Masa Pajak",
  "Jenis PPh",
  "Kode Objek Pajak",
  "Jenis Penghasilan",
  "Jenis Identitas",
  "NPWP/NIK",
  "Nama Penerima",
  "Alamat Penerima",
  "Penghasilan Bruto",
  "Dasar Pemotongan (%)",
  "Dasar Pengenaan",
  "Tarif (%)",
  "PPh Dipotong",
  "Fasilitas",
  "Nomor SKB/SKD",
  "Keterangan",
];

export interface CompanySigner {
  name: string;
  address: string;
  signerType: "" | "NPWP" | "NIK";
  signerNpwp: string;
  signerNik: string;
}

export async function companySigner(db: Queryable, companyId: string): Promise<CompanySigner> {
  const r = await db.query<{ name: string; npwp: string; address: string }>(
    `SELECT c.name, COALESCE(s.npwp, '') AS npwp, COALESCE(s.address, '') AS address
       FROM companies c
       LEFT JOIN company_settings s ON s.company_id = c.id
      WHERE c.id = $1`,
    [companyId],
  );
  const t = classifyTin(r.rows[0]?.npwp);
  return {
    name: r.rows[0]?.name ?? "",
    address: r.rows[0]?.address ?? "",
    signerType: t.type,
    signerNpwp: t.npwp,
    signerNik: t.nik,
  };
}

export interface Epph2126Row {
  no: number;
  source: "PAYROLL" | "PPH21_WITHHOLDING" | "PPH26_WITHHOLDING";
  number: string;
  date: string;
  name: string;
  objectCode: string;
  objectName: string;
  recipientType: "" | "NPWP" | "NIK";
  npwp: string;
  nik: string;
  address: string;
  ptkp: string;
  facility: string;
  facilityNumber: string;
  grossAmount: string;
  pphAmount: string;
  // khusus sheet 26
  tin: string;
  passport: string;
  country: string;
}

export interface Epph2126Report {
  month: string;
  sheet: "21" | "26";
  company: CompanySigner;
  rows: Epph2126Row[];
  totals: {
    count: number;
    grossAmount: string;
    pphAmount: string;
    payrollCount: number;
    withholdingCount: number;
    skippedZeroTax: number;
  };
  warnings: string[];
}

interface PayrollRow {
  name: string;
  npwp: string;
  ptkp_status: string;
  last_date: string | Date;
  gross: string;
  pph21: string;
}

interface WithholdingRow {
  number: string;
  date: string | Date;
  tax_kind: "PPH_21" | "PPH_26";
  counterpart_name: string;
  counterpart_tin: string;
  counterpart_country: string;
  counterpart_address: string;
  counterpart_passport: string;
  status_tax_exemption: string;
  tax_certificate: string;
  tax_object_code: string;
  tax_object: string;
  gross_amount: string;
  deemed: string;
  rate: string;
  amount: string;
}

// Fasilitas sheet 21: N / SKB / DTP
function fasilitas21(v: unknown): "N" | "SKB" | "DTP" {
  const s = String(v ?? "").trim().toUpperCase();
  return s === "SKB" || s === "DTP" ? s : "N";
}

export async function epph2126(db: Queryable, companyId: string, month: string, sheet?: string): Promise<Epph2126Report> {
  if (!MONTH_RE.test(month || "")) throw new LedgerError("month must be YYYY-MM", 400);
  const sh = sheet === undefined || sheet === "" ? "21" : String(sheet);
  if (sh !== "21" && sh !== "26") throw new LedgerError("sheet must be 21 or 26", 400);

  const company = await companySigner(db, companyId);
  const rows: Epph2126Row[] = [];
  const warnings: string[] = [];
  let skippedZeroTax = 0;
  let payrollCount = 0;
  let withholdingCount = 0;

  if (company.signerType === "") {
    warnings.push("NPWP penandatangan belum diisi di Pengaturan (15 digit NPWP atau 16 digit NIK)");
  }

  const wh = await db.query<WithholdingRow>(
    `SELECT w.number, w.date, w.tax_kind, w.counterpart_name, w.counterpart_tin, w.counterpart_country,
            w.counterpart_address, w.counterpart_passport, w.status_tax_exemption, w.tax_certificate,
            w.tax_object_code, w.tax_object, w.gross_amount, w.deemed, w.rate, w.amount
       FROM pph21_withholdings w
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND w.tax_kind = $2 AND to_char(w.date, 'YYYY-MM') = $3
      ORDER BY w.date, w.number`,
    [companyId, sh === "21" ? "PPH_21" : "PPH_26", month],
  );

  if (sh === "21") {
    // Pegawai tetap dari payroll: dikelompokkan satu baris per pegawai per masa
    const pr = await db.query<PayrollRow>(
      `SELECT e.name, e.npwp, e.ptkp_status, MAX(p.date) AS last_date,
              COALESCE(SUM(p.gross), 0) AS gross, COALESCE(SUM(p.pph21), 0) AS pph21
         FROM payrolls p
         JOIN employees e ON e.id = p.employee_id
        WHERE p.company_id = $1 AND p.period = $2 AND COALESCE(p.status, 'POSTED') <> 'VOID'
        GROUP BY e.id, e.name, e.npwp, e.ptkp_status
        ORDER BY e.name`,
      [companyId, month],
    );
    for (const p of pr.rows) {
      if (dec(p.pph21) === 0n) {
        skippedZeroTax++;
        continue;
      }
      payrollCount++;
      const t = classifyTin(p.npwp);
      rows.push({
        no: 0,
        source: "PAYROLL",
        number: "",
        date: dateOn(p.last_date),
        name: p.name,
        objectCode: "21-100-01",
        objectName: KOP_NAMES["21-100-01"],
        recipientType: t.type,
        npwp: t.npwp,
        nik: t.nik,
        address: "",
        ptkp: p.ptkp_status || "",
        facility: "N",
        facilityNumber: "",
        grossAmount: fmt(dec(p.gross)),
        pphAmount: fmt(dec(p.pph21)),
        tin: "",
        passport: "",
        country: "IDN",
      });
    }
    for (const w of wh.rows) {
      withholdingCount++;
      const t = classifyTin(w.counterpart_tin);
      rows.push({
        no: 0,
        source: "PPH21_WITHHOLDING",
        number: w.number,
        date: dateOn(w.date),
        name: w.counterpart_name,
        objectCode: w.tax_object_code,
        objectName: KOP_NAMES[w.tax_object_code] || w.tax_object || "",
        recipientType: t.type,
        npwp: t.npwp,
        nik: t.nik,
        address: w.counterpart_address || "",
        ptkp: "",
        facility: fasilitas21(w.status_tax_exemption),
        facilityNumber: certificateNo(w.tax_certificate),
        grossAmount: fmt(dec(w.gross_amount)),
        pphAmount: fmt(dec(w.amount)),
        tin: "",
        passport: "",
        country: w.counterpart_country || "",
      });
    }
    rows.sort((a, b) => (a.date + a.name).localeCompare(b.date + b.name));
  } else {
    for (const w of wh.rows) {
      withholdingCount++;
      rows.push({
        no: 0,
        source: "PPH26_WITHHOLDING",
        number: w.number,
        date: dateOn(w.date),
        name: w.counterpart_name,
        objectCode: w.tax_object_code,
        objectName: KOP_NAMES[w.tax_object_code] || w.tax_object || "",
        recipientType: "",
        npwp: "",
        nik: "",
        address: w.counterpart_address || "",
        ptkp: "",
        facility: String(w.status_tax_exemption || "").trim().toUpperCase() === "SKD" ? "SKD" : "N",
        facilityNumber: certificateNo(w.tax_certificate),
        grossAmount: fmt(dec(w.gross_amount)),
        pphAmount: fmt(dec(w.amount)),
        tin: w.counterpart_tin || "",
        passport: w.counterpart_passport || "",
        country: w.counterpart_country || "",
      });
    }
    rows.sort((a, b) => (a.date + a.name).localeCompare(b.date + b.name));
  }

  rows.forEach((r, i) => {
    r.no = i + 1;
  });

  const noTin = rows.filter((r) => sh === "21" && r.recipientType === "").length;
  const noAddress = rows.filter((r) => sh === "21" && r.recipientType === "NIK" && !r.address).length;
  if (noTin > 0) warnings.push(`${noTin} baris penerima tanpa NPWP (15 digit) atau NIK (16 digit)`);
  if (noAddress > 0) warnings.push(`${noAddress} baris penerima memakai NIK tanpa alamat lengkap`);
  if (skippedZeroTax > 0) warnings.push(`${skippedZeroTax} baris payroll PPh 21 = 0 dilewati`);
  if (sh === "26") {
    const noTin26 = rows.filter((r) => !r.tin).length;
    if (noTin26 > 0) warnings.push(`${noTin26} baris penerima PPh 26 tanpa TIN`);
  }

  const grossTotal = rows.reduce((acc, r) => acc + dec(r.grossAmount), 0n);
  const pphTotal = rows.reduce((acc, r) => acc + dec(r.pphAmount), 0n);

  return {
    month,
    sheet: sh,
    company,
    rows,
    totals: {
      count: rows.length,
      grossAmount: fmt(grossTotal),
      pphAmount: fmt(pphTotal),
      payrollCount,
      withholdingCount,
      skippedZeroTax,
    },
    warnings,
  };
}

export async function epph2126Csv(db: Queryable, companyId: string, month: string, sheet?: string) {
  const rep = await epph2126(db, companyId, month, sheet);
  const c = rep.company;
  if (rep.sheet === "21") {
    return {
      filename: `epph-2126-21-${rep.month}.csv`,
      header: EPPH2126_SHEET21_HEADER,
      rows: rep.rows.map((r) => [
        String(r.no),
        ddmmyyyy(r.date),
        r.recipientType,
        r.npwp,
        r.nik,
        r.recipientType === "NIK" ? r.name : "",
        r.recipientType === "NIK" ? r.address : "",
        r.objectCode,
        c.signerType,
        c.signerNpwp,
        c.signerNik,
        r.ptkp,
        r.source === "PAYROLL" ? "Tidak" : "",
        "Tidak",
        rupiah(r.grossAmount),
        "",
        "",
        r.facility,
        r.facilityNumber,
      ]),
    };
  }
  return {
    filename: `epph-2126-26-${rep.month}.csv`,
    header: EPPH2126_SHEET26_HEADER,
    rows: rep.rows.map((r) => [
      String(r.no),
      ddmmyyyy(r.date),
      r.tin,
      r.name,
      r.address,
      r.passport,
      r.country,
      c.signerType,
      c.signerNpwp,
      c.signerNik,
      rupiah(r.grossAmount),
      r.facility,
      r.facilityNumber,
      "",
    ]),
  };
}

export interface Form1721ViRow extends Epph2126Row {
  taxKind: "PPh 21" | "PPh 26";
  deemed: string;
  baseAmount: string;
  rate: string;
  fasilitas: string;
  certificate: string;
  note: string;
}

export interface Form1721ViReport {
  month: string;
  company: CompanySigner;
  rows: Form1721ViRow[];
  totals: {
    count: number;
    grossAmount: string;
    baseAmount: string;
    pphAmount: string;
  };
  excluded: { permanent: number; final: number };
  warnings: string[];
}

export async function form1721vi(db: Queryable, companyId: string, month: string): Promise<Form1721ViReport> {
  if (!MONTH_RE.test(month || "")) throw new LedgerError("month must be YYYY-MM", 400);
  const company = await companySigner(db, companyId);
  const warnings: string[] = [];
  if (company.signerType === "") {
    warnings.push("NPWP penandatangan belum diisi di Pengaturan (15 digit NPWP atau 16 digit NIK)");
  }

  const wh = await db.query<WithholdingRow>(
    `SELECT w.number, w.date, w.tax_kind, w.counterpart_name, w.counterpart_tin, w.counterpart_country,
            w.counterpart_address, w.counterpart_passport, w.status_tax_exemption, w.tax_certificate,
            w.tax_object_code, w.tax_object, w.gross_amount, w.deemed, w.rate, w.amount
       FROM pph21_withholdings w
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND to_char(w.date, 'YYYY-MM') = $2
      ORDER BY w.date, w.number`,
    [companyId, month],
  );

  const rows: Form1721ViRow[] = [];
  let permanent = 0;
  let final = 0;
  for (const w of wh.rows) {
    if (PERMANENT_KOP.has(w.tax_object_code)) {
      permanent++;
      continue;
    }
    if (w.tax_object_code.startsWith("21-4")) {
      final++;
      continue;
    }
    const t = classifyTin(w.counterpart_tin);
    const fas = w.tax_kind === "PPH_21" ? fasilitas21(w.status_tax_exemption) : String(w.status_tax_exemption || "").toUpperCase() === "SKD" ? "SKD" : "N";
    rows.push({
      no: 0,
      source: w.tax_kind === "PPH_21" ? "PPH21_WITHHOLDING" : "PPH26_WITHHOLDING",
      number: w.number,
      date: dateOn(w.date),
      name: w.counterpart_name,
      objectCode: w.tax_object_code,
      objectName: KOP_NAMES[w.tax_object_code] || w.tax_object || "",
      recipientType: t.type,
      npwp: t.npwp,
      nik: t.nik,
      address: w.counterpart_address || "",
      ptkp: "",
      facility: fas,
      facilityNumber: certificateNo(w.tax_certificate),
      grossAmount: fmt(dec(w.gross_amount)),
      pphAmount: fmt(dec(w.amount)),
      tin: w.counterpart_tin || "",
      passport: w.counterpart_passport || "",
      country: w.counterpart_country || "",
      taxKind: w.tax_kind === "PPH_21" ? "PPh 21" : "PPh 26",
      deemed: fmt(dec(w.deemed)),
      baseAmount: fmt((dec(w.gross_amount) * dec(w.deemed) + 500_000n) / 1_000_000n),
      rate: fmt(dec(w.rate)),
      fasilitas: fas,
      certificate: certificateNo(w.tax_certificate),
      note: w.tax_object || "",
    });
  }
  rows.forEach((r, i) => {
    r.no = i + 1;
  });

  const noId = rows.filter((r) => r.taxKind === "PPh 21" && r.recipientType === "").length;
  if (noId > 0) warnings.push(`${noId} baris penerima tanpa NPWP (15 digit) atau NIK (16 digit)`);

  const grossTotal = rows.reduce((acc, r) => acc + dec(r.grossAmount), 0n);
  const baseTotal = rows.reduce((acc, r) => acc + dec(r.baseAmount), 0n);
  const pphTotal = rows.reduce((acc, r) => acc + dec(r.pphAmount), 0n);

  return {
    month,
    company,
    rows,
    totals: {
      count: rows.length,
      grossAmount: fmt(grossTotal),
      baseAmount: fmt(baseTotal),
      pphAmount: fmt(pphTotal),
    },
    excluded: { permanent, final },
    warnings,
  };
}

export async function form1721viCsv(db: Queryable, companyId: string, month: string) {
  const rep = await form1721vi(db, companyId, month);
  return {
    filename: `form-1721-vi-${rep.month}.csv`,
    header: FORM1721VI_HEADER,
    rows: rep.rows.map((r) => [
      String(r.no),
      r.number,
      ddmmyyyy(r.date),
      rep.month,
      r.taxKind,
      r.objectCode,
      r.objectName,
      r.recipientType,
      r.recipientType === "NIK" ? r.nik : r.npwp || r.tin,
      r.name,
      r.address,
      rupiah(r.grossAmount),
      rupiah(r.deemed),
      rupiah(r.baseAmount),
      rupiah(r.rate),
      rupiah(r.pphAmount),
      r.fasilitas,
      r.certificate,
      r.note,
    ]),
  };
}
