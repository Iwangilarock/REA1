import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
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
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any; text: string; headers: Headers }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f219${randomUUID()}@example.com`, password: "secret123", companyName: "F219 Rekap 1721" },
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
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { token, companyId, bankAccountId: bank.id, acc, api };
}

async function makeEmployee(s: Ctx, name: string, npwp: string) {
  const r = await s.api("/employees", { name, baseSalary: "15000000", allowance: "0", ptkpStatus: "TK/0", npwp });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}

async function makePayroll(s: Ctx, employeeId: string, period: string) {
  const r = await s.api("/payrolls", {
    employeeId, date: `${period}-28`, period, bankAccountId: s.bankAccountId, calculation: "ANNUAL",
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

async function makeWh(s: Ctx, extra: Record<string, unknown>) {
  const r = await s.api("/pph21-withholdings", {
    type: "WITHHELD", taxKind: "PPH_21", deemed: "100",
    expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

function csvLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.length > 0);
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F219: Rekap bukti potong PPh 21 tahunan (Formulir 1721)", () => {
  it("mengklasifikasikan A1/A2/II/III, mengecualikan VOID & tahun lain, total per formulir, dan CSV", async () => {
    const s = await setup();
    const ani = await makeEmployee(s, "Ani Tetap", "012345678901234");
    const p1 = await makePayroll(s, ani.id, "2026-01");
    const p2 = await makePayroll(s, ani.id, "2026-02");
    const payPph = Number(p1.pph21) + Number(p2.pph21);
    await makePayroll(s, ani.id, "2025-12"); // tahun lain, tidak masuk rekap 2026

    const a1 = await makeWh(s, {
      date: "2026-03-10", counterpartName: "Dewi Pegawai Tetap", counterpartTin: "012345678901235",
      taxObjectCode: "21-100-01", taxObject: "Pegawai tetap", grossAmount: "5000000", rate: "5",
    });
    await makeWh(s, {
      date: "2026-04-10", counterpartName: "Purnomo Pensiunan", counterpartTin: "3171000000000011",
      taxObjectCode: "21-100-02", taxObject: "Pensiun berkala", grossAmount: "4000000", rate: "5",
    });
    await makeWh(s, {
      date: "2026-05-10", counterpartName: "Citra Tenaga Ahli", counterpartTin: "3171000000000123",
      taxObjectCode: "21-100-07", taxObject: "Imbalan jasa tenaga ahli", grossAmount: "10000000", deemed: "50", rate: "10",
    });
    await makeWh(s, {
      date: "2026-06-10", taxKind: "PPH_26", counterpartName: "John Foreign", counterpartTin: "FOREIGN001",
      counterpartCountry: "SG", taxObjectCode: "26-101-01", taxObject: "Dividen", grossAmount: "10000000", rate: "20",
    });
    await makeWh(s, {
      date: "2026-07-10", counterpartName: "Boni Pesangon", counterpartTin: "3171000000000099",
      taxObjectCode: "21-401-01", taxObject: "Uang pesangon", grossAmount: "50000000", rate: "5",
    });
    const voided = await makeWh(s, {
      date: "2026-08-10", counterpartName: "Void Orang", counterpartTin: "3171000000000077",
      taxObjectCode: "21-100-07", taxObject: "Imbalan jasa", grossAmount: "2000000", deemed: "50", rate: "10",
    });
    const v = await s.api(`/pph21-withholdings/${voided.id}/void`, {}, "POST");
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    await makeWh(s, {
      date: "2025-11-10", counterpartName: "Lama Tenaga Ahli", counterpartTin: "3171000000000088",
      taxObjectCode: "21-100-07", taxObject: "Imbalan jasa", grossAmount: "1000000", deemed: "50", rate: "10",
    });

    const r = await s.api("/reports/pph21-1721-recap?year=2026");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.year).toBe("2026");
    // 1 payroll (Ani) + 5 withholding POSTED 2026 (voided & 2025 excluded)
    expect(r.body.count).toBe(6);
    const forms = r.body.rows.map((x: any) => `${x.form}:${x.name}`);
    expect(forms).toContain("1721-A1:Ani Tetap");
    expect(forms).toContain("1721-A1:Dewi Pegawai Tetap");
    expect(forms).toContain("1721-A2:Purnomo Pensiunan");
    expect(forms).toContain("1721-II:Citra Tenaga Ahli");
    expect(forms).toContain("1721-II:John Foreign");
    expect(forms).toContain("1721-III:Boni Pesangon");
    expect(forms.some((f: string) => f.includes("Void Orang") || f.includes("Lama Tenaga Ahli"))).toBe(false);

    expect(r.body.byForm["1721-A1"].count).toBe(2);
    expect(r.body.byForm["1721-A2"].count).toBe(1);
    expect(r.body.byForm["1721-II"].count).toBe(2);
    expect(r.body.byForm["1721-III"].count).toBe(1);
    // A1 = payroll Ani (2 bulan) + withholding 5.000.000 x 5% = 250.000
    expect(r.body.byForm["1721-A1"].pphAmount).toBe(`${(payPph + 250000).toFixed(4)}`);
    const citra = r.body.rows.find((x: any) => x.name === "Citra Tenaga Ahli");
    expect(citra.number).toBeTruthy();
    expect(citra.grossAmount).toBe("10000000.0000");
    expect(citra.pphAmount).toBe("500000.0000");
    const aniRow = r.body.rows.find((x: any) => x.name === "Ani Tetap");
    expect(aniRow.source).toBe("PAYROLL");
    expect(aniRow.number).toBe("");
    expect(aniRow.identityType).toBe("NPWP");

    const bad = await s.api("/reports/pph21-1721-recap?year=26");
    expect(bad.status).toBe(400);

    const csv = await s.api("/reports/pph21-1721-recap.csv?year=2026");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-disposition")).toContain("rekap-bukti-potong-1721-2026.csv");
    const lines = csvLines(csv.text);
    expect(lines[0]).toBe(
      "No,Formulir,Sumber,Nomor Bukti Potong,Tanggal,Jenis Identitas,NPWP/NIK,Nama Penerima,PTKP,Kode Objek Pajak,Jenis Penghasilan,Penghasilan Bruto,Tarif (%),PPh Dipotong",
    );
    expect(lines.some((l) => l.startsWith("2,1721-A1,WITHHOLDING,") || l.includes("Dewi Pegawai Tetap"))).toBe(true);
    expect(lines.some((l) => l.includes("TOTAL 1721-A1"))).toBe(true);
    expect(lines.some((l) => l.includes("TOTAL 1721-III"))).toBe(true);
    expect(lines[lines.length - 1]).toContain("6 bukti potong");
  });
});
