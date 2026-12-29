// F169: Laporan Pemindahan Barang (Daftar & Rincian) + status penerimaan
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
  return { status: res.status, body, text };
}

let seq = 0;
async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f169-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F169 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const item = await call("/api/v1/items", {
    token, companyId,
    body: { code: `I169-${seq}`, name: "Barang F169", type: "INVENTORY", unitPrice: "120000", purchasePrice: "60000", isActive: true },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  const whA = await call("/api/v1/warehouses", { token, companyId, body: { name: "Gudang Asal F169" } });
  expect(whA.status, JSON.stringify(whA.body)).toBe(201);
  const whB = await call("/api/v1/warehouses", { token, companyId, body: { name: "Gudang Tujuan F169" } });
  expect(whB.status, JSON.stringify(whB.body)).toBe(201);
  const adj = await call("/api/v1/item-adjustments", {
    token, companyId,
    body: { itemId: item.body.id, warehouseId: whA.body.id, date: "2026-05-01", qty: "50", unitCost: "60000" },
  });
  expect(adj.status, JSON.stringify(adj.body)).toBe(201);
  return { token, companyId, itemId: item.body.id as string, whA: whA.body.id as string, whB: whB.body.id as string };
}

async function transfer(ctx: any, qty: string, date: string) {
  const r = await call("/api/v1/item-transfers", {
    token: ctx.token, companyId: ctx.companyId,
    body: { itemId: ctx.itemId, fromWarehouseId: ctx.whA, toWarehouseId: ctx.whB, date, qty },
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

describe("F169 laporan pemindahan barang", () => {
  it("daftar & rincian pemindahan + status penerimaan (PENUH / SEBAGIAN / VOID)", async () => {
    const ctx = await setup();
    const t1 = await transfer(ctx, "10", "2026-05-05");
    const t2 = await transfer(ctx, "7", "2026-05-06");
    expect(t2.status).toBe("POSTED");

    // simulasikan penerimaan sebagian di gudang tujuan: qty IN 3 dari 7
    const { getDb } = await import("../src/db.js");
    const db = await getDb();
    await db.query(
      `UPDATE item_movements SET qty = 3 WHERE company_id = $1 AND ref_id = $2 AND ref_type = 'TRF' AND type = 'IN'`,
      [ctx.companyId, t2.id],
    );

    const t3 = await transfer(ctx, "4", "2026-05-07");
    const voidRes = await call(`/api/v1/item-transfers/${t3.id}/void`, { token: ctx.token, companyId: ctx.companyId, method: "POST" });
    expect(voidRes.status, JSON.stringify(voidRes.body)).toBe(201);

    // --- Daftar Pemindahan ---
    const list = await call("/api/v1/reports/item-transfers?from=2026-05-01&to=2026-05-31", { token: ctx.token, companyId: ctx.companyId });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows).toHaveLength(3);
    expect(list.body.totals.posted).toBe(2);
    expect(list.body.totals.void).toBe(1);
    expect(list.body.totals.qty).toBe("17.0000");
    expect(list.body.totals.qtyReceived).toBe("13.0000");
    expect(list.body.totals.amount).toBe("1020000.0000");
    expect(list.body.totals.penuh).toBe(1);
    expect(list.body.totals.sebagian).toBe(1);

    const r1 = (list.body.rows as any[]).find((r) => r.number === t1.number)!;
    expect(r1.reception).toBe("PENUH");
    expect(r1.qty).toBe("10.0000");
    expect(r1.qtyReceived).toBe("10.0000");
    expect(r1.fromWarehouse).toBe("Gudang Asal F169");
    expect(r1.toWarehouse).toBe("Gudang Tujuan F169");
    expect(r1.unitCost).toBe("60000.0000");
    expect(r1.amount).toBe("600000.0000");
    const r2 = (list.body.rows as any[]).find((r) => r.number === t2.number)!;
    expect(r2.reception).toBe("SEBAGIAN");
    expect(r2.qtyReceived).toBe("3.0000");
    const r3 = (list.body.rows as any[]).find((r) => r.number === t3.number)!;
    expect(r3.reception).toBe("VOID");

    // filter status & gudang & barang
    const onlyVoid = await call("/api/v1/reports/item-transfers?from=2026-05-01&to=2026-05-31&status=void", { token: ctx.token, companyId: ctx.companyId });
    expect(onlyVoid.status).toBe(200);
    expect(onlyVoid.body.rows).toHaveLength(1);
    const byWh = await call("/api/v1/reports/item-transfers?warehouse=Tujuan", { token: ctx.token, companyId: ctx.companyId });
    expect(byWh.status).toBe(200);
    expect(byWh.body.rows).toHaveLength(3);
    const byItem = await call(`/api/v1/reports/item-transfers?item=I169-${seq}`, { token: ctx.token, companyId: ctx.companyId });
    expect(byItem.status).toBe(200);
    expect(byItem.body.rows).toHaveLength(3);

    // --- Rincian (per barang × gudang asal → tujuan) ---
    const det = await call("/api/v1/reports/item-transfers-detail?from=2026-05-01&to=2026-05-31", { token: ctx.token, companyId: ctx.companyId });
    expect(det.status, JSON.stringify(det.body)).toBe(200);
    expect(det.body.rows).toHaveLength(1);
    expect(det.body.rows[0].documents).toBe(2);
    expect(det.body.rows[0].qty).toBe("17.0000");
    expect(det.body.rows[0].qtyReceived).toBe("13.0000");
    expect(det.body.rows[0].amount).toBe("1020000.0000");
    expect(det.body.rows[0].reception).toBe("SEBAGIAN");
    expect(det.body.rows[0].lastDate).toBe("2026-05-06");
    expect(det.body.totals.sebagian).toBe(1);

    // validasi tanggal
    const bad = await call("/api/v1/reports/item-transfers?from=tidak-valid", { token: ctx.token, companyId: ctx.companyId });
    expect(bad.status).toBe(400);

    // --- CSV ---
    const csv = await call("/api/v1/reports/export?report=item-transfers&from=2026-05-01&to=2026-05-31", { token: ctx.token, companyId: ctx.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain(t1.number);
    expect(csv.text).toContain("SEBAGIAN");
    expect(csv.text.split("\n")[0]).toContain("Penerimaan");
    const csv2 = await call("/api/v1/reports/export?report=item-transfers-detail&from=2026-05-01&to=2026-05-31", { token: ctx.token, companyId: ctx.companyId });
    expect(csv2.status).toBe(200);
    expect(csv2.text).toContain("Barang F169");
  });
});
