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

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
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
  bank: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f204${randomUUID()}@example.com`, password: "secret123", companyName: "F204 Auto PPh" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body,
      method: method ?? (body !== undefined ? "POST" : "GET"),
    });
  const banks = await api("/bank-accounts");
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, bank, api };
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await s.api("/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

async function makePurchaseInvoice(s: Ctx, amount = "10000000") {
  const r = await s.api("/purchase-invoices", {
    date: "2026-03-01",
    supplierName: "PT Vendor F204",
    lines: [{ description: "Jasa konsultasi", qty: 1, unitPrice: amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function makeSalesInvoice(s: Ctx, amount = "10000000") {
  const r = await s.api("/sales-invoices", {
    date: "2026-03-01",
    customerName: "PT Pelanggan F204",
    lines: [{ description: "Jasa F204", qty: 1, unitPrice: amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F204: hitung otomatis PPh 23/PPh 26 dari DPP x tarif", () => {
  it("pembayaran pembelian: DPP x tarif master PPh 23 (2%) dihitung otomatis", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, "10000000");
    const pay = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-05", amount: "10000000",
      withholdingBase: "10000000", withholdingNumber: "BP-AUTO-1", taxObject: "Jasa",
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.withholdingAmount).toBe("200000.0000");
    expect(pay.body.pph23WithholdingId).toBeTruthy();
    // Dr Utang 10jt; Cr Utang PPh 200rb; Cr Bank 9.8jt
    expect(await balanceOf(s, "1110")).toBe(-9800000);
    expect(await balanceOf(s, "2200")).toBe(-200000);
    expect(await balanceOf(s, "2100")).toBe(0);

    const wh = await s.api("/pph23-withholdings?type=WITHHELD&month=2026-03");
    const row = (wh.body.data as any[]).find((r) => r.id === pay.body.pph23WithholdingId);
    expect(row.amount).toBe("200000.0000");
    expect(row.rate).toBe("2.0000");
  });

  it("pembayaran pembelian PPh 26 (non-residen): tarif master 20% -> bukti potong BP26 di pph final withholding", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, "5000000");
    const pay = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-06", amount: "5000000",
      withholdingKind: "PPH_26", withholdingBase: "5000000", withholdingNumber: "BP26-1",
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.withholdingAmount).toBe("1000000.0000");
    expect(pay.body.pphFinalWithholdingId).toBeTruthy();
    expect(await balanceOf(s, "2200")).toBe(-1000000);
    expect(await balanceOf(s, "1110")).toBe(-4000000);

    const list = await s.api("/pph-final-withholdings?companyId=" + s.companyId + "&kind=PPH_26");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const row = (list.body.data as any[]).find((r) => r.id === pay.body.pphFinalWithholdingId);
    expect(row).toBeTruthy();
    expect(row.taxKind).toBe("PPH_26");
    expect(row.rate).toBe("20.0000");
    expect(row.amount).toBe("1000000.0000");
    expect(String(row.number)).toContain("BP26");
  });

  it("overrides: tarif P3B (10%) dioverride, withholdingAmount eksplisit menang atas withholdingBase", async () => {
    const s = await setup();
    const inv1 = await makePurchaseInvoice(s, "5000000");
    const p3b = await s.api("/purchase-payments", {
      invoiceId: inv1.id, bankAccountId: s.bank, date: "2026-03-07", amount: "5000000",
      withholdingKind: "PPH_26", withholdingBase: "5000000", withholdingRate: "10", withholdingNumber: "BP26-P3B",
    });
    expect(p3b.status, JSON.stringify(p3b.body)).toBe(201);
    expect(p3b.body.withholdingAmount).toBe("500000.0000");

    const inv2 = await makePurchaseInvoice(s, "10000000");
    const explicit = await s.api("/purchase-payments", {
      invoiceId: inv2.id, bankAccountId: s.bank, date: "2026-03-07", amount: "10000000",
      withholdingBase: "10000000", withholdingAmount: "150000", withholdingNumber: "BP-EXP",
    });
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(201);
    expect(explicit.body.withholdingAmount).toBe("150000.0000");
  });

  it("validasi: DPP <= 0, tarif di luar 0..100, bukti potong kosong -> 400", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, "10000000");
    const zeroBase = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-08", amount: "10000000",
      withholdingBase: "0", withholdingNumber: "BP-X",
    });
    expect(zeroBase.status).toBe(400);
    const badRate = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-08", amount: "10000000",
      withholdingBase: "10000000", withholdingRate: "150", withholdingNumber: "BP-X",
    });
    expect(badRate.status).toBe(400);
    const noNumber = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-08", amount: "10000000",
      withholdingBase: "10000000",
    });
    expect(noNumber.status).toBe(400);
  });

  it("penerimaan penjualan: PPh 23 dipotong pelanggan dihitung otomatis dari DPP x 2%", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "10000000");
    const rec = await s.api("/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-09", amount: "10000000",
      withholdingBase: "10000000", withholdingNumber: "BP-S-1", taxObject: "Jasa",
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expect(rec.body.withholdingAmount).toBe("200000.0000");
    expect(rec.body.pph23WithholdingId).toBeTruthy();
    const wh = await s.api("/pph23-withholdings?type=RECEIVED&month=2026-03");
    const row = (wh.body.data as any[]).find((r) => r.id === rec.body.pph23WithholdingId);
    expect(row.amount).toBe("200000.0000");
    expect(row.rate).toBe("2.0000");
  });
});
