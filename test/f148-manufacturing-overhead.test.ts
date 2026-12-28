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
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* csv or empty */ }
  return { status: res.status, body, headers: res.headers, text };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f148-${randomUUID()}@example.com`, password: "secret123", companyName: "F148 Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function woFixture(s: Ctx) {
  const c1 = await api(s, "/items", { code: "C1", name: "Bahan C1", unit: "PCS", sellingPrice: "100" });
  expect(c1.status, JSON.stringify(c1.body)).toBe(201);
  const fg = await api(s, "/items", { code: "FG1", name: "Barang Jadi FG1", unit: "PCS", sellingPrice: "500" });
  expect(fg.status, JSON.stringify(fg.body)).toBe(201);
  const wh = await api(s, "/warehouses", { name: "Gudang Utama" });
  expect(wh.status).toBe(201);
  const adj = await api(s, "/item-adjustments", {
    itemId: c1.body.id, warehouseId: wh.body.id, date: "2026-03-01", qty: "30", unitCost: "100",
  });
  expect(adj.status, JSON.stringify(adj.body)).toBe(201);
  const bom = await api(s, "/boms", { itemId: fg.body.id, qty: "1", lines: [{ itemId: c1.body.id, qty: "2" }] });
  expect(bom.status, JSON.stringify(bom.body)).toBe(201);
  const mo = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: bom.body.id, qty: "10" });
  expect(mo.status, JSON.stringify(mo.body)).toBe(201);
  await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
  const wo = await api(s, "/work-orders", { moId: mo.body.id, date: "2026-03-06", qty: "10" });
  expect(wo.status, JSON.stringify(wo.body)).toBe(201);
  return { fg: fg.body, wo: wo.body as { id: string; number: string } };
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
  await app?.close();
});

describe("F148 rincian alokasi overhead manufaktur", () => {
  it("merinci alokasi overhead & subkon per perintah kerja dengan filter, ringkasan, dan CSV", async () => {
    const s = await setup();
    const f = await woFixture(s);

    const a1 = await api(s, "/cost-allocations", { woId: f.wo.id, date: "2026-03-08", amount: "150", memo: "Listrik pabrik" });
    expect(a1.status, JSON.stringify(a1.body)).toBe(201);
    const a2 = await api(s, "/subcontract-costs", {
      woId: f.wo.id, date: "2026-03-09", amount: "50", vendorName: "Subkon A", memo: "Subkon bubut",
    });
    expect(a2.status, JSON.stringify(a2.body)).toBe(201);

    // void satu alokasi tidak ikut dihitung
    const a3 = await api(s, "/cost-allocations", { woId: f.wo.id, date: "2026-03-10", amount: "25", memo: "Batal" });
    expect(a3.status).toBe(201);
    const vd = await api(s, `/cost-allocations/${a3.body.id}/void`, {});
    expect(vd.status, JSON.stringify(vd.body)).toBe(201);

    const r = await api(s, "/reports/manufacturing-overhead");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.totals).toMatchObject({
      workOrders: 1, allocations: 2,
      overheadAmount: "150.0000", subcontractAmount: "50.0000", amount: "200.0000",
    });
    expect(r.body.rows.length).toBe(2);
    expect(r.body.rows[0]).toMatchObject({
      woNumber: f.wo.number, itemCode: "FG1", itemName: "Barang Jadi FG1",
      kind: "OVERHEAD", amount: "150.0000", memo: "Listrik pabrik",
    });
    expect(r.body.rows[0].accountCode).toBeTruthy();
    expect(r.body.rows[1]).toMatchObject({ kind: "SUBCON", vendorName: "Subkon A", amount: "50.0000" });
    expect(r.body.byWorkOrder[0]).toMatchObject({
      woId: f.wo.id, woNumber: f.wo.number, allocations: 2,
      overheadAmount: "150.0000", subcontractAmount: "50.0000", amount: "200.0000",
    });

    // filter jenis
    const k = await api(s, "/reports/manufacturing-overhead?kind=OVERHEAD");
    expect(k.status).toBe(200);
    expect(k.body.rows.length).toBe(1);
    expect(k.body.totals.amount).toBe("150.0000");
    const badKind = await api(s, "/reports/manufacturing-overhead?kind=XX");
    expect(badKind.status).toBe(400);
    expect(badKind.body.message).toBe("Invalid kind");

    // filter rentang tanggal & woId
    const inRange = await api(s, "/reports/manufacturing-overhead?from=2026-03-09&to=2026-03-09");
    expect(inRange.status).toBe(200);
    expect(inRange.body.rows.length).toBe(1);
    expect(inRange.body.totals.amount).toBe("50.0000");
    const byWo = await api(s, `/reports/manufacturing-overhead?woId=${f.wo.id}`);
    expect(byWo.body.totals.allocations).toBe(2);
    const otherWo = await api(s, `/reports/manufacturing-overhead?woId=${randomUUID()}`);
    expect(otherWo.status).toBe(200);
    expect(otherWo.body.rows.length).toBe(0);
    expect(otherWo.body.totals.amount).toBe("0.0000");

    // CSV
    const csv = await call("/api/v1/reports/export?report=manufacturing-overhead", {
      token: s.token, companyId: s.companyId,
    });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("No Alokasi,Tanggal,No Perintah Kerja,Kode Barang,Nama Barang,Jenis,Pemasok,Akun Kredit,Nilai,Memo");
    expect(csv.text).toContain(`${f.wo.number},FG1,Barang Jadi FG1,OVERHEAD`);
    expect(csv.text).toContain("Subkon A");
  });
});
