// F160: Laporan Daftar / Rincian Pengiriman Pesanan & Status Pengiriman Pesanan (+ CSV)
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
    /* csv */
  }
  return { status: res.status, body, text };
}

let seq = 0;
async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f160-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F160 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const item = await call("/api/v1/items", {
    token,
    companyId,
    body: { code: `I160-${seq}`, name: "Barang F160", type: "INVENTORY", unitPrice: "100000", purchasePrice: "60000", isActive: true },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  // seed stok lewat penyesuaian persediaan
  const wh = await call("/api/v1/warehouses", { token, companyId, body: { name: "Gudang Utama" } });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const warehouseId = wh.body.id as string;
  const adj = await call("/api/v1/item-adjustments", {
    token,
    companyId,
    body: { itemId: item.body.id, warehouseId, date: "2026-04-01", qty: "50", unitCost: "60000" },
  });
  expect(adj.status, JSON.stringify(adj.body)).toBe(201);
  return { token, companyId, itemId: item.body.id as string, warehouseId };
}

async function makeOrder(ctx: { token: string; companyId: string; warehouseId: string }, itemId: string, opts: { qty: string; customer: string; date: string; doQty?: string; doDate?: string }) {
  const so = await call("/api/v1/sales-orders", {
    token: ctx.token,
    companyId: ctx.companyId,
    body: {
      date: opts.date,
      customerName: opts.customer,
      lines: [{ description: "Barang F160", qty: opts.qty, unitPrice: "100000", itemId }],
    },
  });
  expect(so.status, JSON.stringify(so.body)).toBe(201);
  await call(`/api/v1/sales-orders/${so.body.id}/confirm`, { token: ctx.token, companyId: ctx.companyId, method: "POST" });
  const detail = await call(`/api/v1/sales-orders/${so.body.id}`, { token: ctx.token, companyId: ctx.companyId });
  const line = (detail.body.lines as any[])[0];
  if (opts.doQty) {
    const doRes = await call("/api/v1/deliveries", {
      token: ctx.token,
      companyId: ctx.companyId,
      body: { soId: so.body.id, date: opts.doDate ?? opts.date, warehouseId: ctx.warehouseId, lines: [{ soLineId: line.id, qty: opts.doQty, warehouseId: ctx.warehouseId }] },
    });
    expect(doRes.status, JSON.stringify(doRes.body)).toBe(201);
    return { soId: so.body.id as string, soNumber: so.body.number as string, delivery: doRes.body };
  }
  return { soId: so.body.id as string, soNumber: so.body.number as string, delivery: null };
}

beforeAll(async () => {
  const { getDb } = await import("../src/db.js");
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

describe("F160 delivery order reports", () => {
  it("daftar & rincian pengiriman + status per pesanan (SEBAGIAN / PENUH / BELUM)", async () => {
    const ctx = await setup();
    // SO1: pesan 10, kirim 4 (SEBAGIAN)
    const o1 = await makeOrder(ctx, ctx.itemId, { qty: "10", customer: "Pelanggan DO", date: "2026-04-05", doQty: "4", doDate: "2026-04-06" });
    // SO2: pesan 5, kirim penuh 5 (PENUH)
    const o2 = await makeOrder(ctx, ctx.itemId, { qty: "5", customer: "Pelanggan DO", date: "2026-04-07", doQty: "5", doDate: "2026-04-08" });
    // SO3: belum kirim
    const o3 = await makeOrder(ctx, ctx.itemId, { qty: "3", customer: "Pelanggan Lain", date: "2026-04-09" });
    expect(o3.delivery).toBeNull();

    // --- Daftar Pengiriman ---
    const list = await call("/api/v1/reports/delivery-orders?from=2026-04-01&to=2026-04-30", { token: ctx.token, companyId: ctx.companyId });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows).toHaveLength(2);
    expect(list.body.totals.deliveries).toBe(2);
    expect(list.body.totals.posted).toBe(2);
    expect(list.body.totals.qty).toBe("9.0000");
    expect(list.body.totals.total).toBe("900000.0000");
    const r1 = (list.body.rows as any[]).find((r) => r.soNumber === o1.soNumber)!;
    expect(r1.customer).toBe("Pelanggan DO");
    expect(r1.qty).toBe("4.0000");
    expect(r1.total).toBe("400000.0000");

    // filter pelanggan
    const listCust = await call("/api/v1/reports/delivery-orders?from=2026-04-01&to=2026-04-30&customer=Pelanggan%20Lain", { token: ctx.token, companyId: ctx.companyId });
    expect(listCust.status).toBe(200);
    expect(listCust.body.rows).toHaveLength(0);

    // --- Rincian ---
    const det = await call("/api/v1/reports/delivery-orders-detail?from=2026-04-01&to=2026-04-30", { token: ctx.token, companyId: ctx.companyId });
    expect(det.status, JSON.stringify(det.body)).toBe(200);
    expect(det.body.rows).toHaveLength(2);
    expect(det.body.totals.qty).toBe("9.0000");
    expect(det.body.totals.amount).toBe("900000.0000");
    expect(det.body.totals.deliveries).toBe(2);

    // --- Status pengiriman per pesanan ---
    const st = await call("/api/v1/reports/delivery-status?from=2026-04-01&to=2026-04-30", { token: ctx.token, companyId: ctx.companyId });
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect(st.body.rows).toHaveLength(3);
    expect(st.body.totals.orderedQty).toBe("18.0000");
    expect(st.body.totals.deliveredQty).toBe("9.0000");
    expect(st.body.totals.remainingQty).toBe("9.0000");
    const s1 = (st.body.rows as any[]).find((r) => r.number === o1.soNumber)!;
    expect(s1.orderedQty).toBe("10.0000");
    expect(s1.deliveredQty).toBe("4.0000");
    expect(s1.remainingQty).toBe("6.0000");
    expect(s1.deliveryStatus).toBe("SEBAGIAN");
    expect(s1.deliveryCount).toBe(1);
    expect(s1.lastDeliveryDate).toBe("2026-04-06");
    expect(s1.invoiceStatus).toBe("BELUM");
    const s2 = (st.body.rows as any[]).find((r) => r.number === o2.soNumber)!;
    expect(s2.deliveryStatus).toBe("PENUH");
    expect(s2.remainingQty).toBe("0.0000");
    const s3 = (st.body.rows as any[]).find((r) => r.number === o3.soNumber)!;
    expect(s3.deliveryStatus).toBe("BELUM");
    expect(s3.deliveredQty).toBe("0.0000");
    expect(st.body.totals.sebagian).toBe(1);
    expect(st.body.totals.penuh).toBe(1);
    expect(st.body.totals.belum).toBe(1);

    // validasi tanggal
    const bad = await call("/api/v1/reports/delivery-orders?from=tidak-valid", { token: ctx.token, companyId: ctx.companyId });
    expect(bad.status).toBe(400);

    // CSV
    const csv = await call("/api/v1/reports/export?report=delivery-status&from=2026-04-01&to=2026-04-30", { token: ctx.token, companyId: ctx.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain(o1.soNumber);
    expect(csv.text).toContain("SEBAGIAN");
    const csv2 = await call("/api/v1/reports/export?report=delivery-orders&from=2026-04-01&to=2026-04-30", { token: ctx.token, companyId: ctx.companyId });
    expect(csv2.status).toBe(200);
    expect(csv2.text.split("\n")[0]).toContain("Nomor");
    const csv3 = await call("/api/v1/reports/export?report=delivery-orders-detail&from=2026-04-01&to=2026-04-30", { token: ctx.token, companyId: ctx.companyId });
    expect(csv3.status).toBe(200);
    expect(csv3.text).toContain("Barang F160");
  });
});
