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
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text };
}

let seq = 0;

async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f141-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F141 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const s = { token: reg.body.token as string, companyId: reg.body.company.id as string };
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
  const accounts = await api("/accounts");
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  const banks = await api("/bank-accounts");
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  return { api, acc, bankId: bank.id, ...s };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app?.close(); });

describe("F141 Pembayaran PPh Penjualan & Pembelian (PPh 23 dipotong vs setor)", () => {
  it("PPh 23 dipotong dari pemasok vs setoran SSP; PPh 23 dipotong pelanggan; CSV", async () => {
    const s = await setup();

    // PPh 23 yang kita potong dari pemasok (WITHHELD): 10.000.000 × 2% = 200.000
    const w = await s.api("/pph23-withholdings", {
      date: "2026-01-15", type: "WITHHELD", counterpartName: "PT Jasa", taxObject: "Jasa Konsultan",
      baseAmount: "10000000", rate: "2", expenseAccountId: s.acc("6200"), bankAccountId: s.bankId,
    });
    expect(w.status, JSON.stringify(w.body)).toBe(201);

    const before = await s.api("/reports/pph23-payments?month=2026-01");
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.type).toBe("PURCHASE");
    expect(before.body.rows.length).toBe(1);
    expect(before.body.rows[0].counterpartName).toBe("PT Jasa");
    expect(Number(before.body.rows[0].baseAmount)).toBe(10000000);
    expect(Number(before.body.rows[0].amount)).toBe(200000);
    expect(Number(before.body.totals.amount)).toBe(200000);
    expect(Number(before.body.totals.deposited)).toBe(0);
    expect(Number(before.body.totals.outstanding)).toBe(200000);
    expect(before.body.totals.status).toBe("KURANG SETOR");

    // Setoran PPh 23 masa 2026-01 (SSP) lewat tax_payments
    const pay = await s.api("/tax-payments", {
      date: "2026-02-10", taxKind: "PPH_23", period: "2026-01", paymentType: "SSP",
      amount: "200000", ntpn: "1234567890ABCDEF", bankAccountId: s.bankId,
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);

    const after = await s.api("/reports/pph23-payments?month=2026-01");
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect(Number(after.body.totals.deposited)).toBe(200000);
    expect(Number(after.body.totals.outstanding)).toBe(0);
    expect(after.body.totals.status).toBe("LUNAS");

    // PPh 23 dipotong pelanggan (RECEIVED)
    const r = await s.api("/pph23-withholdings", {
      date: "2026-01-20", type: "RECEIVED", counterpartName: "PT Pelanggan", taxObject: "Jasa",
      baseAmount: "5000000", rate: "2", bankAccountId: s.bankId,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);

    const sales = await s.api("/reports/pph23-payments?month=2026-01&type=SALES");
    expect(sales.status, JSON.stringify(sales.body)).toBe(200);
    expect(sales.body.type).toBe("SALES");
    expect(sales.body.rows.length).toBe(1);
    expect(sales.body.rows[0].counterpartName).toBe("PT Pelanggan");
    expect(Number(sales.body.rows[0].amount)).toBe(100000);
    expect(Number(sales.body.totals.deposited)).toBe(100000);
    expect(Number(sales.body.totals.outstanding)).toBe(0);
    expect(sales.body.totals.status).toBe("DIPOTONG PELANGGAN");

    // Bulan tanpa data
    const empty = await s.api("/reports/pph23-payments?month=2025-06");
    expect(empty.status, JSON.stringify(empty.body)).toBe(200);
    expect(empty.body.rows.length).toBe(0);

    // Validasi
    const badMonth = await s.api("/reports/pph23-payments?month=2026-13");
    expect(badMonth.status).toBe(400);
    const badType = await s.api("/reports/pph23-payments?month=2026-01&type=XX");
    expect(badType.status).toBe(400);

    // CSV
    const csv = await s.api("/reports/export?report=pph23-payments&month=2026-01");
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("PPh 23");
    expect(csv.text).toContain("PT Jasa");
    expect(csv.text).toContain("Jumlah");
    const csvSales = await s.api("/reports/export?report=pph23-payments&from=2026-01-01&type=SALES");
    expect(csvSales.status, csvSales.text).toBe(200);
    expect(csvSales.text).toContain("PT Pelanggan");
  });
});
