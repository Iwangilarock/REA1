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
    body: { email: `f179${randomUUID()}@example.com`, password: "secret123", companyName: "Matriks Penjual Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function seedSalespersonSales(s: { token: string; companyId: string }) {
  const sp1 = await call("/api/v1/salespersons", {
    token: s.token, companyId: s.companyId, body: { code: "SP1", name: "Penjual Satu", commissionPercent: "5" },
  });
  const sp2 = await call("/api/v1/salespersons", {
    token: s.token, companyId: s.companyId, body: { code: "SP2", name: "Penjual Dua", commissionPercent: "10" },
  });
  expect(sp1.status, JSON.stringify(sp1.body)).toBe(201);
  expect(sp2.status, JSON.stringify(sp2.body)).toBe(201);

  const itemA = await call("/api/v1/items", {
    token: s.token, companyId: s.companyId, body: { code: "DA", name: "Barang DA", unit: "PCS", sellingPrice: "200" },
  });
  const itemB = await call("/api/v1/items", {
    token: s.token, companyId: s.companyId, body: { code: "DB", name: "Barang DB", unit: "PCS", sellingPrice: "150" },
  });
  expect(itemA.status, JSON.stringify(itemA.body)).toBe(201);
  expect(itemB.status, JSON.stringify(itemB.body)).toBe(201);

  const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang P" } });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);

  const po = await call("/api/v1/purchase-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-06-01",
      supplierName: "Supplier P",
      lines: [
        { description: "A", qty: "30", unitPrice: "100", itemId: itemA.body.id },
        { description: "B", qty: "30", unitPrice: "120", itemId: itemB.body.id },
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
      date: "2026-06-02",
      lines: (poDetail.body.lines as { id: string }[]).map((l) => ({ poLineId: l.id, qty: "10", warehouseId: wh.body.id })),
    },
  });
  expect(gr.status, JSON.stringify(gr.body)).toBe(201);

  const specs = [
    { date: "2026-06-05", lines: [{ description: "A", qty: "1", unitPrice: "200", itemId: itemA.body.id }], salespersonId: sp1.body.id, doDate: "2026-06-06" },
    { date: "2026-06-06", lines: [{ description: "A", qty: "2", unitPrice: "200", itemId: itemA.body.id }], salespersonId: sp2.body.id, doDate: "2026-06-07" },
    { date: "2026-06-07", lines: [{ description: "B", qty: "1", unitPrice: "150", itemId: itemB.body.id }], salespersonId: sp2.body.id, doDate: "2026-06-08" },
    { date: "2026-06-08", lines: [{ description: "A", qty: "1", unitPrice: "200", itemId: itemA.body.id }], salespersonId: null as string | null, doDate: "2026-06-09" },
  ];
  for (const sp of specs) {
    const soBody: Record<string, unknown> = { date: sp.date, customerName: "Pelanggan P", lines: sp.lines };
    if (sp.salespersonId) soBody.salespersonId = sp.salespersonId;
    const so = await call("/api/v1/sales-orders", { token: s.token, companyId: s.companyId, body: soBody });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    await call(`/api/v1/sales-orders/${so.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    const detail = await call(`/api/v1/sales-orders/${so.body.id}`, { token: s.token, companyId: s.companyId });
    const lines = detail.body.lines as { id: string; qty: string }[];
    const doRes = await call("/api/v1/deliveries", {
      token: s.token,
      companyId: s.companyId,
      body: {
        soId: so.body.id,
        date: sp.doDate,
        lines: lines.map((l) => ({ soLineId: l.id, qty: l.qty, warehouseId: wh.body.id })),
      },
    });
    expect(doRes.status, JSON.stringify(doRes.body)).toBe(201);
  }
  return { itemA: itemA.body.id as string, itemB: itemB.body.id as string, sp1: sp1.body.id as string, sp2: sp2.body.id as string };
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

describe("F179: matriks Penjualan per Penjual", () => {
  it("membentuk matriks Barang x Penjual termasuk Tanpa Penjual", async () => {
    const s = await setup();
    const { itemA, itemB } = await seedSalespersonSales(s);
    const rep = await call("/api/v1/reports/sales-matrix?from=2026-06-01&to=2026-06-30&rows=salesperson", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rowDimension).toBe("salesperson");
    expect(rep.body.columns.map((c: any) => c.label).sort()).toEqual(["Penjual Dua", "Penjual Satu", "Tanpa Penjual"]);
    expect(Number(rep.body.totals.qty)).toBe(5);
    expect(Number(rep.body.totals.amount)).toBe(950);

    const rowA = rep.body.rows.find((r: any) => r.key === itemA);
    const rowB = rep.body.rows.find((r: any) => r.key === itemB);
    const col1 = rep.body.columns.find((c: any) => c.label === "Penjual Satu");
    const col2 = rep.body.columns.find((c: any) => c.label === "Penjual Dua");
    const colNone = rep.body.columns.find((c: any) => c.label === "Tanpa Penjual");
    expect(Number(rowA.cells[col1.key].amount)).toBe(200);
    expect(Number(rowA.cells[col1.key].qty)).toBe(1);
    expect(Number(rowA.cells[col2.key].amount)).toBe(400);
    expect(Number(rowA.cells[colNone.key].amount)).toBe(200);
    expect(Number(rowA.amount)).toBe(800);
    expect(Number(rowB.cells[col2.key].amount)).toBe(150);
    expect(rowB.cells[col1.key]).toBeUndefined();
    expect(rowB.cells[colNone.key]).toBeUndefined();
  });

  it("menolak rows invalid dan mengekspor CSV per penjual", async () => {
    const s = await setup();
    await seedSalespersonSales(s);
    const bad = await call("/api/v1/reports/sales-matrix?from=2026-06-01&to=2026-06-30&rows=region", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(bad.status).toBe(400);
    expect(String(bad.body.message ?? bad.body.error)).toContain("rows must be item, customer, warehouse, branch, or salesperson");

    const csv = await call("/api/v1/reports/export?report=sales-matrix&from=2026-06-01&to=2026-06-30&rows=salesperson", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csv.status).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0].startsWith("Barang,")).toBe(true);
    expect(lines[0]).toContain("Penjual Satu");
    expect(lines[0]).toContain("Penjual Dua");
    expect(lines[0]).toContain("Tanpa Penjual");
    expect(lines.length).toBe(3);
  });
});
