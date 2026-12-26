import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base: string;

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx { token: string; companyId: string; bank: string; itemId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f57${randomUUID()}@example.com`, password: "secret123", companyName: "F57 Sales Invoice" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  const item = await call("/api/v1/items", {
    token, companyId, body: { code: "BRG-57", name: "Barang F57", unit: "PCS", sellingPrice: "100000" },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  return { token, companyId, bank, itemId: item.body.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const row = ((tb.body.lines ?? []) as any[]).find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => { await app.close(); });

describe("F57 faktur penjualan: diskon bertingkat, PPh 23, valas", () => {
  it("diskon bertingkat diterapkan berurutan di atas diskon header", async () => {
    const s = await setup();
    const r = await api(s, "/sales-invoices", {
      date: "2026-03-01",
      customerName: "PT Pelanggan F57",
      discountAmount: "0",
      discountTiers: ["10", "5"],
      taxAmount: "18810",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "200000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(Number(r.body.total)).toBe(171000);       // 200000 -10% -5%
    expect(r.body.discountAmount).toBe("29000.0000");
    expect(r.body.taxAmount).toBe("18810.0000");
    expect(Number(r.body.totalReceivable)).toBe(189810);
    const d = await api(s, `/sales-invoices/${r.body.id}`);
    expect(d.body.discount_amount).toBe("29000.0000");
    expect(d.body.tax_amount).toBe("18810.0000");
  });

  it("PPh 23 dipotong: piutang = total + PPN - PPh 23, jurnal berimbang", async () => {
    const s = await setup();
    const r = await api(s, "/sales-invoices", {
      date: "2026-03-02",
      customerName: "PT Pelanggan WHT",
      withholdingAmount: "3420",
      withholdingNumber: "BUPOT-001",
      lines: [{ itemId: s.itemId, description: "Jasa", qty: 1, unitPrice: "171000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.total).toBe("171000.0000");
    expect(r.body.withholdingAmount).toBe("3420.0000");
    expect(r.body.totalReceivable).toBe("167580.0000");
    // AR 1200 naik 167580, kredit pendapatan 171000, debit PPh 23 dimuka 1160 3420
    expect(await balanceOf(s, "1200")).toBeCloseTo(167580, 0);
    expect(await balanceOf(s, "1160")).toBeCloseTo(3420, 0);
    // tanpa withholdingNumber ditolak
    const bad = await api(s, "/sales-invoices", {
      date: "2026-03-02", customerName: "PT X", withholdingAmount: "100",
      lines: [{ itemId: s.itemId, description: "Jasa", qty: 1, unitPrice: "1000" }],
    });
    expect(bad.status).toBe(400);
  });

  it("valas: nominal asli disimpan, jurnal dikonversi ke IDR", async () => {
    const s = await setup();
    const r = await api(s, "/sales-invoices", {
      date: "2026-03-03",
      customerName: "PT Pelanggan USD",
      currencyCode: "USD",
      exchangeRate: "15000",
      taxAmount: "100",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "1000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.currencyCode).toBe("USD");
    expect(r.body.foreignTotal).toBe("1000.0000");
    expect(r.body.total).toBe("15000000.0000");
    expect(Number(r.body.taxAmount)).toBe(1500000);
    // tanpa kurs ditolak
    const bad = await api(s, "/sales-invoices", {
      date: "2026-03-03", customerName: "PT X", currencyCode: "USD",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "1000" }],
    });
    expect(bad.status).toBe(400);
    // sisa piutang dikonversi; penerimaan USD mengurangi sisa dengan basis IDR
    const rc = await api(s, "/sales-receipts", {
      invoiceId: r.body.id, bankAccountId: s.bank, date: "2026-03-04",
      amount: "500", currencyCode: "USD", exchangeRate: "15000",
    });
    expect(rc.status, JSON.stringify(rc.body)).toBe(201);
    const d = await api(s, `/sales-invoices/${r.body.id}`);
    expect(Number(d.body.remaining)).toBe(9000000); // 16,500,000 - 7,500,000
  });

  it("diskon bertingkat melebihi total ditolak", async () => {
    const s = await setup();
    const bad = await api(s, "/sales-invoices", {
      date: "2026-03-04", customerName: "PT X",
      discountTiers: ["101"],
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "1000" }],
    });
    expect(bad.status).toBe(400);
  });
});
