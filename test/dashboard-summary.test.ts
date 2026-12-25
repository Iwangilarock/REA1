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
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `dash${randomUUID()}@example.com`, password: "secret123", companyName: "Dashboard Ext" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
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
  await app?.close();
});

describe("Dashboard ringkasan penjualan/pembelian/pelanggan/stok menipis", () => {
  it("menghitung total penjualan & pembelian bulan berjalan, pelanggan teratas, stok menipis", async () => {
    const s = await setup();
    const item = await api(s, "/items", { code: "DSH-1", name: "Barang Dashboard", unit: "PCS", minQty: "5", sellingPrice: 10000 });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const si1 = await api(s, "/sales-invoices", {
      date: "2026-05-03",
      customerName: "Toko A",
      lines: [{ description: "Barang A", qty: "2", unitPrice: "10000", itemId: item.body.id }],
    });
    expect(si1.status, JSON.stringify(si1.body)).toBe(201);
    const si2 = await api(s, "/sales-invoices", {
      date: "2026-05-04",
      customerName: "Toko A",
      lines: [{ description: "Barang A", qty: "1", unitPrice: "30000", itemId: item.body.id }],
    });
    expect(si2.status, JSON.stringify(si2.body)).toBe(201);
    const si3 = await api(s, "/sales-invoices", {
      date: "2026-05-05",
      customerName: "Toko B",
      lines: [{ description: "Barang B", qty: "1", unitPrice: "15000", itemId: item.body.id }],
    });
    expect(si3.status, JSON.stringify(si3.body)).toBe(201);

    const pi = await api(s, "/purchase-invoices", {
      date: "2026-05-06",
      supplierName: "Sup X",
      lines: [{ description: "Bahan", qty: "1", unitPrice: "20000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);

    const r = await api(s, "/dashboard?asOf=2026-05-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.month.period).toBe("2026-05");
    expect(Number(r.body.month.salesTotal)).toBe(65000);
    expect(r.body.month.salesCount).toBe(3);
    expect(Number(r.body.month.purchaseTotal)).toBe(20000);
    expect(r.body.month.purchaseCount).toBe(1);

    expect(r.body.topCustomers).toHaveLength(2);
    expect(r.body.topCustomers[0].customerName).toBe("Toko A");
    expect(Number(r.body.topCustomers[0].total)).toBe(50000);
    expect(r.body.topCustomers[0].count).toBe(2);
    expect(r.body.topCustomers[1].customerName).toBe("Toko B");
    expect(Number(r.body.topCustomers[1].total)).toBe(15000);

    expect(r.body.lowStockCount).toBe(1);
    expect(r.body.lowStockItems).toHaveLength(1);
    expect(r.body.lowStockItems[0].code).toBe("DSH-1");
    expect(Number(r.body.lowStockItems[0].minQty)).toBe(5);
    expect(Number(r.body.lowStockItems[0].shortfall)).toBe(5);
  });
});
