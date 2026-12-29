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

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f173-${randomUUID()}@example.com`, password: "secret123", companyName: "F173 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app?.close(); });

describe("F173 laporan penyelesaian barang jadi", () => {
  it("daftar, rincian per bulan, filter, validasi, dan CSV", async () => {
    const s = await setup();
    const c1 = await api(s, "/items", { code: "C1", name: "Bahan C1", unit: "PCS", sellingPrice: "100" });
    expect(c1.status).toBe(201);
    const c2 = await api(s, "/items", { code: "C2", name: "Bahan C2", unit: "PCS", sellingPrice: "50" });
    expect(c2.status).toBe(201);
    const fg = await api(s, "/items", { code: "FG1", name: "Barang Jadi FG1", unit: "PCS", sellingPrice: "500" });
    expect(fg.status).toBe(201);
    const wh = await api(s, "/warehouses", { name: "Gudang Utama" });
    expect(wh.status).toBe(201);
    const wh2 = await api(s, "/warehouses", { name: "Gudang Cabang" });
    expect(wh2.status).toBe(201);
    const adj1 = await api(s, "/item-adjustments", {
      itemId: c1.body.id, warehouseId: wh.body.id, date: "2026-03-01", qty: "30", unitCost: "100",
    });
    expect(adj1.status, JSON.stringify(adj1.body)).toBe(201);
    const adj2 = await api(s, "/item-adjustments", {
      itemId: c2.body.id, warehouseId: wh.body.id, date: "2026-03-01", qty: "20", unitCost: "25",
    });
    expect(adj2.status).toBe(201);
    const bom = await api(s, "/boms", {
      itemId: fg.body.id, qty: "1",
      lines: [{ itemId: c1.body.id, qty: "2" }, { itemId: c2.body.id, qty: "1" }],
    });
    expect(bom.status).toBe(201);
    const mo = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: bom.body.id, qty: "10" });
    expect(mo.status).toBe(201);
    await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
    const wo = await api(s, "/work-orders", { moId: mo.body.id, date: "2026-03-06", qty: "10" });
    expect(wo.status, JSON.stringify(wo.body)).toBe(201);

    const fgr1 = await api(s, "/finished-goods-receipts", {
      woId: wo.body.id, warehouseId: wh.body.id, date: "2026-03-08", qty: "4",
    });
    expect(fgr1.status, JSON.stringify(fgr1.body)).toBe(201);
    const fgr2 = await api(s, "/finished-goods-receipts", {
      woId: wo.body.id, warehouseId: wh.body.id, date: "2026-04-10", qty: "5",
    });
    expect(fgr2.status, JSON.stringify(fgr2.body)).toBe(201);
    const fgr3 = await api(s, "/finished-goods-receipts", {
      woId: wo.body.id, warehouseId: wh2.body.id, date: "2026-04-11", qty: "1",
    });
    expect(fgr3.status, JSON.stringify(fgr3.body)).toBe(201);

    // Daftar
    const list = await api(s, "/reports/finished-goods");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows.length).toBe(3);
    expect(list.body.rows[0]).toMatchObject({
      number: fgr1.body.number, date: "2026-03-08", woNumber: wo.body.number,
      fgCode: "FG1", fgName: "Barang Jadi FG1", warehouse: "Gudang Utama",
      qty: "4.0000", unitCost: fgr1.body.unit_cost, amount: fgr1.body.amount,
    });
    expect(list.body.rows[1]).toMatchObject({
      number: fgr2.body.number, date: "2026-04-10", qty: "5.0000", amount: fgr2.body.amount,
    });
    expect(list.body.rows[2]).toMatchObject({
      number: fgr3.body.number, date: "2026-04-11", warehouse: "Gudang Cabang", qty: "1.0000", amount: fgr3.body.amount,
    });
    expect(list.body.totals.documents).toBe(3);
    expect(list.body.totals.qty).toBe("10.0000");
    // jumlah nilai = fgr1 + fgr2 + fgr3
    const sum = Number(fgr1.body.amount) + Number(fgr2.body.amount) + Number(fgr3.body.amount);
    expect(Number(list.body.totals.amount)).toBeCloseTo(sum, 4);

    // Filter daftar
    const byDate = await api(s, "/reports/finished-goods?from=2026-04-01&to=2026-04-30");
    expect(byDate.status).toBe(200);
    expect(byDate.body.rows.length).toBe(2);
    expect(byDate.body.totals.qty).toBe("6.0000");
    const byWh = await api(s, "/reports/finished-goods?warehouse=Cabang");
    expect(byWh.status).toBe(200);
    expect(byWh.body.rows.length).toBe(1);
    expect(byWh.body.rows[0].warehouse).toBe("Gudang Cabang");
    const byFgCode = await api(s, "/reports/finished-goods?item=FG1");
    expect(byFgCode.status).toBe(200);
    expect(byFgCode.body.rows.length).toBe(3);
    const byFgId = await api(s, `/reports/finished-goods?item=${fg.body.id}`);
    expect(byFgId.status).toBe(200);
    expect(byFgId.body.rows.length).toBe(3);
    const byFgNone = await api(s, "/reports/finished-goods?item=ZZZZ");
    expect(byFgNone.status).toBe(200);
    expect(byFgNone.body.rows.length).toBe(0);
    const byWo = await api(s, `/reports/finished-goods?woId=${wo.body.id}`);
    expect(byWo.status).toBe(200);
    expect(byWo.body.rows.length).toBe(3);
    const otherWo = await api(s, `/reports/finished-goods?woId=${randomUUID()}`);
    expect(otherWo.status).toBe(200);
    expect(otherWo.body.rows.length).toBe(0);

    // Rincian per bulan
    const det = await api(s, "/reports/finished-goods-detail");
    expect(det.status, JSON.stringify(det.body)).toBe(200);
    expect(det.body.rows.length).toBe(2);
    expect(det.body.rows[0]).toMatchObject({
      month: "2026-03", itemCode: "FG1", itemName: "Barang Jadi FG1", receipts: 1, qty: "4.0000",
    });
    expect(det.body.rows[1]).toMatchObject({
      month: "2026-04", itemCode: "FG1", itemName: "Barang Jadi FG1", receipts: 2, qty: "6.0000",
    });
    expect(det.body.totals).toMatchObject({ months: 2, rows: 2, qty: "10.0000" });
    expect(Number(det.body.totals.amount)).toBeCloseTo(sum, 4);
    const detItem = await api(s, "/reports/finished-goods-detail?item=FG1");
    expect(detItem.status).toBe(200);
    expect(detItem.body.rows.length).toBe(2);
    const detWh = await api(s, "/reports/finished-goods-detail?warehouse=Cabang");
    expect(detWh.status).toBe(200);
    expect(detWh.body.rows.length).toBe(1);
    expect(detWh.body.rows[0]).toMatchObject({ month: "2026-04", qty: "1.0000" });
    const detNone = await api(s, "/reports/finished-goods-detail?warehouse=TidakAda");
    expect(detNone.status).toBe(200);
    expect(detNone.body.rows.length).toBe(0);

    // Validasi
    const bad = await api(s, "/reports/finished-goods?from=2026-13-01");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
    const rev = await api(s, "/reports/finished-goods?from=2026-05-01&to=2026-03-01");
    expect(rev.status).toBe(400);
    expect(rev.body.message).toBe("from must be <= to");
    const badDet = await api(s, "/reports/finished-goods-detail?to=2026-00-10");
    expect(badDet.status).toBe(400);
    expect(badDet.body.message).toBe("Invalid date");

    // CSV
    const csv = await call("/api/v1/reports/export?report=finished-goods", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("Nomor,Tanggal,No Perintah Kerja,Kode Barang Jadi,Nama Barang Jadi,Gudang,Qty,HPP Satuan,Nilai,Memo");
    expect(csv.text).toContain(`${fgr1.body.number},2026-03-08,${wo.body.number},FG1,Barang Jadi FG1,Gudang Utama,4.0000,${fgr1.body.unit_cost},${fgr1.body.amount}`);
    const csvDet = await call("/api/v1/reports/export?report=finished-goods-detail", { token: s.token, companyId: s.companyId });
    expect(csvDet.status, csvDet.text).toBe(200);
    expect(csvDet.text).toContain("Bulan,Kode Barang Jadi,Nama Barang Jadi,Jumlah Penyelesaian,Qty,Nilai");
    expect(csvDet.text).toContain("2026-03,FG1,Barang Jadi FG1,1,4.0000,");
    expect(csvDet.text).toContain("2026-04,FG1,Barang Jadi FG1,2,6.0000,");
  });
});
