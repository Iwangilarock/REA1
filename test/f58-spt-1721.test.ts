import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base = "";

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body, text, headers: res.headers };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  acc: (code: string) => string;
}

async function setup(withNpwp = true): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f58${randomUUID()}@example.com`, password: "secret123", companyName: "F58 SPT Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  if (withNpwp) {
    const st = await call("/api/v1/settings", {
      token,
      companyId,
      method: "PUT",
      body: { npwp: "012345678901234", address: "Jl. Sudirman No. 1, Jakarta" },
    });
    expect(st.status, JSON.stringify(st.body)).toBe(200);
  }
  return { token, companyId, bankAccountId: bank.id, acc };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function makeEmployee(s: Ctx, name: string, baseSalary: string, npwp: string, ptkpStatus = "TK/0") {
  const r = await api(s, "/employees", { name, baseSalary, allowance: "0", ptkpStatus, npwp });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; name: string };
}

async function makePayroll(s: Ctx, empId: string, period = "2026-01") {
  const r = await api(s, "/payrolls", {
    employeeId: empId,
    date: `${period}-28`,
    period,
    bankAccountId: s.bankAccountId,
    calculation: "ANNUAL",
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

async function makeWithholding(s: Ctx, extra: Record<string, unknown>) {
  const r = await api(s, "/pph21-withholdings", {
    date: "2026-01-15",
    type: "WITHHELD",
    taxKind: "PPH_21",
    deemed: "100",
    expenseAccountId: s.acc("6200"),
    bankAccountId: s.bankAccountId,
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

function csvLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.length > 0);
}

// parser CSV kecil: hormati tanda kutip ganda (kolom yang mengandung koma)
function csvCols(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        q = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      q = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

const rupiahStr = (v: string) => v.replace(/\.0000$/, "").replace(/^0$/, "0");

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  (app as unknown as NestExpressApplication).useBodyParser("json", { limit: "10mb" });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F58 SPT Masa PPh 21/26 — Formulir 1721 Induk + Lampiran I/II/III", () => {
  it("menyusun induk, lampiran I (payroll + bukti potong pegawai tetap), II (tidak final/PPh 26), III (final) dan CSV-nya", async () => {
    const s = await setup();

    const ani = await makeEmployee(s, "Ani Tetap", "15000000", "012345678901234", "TK/0");
    const wati = await makeEmployee(s, "Wati Nik", "12000000", "3171000000000001", "K/0");
    const budi = await makeEmployee(s, "Budi Kecil", "4000000", "3171000000000002", "TK/0");
    const pAni = await makePayroll(s, ani.id);
    const pWati = await makePayroll(s, wati.id);
    const pBudi = await makePayroll(s, budi.id);
    expect(Number(pAni.pph21)).toBeGreaterThan(0);
    expect(Number(pWati.pph21)).toBeGreaterThan(0);
    expect(Number(pBudi.pph21)).toBe(0);

    // Lampiran II: PPh 21 tidak final (tenaga ahli, bukan pegawai), PPh 26 (WN asing)
    await makeWithholding(s, {
      date: "2026-01-15",
      counterpartName: "Citra Tenaga Ahli",
      counterpartTin: "3171000000000123",
      counterpartAddress: "Jl. Merdeka 1, Jakarta",
      taxObjectCode: "21-100-07",
      taxObject: "Imbalan jasa tenaga ahli",
      grossAmount: "10000000",
      deemed: "50",
      rate: "10",
    });
    await makeWithholding(s, {
      date: "2026-01-16",
      counterpartName: "Dedi Konsultan",
      counterpartTin: "012345678901299",
      taxObjectCode: "21-100-09",
      taxObject: "Imbalan bukan pegawai lainnya",
      grossAmount: "5000000",
      deemed: "100",
      rate: "5",
    });
    await makeWithholding(s, {
      date: "2026-01-19",
      taxKind: "PPH_26",
      counterpartName: "John Foreign",
      counterpartTin: "IE6340278W",
      counterpartCountry: "PRT",
      counterpartPassport: "P1234567",
      counterpartAddress: "Lisbon, Portugal",
      taxObjectCode: "27-100-01",
      taxObject: "Jasa konsultasi",
      grossAmount: "2000000",
      deemed: "50",
      rate: "20",
    });
    // Lampiran I dari bukti potong (KOP pegawai tetap 21-100-01)
    await makeWithholding(s, {
      date: "2026-01-17",
      counterpartName: "Eka Pegawai Tetap",
      counterpartTin: "012345678901235",
      taxObjectCode: "21-100-01",
      taxObject: "Gaji pegawai tetap",
      grossAmount: "8000000",
      deemed: "100",
      rate: "5",
    });
    // Lampiran III: PPh 21 final (pesangon, KOP 21-4*)
    await makeWithholding(s, {
      date: "2026-01-18",
      counterpartName: "Fajar Pesangon",
      counterpartTin: "012345678901236",
      taxObjectCode: "21-401-01",
      taxObject: "Uang pesangon",
      grossAmount: "20000000",
      deemed: "100",
      rate: "5",
    });
    // Bulan lain → tidak boleh masuk
    await makeWithholding(s, {
      date: "2026-02-05",
      counterpartName: "Hadi Februari",
      counterpartTin: "012345678901238",
      taxObjectCode: "21-100-09",
      taxObject: "Imbalan bukan pegawai lainnya",
      grossAmount: "4000000",
      deemed: "100",
      rate: "5",
    });

    const rep = await api(s, "/reports/spt-1721?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.form).toBe("1721");
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.company.signerType).toBe("NPWP");
    expect(rep.body.company.signerNpwp).toBe("012345678901234");
    expect(rep.body.company.address).toBe("Jl. Sudirman No. 1, Jakarta");
    expect(rep.body.warnings).toEqual([]);

    // Lampiran I: 2 pegawai (Ani, Wati) + 1 bukti potong pegawai tetap (Eka); Budi PPh 0 tetap tercantum
    const li = rep.body.lampiranI;
    expect(li.rows.length).toBe(4);
    expect(li.totals.count).toBe(4);
    expect(li.totals.zeroTax).toBe(1);
    const aniRow = li.rows.find((r: any) => r.name === "Ani Tetap");
    expect(aniRow.source).toBe("PAYROLL");
    expect(aniRow.identityType).toBe("NPWP");
    expect(aniRow.npwp).toBe("012345678901234");
    expect(aniRow.ptkp).toBe("TK/0");
    expect(aniRow.grossAmount).toBe(pAni.gross);
    expect(aniRow.pph21).toBe(pAni.pph21);
    expect(aniRow.payrollCount).toBe(1);
    const watiRow = li.rows.find((r: any) => r.name === "Wati Nik");
    expect(watiRow.identityType).toBe("NIK");
    expect(watiRow.nik).toBe("3171000000000001");
    expect(watiRow.grossAmount).toBe(pWati.gross);
    const budiRow = li.rows.find((r: any) => r.name === "Budi Kecil");
    expect(budiRow.pph21).toBe("0.0000");
    const ekaRow = li.rows.find((r: any) => r.name === "Eka Pegawai Tetap");
    expect(ekaRow.source).toBe("WITHHOLDING");
    expect(ekaRow.number).toBeTruthy();
    expect(ekaRow.pph21).toBe("400000.0000");
    expect(li.rows.some((r: any) => r.name === "Citra Tenaga Ahli")).toBe(false);
    expect(li.rows.some((r: any) => r.name === "Fajar Pesangon")).toBe(false);

    // Lampiran II: Citra (500.000) + Dedi (250.000) + John (200.000); PPh 23 & Februari dikecualikan
    const lii = rep.body.lampiranII;
    expect(lii.totals.count).toBe(3);
    expect(lii.totals.pph21).toBe("750000.0000");
    expect(lii.totals.pph26).toBe("200000.0000");
    expect(lii.totals.pphAmount).toBe("950000.0000");
    const citraRow = lii.rows.find((r: any) => r.name === "Citra Tenaga Ahli");
    expect(citraRow.recipientType).toBe("NIK");
    expect(citraRow.pphAmount).toBe("500000.0000");
    const johnRow = lii.rows.find((r: any) => r.name === "John Foreign");
    expect(johnRow.taxKind).toBe("PPh 26");
    expect(johnRow.pphAmount).toBe("200000.0000");
    expect(lii.rows.some((r: any) => r.name === "Hadi Februari")).toBe(false);

    // Lampiran III: Fajar (final, 20.000.000 × 5%)
    const liii = rep.body.lampiranIII;
    expect(liii.totals.count).toBe(1);
    expect(liii.totals.pphAmount).toBe("1000000.0000");
    const fajarRow = liii.rows[0];
    expect(fajarRow.name).toBe("Fajar Pesangon");
    expect(fajarRow.objectCode).toBe("21-401-01");
    expect(fajarRow.identityType).toBe("NPWP");
    expect(fajarRow.grossAmount).toBe("20000000.0000");
    expect(liii.rows.some((r: any) => r.name === "Citra Tenaga Ahli")).toBe(false);

    // Induk: 1 = PPh 21 tetap, 2 = PPh 21 tidak final, 3 = PPh 26, 4 = 1+2+3, 5 = 0, 6 = 4+5, 7 = 0, 8 = 6-7
    const ind = rep.body.induk;
    expect(ind.bupotCount).toEqual({ pegawaiTetap: 4, tidakFinal: 3, final: 1 });
    expect(ind.items.length).toBe(8);
    expect(ind.totals.pph21PegawaiTetap).toBe(li.totals.pph21);
    expect(ind.totals.pph21TidakFinal).toBe("750000.0000");
    expect(ind.totals.pph26).toBe("200000.0000");
    expect(ind.totals.pph21Final).toBe("1000000.0000");
    const expectedTotal = (Number(li.totals.pph21) + 950000).toFixed(4);
    expect(ind.totals.jumlahDipotong).toBe(expectedTotal);
    expect(ind.totals.dibayarSendiri).toBe("0.0000");
    expect(ind.totals.jumlahHarusDibayar).toBe(expectedTotal);
    expect(ind.totals.telahDisetor).toBe("0.0000");
    expect(ind.totals.kurangBayar).toBe(expectedTotal);
    expect(ind.totals.status).toBe("KURANG_BAYAR");
    expect(ind.items.find((x: any) => x.no === "4").amount).toBe(expectedTotal);
    expect(ind.items.find((x: any) => x.no === "8").amount).toBe(expectedTotal);
    expect(ind.items.find((x: any) => x.no === "8").note).toBe("KURANG BAYAR");

    // CSV Induk
    const csvInduk = await api(s, "/reports/spt-1721-induk.csv?month=2026-01");
    expect(csvInduk.status, csvInduk.text).toBe(200);
    expect(csvInduk.headers.get("content-type")).toContain("text/csv");
    expect(csvInduk.headers.get("content-disposition")).toContain('filename="form-1721-induk-2026-01.csv"');
    const indukLines = csvLines(csvInduk.text);
    expect(indukLines.length).toBe(11);
    expect(csvCols(indukLines[0])).toEqual(["No", "Uraian", "Jumlah", "Keterangan"]);
    for (const l of indukLines) expect(csvCols(l).length).toBe(4);
    const line4 = csvCols(indukLines.find((l) => csvCols(l)[0] === "4")!);
    expect(line4[2]).toBe(rupiahStr(expectedTotal));
    expect(csvCols(indukLines[indukLines.length - 2])[3]).toBe("KURANG BAYAR");

    // CSV Lampiran I
    const csvI = await api(s, "/reports/spt-1721-i.csv?month=2026-01");
    expect(csvI.status, csvI.text).toBe(200);
    expect(csvI.headers.get("content-disposition")).toContain('filename="form-1721-i-2026-01.csv"');
    const iLines = csvLines(csvI.text);
    expect(iLines.length).toBe(5);
    expect(csvCols(iLines[0]).length).toBe(9);
    for (const l of iLines) expect(csvCols(l).length).toBe(9);
    const aniLine = csvCols(iLines.find((l) => csvCols(l)[5] === "Ani Tetap")!);
    expect(aniLine[1]).toBe("PAYROLL");
    expect(aniLine[3]).toBe("NPWP");
    expect(aniLine[4]).toBe("012345678901234");
    expect(aniLine[7]).toBe(rupiahStr(String(pAni.gross)));
    const ekaLine = csvCols(iLines.find((l) => csvCols(l)[5] === "Eka Pegawai Tetap")!);
    expect(ekaLine[1]).toBe("WITHHOLDING");
    expect(ekaLine[2]).toBe(ekaRow.number);

    // CSV Lampiran II
    const csvII = await api(s, "/reports/spt-1721-ii.csv?month=2026-01");
    expect(csvII.status, csvII.text).toBe(200);
    expect(csvII.headers.get("content-disposition")).toContain('filename="form-1721-ii-2026-01.csv"');
    const iiLines = csvLines(csvII.text);
    expect(iiLines.length).toBe(4);
    expect(csvCols(iiLines[0]).length).toBe(15);
    for (const l of iiLines) expect(csvCols(l).length).toBe(15);
    const citraLine = csvCols(iiLines.find((l) => csvCols(l)[9] === "Citra Tenaga Ahli")!);
    expect(citraLine[2]).toBe("15/01/2026");
    expect(citraLine[4]).toBe("PPh 21");
    expect(citraLine[7]).toBe("NIK");
    expect(citraLine[8]).toBe("3171000000000123");
    const johnLine = csvCols(iiLines.find((l) => csvCols(l)[9] === "John Foreign")!);
    expect(johnLine[4]).toBe("PPh 26");
    expect(johnLine[14]).toBe("200000");

    // CSV Lampiran III
    const csvIII = await api(s, "/reports/spt-1721-iii.csv?month=2026-01");
    expect(csvIII.status, csvIII.text).toBe(200);
    expect(csvIII.headers.get("content-disposition")).toContain('filename="form-1721-iii-2026-01.csv"');
    const iiiLines = csvLines(csvIII.text);
    expect(iiiLines.length).toBe(2);
    expect(csvCols(iiiLines[0]).length).toBe(13);
    const fajarLine = csvCols(iiiLines[1]);
    expect(fajarLine[4]).toBe("21-401-01");
    expect(fajarLine[8]).toBe("Fajar Pesangon");
    expect(fajarLine[12]).toBe("1000000");
  });

  it("bulan tanpa data → semua nol, status NIHIL; bulan tidak valid → 400", async () => {
    const s = await setup();
    const rep = await api(s, "/reports/spt-1721?month=2026-03");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.induk.bupotCount).toEqual({ pegawaiTetap: 0, tidakFinal: 0, final: 0 });
    expect(rep.body.induk.totals.jumlahDipotong).toBe("0.0000");
    expect(rep.body.induk.totals.kurangBayar).toBe("0.0000");
    expect(rep.body.induk.totals.status).toBe("NIHIL");
    expect(rep.body.lampiranI.rows).toEqual([]);
    expect(rep.body.lampiranII.rows).toEqual([]);
    expect(rep.body.lampiranIII.rows).toEqual([]);

    const bad = await api(s, "/reports/spt-1721?month=2026-13");
    expect(bad.status).toBe(400);
    expect(String(bad.body.message ?? bad.body.error ?? bad.text)).toContain("month must be YYYY-MM");

    const missing = await api(s, "/reports/spt-1721");
    expect(missing.status).toBe(400);
  });

  it("peringatan bila NPWP penandatangan belum diisi", async () => {
    const s = await setup(false);
    const rep = await api(s, "/reports/spt-1721?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.company.signerType).toBe("");
    expect(rep.body.warnings.some((w: string) => w.includes("NPWP penandatangan"))).toBe(true);
  });
});
