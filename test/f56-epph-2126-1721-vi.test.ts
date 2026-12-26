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

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f56${randomUUID()}@example.com`, password: "secret123", companyName: "F56 Tax Co" },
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
  const st = await call("/api/v1/settings", {
    token,
    companyId,
    method: "PUT",
    body: { npwp: "012345678901234", address: "Jl. Sudirman No. 1, Jakarta" },
  });
  expect(st.status, JSON.stringify(st.body)).toBe(200);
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

async function makePayroll(s: Ctx, empId: string) {
  const r = await api(s, "/payrolls", {
    employeeId: empId,
    date: "2026-01-31",
    period: "2026-01",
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

describe("F56 e-PPh 2126 (sheet 21 & 26) + Formulir 1721-VI", () => {
  it("e-PPh 2126 sheet 21: payroll + bukti potong PPh 21, CSV 19 kolom sesuai template DJP", async () => {
    const s = await setup();

    // Pegawai tetap: NPWP 15 digit (Ani), NIK 16 digit tanpa alamat (Wati), gaji kecil PPh 0 (Budi)
    const ani = await makeEmployee(s, "Ani Tetap", "15000000", "012345678901234", "TK/0");
    const wati = await makeEmployee(s, "Wati Nik", "12000000", "3171000000000001", "K/0");
    const budi = await makeEmployee(s, "Budi Kecil", "4000000", "3171000000000002", "TK/0");
    const pAni = await makePayroll(s, ani.id);
    const pWati = await makePayroll(s, wati.id);
    const pBudi = await makePayroll(s, budi.id);
    expect(Number(pAni.pph21)).toBeGreaterThan(0);
    expect(Number(pWati.pph21)).toBeGreaterThan(0);
    expect(Number(pBudi.pph21)).toBe(0);

    // Bukti potong PPh 21: NIK 16 digit + SKB, NPWP 15 digit, pegawai tetap KOP, final KOP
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
      statusTaxExemption: "SKB",
      taxCertificate: "SKB-001/2026",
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
      date: "2026-01-17",
      counterpartName: "Eka Pegawai Tetap",
      counterpartTin: "012345678901235",
      taxObjectCode: "21-100-01",
      taxObject: "Gaji pegawai tetap",
      grossAmount: "8000000",
      deemed: "100",
      rate: "5",
    });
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
    // PPh 26 bukan bagian sheet 21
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

    const rep = await api(s, "/reports/epph-2126?month=2026-01&sheet=21");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.sheet).toBe("21");
    expect(rep.body.company.signerType).toBe("NPWP");
    expect(rep.body.company.signerNpwp).toBe("012345678901234");
    expect(rep.body.totals.count).toBe(6);
    expect(rep.body.totals.payrollCount).toBe(2);
    expect(rep.body.totals.withholdingCount).toBe(4);
    expect(rep.body.totals.skippedZeroTax).toBe(1);
    expect(rep.body.warnings.some((w: string) => w.includes("NIK tanpa alamat"))).toBe(true);
    expect(rep.body.warnings.some((w: string) => w.includes("PPh 21 = 0"))).toBe(true);

    const aniRow = rep.body.rows.find((r: any) => r.name === "Ani Tetap");
    expect(aniRow.source).toBe("PAYROLL");
    expect(aniRow.objectCode).toBe("21-100-01");
    expect(aniRow.recipientType).toBe("NPWP");
    expect(aniRow.npwp).toBe("012345678901234");
    expect(aniRow.nik).toBe("");
    expect(aniRow.ptkp).toBe("TK/0");
    expect(aniRow.grossAmount).toBe(pAni.gross);
    expect(aniRow.pphAmount).toBe(pAni.pph21);

    const watiRow = rep.body.rows.find((r: any) => r.name === "Wati Nik");
    expect(watiRow.recipientType).toBe("NIK");
    expect(watiRow.nik).toBe("3171000000000001");
    expect(watiRow.npwp).toBe("");
    expect(watiRow.address).toBe("");

    const citraRow = rep.body.rows.find((r: any) => r.name === "Citra Tenaga Ahli");
    expect(citraRow.recipientType).toBe("NIK");
    expect(citraRow.nik).toBe("3171000000000123");
    expect(citraRow.address).toBe("Jl. Merdeka 1, Jakarta");
    expect(citraRow.facility).toBe("SKB");
    expect(citraRow.facilityNumber).toBe("SKB-001/2026");
    expect(rep.body.rows.some((r: any) => r.name === "John Foreign")).toBe(false);
    expect(rep.body.rows.some((r: any) => r.name === "Budi Kecil")).toBe(false);

    // urut berdasarkan tanggal
    const dates = rep.body.rows.map((r: any) => r.date);
    expect([...dates].sort()).toEqual(dates);

    const csv = await api(s, "/reports/epph-2126.csv?month=2026-01&sheet=21");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain('filename="epph-2126-21-2026-01.csv"');
    const lines = csvLines(csv.text);
    expect(lines.length).toBe(7);
    expect(csvCols(lines[0]).length).toBe(19);
    expect(lines[0]).toContain("Kode PTKP");
    for (const l of lines) expect(csvCols(l).length).toBe(19);
    // header kolom persis template DJP
    expect(csvCols(lines[0])[1]).toBe("Tanggal Pemotongan (dd/mm/yyyy)");
    expect(csvCols(lines[0])[2]).toBe("Penerima Penghasilan? (NPWP/NIK)");
    expect(csvCols(lines[0])[7]).toBe("Kode Objek Pajak");
    // baris payroll Ani: tanggal dd/mm/yyyy, tipe NPWP, PTKP TK/0, Pegawai Harian Tidak, Gross Up Tidak
    const aniLine = lines.find((l) => csvCols(l)[1] === "31/01/2026" && csvCols(l)[7] === "21-100-01")!;
    const aniCols = csvCols(aniLine);
    expect(aniCols[1]).toBe("31/01/2026");
    expect(aniCols[2]).toBe("NPWP");
    expect(aniCols[3]).toBe("012345678901234");
    expect(aniCols[7]).toBe("21-100-01");
    expect(aniCols[8]).toBe("NPWP");
    expect(aniCols[9]).toBe("012345678901234");
    expect(aniCols[11]).toBe("TK/0");
    expect(aniCols[12]).toBe("Tidak");
    expect(aniCols[13]).toBe("Tidak");
    // baris Wati: NIK, nama sesuai NIK terisi, alamat kosong
    const watiCols = csvCols(lines.find((l) => l.includes("Wati Nik"))!);
    expect(watiCols[2]).toBe("NIK");
    expect(watiCols[3]).toBe("");
    expect(watiCols[4]).toBe("3171000000000001");
    expect(watiCols[5]).toBe("Wati Nik");
    expect(watiCols[6]).toBe("");
    // baris Citra: fasilitas SKB + nomor
    const citraCols = csvCols(lines.find((l) => l.includes("Citra Tenaga Ahli"))!);
    expect(citraCols[17]).toBe("SKB");
    expect(citraCols[18]).toBe("SKB-001/2026");
    // baris Dedi: NPWP 15 digit
    const dediCols = csvCols(lines.find((l) => l.includes("012345678901299"))!);
    expect(dediCols[2]).toBe("NPWP");
    expect(dediCols[3]).toBe("012345678901299");
  });

  it("e-PPh 2126 sheet 26: TIN, paspor, kode negara, penandatangan, SKD", async () => {
    const s = await setup();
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
      statusTaxExemption: "SKD",
      taxCertificate: "SKD-009/2026",
    });
    // PPh 21 tidak boleh muncul di sheet 26
    await makeWithholding(s, {
      date: "2026-01-10",
      counterpartName: "Bukan PPh 26",
      counterpartTin: "012345678901234",
      taxObjectCode: "21-100-09",
      taxObject: "Jasa lainnya",
      grossAmount: "1000000",
      deemed: "100",
      rate: "5",
    });

    const rep = await api(s, "/reports/epph-2126?month=2026-01&sheet=26");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.sheet).toBe("26");
    expect(rep.body.totals.count).toBe(1);
    expect(rep.body.rows[0].name).toBe("John Foreign");
    expect(rep.body.rows[0].tin).toBe("IE6340278W");
    expect(rep.body.rows[0].passport).toBe("P1234567");
    expect(rep.body.rows[0].country).toBe("PRT");
    expect(rep.body.rows[0].grossAmount).toBe("2000000.0000");
    expect(rep.body.rows[0].pphAmount).toBe("200000.0000");

    const csv = await api(s, "/reports/epph-2126.csv?month=2026-01&sheet=26");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-disposition")).toContain('filename="epph-2126-26-2026-01.csv"');
    const lines = csvLines(csv.text);
    expect(lines.length).toBe(2);
    expect(csvCols(lines[0]).length).toBe(14);
    const cols = csvCols(lines[1]);
    expect(cols[1]).toBe("19/01/2026");
    expect(cols[2]).toBe("IE6340278W");
    expect(cols[3]).toBe("John Foreign");
    expect(cols[5]).toBe("P1234567");
    expect(cols[6]).toBe("PRT");
    expect(cols[7]).toBe("NPWP");
    expect(cols[8]).toBe("012345678901234");
    expect(cols[10]).toBe("2000000");
    expect(cols[11]).toBe("SKD");
    expect(cols[12]).toBe("SKD-009/2026");
  });

  it("validasi parameter month dan sheet", async () => {
    const s = await setup();
    expect((await api(s, "/reports/epph-2126?month=2026-13&sheet=21")).status).toBe(400);
    expect((await api(s, "/reports/epph-2126?month=2026-01&sheet=99")).status).toBe(400);
    expect((await api(s, "/reports/epph-2126")).status).toBe(400);
    expect((await api(s, "/reports/epph-2126.csv?month=01-2026&sheet=21")).status).toBe(400);
    expect((await api(s, "/reports/form-1721-vi?month=2026-00")).status).toBe(400);
    expect((await api(s, "/reports/form-1721-vi.csv")).status).toBe(400);
  });

  it("Formulir 1721-VI: daftar bukti potong PPh 21 non-final & PPh 26, mengecualikan final dan pegawai tetap", async () => {
    const s = await setup();
    // termasuk 1721-VI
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
      statusTaxExemption: "SKB",
      taxCertificate: "SKB-001/2026",
    });
    await makeWithholding(s, {
      date: "2026-01-16",
      counterpartName: "Dedi Konsultan",
      counterpartTin: "012345678901234",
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
      counterpartAddress: "Lisbon, Portugal",
      counterpartPassport: "P1234567",
      taxObjectCode: "27-100-01",
      taxObject: "Jasa konsultasi",
      grossAmount: "2000000",
      deemed: "50",
      rate: "20",
    });
    // dikecualikan: pegawai tetap (1721-A1) dan final (21-401-*)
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
    // RECEIVED bukan bukti potong yang kita terbitkan
    await makeWithholding(s, {
      date: "2026-01-20",
      type: "RECEIVED",
      counterpartName: "PT Klien Penyetor",
      counterpartTin: "012345678901239",
      taxObjectCode: "21-100-09",
      taxObject: "Jasa lain",
      grossAmount: "1000000",
      deemed: "100",
      rate: "5",
      revenueAccountId: s.acc("4100"),
    });
    // bulan berbeda tidak ikut
    await makeWithholding(s, {
      date: "2026-02-05",
      counterpartName: "Bulan Februari",
      counterpartTin: "012345678901240",
      taxObjectCode: "21-100-09",
      taxObject: "Jasa Februari",
      grossAmount: "3000000",
      deemed: "100",
      rate: "5",
    });

    const rep = await api(s, "/reports/form-1721-vi?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.company.signerType).toBe("NPWP");
    expect(rep.body.totals.count).toBe(3);
    expect(rep.body.totals.grossAmount).toBe("17000000.0000");
    expect(rep.body.totals.baseAmount).toBe("11000000.0000");
    expect(rep.body.totals.pphAmount).toBe("950000.0000");
    expect(rep.body.excluded).toEqual({ permanent: 1, final: 1 });
    expect(rep.body.rows.map((r: any) => r.name)).toEqual(["Citra Tenaga Ahli", "Dedi Konsultan", "John Foreign"]);

    const citra = rep.body.rows[0];
    expect(citra.number).toMatch(/^BP21-\d{6}$/);
    expect(citra.taxKind).toBe("PPh 21");
    expect(citra.objectCode).toBe("21-100-07");
    expect(citra.objectName).toBe("Tenaga Ahli");
    expect(citra.recipientType).toBe("NIK");
    expect(citra.nik).toBe("3171000000000123");
    expect(citra.address).toBe("Jl. Merdeka 1, Jakarta");
    expect(citra.baseAmount).toBe("5000000.0000");
    expect(citra.pphAmount).toBe("500000.0000");
    expect(citra.fasilitas).toBe("SKB");
    expect(citra.certificate).toBe("SKB-001/2026");

    const dedi = rep.body.rows[1];
    expect(dedi.recipientType).toBe("NPWP");
    expect(dedi.npwp).toBe("012345678901234");
    expect(dedi.fasilitas).toBe("N");

    const john = rep.body.rows[2];
    expect(john.taxKind).toBe("PPh 26");
    expect(john.objectCode).toBe("27-100-01");
    expect(john.tin).toBe("IE6340278W");
    expect(john.country).toBe("PRT");
    expect(john.passport).toBe("P1234567");
    expect(john.baseAmount).toBe("1000000.0000");
    expect(john.pphAmount).toBe("200000.0000");

    // CSV
    const csv = await api(s, "/reports/form-1721-vi.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain('filename="form-1721-vi-2026-01.csv"');
    const lines = csvLines(csv.text);
    expect(lines.length).toBe(4);
    expect(csvCols(lines[0]).length).toBe(19);
    expect(csvCols(lines[0])[0]).toBe("No");
    expect(csvCols(lines[0])[1]).toBe("Nomor Bukti Potong");
    expect(csvCols(lines[0])[4]).toBe("Jenis PPh");
    expect(csvCols(lines[0])[6]).toBe("Jenis Penghasilan");
    expect(csvCols(lines[0])[15]).toBe("PPh Dipotong");
    for (const l of lines) expect(csvCols(l).length).toBe(19);
    const citraCols = csvCols(lines.find((l) => l.includes("Citra Tenaga Ahli"))!);
    expect(citraCols[1]).toMatch(/^BP21-\d{6}$/);
    expect(citraCols[2]).toBe("15/01/2026");
    expect(citraCols[3]).toBe("2026-01");
    expect(citraCols[4]).toBe("PPh 21");
    expect(citraCols[5]).toBe("21-100-07");
    expect(citraCols[7]).toBe("NIK");
    expect(citraCols[8]).toBe("3171000000000123");
    expect(citraCols[11]).toBe("10000000");
    expect(citraCols[12]).toBe("50");
    expect(citraCols[13]).toBe("5000000");
    expect(citraCols[14]).toBe("10");
    expect(citraCols[15]).toBe("500000");
    expect(citraCols[16]).toBe("SKB");
    expect(citraCols[17]).toBe("SKB-001/2026");
    const johnCols = csvCols(lines.find((l) => l.includes("John Foreign"))!);
    expect(johnCols[4]).toBe("PPh 26");
    expect(johnCols[8]).toBe("IE6340278W");

    // bulan tanpa data → kosong tapi valid
    const empty = await api(s, "/reports/form-1721-vi?month=2026-03");
    expect(empty.status).toBe(200);
    expect(empty.body.totals.count).toBe(0);
    expect(empty.body.totals.pphAmount).toBe("0.0000");
    const emptyCsv = await api(s, "/reports/form-1721-vi.csv?month=2026-03");
    expect(csvLines(emptyCsv.text).length).toBe(1);
  });

  it("penandatangan memakai NIK bila NPWP perusahaan 16 digit; peringatan bila NPWP kosong", async () => {
    const s = await setup();
    await makeWithholding(s, {
      date: "2026-01-15",
      counterpartName: "Dedi Konsultan",
      counterpartTin: "012345678901234",
      taxObjectCode: "21-100-09",
      taxObject: "Imbalan bukan pegawai lainnya",
      grossAmount: "5000000",
      deemed: "100",
      rate: "5",
    });
    let upd = await api(s, "/settings", { npwp: "3171000000000099" }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    const repNik = await api(s, "/reports/epph-2126?month=2026-01&sheet=21");
    expect(repNik.status).toBe(200);
    expect(repNik.body.company.signerType).toBe("NIK");
    expect(repNik.body.company.signerNik).toBe("3171000000000099");
    expect(repNik.body.company.signerNpwp).toBe("");
    const csv = await api(s, "/reports/epph-2126.csv?month=2026-01&sheet=21");
    const cols = csvCols(csvLines(csv.text)[1]);
    expect(cols[8]).toBe("NIK");
    expect(cols[9]).toBe("");
    expect(cols[10]).toBe("3171000000000099");

    upd = await api(s, "/settings", { npwp: "" }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    const repEmpty = await api(s, "/reports/form-1721-vi?month=2026-01");
    expect(repEmpty.status).toBe(200);
    expect(repEmpty.body.company.signerType).toBe("");
    expect(repEmpty.body.warnings.some((w: string) => w.includes("NPWP penandatangan"))).toBe(true);
  });
});
