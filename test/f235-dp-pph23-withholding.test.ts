import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";

let app: INestApplication;
let base: string;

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
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f235-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F235 DP PPh23" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const banks = await api("/bank-accounts");
  const bankId = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  expect(bankId, JSON.stringify(banks.body)).toBeTruthy();
  return { api, token, companyId, bankId };
}

async function balanceOf(api: (p: string, b?: unknown, m?: string) => Promise<{ status: number; body: any }>, code: string) {
  const tb = await api("/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => { if (app) await app.close(); });

describe("F235: Pemotongan PPh 23 atas uang muka", () => {
  it("DP pembelian: PPh 23 dipotong dari bank, utang PPh 23, bukti potong WITHHELD, void ikut membatalkan", async () => {
    const s = await setup();
    const vat = await s.api("/taxes", { code: "PPN11-IN-F235", name: "PPN 11% Masukan", kind: "PPN_IN", rate: "11" });
    expect(vat.status, JSON.stringify(vat.body)).toBe(201);
    const dp = await s.api("/purchase-down-payments", {
      date: "2026-12-05", supplierName: "PT Jasa F235", amount: "1000000", bankAccountId: s.bankId,
      taxId: vat.body.id, withholdingBase: "1000000", taxObjectCode: "24-104-03", taxObject: "Jasa Konsultan",
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    expect(dp.body.taxAmount).toBe("110000.0000");
    expect(dp.body.withholdingAmount).toBe("20000.0000");
    expect(dp.body.withholdingNumber).toBe(`BP23-${dp.body.number}`);
    expect(dp.body.pph23WithholdingId).toBeTruthy();
    expect(dp.body.total).toBe("1110000.0000");
    expect(await balanceOf(s.api, "1250")).toBe(1000000);
    expect(await balanceOf(s.api, "1150")).toBe(110000);
    expect(await balanceOf(s.api, "2200")).toBe(-20000);
    expect(await balanceOf(s.api, "1110")).toBe(-1090000);

    const bupot = await s.api(`/pph23-withholdings/${dp.body.pph23WithholdingId}`);
    expect(bupot.status, JSON.stringify(bupot.body)).toBe(200);
    expect(bupot.body.type).toBe("WITHHELD");
    expect(bupot.body.sourceType).toBe("PURCHASE_DOWN_PAYMENT");
    expect(bupot.body.amount).toBe("20000.0000");
    expect(bupot.body.taxObjectCode).toBe("24-104-03");

    const list = await s.api("/purchase-down-payments");
    const row = (list.body.data as any[]).find((r) => r.id === dp.body.id);
    expect(row.withholdingAmount).toBe("20000.0000");

    const vd = await s.api(`/purchase-down-payments/${dp.body.id}/void`, {});
    expect(vd.status, JSON.stringify(vd.body)).toBe(201);
    const after = await s.api(`/pph23-withholdings/${dp.body.pph23WithholdingId}`);
    expect(after.body.status).toBe("VOID");
  });

  it("DP penjualan: PPh 23 dipotong pelanggan → PPh 23 dibayar dimuka, bukti potong RECEIVED", async () => {
    const s = await setup();
    const dp = await s.api("/sales-down-payments", {
      date: "2026-12-06", customerName: "PT Pelanggan F235", amount: "2000000", bankAccountId: s.bankId,
      withholdingBase: "2000000", withholdingRate: "2", taxObjectCode: "24-104-01",
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    expect(dp.body.withholdingAmount).toBe("40000.0000");
    expect(await balanceOf(s.api, "2130")).toBe(-2000000);
    expect(await balanceOf(s.api, "1160")).toBe(40000);
    expect(await balanceOf(s.api, "1110")).toBe(1960000);
    const bupot = await s.api(`/pph23-withholdings/${dp.body.pph23WithholdingId}`);
    expect(bupot.body.type).toBe("RECEIVED");
    expect(bupot.body.sourceType).toBe("SALES_DOWN_PAYMENT");
    expect(bupot.body.rate).toBe("2.0000");
  });

  it("validasi: withholding pada DP non-tunai, nominal ≥ total, tarif salah, basis ≤ 0 → 400", async () => {
    const s = await setup();
    const nonCash = await s.api("/purchase-down-payments", {
      date: "2026-12-05", supplierName: "PT X F235", amount: "100000", opening: true, withholdingAmount: "2000",
    });
    expect(nonCash.status).toBe(400);
    const tooMuch = await s.api("/purchase-down-payments", {
      date: "2026-12-05", supplierName: "PT X F235", amount: "100000", bankAccountId: s.bankId, withholdingAmount: "100000",
    });
    expect(tooMuch.status).toBe(400);
    const badRate = await s.api("/purchase-down-payments", {
      date: "2026-12-05", supplierName: "PT X F235", amount: "100000", bankAccountId: s.bankId,
      withholdingBase: "100000", withholdingRate: "150",
    });
    expect(badRate.status).toBe(400);
    const badBase = await s.api("/sales-down-payments", {
      date: "2026-12-05", customerName: "PT Y F235", amount: "100000", bankAccountId: s.bankId, withholdingBase: "0",
    });
    expect(badBase.status).toBe(400);
  });
});
