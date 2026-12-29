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
    body: { email: `f178${randomUUID()}@example.com`, password: "secret123", companyName: "Matriks Cabang Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function seedBranchSales(s: { token: string; companyId: string }) {
  const brA = await call("/api/v1/branches", { token: s.token, companyId: s.companyId, body: { name: "Cabang A" } });
  const brB = await call("/api/v1/branches", { token: s.token, companyId: s.companyId, body: { name: "Cabang B" } });
  expect(brA.status, JSON.stringify(brA.body)).toBe(201);
  expect(brB.status, JSON.stringify(brB.body)).toBe(201);

  const itemA = await call("/api/v1/items", {
    token: s.token, companyId: s.companyId, body: { code: "CA", name: "Barang CA", unit: "PCS", sellingPrice: "200" },
  });
  const itemB = await call("/api/v1/items", {
    token: s.token, companyId: s.companyId, body: { code: "CB", name: "Barang CB", unit: "PCS", sellingPrice: "150" },
  });
  expect(itemA.status, JSON.stringify(itemA.body)).toBe(201);
  expect(itemB.status, JSON.stringify(itemB.body)).toBe(201);

  const w1 = await call("/api/v1/warehouses", {
    token: s.token, companyId: s.companyId, body: { name: "Gudang A", branchId: brA.body.id },
  });
  const w2 = await call("/api/v1/warehouses", {
    token: s.token, companyId: s.companyId, body: { name: "Gudang B", branchId: brB.body.id },
  });
  expect(w1.status, JSON.stringify(w1.body)).toBe(201);
  expect(w2.status, JSON.stringify(w2.body)).toBe(201);
  expect(w1.body.branch_name).toBe("Cabang A");

  const po = await call("/api/v1/purchase-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-06-01",
      supplierName: "Supplier C",
      lines: [
        { description: "A", qty: "30", unitPrice: "100", itemId: itemA.body.id },
        { description: "B", qty: "30", unitPrice: "120", itemId: itemB.body.id },
      ],
    },
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
  const poDetail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
  for (const wh of [w1, w2]) {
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
  }

  const specs = [
    { date: "2026-06-05", customerName: "Pelanggan C", lines: [{ description: "A", qty: "1", unitPrice: "200", itemId: itemA.body.id }], wh: w1.body.id, doDate: "2026-06-06" },
    { date: "2026-06-06", customerName: "Pelanggan C", lines: [{ description: "A", qty: "2", unitPrice: "200", itemId: itemA.body.id }], wh: w2.body.id, doDate: "2026-06-07" },
    { date: "2026-06-07", customerName: "Pelanggan C", lines: [{ description: "B", qty: "1", unitPrice: "150", itemId: itemB.body.id }], wh: w2.body.id, doDate: "2026-06-08" },
  ];
  for (const sp of specs) {
    const so = await call("/api/v1/sales-orders", {
      token: s.token,
      companyId: s.companyId,
      body: { date: sp.date, customerName: sp.customerName, lines: sp.lines },
    });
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
        lines: lines.map((l) => ({ soLineId: l.id, qty: l.qty, warehouseId: sp.wh })),
      },
    });
    expect(doRes.status, JSON.stringify(doRes.body)).toBe(201);
  }
  return { itemA: itemA.body.id as string, itemB: itemB.body.id as string, brA: brA.body.id as string, brB: brB.body.id as string };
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

describe("F178: matriks Penjualan per Cabang", () => {
  it("menyimpan cabang pada gudang dan membentuk matriks Barang x Cabang", async () => {
    const s = await setup();
    const { itemA, itemB } = await seedBranchSales(s);
    const rep = await call("/api/v1/reports/sales-matrix?from=2026-06-01&to=2026-06-30&rows=branch", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rowDimension).toBe("branch");
    expect(rep.body.columns.map((c: any) => c.label).sort()).toEqual(["Cabang A", "Cabang B"]);
    expect(Number(rep.body.totals.qty)).toBe(4);
    expect(Number(rep.body.totals.amount)).toBe(750);

    const rowA = rep.body.rows.find((r: any) => r.key === itemA);
    const rowB = rep.body.rows.find((r: any) => r.key === itemB);
    const colA = rep.body.columns.find((c: any) => c.label === "Cabang A");
    const colB = rep.body.columns.find((c: any) => c.label === "Cabang B");
    expect(Number(rowA.cells[colA.key].amount)).toBe(200);
    expect(Number(rowA.cells[colA.key].qty)).toBe(1);
    expect(Number(rowA.cells[colB.key].amount)).toBe(400);
    expect(Number(rowA.amount)).toBe(600);
    expect(Number(rowB.cells[colB.key].amount)).toBe(150);
    expect(rowB.cells[colA.key]).toBeUndefined();
  });

  it("menolak cabang tidak dikenal dan mengekspor CSV per cabang", async () => {
    const s = await setup();
    const bad = await call("/api/v1/warehouses", {
      token: s.token, companyId: s.companyId, body: { name: "Gudang X", branchId: randomUUID() },
    });
    expect(bad.status).toBe(404);
    const badFmt = await call("/api/v1/warehouses", {
      token: s.token, companyId: s.companyId, body: { name: "Gudang Y", branchId: "bukan-uuid" },
    });
    expect(badFmt.status).toBe(400);

    await seedBranchSales(s);
    const csv = await call("/api/v1/reports/export?report=sales-matrix&from=2026-06-01&to=2026-06-30&rows=branch", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csv.status).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0].startsWith("Barang,")).toBe(true);
    expect(lines[0]).toContain("Cabang A");
    expect(lines[0]).toContain("Cabang B");
    expect(lines.length).toBe(3);
  });
});
