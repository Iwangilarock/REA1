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
    body: { email: `f172-${randomUUID()}@example.com`, password: "secret123", companyName: "F172 Co" },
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

describe("F172 laporan pengambilan bahan baku per bulan", () => {
  it("daftar, rincian, filter, validasi, dan CSV", async () => {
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

    const issue1 = await api(s, "/material-issues", {
      woId: wo.body.id, date: "2026-03-08", warehouseId: wh.body.id,
      lines: [{ itemId: c1.body.id, qty: "4" }, { itemId: c2.body.id, qty: "2" }],
    });
    expect(issue1.status, JSON.stringify(issue1.body)).toBe(201);
    expect(issue1.body.total_cost).toBe("450.0000");
    const issue2 = await api(s, "/material-issues", {
      woId: wo.body.id, date: "2026-04-10", warehouseId: wh.body.id,
      lines: [{ itemId: c1.body.id, qty: "6" }],
    });
    expect(issue2.status, JSON.stringify(issue2.body)).toBe(201);
    // issue di gudang lain (tidak ada stok -> buat stok dulu)
    const adj3 = await api(s, "/item-adjustments", {
      itemId: c1.body.id, warehouseId: wh2.body.id, date: "2026-04-01", qty: "5", unitCost: "100",
    });
    expect(adj3.status).toBe(201);
    const issue3 = await api(s, "/material-issues", {
      woId: wo.body.id, date: "2026-04-11", warehouseId: wh2.body.id,
      lines: [{ itemId: c1.body.id, qty: "1" }],
    });
    expect(issue3.status, JSON.stringify(issue3.body)).toBe(201);

    // Daftar
    const list = await api(s, "/reports/material-issues");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows.length).toBe(3);
    expect(list.body.rows[0]).toMatchObject({
      number: issue1.body.number, date: "2026-03-08", woNumber: wo.body.number,
      fgCode: "FG1", fgName: "Barang Jadi FG1", warehouse: "Gudang Utama",
      lines: 2, qty: "6.0000", amount: "450.0000",
    });
    expect(list.body.rows[1]).toMatchObject({
      number: issue2.body.number, date: "2026-04-10", lines: 1, qty: "6.0000", amount: "600.0000",
    });
    expect(list.body.totals).toMatchObject({ documents: 3, lines: 4, qty: "13.0000", amount: "1150.0000" });

    // Filter daftar
    const byDate = await api(s, "/reports/material-issues?from=2026-04-01&to=2026-04-30");
    expect(byDate.status).toBe(200);
    expect(byDate.body.rows.length).toBe(2);
    expect(byDate.body.totals).toMatchObject({ documents: 2, qty: "7.0000", amount: "700.0000" });
    const byWh = await api(s, "/reports/material-issues?warehouse=Cabang");
    expect(byWh.status).toBe(200);
    expect(byWh.body.rows.length).toBe(1);
    expect(byWh.body.rows[0].warehouse).toBe("Gudang Cabang");
    const byFgCode = await api(s, "/reports/material-issues?item=FG1");
    expect(byFgCode.status).toBe(200);
    expect(byFgCode.body.rows.length).toBe(3);
    const byFgId = await api(s, `/reports/material-issues?item=${fg.body.id}`);
    expect(byFgId.status).toBe(200);
    expect(byFgId.body.rows.length).toBe(3);
    const byFgNone = await api(s, "/reports/material-issues?item=ZZZZ");
    expect(byFgNone.status).toBe(200);
    expect(byFgNone.body.rows.length).toBe(0);
    const byWo = await api(s, `/reports/material-issues?woId=${wo.body.id}`);
    expect(byWo.status).toBe(200);
    expect(byWo.body.rows.length).toBe(3);
    const otherWo = await api(s, `/reports/material-issues?woId=${randomUUID()}`);
    expect(otherWo.status).toBe(200);
    expect(otherWo.body.rows.length).toBe(0);

    // Rincian per bulan
    const det = await api(s, "/reports/material-issues-detail");
    expect(det.status, JSON.stringify(det.body)).toBe(200);
    expect(det.body.rows.length).toBe(3);
    expect(det.body.rows[0]).toMatchObject({
      month: "2026-03", itemCode: "C1", itemName: "Bahan C1", issues: 1, qty: "4.0000", amount: "400.0000",
    });
    expect(det.body.rows[1]).toMatchObject({
      month: "2026-03", itemCode: "C2", itemName: "Bahan C2", issues: 1, qty: "2.0000", amount: "50.0000",
    });
    expect(det.body.rows[2]).toMatchObject({
      month: "2026-04", itemCode: "C1", itemName: "Bahan C1", issues: 2, qty: "7.0000", amount: "700.0000",
    });
    expect(det.body.totals).toMatchObject({ months: 2, rows: 3, qty: "13.0000", amount: "1150.0000" });

    const detItem = await api(s, "/reports/material-issues-detail?item=C2");
    expect(detItem.status).toBe(200);
    expect(detItem.body.rows.length).toBe(1);
    expect(detItem.body.rows[0]).toMatchObject({ itemCode: "C2", qty: "2.0000", amount: "50.0000" });
    const detItemId = await api(s, `/reports/material-issues-detail?item=${c1.body.id}`);
    expect(detItemId.status).toBe(200);
    expect(detItemId.body.rows.length).toBe(2);
    const detWh = await api(s, "/reports/material-issues-detail?warehouse=Cabang");
    expect(detWh.status).toBe(200);
    expect(detWh.body.rows.length).toBe(1);
    expect(detWh.body.rows[0]).toMatchObject({ month: "2026-04", itemCode: "C1", qty: "1.0000", amount: "100.0000" });
    const detNone = await api(s, "/reports/material-issues-detail?warehouse=TidakAda");
    expect(detNone.status).toBe(200);
    expect(detNone.body.rows.length).toBe(0);

    // Validasi
    const bad = await api(s, "/reports/material-issues?from=2026-13-01");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
    const rev = await api(s, "/reports/material-issues?from=2026-05-01&to=2026-03-01");
    expect(rev.status).toBe(400);
    expect(rev.body.message).toBe("from must be <= to");
    const badDet = await api(s, "/reports/material-issues-detail?to=2026-00-10");
    expect(badDet.status).toBe(400);
    expect(badDet.body.message).toBe("Invalid date");

    // CSV
    const csv = await call("/api/v1/reports/export?report=material-issues", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("Nomor,Tanggal,No Perintah Kerja,Kode Barang Jadi,Nama Barang Jadi,Gudang,Baris,Qty,Nilai,Memo");
    expect(csv.text).toContain(`${issue1.body.number},2026-03-08,${wo.body.number},FG1,Barang Jadi FG1,Gudang Utama,2,6.0000,450.0000`);
    const csvDet = await call("/api/v1/reports/export?report=material-issues-detail", { token: s.token, companyId: s.companyId });
    expect(csvDet.status, csvDet.text).toBe(200);
    expect(csvDet.text).toContain("Bulan,Kode Bahan,Nama Bahan,Jumlah Pengambilan,Qty,Nilai");
    expect(csvDet.text).toContain("2026-03,C1,Bahan C1,1,4.0000,400.0000");
    expect(csvDet.text).toContain("2026-04,C1,Bahan C1,2,7.0000,700.0000");
  });
});
