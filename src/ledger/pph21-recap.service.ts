// F219: Rekap tahunan bukti potong PPh 21 (Formulir 1721) — 1721-A1/A2 pegawai tetap,
// 1721-II nonpegawai/PPh 26, 1721-III final (KOP 21-4*) dalam satu daftar per tahun.
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import { classifyTin, dateOn, KOP_NAMES } from "./epph2126.service.js";
import { parseBranchFilter } from "./tax-branch.js";

export type Pph21RecapForm = "1721-A1" | "1721-A2" | "1721-II" | "1721-III";
const FORMS: Pph21RecapForm[] = ["1721-A1", "1721-A2", "1721-II", "1721-III"];

export interface Pph21RecapRow {
  no: number;
  form: Pph21RecapForm;
  source: "PAYROLL" | "WITHHOLDING";
  number: string;
  date: string;
  identityType: "" | "NPWP" | "NIK";
  npwp: string;
  nik: string;
  name: string;
  ptkp: string;
  objectCode: string;
  objectName: string;
  grossAmount: string;
  rate: string;
  pphAmount: string;
}

function classifyWithholding(taxKind: string, code: string): Pph21RecapForm {
  if (taxKind !== "PPH_21") return "1721-II"; // PPh 26
  if (code === "21-100-01") return "1721-A1";
  if (code === "21-100-02") return "1721-A2";
  if (code.startsWith("21-4")) return "1721-III";
  return "1721-II";
}

export async function pph21Recap1721(db: Queryable, companyId: string, year?: string, branchId?: string) {
  const y = year && year !== "" ? year : new Date().toISOString().slice(0, 4);
  if (!/^\d{4}$/.test(y)) throw new LedgerError("year must be YYYY", 400);
  // F231: filter cabang hanya berlaku untuk bukti potong (payrolls tidak punya cabang).
  const br = parseBranchFilter(branchId);
  const whParams: unknown[] = [companyId, y];
  let whBranch = "";
  if (br) { whParams.push(br); whBranch = ` AND w.branch_id = $${whParams.length}`; }

  const rows: Pph21RecapRow[] = [];

  const payrolls = await db.query<{
    employee_name: string; npwp: string; ptkp_status: string;
    last_date: string; gross: string; pph21: string;
  }>(
    `SELECT e.name AS employee_name, COALESCE(e.npwp, '') AS npwp, COALESCE(e.ptkp_status, '') AS ptkp_status,
            MAX(p.date) AS last_date, COALESCE(SUM(p.gross), 0) AS gross, COALESCE(SUM(p.pph21), 0) AS pph21
       FROM payrolls p JOIN employees e ON e.id = p.employee_id
      WHERE p.company_id = $1 AND p.period LIKE $2 AND COALESCE(p.status, 'POSTED') <> 'VOID'
      GROUP BY e.id, e.name, e.npwp, e.ptkp_status
      ORDER BY e.name, e.id`,
    [companyId, `${y}-%`],
  );
  for (const p of payrolls.rows) {
    const t = classifyTin(p.npwp);
    rows.push({
      no: 0,
      form: "1721-A1",
      source: "PAYROLL",
      number: "",
      date: dateOn(p.last_date),
      identityType: t.type,
      npwp: t.npwp,
      nik: t.nik,
      name: p.employee_name,
      ptkp: p.ptkp_status,
      objectCode: "21-100-01",
      objectName: KOP_NAMES["21-100-01"] || "Pegawai tetap",
      grossAmount: fmt(dec(p.gross)),
      rate: "",
      pphAmount: fmt(dec(p.pph21)),
    });
  }

  const wh = await db.query<{
    number: string; date: string; tax_kind: string; counterpart_name: string; counterpart_tin: string;
    tax_object_code: string; tax_object: string; gross_amount: string; rate: string; amount: string;
  }>(
    `SELECT w.number, w.date, w.tax_kind, w.counterpart_name, w.counterpart_tin,
            COALESCE(w.tax_object_code, '') AS tax_object_code, w.tax_object,
            w.gross_amount, w.rate, w.amount
       FROM pph21_withholdings w
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND to_char(w.date, 'YYYY') = $2${whBranch}
      ORDER BY w.date, w.number`,
    whParams,
  );
  for (const w of wh.rows) {
    const t = classifyTin(w.counterpart_tin);
    rows.push({
      no: 0,
      form: classifyWithholding(w.tax_kind, w.tax_object_code),
      source: "WITHHOLDING",
      number: w.number,
      date: dateOn(w.date),
      identityType: t.type,
      npwp: t.npwp,
      nik: t.nik,
      name: w.counterpart_name,
      ptkp: "",
      objectCode: w.tax_object_code,
      objectName: KOP_NAMES[w.tax_object_code] || w.tax_object || "",
      grossAmount: fmt(dec(w.gross_amount)),
      rate: fmt(dec(w.rate)),
      pphAmount: fmt(dec(w.amount)),
    });
  }
  rows.forEach((r, i) => {
    r.no = i + 1;
  });

  const byForm: Record<string, { count: number; grossAmount: string; pphAmount: string }> = {};
  let totalGross = 0n;
  let totalPph = 0n;
  for (const f of FORMS) {
    const list = rows.filter((r) => r.form === f);
    const g = list.reduce((acc, r) => acc + dec(r.grossAmount), 0n);
    const p = list.reduce((acc, r) => acc + dec(r.pphAmount), 0n);
    byForm[f] = { count: list.length, grossAmount: fmt(g), pphAmount: fmt(p) };
    totalGross += g;
    totalPph += p;
  }

  return {
    year: y,
    branchId: br ?? null,
    count: rows.length,
    rows,
    byForm,
    totals: { count: rows.length, grossAmount: fmt(totalGross), pphAmount: fmt(totalPph) },
  };
}

export async function pph21Recap1721Csv(db: Queryable, companyId: string, year?: string, branchId?: string) {
  const rep = await pph21Recap1721(db, companyId, year, branchId);
  const csvRows: string[][] = rep.rows.map((r) => [
    String(r.no),
    r.form,
    r.source,
    r.number,
    r.date,
    r.identityType,
    r.npwp || r.nik,
    r.name,
    r.ptkp,
    r.objectCode,
    r.objectName,
    r.grossAmount,
    r.rate,
    r.pphAmount,
  ]);
  for (const f of FORMS) {
    const t = rep.byForm[f];
    if (!t.count) continue;
    csvRows.push(["", `TOTAL ${f}`, "", "", "", "", "", `${t.count} bukti potong`, "", "", "", t.grossAmount, "", t.pphAmount]);
  }
  csvRows.push(["", "TOTAL", "", "", "", "", "", `${rep.totals.count} bukti potong`, "", "", "", rep.totals.grossAmount, "", rep.totals.pphAmount]);
  return {
    filename: `rekap-bukti-potong-1721-${rep.year}.csv`,
    header: [
      "No", "Formulir", "Sumber", "Nomor Bukti Potong", "Tanggal", "Jenis Identitas", "NPWP/NIK",
      "Nama Penerima", "PTKP", "Kode Objek Pajak", "Jenis Penghasilan", "Penghasilan Bruto", "Tarif (%)", "PPh Dipotong",
    ],
    rows: csvRows,
  };
}
