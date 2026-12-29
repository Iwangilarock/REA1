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
    /* non-json (CSV) */
  }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f162${randomUUID()}@example.com`, password: "secret123", companyName: "Pemeriksaan Rekonsiliasi Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function makeItems(s: { token: string; companyId: string }, code: string) {
  const r = await call("/api/v1/items", {
    token: s.token, companyId: s.companyId,
    body: { code, name: `Barang ${code}`, unit: "PCS", sellingPrice: "1500" },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function makeWarehouse(s: { token: string; companyId: string }, name: string) {
  const r = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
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

describe("F162: laporan pemeriksaan rekonsiliasi", () => {
  it("selisih saldo akun persediaan dengan nilai barang", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s, "Gudang Utama");
    const item = await makeItems(s, "PR1");

    const adj = await call("/api/v1/item-adjustments", {
      token: s.token, companyId: s.companyId,
      body: { itemId: item.id, warehouseId: wh.id, date: "2026-09-01", qty: "10", unitCost: "1000" },
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const r = await call("/api/v1/reports/inventory-account-check?asOf=2026-09-30", { token: s.token, companyId: s.companyId });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.account.code).toBe("1300");
    expect(r.body.account.balance).toBe("10000.0000");
    expect(r.body.totals.itemValue).toBe("10000.0000");
    expect(r.body.totals.difference).toBe("0.0000");
    expect(r.body.totals.balanced).toBe(true);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].qty).toBe("10.0000");
    expect(r.body.rows[0].value).toBe("10000.0000");

    const before = await call("/api/v1/reports/inventory-account-check?asOf=2026-08-31", { token: s.token, companyId: s.companyId });
    expect(before.status).toBe(200);
    expect(before.body.totals.itemValue).toBe("0.0000");
    expect(before.body.totals.accountBalance).toBe("0.0000");

    const bad = await call("/api/v1/reports/inventory-account-check?asOf=2026-13-99", { token: s.token, companyId: s.companyId });
    expect(bad.status).toBe(400);

    const csv = await call("/api/v1/reports/export?report=inventory-account-check&asOf=2026-09-30", { token: s.token, companyId: s.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Kode Item,Nama Item,Satuan,Qty,Nilai Barang");
    expect(csv.text).toContain("PR1");
    expect(csv.text).toContain("Selisih");
  });

  it("selisih akun pembelian belum tertagih", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s, "Gudang Beli");
    const item = await makeItems(s, "PB1");

    const po = await call("/api/v1/purchase-orders", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-09-01", supplierName: "Pemasok PB", lines: [{ description: "Barang PB1", qty: "10", unitPrice: "100", itemId: item.id }] },
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    const poDetail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
    const poLine = (poDetail.body.lines as any[])[0];

    const gr = await call("/api/v1/goods-receipts", {
      token: s.token, companyId: s.companyId,
      body: { poId: po.body.id, date: "2026-09-01", lines: [{ poLineId: poLine.id, qty: "5", warehouseId: wh.id }] },
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    const pre = await call("/api/v1/reports/unbilled-purchase-check?asOf=2026-09-03", { token: s.token, companyId: s.companyId });
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);
    expect(pre.body.account.code).toBe("2150");
    expect(pre.body.totals.received).toBe("500.0000");
    expect(pre.body.totals.invoiced).toBe("0.0000");
    expect(pre.body.totals.unbilled).toBe("500.0000");
    expect(pre.body.totals.accountBalance).toBe("500.0000");
    expect(pre.body.totals.difference).toBe("0.0000");
    expect(pre.body.totals.balanced).toBe(true);
    expect(pre.body.rows.length).toBe(1);

    const inv = await call("/api/v1/purchase-invoices", {
      token: s.token, companyId: s.companyId,
      body: {
        date: "2026-09-05", supplierName: "Pemasok PB", poId: po.body.id, taxAmount: "0",
        lines: [{ description: "Barang PB1", qty: "5", unitPrice: "100", itemId: item.id }],
      },
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    const post = await call("/api/v1/reports/unbilled-purchase-check?asOf=2026-09-30", { token: s.token, companyId: s.companyId });
    expect(post.status, JSON.stringify(post.body)).toBe(200);
    expect(post.body.totals.received).toBe("500.0000");
    expect(post.body.totals.unbilled).toBe("0.0000");
    expect(post.body.totals.accountBalance).toBe("0.0000");
    expect(post.body.totals.difference).toBe("0.0000");
    expect(post.body.totals.balanced).toBe(true);

    const csv = await call("/api/v1/reports/export?report=unbilled-purchase-check&asOf=2026-09-03", { token: s.token, companyId: s.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Nomor PO,Pemasok,Diterima,Tertagih,Belum Tertagih");
    expect(csv.text).toContain("Saldo Akun Pembelian Belum Tertagih");
  });

  it("perbedaan persediaan terkirim pemindahan barang", async () => {
    const s = await setup();
    const w1 = await makeWarehouse(s, "Gudang A");
    const w2 = await makeWarehouse(s, "Gudang B");
    const item = await makeItems(s, "TR1");
    const adj = await call("/api/v1/item-adjustments", {
      token: s.token, companyId: s.companyId,
      body: { itemId: item.id, warehouseId: w1.id, date: "2026-09-01", qty: "10", unitCost: "1000" },
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const t1 = await call("/api/v1/item-transfers", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-09-10", itemId: item.id, fromWarehouseId: w1.id, toWarehouseId: w2.id, qty: "4", memo: "Pindah" },
    });
    expect(t1.status, JSON.stringify(t1.body)).toBe(201);
    const t2 = await call("/api/v1/item-transfers", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-09-11", itemId: item.id, fromWarehouseId: w1.id, toWarehouseId: w2.id, qty: "2", memo: "Batal" },
    });
    expect(t2.status, JSON.stringify(t2.body)).toBe(201);
    const v = await call(`/api/v1/item-transfers/${t2.body.id}/void`, { token: s.token, companyId: s.companyId, method: "POST" });
    expect(v.status, JSON.stringify(v.body)).toBe(201);

    const r = await call("/api/v1/reports/in-transit-transfer-check?asOf=2026-09-30", { token: s.token, companyId: s.companyId });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(2);
    expect(r.body.rows[0].status).toBe("POSTED");
    expect(r.body.rows[0].qtyDoc).toBe("4.0000");
    expect(r.body.rows[0].qtyOut).toBe("4.0000");
    expect(r.body.rows[0].qtyIn).toBe("4.0000");
    expect(r.body.rows[0].diffQty).toBe("0.0000");
    expect(r.body.rows[0].matched).toBe(true);
    expect(r.body.rows[1].status).toBe("VOID");
    expect(r.body.rows[1].qtyDoc).toBe("0.0000");
    expect(r.body.rows[1].qtyOut).toBe("0.0000");
    expect(r.body.rows[1].qtyIn).toBe("0.0000");
    expect(r.body.rows[1].matched).toBe(true);
    expect(r.body.totals.diffQty).toBe("0.0000");
    expect(r.body.totals.matched).toBe(true);

    const csv = await call("/api/v1/reports/export?report=in-transit-transfer-check&asOf=2026-09-30", { token: s.token, companyId: s.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Qty Dokumen,Qty Keluar,Qty Masuk,Selisih Qty,Selisih Nilai");
    expect(csv.text).toContain("TR1");
  });
});
