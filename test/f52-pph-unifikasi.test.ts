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
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  acc: (code: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `un${randomUUID()}@example.com`, password: "secret123", companyName: "Unifikasi Co" },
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

async function rawApi(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return {
    status: res.status,
    text: await res.text(),
    type: res.headers.get("content-type") ?? "",
    disposition: res.headers.get("content-disposition") ?? "",
  };
}

async function seedMonth(s: Ctx) {
  const settings = await api(s, "/settings", { npwp: "98.765.432.1-098.000" }, "PUT");
  expect(settings.status, JSON.stringify(settings.body)).toBe(200);

  const contact = await api(s, "/contacts", {
    type: "BOTH",
    code: `C-${randomUUID().slice(0, 8)}`,
    name: "PT Jasa Konsultan",
    npwp: "01.234.567.8-901.000",
    address: "Jl. Sudirman No. 1",
    phone: "08123456789",
  });
  expect(contact.status, JSON.stringify(contact.body)).toBe(201);
  const contactId = contact.body.id as string;

  const emp = await api(s, "/employees", { name: "Budi", baseSalary: "10000000", allowance: "0", ptkpStatus: "TK/0" });
  expect(emp.status, JSON.stringify(emp.body)).toBe(201);
  const payroll = await api(s, "/payrolls", {
    employeeId: emp.body.id,
    date: "2026-01-31",
    period: "2026-01",
    bankAccountId: s.bankAccountId,
    gross: "10000000",
  });
  expect(payroll.status, JSON.stringify(payroll.body)).toBe(201);

  const p23 = await api(s, "/pph23-withholdings", {
    date: "2026-01-15",
    type: "WITHHELD",
    counterpartName: "PT Jasa Konsultan",
    contactId,
    taxObject: "23-100-01",
    baseAmount: "10000000",
    rate: "2",
    expenseAccountId: s.acc("6200"),
    bankAccountId: s.bankAccountId,
  });
  expect(p23.status, JSON.stringify(p23.body)).toBe(201);

  const p23r = await api(s, "/pph23-withholdings", {
    date: "2026-01-20",
    type: "RECEIVED",
    counterpartName: "PT Pelanggan",
    taxObject: "Jasa Perbaikan",
    baseAmount: "5000000",
    rate: "2",
    bankAccountId: s.bankAccountId,
  });
  expect(p23r.status, JSON.stringify(p23r.body)).toBe(201);

  const p42 = await api(s, "/pph-final-withholdings", {
    date: "2026-01-18",
    taxKind: "PPH_4_2",
    type: "WITHHELD",
    counterpartName: "PT Jasa Konsultan",
    contactId,
    taxObject: "Sewa Tanah dan/atau Bangunan",
    baseAmount: "1000000",
    rate: "10",
    expenseAccountId: s.acc("6200"),
    bankAccountId: s.bankAccountId,
  });
  expect(p42.status, JSON.stringify(p42.body)).toBe(201);

  const pfr = await api(s, "/pph-final-withholdings", {
    date: "2026-01-25",
    taxKind: "PPH_FINAL",
    type: "RECEIVED",
    counterpartName: "Bank XYZ",
    taxObject: "Bunga Deposito",
    baseAmount: "500000",
    rate: "20",
    revenueAccountId: s.acc("4100"),
    bankAccountId: s.bankAccountId,
  });
  expect(pfr.status, JSON.stringify(pfr.body)).toBe(201);

  return { contactId, payroll: payroll.body, p23: p23.body, p42: p42.body };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F52 SPT Masa PPh Unifikasi & e-Bupot Unifikasi", () => {
  it("GET /reports/pph-unifikasi merangkum PPh 21, PPh 23, PPh Final per bulan", async () => {
    const s = await setup();
    const seeded = await seedMonth(s);

    const rep = await api(s, "/reports/pph-unifikasi?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.form).toBe("SPT MASA PPh UNIFIKASI");
    expect(rep.body.month).toBe("2026-01");

    expect(rep.body.pph21.count).toBe(1);
    expect(rep.body.pph21.baseAmount).toBe("10000000.0000");
    expect(rep.body.pph21.amount).toBe(seeded.payroll.pph21);

    expect(rep.body.pph23.withheld.count).toBe(1);
    expect(rep.body.pph23.withheld.baseAmount).toBe("10000000.0000");
    expect(rep.body.pph23.withheld.amount).toBe("200000.0000");
    expect(rep.body.pph23.received.count).toBe(1);
    expect(rep.body.pph23.received.baseAmount).toBe("5000000.0000");
    expect(rep.body.pph23.received.amount).toBe("100000.0000");

    expect(rep.body.pphFinal.withheld.count).toBe(1);
    expect(rep.body.pphFinal.withheld.baseAmount).toBe("1000000.0000");
    expect(rep.body.pphFinal.withheld.amount).toBe("100000.0000");
    expect(rep.body.pphFinal.withheld.byKind).toEqual([
      { taxKind: "PPH_4_2", label: "PPh Pasal 4 ayat (2)", count: 1, baseAmount: "1000000.0000", amount: "100000.0000" },
    ]);
    expect(rep.body.pphFinal.received.amount).toBe("100000.0000");
    expect(rep.body.pphFinal.received.byKind).toEqual([
      { taxKind: "PPH_FINAL", label: "PPh Final", count: 1, baseAmount: "500000.0000", amount: "100000.0000" },
    ]);

    expect(rep.body.total.withheld.count).toBe(3);
    expect(rep.body.total.withheld.baseAmount).toBe("21000000.0000");
    expect(rep.body.total.withheld.amount).toBe(decAdd([seeded.payroll.pph21, "200000.0000", "100000.0000"]));
    expect(rep.body.total.received.count).toBe(2);
    expect(rep.body.total.received.amount).toBe("200000.0000");
    expect(rep.body.total.amount).toBe(decAdd([seeded.payroll.pph21, "200000.0000", "100000.0000", "200000.0000"]));

    // Bulan lain kosong
    const feb = await api(s, "/reports/pph-unifikasi?month=2026-02");
    expect(feb.status).toBe(200);
    expect(feb.body.total.count).toBe(0);
    expect(feb.body.total.amount).toBe("0.0000");

    const bad = await api(s, "/reports/pph-unifikasi?month=2026-1");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("month must be YYYY-MM");

    const unauth = await call("/api/v1/reports/pph-unifikasi");
    expect(unauth.status).toBe(401);
  });

  it("GET /reports/pph-unifikasi.csv mengeluarkan CSV SPT dengan header dan total", async () => {
    const s = await setup();
    await seedMonth(s);

    const csv = await rawApi(s, "/reports/pph-unifikasi.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.type).toContain("text/csv");
    expect(csv.disposition).toContain("pph-unifikasi-2026-01.csv");
    const lines = csv.text.split(/\r?\n/);
    expect(lines[0]).toBe("Bulan,Jenis Pajak,Jenis,Jumlah,Dasar,PPh");
    expect(lines.some((l) => l.startsWith("2026-01,PPh 21,WITHHELD,1,10000000.0000,"))).toBe(true);
    expect(lines.some((l) => l.startsWith("2026-01,PPh 23,WITHHELD,1,10000000.0000,200000.0000"))).toBe(true);
    expect(lines.some((l) => l.startsWith("2026-01,PPh Pasal 4 ayat (2),WITHHELD,1,1000000.0000,100000.0000"))).toBe(true);
    const totalLine = lines.find((l) => l.startsWith("2026-01,TOTAL,ALL,"))!;
    expect(totalLine).toBeTruthy();
    expect(totalLine).toContain(",5,26500000.0000,");
  });

  it("GET /reports/pph-unifikasi-bupot merangkum bukti potong PPh 23 dan PPh Final", async () => {
    const s = await setup();
    await seedMonth(s);

    const rep = await api(s, "/reports/pph-unifikasi-bupot?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.company.name).toBe("Unifikasi Co");
    expect(rep.body.company.npwp).toBe("98.765.432.1-098.000");
    expect(rep.body.rows.length).toBe(2);

    const p23 = rep.body.rows.find((r: any) => r.source === "PPH23");
    expect(p23.number).toMatch(/^BP23-\d{6}$/);
    expect(p23.date).toBe("2026-01-15");
    expect(p23.counterpartName).toBe("PT Jasa Konsultan");
    expect(p23.npwp).toBe("01.234.567.8-901.000");
    expect(p23.address).toBe("Jl. Sudirman No. 1");
    expect(p23.phone).toBe("08123456789");
    expect(p23.objectCode).toBe("23-100-01");
    expect(p23.baseAmount).toBe("10000000.0000");
    expect(p23.amount).toBe("200000.0000");

    const pf = rep.body.rows.find((r: any) => r.source === "PPH_4_2");
    expect(pf.number).toMatch(/^BP42-\d{6}$/);
    expect(pf.objectCode).toBe("");

    expect(rep.body.total.count).toBe(2);
    expect(rep.body.total.baseAmount).toBe("11000000.0000");
    expect(rep.body.total.amount).toBe("300000.0000");

    const bad = await api(s, "/reports/pph-unifikasi-bupot?month=abc");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("month must be YYYY-MM");
  });

  it("GET /reports/pph-unifikasi-bupot.csv mengeluarkan 20 kolom e-Bupot Unifikasi", async () => {
    const s = await setup();
    await seedMonth(s);

    const csv = await rawApi(s, "/reports/pph-unifikasi-bupot.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.type).toContain("text/csv");
    expect(csv.disposition).toContain("e-bupot-unifikasi-2026-01.csv");
    const lines = csv.text.split(/\r?\n/);
    const header = lines[0].split(",");
    expect(header.length).toBe(20);
    expect(header[0]).toBe("No");
    expect(header[1]).toBe("Tgl Pemotongan (dd/MM/yyyy)");
    expect(header[2]).toBe("Penerima Penghasilan? (NPWP/NIK)");
    expect(header[8]).toBe("Kode Objek Pajak");
    expect(header[18]).toBe("Penghasilan Bruto");
    expect(lines.length).toBe(4); // header + 2 baris + trailing newline

    // Baris pertama: PPh 23 (BP23) tanggal 15 Jan
    expect(lines[1]).toBe(
      "1,15/01/2026,NPWP,012345678901000,,PT Jasa Konsultan,,08123456789,23-100-01,,,Jl. Sudirman No. 1,,,NPWP,987654321098000,,Unifikasi Co,10000000.0000,N",
    );
    // Baris kedua: PPh Final BP42 tanggal 18 Jan, tanpa NPWP -> NIK
    expect(lines[2]).toBe(
      "2,18/01/2026,NPWP,012345678901000,,PT Jasa Konsultan,,08123456789,,,,Jl. Sudirman No. 1,,,NPWP,987654321098000,,Unifikasi Co,1000000.0000,N",
    );
  });
});

function decAdd(values: string[]): string {
  const total = values.reduce((sum, v) => sum + Math.round(Number(v) * 10000), 0);
  return `${Math.floor(total / 10000)}.${String(total % 10000).padStart(4, "0")}`;
}
