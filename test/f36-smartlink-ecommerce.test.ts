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
    body: { email: `f36${randomUUID()}@example.com`, password: "secret123", companyName: "F36 SmartLink" },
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

describe("F36 SmartLink E-Commerce: webhook order + sinkronisasi stok", () => {
  it("menerima order webhook, dedupe externalId, potong stok, opsional buat sales order", async () => {
    const s = await setup();
    const wh = await api(s, "/warehouses", { name: "Gudang Utama" });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    const item = await api(s, "/items", { code: "SKU-1", name: "Kaos", unit: "PCS", sellingPrice: "50000", minQty: "2" });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const adj = await api(s, "/item-adjustments", {
      itemId: item.body.id, warehouseId: wh.body.id, date: "2026-06-01", qty: "10", unitCost: "30000",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const stockBefore = await api(s, "/smartlink/ecommerce/stock");
    expect(stockBefore.status, JSON.stringify(stockBefore.body)).toBe(200);
    expect(stockBefore.body.itemCount).toBe(1);
    expect(stockBefore.body.items[0]).toMatchObject({ sku: "SKU-1", unit: "PCS", stockQty: "10.0000", available: true });

    const order = await api(s, "/smartlink/ecommerce/orders", {
      channel: "Shopee",
      externalId: "SPE-1001",
      date: "2026-06-02",
      customerName: "Pembeli A",
      items: [{ sku: "SKU-1", qty: "3", unitPrice: "50000" }],
      deductStock: true,
      createSalesOrder: true,
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body).toMatchObject({
      externalId: "SPE-1001",
      channel: "Shopee",
      orderDate: "2026-06-02",
      customerName: "Pembeli A",
      total: "150000.0000",
      status: "ORDERED",
      stockDeducted: true,
    });
    expect(order.body.salesOrderId).toBeTruthy();

    const dup = await api(s, "/smartlink/ecommerce/orders", {
      channel: "Shopee",
      externalId: "SPE-1001",
      items: [{ sku: "SKU-1", qty: "1", unitPrice: "50000" }],
    });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Order already imported");

    const negQty = await api(s, "/smartlink/ecommerce/orders", {
      externalId: "SPE-1002",
      items: [{ sku: "SKU-1", qty: "0", unitPrice: "50000" }],
    });
    expect(negQty.status).toBe(400);
    const badSku = await api(s, "/smartlink/ecommerce/orders", {
      externalId: "SPE-1003",
      items: [{ sku: "NOPE", qty: "1", unitPrice: "50000" }],
    });
    expect(badSku.status).toBe(400);
    expect(badSku.body.message).toContain("Item not found for SKU NOPE");

    const stockAfter = await api(s, "/smartlink/ecommerce/stock");
    expect(stockAfter.body.items[0].stockQty).toBe("7.0000");

    const report = await api(s, "/reports/stock");
    expect(report.status).toBe(200);
    expect(JSON.stringify(report.body)).toContain("7");
  });

  it("menolak stok negatif bila preferensi negative_stock_allowed = false", async () => {
    const s = await setup();
    const wh = await api(s, "/warehouses", { name: "Gudang Utama" });
    expect(wh.status).toBe(201);
    const item = await api(s, "/items", { code: "SKU-N", name: "Topi", unit: "PCS", sellingPrice: "20000" });
    expect(item.status).toBe(201);
    const adj = await api(s, "/item-adjustments", {
      itemId: item.body.id, warehouseId: wh.body.id, date: "2026-06-01", qty: "2", unitCost: "10000",
    });
    expect(adj.status).toBe(201);

    const set = await api(s, "/settings", { negativeStockAllowed: false }, "PUT");
    expect(set.status, JSON.stringify(set.body)).toBe(200);

    const tooMuch = await api(s, "/smartlink/ecommerce/orders", {
      channel: "Tokopedia",
      externalId: "TPD-1",
      date: "2026-06-03",
      customerName: "Pembeli B",
      items: [{ sku: "SKU-N", qty: "5", unitPrice: "20000" }],
      deductStock: true,
    });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.message).toContain("Insufficient stock for SKU SKU-N");

    // order gagal tidak tersimpan → externalId sama bisa dipakai ulang dengan qty valid
    const ok = await api(s, "/smartlink/ecommerce/orders", {
      channel: "Tokopedia",
      externalId: "TPD-1",
      date: "2026-06-03",
      customerName: "Pembeli B",
      items: [{ sku: "SKU-N", qty: "2", unitPrice: "20000" }],
      deductStock: true,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.stockDeducted).toBe(true);
  });

  it("sync stok: mencatat snapshot dan daftar riwayat", async () => {
    const s = await setup();
    const wh = await api(s, "/warehouses", { name: "Gudang" });
    expect(wh.status).toBe(201);
    const i1 = await api(s, "/items", { code: "A1", name: "Barang A", unit: "PCS", sellingPrice: "10000" });
    const i2 = await api(s, "/items", { code: "A2", name: "Barang B", unit: "KG", sellingPrice: "25000" });
    expect(i1.status).toBe(201);
    expect(i2.status).toBe(201);
    const a1 = await api(s, "/item-adjustments", { itemId: i1.body.id, warehouseId: wh.body.id, date: "2026-06-01", qty: "4", unitCost: "5000" });
    const a2 = await api(s, "/item-adjustments", { itemId: i2.body.id, warehouseId: wh.body.id, date: "2026-06-01", qty: "6", unitCost: "15000" });
    expect(a1.status).toBe(201);
    expect(a2.status).toBe(201);

    const sync = await api(s, "/smartlink/ecommerce/stock/sync", { channel: "Shopee", memo: "Sinkron pagi" });
    expect(sync.status, JSON.stringify(sync.body)).toBe(201);
    expect(sync.body.channel).toBe("Shopee");
    expect(sync.body.itemCount).toBe(2);
    expect(sync.body.totalQty).toBe("10.0000");
    expect(sync.body.memo).toBe("Sinkron pagi");
    expect(sync.body.payload).toHaveLength(2);
    expect(sync.body.payload[0]).toMatchObject({ sku: "A1", stockQty: "4.0000", sellingPrice: "10000.0000" });

    const list = await api(s, "/smartlink/ecommerce/stock/syncs");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].id).toBe(sync.body.id);

    const noStock = await api(s, "/items", { code: "A3", name: "Barang Kosong", unit: "PCS", sellingPrice: "5000" });
    expect(noStock.status).toBe(201);
    const allStock = await api(s, "/smartlink/ecommerce/stock");
    expect(allStock.body.itemCount).toBe(3);
    const onlyAvail = await api(s, "/smartlink/ecommerce/stock?onlyAvailable=true");
    expect(onlyAvail.status).toBe(200);
    expect(onlyAvail.body.itemCount).toBe(2);
    expect(onlyAvail.body.items.map((x: any) => x.sku)).toEqual(["A1", "A2"]);
  });

  it("API token dapat dipakai untuk webhook order", async () => {
    const s = await setup();
    await api(s, "/warehouses", { name: "Gudang" });
    const item = await api(s, "/items", { code: "T1", name: "Barang T", unit: "PCS", sellingPrice: "10000" });
    expect(item.status).toBe(201);
    const tok = await api(s, "/api-tokens", { name: "Shopee Webhook" });
    expect(tok.status, JSON.stringify(tok.body)).toBe(201);
    expect(tok.body.token).toMatch(/^acr_/);

    const createdAt = await api(s, "/integrations/ecommerce/import", {
      orders: [{ externalId: "X-1", date: "2026-06-01", items: [{ sku: "T1", qty: "1", unitPrice: "10000" }] }],
    });
    expect(createdAt.status, JSON.stringify(createdAt.body)).toBe(201);

    const wh = await api(s, "/smartlink/ecommerce/orders", {
      channel: "Shopee",
      externalId: "X-2",
      date: "2026-06-02",
      customerName: "Pembeli Token",
      items: [{ sku: "T1", qty: "2", unitPrice: "10000" }],
    });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    expect(wh.body.status).toBe("IMPORTED");
    expect(wh.body.stockDeducted).toBe(false);
  });
});
