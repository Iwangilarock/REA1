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
    body: { email: `f152-${randomUUID()}@example.com`, password: "secret123", companyName: "F152 Co" },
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

describe("F152 rincian standar biaya produksi", () => {
  it("merinci harga standar bahan per BOM, standar eksplisit vs komponen, varian, dan CSV", async () => {
    const s = await setup();
    const c1 = await api(s, "/items", { code: "C1", name: "Bahan C1", unit: "KG", sellingPrice: "100" });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    const c2 = await api(s, "/items", { code: "C2", name: "Bahan C2", unit: "PCS", sellingPrice: "100" });
    expect(c2.status).toBe(201);
    const fg1 = await api(s, "/items", { code: "FG1", name: "Barang Jadi FG1", unit: "PCS", sellingPrice: "500" });
    expect(fg1.status).toBe(201);
    const fg2 = await api(s, "/items", { code: "FG2", name: "Barang Jadi FG2", unit: "PCS", sellingPrice: "900" });
    expect(fg2.status).toBe(201);
    const wh = await api(s, "/warehouses", { name: "Gudang Utama" });
    expect(wh.status).toBe(201);
    // avg: C1 = 100 (30 @100), C2 = 50 (20 @50)
    const adj1 = await api(s, "/item-adjustments", { itemId: c1.body.id, warehouseId: wh.body.id, date: "2026-03-01", qty: "30", unitCost: "100" });
    expect(adj1.status, JSON.stringify(adj1.body)).toBe(201);
    const adj2 = await api(s, "/item-adjustments", { itemId: c2.body.id, warehouseId: wh.body.id, date: "2026-03-01", qty: "20", unitCost: "50" });
    expect(adj2.status).toBe(201);

    // BOM1: qty 2 FG1 dari 4 KG C1 + 2 PCS C2 → per unit: 2*100 + 1*50 = 250 komponen, tanpa standar eksplisit
    const bom1 = await api(s, "/boms", { itemId: fg1.body.id, qty: "2", lines: [{ itemId: c1.body.id, qty: "4" }, { itemId: c2.body.id, qty: "2" }] });
    expect(bom1.status, JSON.stringify(bom1.body)).toBe(201);
    // BOM2: qty 1 FG2 dari 3 KG C1 → komponen 300, standar eksplisit 350 → varian 50
    const bom2 = await api(s, "/boms", { itemId: fg2.body.id, qty: "1", lines: [{ itemId: c1.body.id, qty: "3" }] });
    expect(bom2.status).toBe(201);
    const setStd = await api(s, `/boms/${bom2.body.id}/standard-cost`, { standardCost: "350" }, "PUT");
    expect(setStd.status, JSON.stringify(setStd.body)).toBe(200);

    const rep = await api(s, "/reports/standard-cost");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(3);
    expect(rep.body.byBom.length).toBe(2);
    const b1 = rep.body.byBom.find((x: any) => x.bomId === bom1.body.id);
    const b2 = rep.body.byBom.find((x: any) => x.bomId === bom2.body.id);
    expect(b1.componentCost).toBe("250.0000");
    expect(b1.standardCost).toBe("250.0000");
    expect(b1.standardSource).toBe("KOMPONEN");
    expect(b1.variance).toBe("0.0000");
    expect(b2.componentCost).toBe("300.0000");
    expect(b2.standardCost).toBe("350.0000");
    expect(b2.standardSource).toBe("BOM");
    expect(b2.variance).toBe("50.0000");
    expect(rep.body.totals.boms).toBe(2);
    expect(rep.body.totals.lines).toBe(3);
    expect(rep.body.totals.componentCost).toBe("550.0000");
    expect(rep.body.totals.standardCost).toBe("600.0000");
    expect(rep.body.totals.variance).toBe("50.0000");
    const r1 = rep.body.rows.find((x: any) => x.bomId === bom1.body.id && x.materialCode === "C1");
    expect(r1.qty).toBe("4.0000");
    expect(r1.qtyPerUnit).toBe("2.0000");
    expect(r1.unitPrice).toBe("100.0000");
    expect(r1.amount).toBe("200.0000");

    const f = await api(s, `/reports/standard-cost?bomId=${bom2.body.id}`);
    expect(f.status).toBe(200);
    expect(f.body.rows.length).toBe(1);
    expect(f.body.totals.standardCost).toBe("350.0000");

    const csv = await api(s, "/reports/export?report=standard-cost");
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("No BOM,Kode Barang Jadi,Nama Barang Jadi,Kode Bahan,Nama Bahan,Satuan,Qty BOM,Qty per Unit,Harga Satuan,Nilai Standar");
    expect(csv.text).toContain("Bahan C2");
  });
});
