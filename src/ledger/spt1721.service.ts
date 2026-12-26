// F58: SPT Masa PPh Pasal 21 dan/atau PPh Pasal 26 — Formulir 1721 Induk + Lampiran I/II/III
// (PER-2/PJ/2024). Sumber: payrolls (1721-I), pph21_withholdings (1721-II & 1721-III).
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import {
  classifyTin,
  companySigner,
  dateOn,
  ddmmyyyy,
  form1721vi,
  KOP_NAMES,
  PERMANENT_KOP,
  rupiah,
  type CompanySigner,
  type Form1721ViRow,
} from "./epph2126.service.js";
import { TAX_PAYMENT_1721IV_HEADER, taxPayments1721iv } from "./tax-payments.service.js";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export const SPT1721_INDUK_HEADER = ["No", "Uraian", "Jumlah", "Keterangan"];
export const SPT1721_LAMPIRAN_I_HEADER = [
  "No",
  "Sumber",
  "Nomor Bukti Potong",
  "Jenis Identitas",
  "NPWP/NIK",
  "Nama Pegawai",
  "PTKP",
  "Jumlah Bruto",
  "PPh 21 Dipotong",
];
export const SPT1721_LAMPIRAN_II_HEADER = [
  "No",
  "Nomor Bukti Potong",
  "Tanggal",
  "Masa Pajak",
  "Jenis PPh",
  "Kode Objek Pajak",
  "Jenis Penghasilan",
  "Jenis Identitas",
  "NPWP/NIK",
  "Nama Penerima",
  "Alamat Penerima",
  "Penghasilan Bruto",
  "Dasar Pengenaan",
  "Tarif (%)",
  "PPh Dipotong",
];
export const SPT1721_LAMPIRAN_III_HEADER = [
  "No",
  "Nomor Bukti Potong",
  "Tanggal",
  "Masa Pajak",
  "Kode Objek Pajak",
  "Jenis Penghasilan",
  "Jenis Identitas",
  "NPWP/NIK",
  "Nama Penerima",
  "Alamat Penerima",
  "Penghasilan Bruto",
  "Tarif (%)",
  "PPh Dipotong",
];

export interface Spt1721LampiranIRow {
  no: number;
  source: "PAYROLL" | "WITHHOLDING";
  number: string;
  employeeId: string;
  name: string;
  identityType: "" | "NPWP" | "NIK";
  npwp: string;
  nik: string;
  ptkp: string;
  grossAmount: string;
  pph21: string;
  payrollCount: number;
  lastDate: string;
}

export interface Spt1721LampiranIIIRow {
  no: number;
  number: string;
  date: string;
  objectCode: string;
  objectName: string;
  identityType: "" | "NPWP" | "NIK";
  npwp: string;
  nik: string;
  tin: string;
  name: string;
  address: string;
  grossAmount: string;
  rate: string;
  pphAmount: string;
}

export interface Spt1721IndukItem {
  no: string;
  label: string;
  amount: string;
  note: string;
}

export interface Spt1721Induk {
  bupotCount: { pegawaiTetap: number; tidakFinal: number; final: number };
  items: Spt1721IndukItem[];
  totals: {
    pph21PegawaiTetap: string;
    pph21TidakFinal: string;
    pph26: string;
    pph21Final: string;
    jumlahDipotong: string;
    dibayarSendiri: string;
    jumlahHarusDibayar: string;
    telahDisetor: string;
    kurangBayar: string;
    lebihBayar: string;
    status: "NIHIL" | "KURANG_BAYAR" | "LEBIH_BAYAR";
  };
}

export interface Spt1721Report {
  form: "1721";
  month: string;
  company: CompanySigner;
  induk: Spt1721Induk;
  lampiranI: {
    rows: Spt1721LampiranIRow[];
    totals: { count: number; grossAmount: string; pph21: string; zeroTax: number };
  };
  lampiranII: {
    rows: Form1721ViRow[];
    totals: { count: number; grossAmount: string; baseAmount: string; pph21: string; pph26: string; pphAmount: string };
  };
  lampiranIII: {
    rows: Spt1721LampiranIIIRow[];
    totals: { count: number; grossAmount: string; pphAmount: string };
  };
  lampiranIV: Awaited<ReturnType<typeof taxPayments1721iv>>;
  warnings: string[];
}

interface Payroll1721Row {
  employee_id: string;
  name: string;
  npwp: string;
  ptkp_status: string;
  payroll_count: number;
  last_date: unknown;
  gross: string;
  pph21: string;
}

interface Withholding1721Row {
  number: string;
  date: unknown;
  counterpart_name: string;
  counterpart_tin: string;
  counterpart_address: string;
  tax_object_code: string;
  tax_object: string;
  gross_amount: string;
  rate: string;
  amount: string;
}

