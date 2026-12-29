// F171: Laporan Penyesuaian Stok Barang (Daftar & Rincian)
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
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text, headers: res.headers };
}

let seq = 0;
async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f171-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F171 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const itemA = await call("/api/v1/items", {
    token, companyId,
    body: { code: `A171-${seq}`, name: "Semen F171", type: "INVENTORY", unitPrice: "100000", purchasePrice: "60000", isActive: true },
  });
  expect(itemA.status, JSON.stringify(itemA.body)).toBe(201);
  const itemB = await call("/api/v1/items", {
    token, companyId,
    body: { code: `B171-${seq}`, name: "Pasir F171", type: "INVENTORY", unitPrice: "50000", purchasePrice: "25000", isActive: true },
  });
  expect(itemB.status, JSON.stringify(itemB.body)).toBe(201);
  const wh = await call("/api/v1/warehouses", { token, companyId, body: { name: "Gudang F171" } });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  // stok awal 50 semen @60000
  const seed = await call("/api/v1/item-adjustments", {
    token, companyId,
    body: { itemId: itemA.body.id, warehouseId: wh.body.id, date: "2026-04-28", qty: "50", unitCost: "60000", memo: "Saldo awal" },
  });
  expect(seed.status, JSON.stringify(seed.body)).toBe(201);
  const seedB = await call("/api/v1/item-adjustments", {
    token, companyId,
    body: { itemId: itemB.body.id, warehouseId: wh.body.id, date: "2026-04-30", qty: "3", unitCost: "25000", memo: "Saldo awal pasir" },
  });
  expect(seedB.status, JSON.stringify(seedB.body)).toBe(201);
  return {
    token, companyId,
    itemA: itemA.body.id as string,
    itemB: itemB.body.id as string,
    codeA: `A171-${seq}`,
    warehouseId: wh.body.id as string,
  };
}

