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
    body: { email: `spt${randomUUID()}@example.com`, password: "secret123", companyName: "SPT 1771 Co" },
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
  return { status: res.status, text: await res.text(), type: res.headers.get("content-type") ?? "" };
}

async function journal(s: Ctx, date: string, lines: { accountId: string; debit?: string; credit?: string }[]) {
  const r = await api(s, "/journals", { date, memo: "test", lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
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

describe("F49 SPT Tahunan PPh Badan (1771)", () => {
  it("menghitung laba komersial, koreksi fiskal, PKP, fasilitas 31E, kredit pajak, PPh 29/28A", async () => {
    const s = await setup();

    // Peredaran bruto 10 miliar, beban 4 miliar
    await journal(s, "2026-03-10", [
      { accountId: s.acc("1110"), debit: "10000000000" },
      { accountId: s.acc("4100"), credit: "10000000000" },
    ]);
    await journal(s, "2026-04-10", [
      { accountId: s.acc("6200"), debit: "4000000000" },
      { accountId: s.acc("1110"), credit: "4000000000" },
    ]);
    // Jurnal tahun lain tidak ikut
    await journal(s, "2027-01-05", [
      { accountId: s.acc("1110"), debit: "50000000" },
      { accountId: s.acc("4100"), credit: "50000000" },
    ]);

    // Kredit PPh 21 dari payroll TER (gross 10.000.000, beban gaji 6100)
    const emp = await api(s, "/employees", { name: "Budi", baseSalary: "10000000", allowance: "0", ptkpStatus: "TK/0" });
    expect(emp.status, JSON.stringify(emp.body)).toBe(201);
    const payroll = await api(s, "/payrolls", {
      employeeId: emp.body.id,
      date: "2026-01-31",
      period: "2026-01",
      bankAccountId: s.bankAccountId,
      calculation: "TER",
    });
    expect(payroll.status, JSON.stringify(payroll.body)).toBe(201);
    const pph21Withheld = payroll.body.pph21 as string;
    expect(Number(pph21Withheld)).toBeGreaterThan(0);

    // Laba komersial = 10.000.000.000 - 4.000.000.000 - 10.000.000 (gaji)
    const q =
      "/reports/pph-body-return?year=2026" +
      "&fiscalCorrectionPositive=100000000&fiscalCorrectionNegative=50000000" +
      "&compensationLoss=50000000&pph25Paid=500000000";
    const r = await api(s, q);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.year).toBe("2026");
    expect(r.body.from).toBe("2026-01-01");
    expect(r.body.to).toBe("2026-12-31");
    expect(r.body.revenue).toBe("10000000000.0000");
    expect(r.body.expense).toBe("4010000000.0000");
    expect(r.body.commercialProfit).toBe("5990000000.0000");
    expect(r.body.fiscalCorrectionPositive).toBe("100000000.0000");
    expect(r.body.fiscalCorrectionNegative).toBe("50000000.0000");
    expect(r.body.netoFiskal).toBe("6040000000.0000");
    expect(r.body.compensationLoss).toBe("50000000.0000");
    expect(r.body.pkp).toBe("5990000000.0000");
    expect(r.body.rate).toBe(22);
    // Fasilitas 31E: PKP fasilitas = 4,8 M / 10 M × 5.990.000.000 = 2.875.200.000
    expect(r.body.facilityApplied).toBe(true);
    expect(r.body.facilityPkp).toBe("2875200000.0000");
    // 11% × 2.875.200.000 + 22% × 3.114.800.000 = 316.272.000 + 685.256.000
    expect(r.body.taxPayable).toBe("1001528000.0000");
    expect(r.body.credits.pph21).toBe(pph21Withheld);
    expect(r.body.credits.pph23).toBe("0.0000");
    expect(r.body.credits.pph22).toBe("0.0000");
    expect(r.body.credits.pph25).toBe("500000000.0000");
    const totalCredits = Number(pph21Withheld) + 500000000;
    expect(r.body.credits.total).toBe(totalCredits.toFixed(4));
    expect(r.body.pph29).toBe((1001528000 - totalCredits).toFixed(4));
    expect(r.body.pph28a).toBe("0.0000");
    expect(r.body.status).toBe("KURANG_BAYAR");

    // Kredit PPh 23/22/24 diterima + PPh final diterima (bukan kredit)
    const p23 = await api(s, "/pph23-withholdings", {
      date: "2026-05-20",
      type: "RECEIVED",
      counterpartName: "PT Pelanggan",
      taxObject: "Jasa Perbaikan",
      baseAmount: "10000000",
      bankAccountId: s.bankAccountId,
    });
    expect(p23.status, JSON.stringify(p23.body)).toBe(201);
    expect(p23.body.amount).toBe("200000.0000");

    const p22 = await api(s, "/pph-final-withholdings", {
      date: "2026-06-20",
      taxKind: "PPH_22",
      type: "RECEIVED",
      counterpartName: "DJBC",
      taxObject: "Impor",
      baseAmount: "5000000",
      rate: "1.5",
      revenueAccountId: s.acc("4100"),
      bankAccountId: s.bankAccountId,
    });
    expect(p22.status, JSON.stringify(p22.body)).toBe(201);
    expect(p22.body.amount).toBe("75000.0000");

    const pfinal = await api(s, "/pph-final-withholdings", {
      date: "2026-07-20",
      taxKind: "PPH_4_2",
      type: "RECEIVED",
      counterpartName: "Bank XYZ",
      taxObject: "Bunga Deposito",
      baseAmount: "1000000",
      rate: "10",
      revenueAccountId: s.acc("4100"),
      bankAccountId: s.bankAccountId,
    });
    expect(pfinal.status, JSON.stringify(pfinal.body)).toBe(201);

    const r2 = await api(s, q);
    expect(r2.status).toBe(200);
    // Pendapatan bertambah 16.000.000 (PPh 23 10jt + PPh 22 5jt + PPh final 1jt)
    expect(r2.body.revenue).toBe("10016000000.0000");
    expect(r2.body.expense).toBe("4010000000.0000");
    expect(r2.body.commercialProfit).toBe("6006000000.0000");
    expect(r2.body.netoFiskal).toBe("6056000000.0000");
    expect(r2.body.pkp).toBe("6006000000.0000");
    expect(r2.body.credits.pph23).toBe("200000.0000");
    expect(r2.body.credits.pph22).toBe("75000.0000");
    expect(r2.body.credits.pph15).toBe("0.0000");
    expect(r2.body.credits.pph24).toBe("0.0000");
    expect(r2.body.pphFinalReceived).toBe("100000.0000");
    expect(r2.body.credits.total).toBe((Number(pph21Withheld) + 200000 + 75000 + 500000000).toFixed(4));
    // Fasilitas PKP = 4.800.000.000 × 6.006.000.000 / 10.016.000.000 → dibulatkan ke bawah
    expect(r2.body.facilityPkp).toBe("2878274760.3833");
    // PPh 29 = PPh terutang - total kredit
    expect(r2.body.pph29).toBe(
      (Number(r2.body.taxPayable) - (Number(pph21Withheld) + 200000 + 75000 + 500000000)).toFixed(4),
    );
    expect(r2.body.status).toBe("KURANG_BAYAR");

    // Tanpa fasilitas 31E → 22% × PKP
    const noFac = await api(s, q + "&facility=false");
    expect(noFac.status).toBe(200);
    expect(noFac.body.facilityApplied).toBe(false);
    expect(noFac.body.facilityPkp).toBe("0.0000");
    expect(noFac.body.taxPayable).toBe("1321320000.0000");

    // Lebih bayar (PPh 25 besar)
    const over = await api(s, "/reports/pph-body-return?year=2026&pph25Paid=2000000000");
    expect(over.status).toBe(200);
    expect(over.body.pph29).toBe("0.0000");
    expect(Number(over.body.pph28a)).toBeGreaterThan(0);
    expect(over.body.status).toBe("LEBIH_BAYAR");

    // Nihil (kredit = PPh terutang)
    const need = (Number(r2.body.taxPayable) - (Number(pph21Withheld) + 200000 + 75000)).toFixed(4);
    const nil2 = await api(s, `/reports/pph-body-return?year=2026&pph25Paid=${need}`);
    expect(nil2.status).toBe(200);
    expect(nil2.body.pph29).toBe("0.0000");
    expect(nil2.body.pph28a).toBe("0.0000");
    expect(nil2.body.status).toBe("NIHIL");

    // Tahun tanpa transaksi
    const empty = await api(s, "/reports/pph-body-return?year=2025");
    expect(empty.status).toBe(200);
    expect(empty.body.revenue).toBe("0.0000");
    expect(empty.body.pkp).toBe("0.0000");
    expect(empty.body.taxPayable).toBe("0.0000");
    expect(empty.body.status).toBe("NIHIL");

    // CSV
    const csv = await rawApi(s, q.replace("/reports/pph-body-return", "/reports/pph-body-return.csv"));
    expect(csv.status).toBe(200);
    expect(csv.type).toContain("text/csv");
    expect(csv.text.split(/\r?\n/)[0]).toBe("Uraian,Jumlah");
    expect(csv.text).toContain("Penghasilan Kena Pajak (dibulatkan ribuan),6006000000.0000");
    expect(csv.text).toContain("Status,KURANG_BAYAR");
  });

  it("validasi", async () => {
    const s = await setup();
    expect((await api(s, "/reports/pph-body-return")).status).toBe(400);
    expect((await api(s, "/reports/pph-body-return?year=26")).status).toBe(400);
    expect((await api(s, "/reports/pph-body-return?year=2026&fiscalCorrectionPositive=-1")).status).toBe(400);
    expect((await api(s, "/reports/pph-body-return?year=2026&compensationLoss=-5")).status).toBe(400);
    expect((await api(s, "/reports/pph-body-return?year=2026&pph25Paid=-5")).status).toBe(400);
    expect((await call("/api/v1/reports/pph-body-return?year=2026")).status).toBe(401);
  });
});