async function lampiranI(db: Queryable, companyId: string, month: string): Promise<Spt1721Report["lampiranI"]> {
  const pr = await db.query<Payroll1721Row>(
    `SELECT e.id AS employee_id, e.name, e.npwp, e.ptkp_status, MAX(p.date) AS last_date,
            COUNT(*)::int AS payroll_count,
            COALESCE(SUM(p.gross), 0) AS gross, COALESCE(SUM(p.pph21), 0) AS pph21
       FROM payrolls p
       JOIN employees e ON e.id = p.employee_id
      WHERE p.company_id = $1 AND p.period = $2 AND COALESCE(p.status, 'POSTED') <> 'VOID'
      GROUP BY e.id, e.name, e.npwp, e.ptkp_status
      ORDER BY e.name, e.id`,
    [companyId, month],
  );

  const rows: Spt1721LampiranIRow[] = [];
  for (const p of pr.rows) {
    const t = classifyTin(p.npwp);
    rows.push({
      no: 0,
      source: "PAYROLL",
      number: "",
      employeeId: p.employee_id,
      name: p.name,
      identityType: t.type,
      npwp: t.npwp,
      nik: t.nik,
      ptkp: p.ptkp_status || "",
      grossAmount: fmt(dec(p.gross)),
      pph21: fmt(dec(p.pph21)),
      payrollCount: p.payroll_count,
      lastDate: dateOn(p.last_date),
    });
  }

  // Bukti potong KOP pegawai tetap/pensiun berkala (21-100-01/02) dicatat lewat e-Bupot:
  // tipenya sudah termasuk 1721-I, bukan 1721-VI, jadi dimasukkan ke Lampiran I.
  const wh = await db.query<Withholding1721Row>(
    `SELECT w.number, w.date, w.counterpart_name, w.counterpart_tin, w.counterpart_address,
            w.tax_object_code, w.tax_object, w.gross_amount, w.rate, w.amount
       FROM pph21_withholdings w
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND w.tax_kind = 'PPH_21' AND w.tax_object_code = ANY($3::text[])
        AND to_char(w.date, 'YYYY-MM') = $2
      ORDER BY w.date, w.number`,
    [companyId, month, [...PERMANENT_KOP]],
  );
  for (const w of wh.rows) {
    const t = classifyTin(w.counterpart_tin);
    rows.push({
      no: 0,
      source: "WITHHOLDING",
      number: w.number,
      employeeId: "",
      name: w.counterpart_name,
      identityType: t.type,
      npwp: t.npwp,
      nik: t.nik,
      ptkp: "",
      grossAmount: fmt(dec(w.gross_amount)),
      pph21: fmt(dec(w.amount)),
      payrollCount: 0,
      lastDate: dateOn(w.date),
    });
  }
  rows.forEach((r, i) => {
    r.no = i + 1;
  });

  const grossTotal = rows.reduce((acc, r) => acc + dec(r.grossAmount), 0n);
  const pphTotal = rows.reduce((acc, r) => acc + dec(r.pph21), 0n);
  return {
    rows,
    totals: {
      count: rows.length,
      grossAmount: fmt(grossTotal),
      pph21: fmt(pphTotal),
      zeroTax: rows.filter((r) => dec(r.pph21) === 0n).length,
    },
  };
}

async function lampiranIII(db: Queryable, companyId: string, month: string): Promise<Spt1721Report["lampiranIII"]> {
  const wh = await db.query<Withholding1721Row>(
    `SELECT w.number, w.date, w.counterpart_name, w.counterpart_tin, w.counterpart_address,
            w.tax_object_code, w.tax_object, w.gross_amount, w.rate, w.amount
       FROM pph21_withholdings w
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND w.tax_kind = 'PPH_21' AND w.tax_object_code LIKE '21-4%'
        AND to_char(w.date, 'YYYY-MM') = $2
      ORDER BY w.date, w.number`,
    [companyId, month],
  );
  const rows: Spt1721LampiranIIIRow[] = wh.rows.map((w, i) => {
    const t = classifyTin(w.counterpart_tin);
    return {
      no: i + 1,
      number: w.number,
      date: dateOn(w.date),
      objectCode: w.tax_object_code,
      objectName: KOP_NAMES[w.tax_object_code] || w.tax_object || "",
      identityType: t.type,
      npwp: t.npwp,
      nik: t.nik,
      tin: w.counterpart_tin || "",
      name: w.counterpart_name,
      address: w.counterpart_address || "",
      grossAmount: fmt(dec(w.gross_amount)),
      rate: fmt(dec(w.rate)),
      pphAmount: fmt(dec(w.amount)),
    };
  });
  const grossTotal = rows.reduce((acc, r) => acc + dec(r.grossAmount), 0n);
  const pphTotal = rows.reduce((acc, r) => acc + dec(r.pphAmount), 0n);
  return {
    rows,
    totals: { count: rows.length, grossAmount: fmt(grossTotal), pphAmount: fmt(pphTotal) },
  };
}