async function adjust(ctx: any, itemId: string, qty: string, date: string, unitCost: string, memo = "") {
  const r = await call("/api/v1/item-adjustments", {
    token: ctx.token, companyId: ctx.companyId,
    body: { itemId, warehouseId: ctx.warehouseId, date, qty, unitCost, memo },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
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

describe("F171 laporan penyesuaian stok barang", () => {
  it("daftar & rincian penyesuaian stok + filter + CSV", async () => {
    const ctx = await setup();
    await adjust(ctx, ctx.itemA, "60", "2026-05-05", "60000", "Tambah semen");
    await adjust(ctx, ctx.itemA, "56", "2026-05-06", "60000", "Semen rusak");
    await adjust(ctx, ctx.itemB, "0", "2026-05-07", "25000", "Pasir hilang");
    await adjust(ctx, ctx.itemA, "62", "2026-06-03", "60000", "Tambah Juni");

    // --- Daftar Mei (Juni tidak ikut) ---
    const list = await call("/api/v1/reports/stock-adjustments?from=2026-05-01&to=2026-05-31", {
      token: ctx.token, companyId: ctx.companyId,
    });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows).toHaveLength(3);
    expect(list.body.totals.adjustments).toBe(3);
    expect(list.body.totals.qtyIn).toBe("10.0000");
    expect(list.body.totals.qtyOut).toBe("7.0000");
    expect(list.body.totals.qtyNet).toBe("3.0000");
    expect(list.body.totals.amountIn).toBe("600000.0000");
    expect(list.body.totals.amountOut).toBe("315000.0000");
    expect(list.body.totals.amount).toBe("285000.0000");

    const r1 = (list.body.rows as any[]).find((r) => r.date === "2026-05-05")!;
    expect(r1.direction).toBe("IN");
    expect(r1.qty).toBe("10.0000");
    expect(r1.qtyChange).toBe("10.0000");
    expect(r1.amount).toBe("600000.0000");
    expect(r1.unitCost).toBe("60000.0000");
    expect(r1.warehouse).toBe("Gudang F171");
    expect(r1.memo).toBe("Tambah semen");
    expect(r1.journalNumber).toBeTruthy();
    const r2 = (list.body.rows as any[]).find((r) => r.date === "2026-05-06")!;
    expect(r2.direction).toBe("OUT");
    expect(r2.qty).toBe("-4.0000");
    expect(r2.qtyChange).toBe("4.0000");
    expect(r2.amount).toBe("-240000.0000");

    // filter barang (kode), barang (id), gudang
    const byCode = await call(`/api/v1/reports/stock-adjustments?from=2026-05-01&to=2026-05-31&item=${ctx.codeA}`, {
      token: ctx.token, companyId: ctx.companyId,
    });
    expect(byCode.status).toBe(200);
    expect(byCode.body.rows).toHaveLength(2);
    const byId = await call(`/api/v1/reports/stock-adjustments?from=2026-05-01&to=2026-05-31&item=${ctx.itemA}`, {
      token: ctx.token, companyId: ctx.companyId,
    });
    expect(byId.status).toBe(200);
    expect(byId.body.rows).toHaveLength(2);
    const byWh = await call("/api/v1/reports/stock-adjustments?warehouse=Gudang+F171", {
      token: ctx.token, companyId: ctx.companyId,
    });
    expect(byWh.status).toBe(200);
    expect(byWh.body.rows).toHaveLength(6);
    const otherWh = await call("/api/v1/reports/stock-adjustments?warehouse=Tidak+Ada", {
      token: ctx.token, companyId: ctx.companyId,
    });
    expect(otherWh.body.rows).toHaveLength(0);

    // --- Rincian Mei (per barang) ---
    const det = await call("/api/v1/reports/stock-adjustments-detail?from=2026-05-01&to=2026-05-31", {
      token: ctx.token, companyId: ctx.companyId,
    });
    expect(det.status, JSON.stringify(det.body)).toBe(200);
    expect(det.body.rows).toHaveLength(2);
    expect(det.body.totals.groups).toBe(2);
    expect(det.body.totals.adjustments).toBe(3);
    expect(det.body.totals.qtyNet).toBe("3.0000");
    expect(det.body.totals.amount).toBe("285000.0000");
    const a = (det.body.rows as any[]).find((r) => r.itemCode === ctx.codeA)!;
    expect(a.adjustments).toBe(2);
    expect(a.qtyIn).toBe("10.0000");
    expect(a.qtyOut).toBe("4.0000");
    expect(a.qtyNet).toBe("6.0000");
    expect(a.amountIn).toBe("600000.0000");
    expect(a.amountOut).toBe("240000.0000");
    expect(a.amount).toBe("360000.0000");
    expect(a.lastDate).toBe("2026-05-06");
    const b = (det.body.rows as any[]).find((r) => r.itemCode === `B171-${seq}`)!;
    expect(b.adjustments).toBe(1);
    expect(b.qtyNet).toBe("-3.0000");
    expect(b.amount).toBe("-75000.0000");

    // --- Validasi ---
    const bad = await call("/api/v1/reports/stock-adjustments?from=2026-13-01", { token: ctx.token, companyId: ctx.companyId });
    expect(bad.status).toBe(400);
    const badRange = await call("/api/v1/reports/stock-adjustments?from=2026-05-31&to=2026-05-01", { token: ctx.token, companyId: ctx.companyId });
    expect(badRange.status).toBe(400);
    expect(badRange.body.message).toBe("from must be before or equal to to");
    const badDet = await call("/api/v1/reports/stock-adjustments-detail?to=2026-99-99", { token: ctx.token, companyId: ctx.companyId });
    expect(badDet.status).toBe(400);

    // --- CSV ---
    const csv = await call("/api/v1/reports/export?report=stock-adjustments&from=2026-05-01&to=2026-05-31", {
      token: ctx.token, companyId: ctx.companyId,
    });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("Kode Barang");
    expect(csv.text).toContain("Perubahan Qty");
    expect(csv.text).toContain("Tambah semen");
    expect(csv.text).toContain("-240000.0000");
    const csvDet = await call("/api/v1/reports/export?report=stock-adjustments-detail&from=2026-05-01&to=2026-05-31", {
      token: ctx.token, companyId: ctx.companyId,
    });
    expect(csvDet.status, csvDet.text).toBe(200);
    expect(csvDet.text).toContain("Qty Neto");
    expect(csvDet.text).toContain("360000.0000");
  });
});
