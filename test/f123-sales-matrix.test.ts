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
    body: { email: `f123${randomUUID()}@example.com`, password: "secret123", companyName: "Matriks Report Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function seedSales(s: { token: string; companyId: string }) {
  const mkItem = (code: string, sellingPrice: string) =>
    call("/api/v1/items", { token: s.token, companyId: s.companyId, body: { code, name: `Barang ${code}`, unit: "PCS", sellingPrice } });
  const itemA = await mkItem("A1", "200");
  const itemB = await mkItem("B1", "150");
  expect(itemA.status, JSON.stringify(itemA.body)).toBe(201);
  expect(itemB.status, JSON.stringify(itemB.body)).toBe(201);

  const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);

  const po = await call("/api/v1/purchase-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-05-01",
      supplierName: "Supplier A",
      lines: [
        { description: "A", qty: "10", unitPrice: "100", itemId: itemA.body.id },
        { description: "B", qty: "10", unitPrice: "120", itemId: itemB.body.id },
      ],
    },
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
  const poDetail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
  const gr = await call("/api/v1/goods-receipts", {
    token: s.token,
    companyId: s.companyId,
    body: {
      poId: po.body.id,
      date: "2026-05-02",
      lines: (poDetail.body.lines as { id: string }[]).map((l) => ({ poLineId: l.id, qty: "10", warehouseId: wh.body.id })),
    },
  });
  expect(gr.status, JSON.stringify(gr.body)).toBe(201);

  const soA = await call("/api/v1/sales-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-05-05",
      customerName: "Pelanggan A",
      lines: [
        { description: "A", qty: "3", unitPrice: "200", itemId: itemA.body.id },
        { description: "B", qty: "1", unitPrice: "150", itemId: itemB.body.id },
      ],
    },
  });
  const soB = await call("/api/v1/sales-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-05-06",
      customerName: "Pelanggan B",
      lines: [{ description: "B", qty: "1", unitPrice: "150", itemId: itemB.body.id }],
    },
  });
  expect(soA.status, JSON.stringify(soA.body)).toBe(201);
  expect(soB.status, JSON.stringify(soB.body)).toBe(201);

  for (const so of [soA, soB]) {
    await call(`/api/v1/sales-orders/${so.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    const detail = await call(`/api/v1/sales-orders/${so.body.id}`, { token: s.token, companyId: s.companyId });
    const doRes = await call("/api/v1/deliveries", {
      token: s.token,
      companyId: s.companyId,
      body: {
        soId: so.body.id,
        date: so === soA ? "2026-05-07" : "2026-05-08",
        lines: (detail.body.lines as { id: string; qty: string }[]).map((l) => ({ soLineId: l.id, qty: l.qty, warehouseId: wh.body.id })),
      },
    });
    expect(doRes.status, JSON.stringify(doRes.body)).toBe(201);
  }
  return { itemA: itemA.body.id as string, itemB: itemB.body.id as string };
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

describe("F123: laporan Matriks Penjualan", () => {
  it("membentuk matriks Barang x Pelanggan dengan total dan porsi", async () => {
    const s = await setup();
    const { itemA, itemB } = await seedSales(s);
    const rep = await call("/api/v1/reports/sales-matrix?from=2026-05-01&to=2026-05-31", { token: s.token, companyId: s.companyId });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rowDimension).toBe("item");
    expect(Number(rep.body.totals.qty)).toBe(5);
    expect(Number(rep.body.totals.amount)).toBe(900);
    const rowA = rep.body.rows.find((r: any) => r.key === itemA);
    const rowB = rep.body.rows.find((r: any) => r.key === itemB);
    expect(Number(rowA.qty)).toBe(3);
    expect(Number(rowA.amount)).toBe(600);
    expect(Number(rowB.amount)).toBe(300);
    expect(rep.body.columns.map((c: any) => c.label).sort()).toEqual(["Pelanggan A", "Pelanggan B"]);
    const colA = rep.body.columns.find((c: any) => c.label === "Pelanggan A");
    expect(Number(rowA.cells[colA.key].amount)).toBe(600);
    expect(Number(rowA.sharePct)).toBeCloseTo(66.67, 1);
    expect(rowA.cells[rep.body.columns.find((c: any) => c.label === "Pelanggan B").key]).toBeUndefined();
  });

  it("membalik sumbu saat rows=customer", async () => {
    const s = await setup();
    const { itemA, itemB } = await seedSales(s);
    const rep = await call("/api/v1/reports/sales-matrix?from=2026-05-01&to=2026-05-31&rows=customer", { token: s.token, companyId: s.companyId });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rowDimension).toBe("customer");
    const rowA = rep.body.rows.find((r: any) => r.label === "Pelanggan A");
    const rowB = rep.body.rows.find((r: any) => r.label === "Pelanggan B");
    expect(Number(rowA.amount)).toBe(750);
    expect(Number(rowB.amount)).toBe(150);
    expect(Number(rowA.cells[itemA].amount)).toBe(600);
    expect(Number(rowA.cells[itemB].amount)).toBe(150);
    expect(rep.body.columns.map((c: any) => c.key).sort()).toEqual([itemA, itemB].sort());
    expect(Number(rep.body.totals.amount)).toBe(900);
  });

  it("menolak dimensi baris tidak dikenal dan mengekspor CSV", async () => {
    const s = await setup();
    await seedSales(s);
    const bad = await call("/api/v1/reports/sales-matrix?from=2026-05-01&to=2026-05-31&rows=region", { token: s.token, companyId: s.companyId });
    expect(bad.status).toBe(400);
    expect(String(bad.body.message ?? bad.body.error)).toContain("rows must be item, customer, warehouse, branch, or salesperson");

    const csv = await call("/api/v1/reports/export?report=sales-matrix&from=2026-05-01&to=2026-05-31&rows=customer", { token: s.token, companyId: s.companyId });
    expect(csv.status).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0].startsWith("Pelanggan,")).toBe(true);
    expect(lines[0]).toContain("Total Qty");
    expect(csv.text).toContain("Pelanggan A");
    expect(lines.length).toBe(3);
  });
});