export async function spt1721(db: Queryable, companyId: string, month: string): Promise<Spt1721Report> {
  if (!MONTH_RE.test(month || "")) throw new LedgerError("month must be YYYY-MM", 400);
  const company = await companySigner(db, companyId);
  const warnings: string[] = [];
  if (company.signerType === "") {
    warnings.push("NPWP penandatangan belum diisi di Pengaturan (15 digit NPWP atau 16 digit NIK)");
  }

  // Lampiran II = daftar bukti potong PPh 21 tidak final / PPh 26 (sama dengan Formulir 1721-VI)
  const vi = await form1721vi(db, companyId, month);
  const li = await lampiranI(db, companyId, month);
  const liii = await lampiranIII(db, companyId, month);
  const liv = await taxPayments1721iv(db, companyId, month);

  const pph21Tetap = li.totals.pph21;
  const pph21TidakFinal = fmt(vi.rows.filter((r) => r.taxKind === "PPh 21").reduce((acc, r) => acc + dec(r.pphAmount), 0n));
  const pph26 = fmt(vi.rows.filter((r) => r.taxKind === "PPh 26").reduce((acc, r) => acc + dec(r.pphAmount), 0n));

  const jumlahDipotong = fmt(dec(pph21Tetap) + dec(pph21TidakFinal) + dec(pph26));
  // Baris 5 = PPh 21/26 yang dibayar sendiri (kategori terpisah, belum dipakai);
  // baris 7 = total setoran SSP/PBK dari Formulir 1721-IV untuk masa pajak ini.
  const dibayarSendiri = fmt(0n);
  const telahDisetor = liv.totals.amount;
  const jumlahHarusDibayar = fmt(dec(jumlahDipotong) + dec(dibayarSendiri));
  const selisih = dec(jumlahHarusDibayar) - dec(telahDisetor);
  const kurangBayar = fmt(selisih > 0n ? selisih : 0n);
  const lebihBayar = fmt(selisih < 0n ? -selisih : 0n);
  const status: "NIHIL" | "KURANG_BAYAR" | "LEBIH_BAYAR" =
    selisih > 0n ? "KURANG_BAYAR" : selisih < 0n ? "LEBIH_BAYAR" : "NIHIL";

  const items: Spt1721IndukItem[] = [
    {
      no: "1",
      label: "PPh Pasal 21 yang dipotong atas penghasilan pegawai tetap dan penerima pensiun berkala (Formulir 1721-I)",
      amount: pph21Tetap,
      note: `${li.totals.count} bukti potong`,
    },
    {
      no: "2",
      label: "PPh Pasal 21 yang dipotong atas penghasilan selain pegawai tetap (Formulir 1721-II)",
      amount: pph21TidakFinal,
      note: `${vi.rows.filter((r) => r.taxKind === "PPh 21").length} bukti potong`,
    },
    {
      no: "3",
      label: "PPh Pasal 26 yang dipotong (Formulir 1721-II)",
      amount: pph26,
      note: `${vi.rows.filter((r) => r.taxKind === "PPh 26").length} bukti potong`,
    },
    {
      no: "4",
      label: "Jumlah PPh Pasal 21 dan/atau PPh Pasal 26 yang dipotong (1+2+3)",
      amount: jumlahDipotong,
      note: "1+2+3",
    },
    {
      no: "5",
      label: "PPh Pasal 21 dan/atau PPh Pasal 26 yang dibayar sendiri (Formulir 1721-IV)",
      amount: dibayarSendiri,
      note: "Diisi melalui Formulir 1721-IV (0 bila tidak ada)",
    },
    {
      no: "6",
      label: "Jumlah PPh Pasal 21 dan/atau PPh Pasal 26 yang harus dibayar (4+5)",
      amount: jumlahHarusDibayar,
      note: "4+5",
    },
    {
      no: "7",
      label: "PPh Pasal 21 dan/atau PPh Pasal 26 yang telah disetor",
      amount: telahDisetor,
      note: `${liv.totals.count} bukti setoran (Formulir 1721-IV)`,
    },
    {
      no: "8",
      label: "PPh Pasal 21 dan/atau PPh Pasal 26 yang kurang dibayar (6-7)",
      amount: kurangBayar,
      note: status === "NIHIL" ? "NIHIL" : status === "KURANG_BAYAR" ? "KURANG BAYAR" : `LEBIH BAYAR ${rupiah(lebihBayar)}`,
    },
  ];

  return {
    form: "1721",
    month,
    company,
    induk: {
      bupotCount: { pegawaiTetap: li.totals.count, tidakFinal: vi.rows.length, final: liii.rows.length },
      items,
      totals: {
        pph21PegawaiTetap: pph21Tetap,
        pph21TidakFinal,
        pph26,
        pph21Final: liii.totals.pphAmount,
        jumlahDipotong,
        dibayarSendiri,
        jumlahHarusDibayar,
        telahDisetor,
        kurangBayar,
        lebihBayar,
        status,
      },
    },
    lampiranI: li,
    lampiranII: {
      rows: vi.rows,
      totals: {
        count: vi.totals.count,
        grossAmount: vi.totals.grossAmount,
        baseAmount: vi.totals.baseAmount,
        pph21: pph21TidakFinal,
        pph26,
        pphAmount: vi.totals.pphAmount,
      },
    },
    lampiranIII: liii,
    lampiranIV: liv,
    warnings,
  };
}

