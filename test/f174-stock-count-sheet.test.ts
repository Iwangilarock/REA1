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
    body: { email: `f174-${randomUUID()}@example.com`, password: "secret123", companyName: "F174 Co" },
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

describe("F174 lembar penghitungan stok fisik", () => {
  it("baris per gudang × barang, filter, asOf, validasi, dan CSV", async () => {
    const s = await setup();
    const cat = await api(s, "/categories", { kind: "ITEM", name: "Semen" });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    const a1 = await api(s, "/items", { code: "A1", name: "Semen A", type: "INVENTORY", unit: "SAK", unitPrice: "100", purchasePrice: "60000", isActive: true, categoryId: cat.body.id });
    expect(a1.status, JSON.stringify(a1.body)).toBe(201);
    const b1 = await api(s, "/items", { code: "B1", name: "Pasir B", type: "INVENTORY", unit: "M3", unitPrice: "50", purchasePrice: "25000", isActive: true });
    expect(b1.status, JSON.stringify(b1.body)).toBe(201);
    const wh = await api(s, "/warehouses", { name: "Gudang Utama" });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    const wh2 = await api(s, "/warehouses", { name: "Gudang Cabang" });
    expect(wh2.status, JSON.stringify(wh2.body)).toBe(201);

    const adj1 = await api(s, "/item-adjustments", { itemId: a1.body.id, warehouseId: wh.body.id, date: "2026-04-01", qty: "40", unitCost: "60000" });
    expect(adj1.status, JSON.stringify(adj1.body)).toBe(201);
    const adj2 = await api(s, "/item-adjustments", { itemId: b1.body.id, warehouseId: wh.body.id, date: "2026-04-02", qty: "5", unitCost: "25000" });
    expect(adj2.status, JSON.stringify(adj2.body)).toBe(201);
    const adj3 = await api(s, "/item-adjustments", { itemId: a1.body.id, warehouseId: wh2.body.id, date: "2026-04-03", qty: "10", unitCost: "60000" });
    expect(adj3.status, JSON.stringify(adj3.body)).toBe(201);

    // Semua baris (termasuk stok 0): 2 gudang × 2 barang
    const all = await api(s, "/reports/stock-count-sheet");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.rows.length).toBe(4);
    expect(all.body.rows[0]).toMatchObject({
      lineNo: 1, warehouse: "Gudang Cabang", itemCode: "A1", itemName: "Semen A", unit: "SAK", category: "Semen",
      qtySystem: "10.0000", qtyCounted: "", difference: "", lastMovementDate: "2026-04-03",
    });
    expect(all.body.rows[1]).toMatchObject({
      lineNo: 2, warehouse: "Gudang Cabang", itemCode: "B1", qtySystem: "0.0000", lastMovementDate: "",
    });
    expect(all.body.rows[2]).toMatchObject({
      lineNo: 3, warehouse: "Gudang Utama", itemCode: "A1", qtySystem: "40.0000", lastMovementDate: "2026-04-01",
    });
    expect(all.body.rows[3]).toMatchObject({
      lineNo: 4, warehouse: "Gudang Utama", itemCode: "B1", qtySystem: "5.0000", lastMovementDate: "2026-04-02",
    });
    expect(all.body.totals).toMatchObject({ items: 4, warehouses: 2, qtySystem: "55.0000" });

    // Tanpa stok nol
    const nz = await api(s, "/reports/stock-count-sheet?includeZero=false");
    expect(nz.status).toBe(200);
    expect(nz.body.rows.length).toBe(3);
    expect(nz.body.totals.qtySystem).toBe("55.0000");

    // Filter gudang
    const byWh = await api(s, "/reports/stock-count-sheet?warehouse=Cabang");
    expect(byWh.status).toBe(200);
    expect(byWh.body.rows.length).toBe(2);
    expect(byWh.body.totals.qtySystem).toBe("10.0000");
    const byWhNz = await api(s, "/reports/stock-count-sheet?warehouse=Cabang&includeZero=false");
    expect(byWhNz.body.rows.length).toBe(1);
    expect(byWhNz.body.rows[0].qtySystem).toBe("10.0000");

    // Filter barang: kode, UUID, tidak ada
    const byCode = await api(s, "/reports/stock-count-sheet?item=B1");
    expect(byCode.status).toBe(200);
    expect(byCode.body.rows.length).toBe(2);
    expect(byCode.body.totals.qtySystem).toBe("5.0000");
    const byId = await api(s, `/reports/stock-count-sheet?item=${a1.body.id}`);
    expect(byId.body.rows.length).toBe(2);
    expect(byId.body.totals.qtySystem).toBe("50.0000");
    const byNone = await api(s, "/reports/stock-count-sheet?item=ZZZZ");
    expect(byNone.status).toBe(200);
    expect(byNone.body.rows.length).toBe(0);

    // Filter kategori
    const byCat = await api(s, "/reports/stock-count-sheet?category=semen");
    expect(byCat.status).toBe(200);
    expect(byCat.body.rows.length).toBe(2);
    expect(byCat.body.totals.qtySystem).toBe("50.0000");
    const byCatNone = await api(s, "/reports/stock-count-sheet?category=TidakAda");
    expect(byCatNone.body.rows.length).toBe(0);

    // asOf: mutasi setelah tanggal diabaikan
    const asOf = await api(s, "/reports/stock-count-sheet?asOf=2026-04-02");
    expect(asOf.status).toBe(200);
    expect(asOf.body.rows.length).toBe(4);
    expect(asOf.body.rows[0]).toMatchObject({ warehouse: "Gudang Cabang", itemCode: "A1", qtySystem: "0.0000", lastMovementDate: "" });
    expect(asOf.body.totals.qtySystem).toBe("45.0000");

    // Validasi tanggal
    const bad = await api(s, "/reports/stock-count-sheet?asOf=2026-13-01");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");

    // CSV
    const csv = await call("/api/v1/reports/export?report=stock-count-sheet", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("No,Gudang,Kode Barang,Nama Barang,Satuan,Kategori,Qty Sistem,Qty Hitung,Selisih,Keterangan,Mutasi Terakhir");
    expect(csv.text).toContain("1,Gudang Cabang,A1,Semen A,SAK,Semen,10.0000,,,,");
    expect(csv.text).toContain(",Gudang Utama,B1,Pasir B,M3,,5.0000,,,,");
    const csvWh = await call("/api/v1/reports/export?report=stock-count-sheet&warehouse=Cabang&includeZero=false", { token: s.token, companyId: s.companyId });
    expect(csvWh.status, csvWh.text).toBe(200);
    expect(csvWh.text).toContain("Gudang Cabang,A1,Semen A");
    expect(csvWh.text).not.toContain("Gudang Utama");
  });
});