export async function spt1721IndukCsv(db: Queryable, companyId: string, month: string) {
  const rep = await spt1721(db, companyId, month);
  const rows: string[][] = rep.induk.items.map((it) => [it.no, it.label, rupiah(it.amount), it.note]);
  rows.push(["", "Status SPT", "", rep.induk.totals.status === "NIHIL" ? "NIHIL" : rep.induk.totals.status === "KURANG_BAYAR" ? "KURANG BAYAR" : `LEBIH BAYAR ${rupiah(rep.induk.totals.lebihBayar)}`]);
  rows.push(["", "PPh Pasal 21 yang bersifat final (Formulir 1721-III)", rupiah(rep.induk.totals.pph21Final), "tidak dijumlahkan ke baris 1-8"]);
  return { filename: `form-1721-induk-${rep.month}.csv`, header: SPT1721_INDUK_HEADER, rows };
}

export async function spt1721LampiranICsv(db: Queryable, companyId: string, month: string) {
  const rep = await spt1721(db, companyId, month);
  return {
    filename: `form-1721-i-${rep.month}.csv`,
    header: SPT1721_LAMPIRAN_I_HEADER,
    rows: rep.lampiranI.rows.map((r) => [
      String(r.no),
      r.source === "PAYROLL" ? "PAYROLL" : "WITHHOLDING",
      r.number,
      r.identityType,
      r.identityType === "NIK" ? r.nik : r.npwp,
      r.name,
      r.ptkp,
      rupiah(r.grossAmount),
      rupiah(r.pph21),
    ]),
  };
}

export async function spt1721LampiranIICsv(db: Queryable, companyId: string, month: string) {
  const rep = await spt1721(db, companyId, month);
  return {
    filename: `form-1721-ii-${rep.month}.csv`,
    header: SPT1721_LAMPIRAN_II_HEADER,
    rows: rep.lampiranII.rows.map((r) => [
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
      rupiah(r.baseAmount),
      rupiah(r.rate),
      rupiah(r.pphAmount),
    ]),
  };
}

export async function spt1721LampiranIIICsv(db: Queryable, companyId: string, month: string) {
  const rep = await spt1721(db, companyId, month);
  return {
    filename: `form-1721-iii-${rep.month}.csv`,
    header: SPT1721_LAMPIRAN_III_HEADER,
    rows: rep.lampiranIII.rows.map((r) => [
      String(r.no),
      r.number,
      ddmmyyyy(r.date),
      rep.month,
      r.objectCode,
      r.objectName,
      r.identityType,
      r.identityType === "NIK" ? r.nik : r.npwp || r.tin,
      r.name,
      r.address,
      rupiah(r.grossAmount),
      rupiah(r.rate),
      rupiah(r.pphAmount),
    ]),
  };
}

export async function spt1721LampiranIVCsv(db: Queryable, companyId: string, month: string) {
  const rep = await spt1721(db, companyId, month);
  const rows: string[][] = rep.lampiranIV.rows.map((r) => [
    String(r.no),
    r.number,
    r.paymentType,
    r.ntpn,
    ddmmyyyy(r.date),
    r.period,
    r.taxKindLabel,
    rupiah(r.amount),
    r.bankAccount,
    r.journalNumber,
    r.memo,
  ]);
  rows.push([
    "",
    "",
    "",
    "",
    "",
    "",
    "Jumlah",
    rupiah(rep.lampiranIV.totals.amount),
    "",
    "",
    `${rep.lampiranIV.totals.count} bukti setoran`,
  ]);
  return { filename: `form-1721-iv-${rep.month}.csv`, header: TAX_PAYMENT_1721IV_HEADER, rows };
}
