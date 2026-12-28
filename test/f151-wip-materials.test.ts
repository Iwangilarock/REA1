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
    body: { email: `f151-${randomUUID()}@example.com`, password: "secret123", companyName: "F151 Co" },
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

describe("F151 bahan dalam proses per perintah kerja & nilai akun WIP", () => {
  it("merinci bahan dalam proses per WO, saldo akun WIP, filter, dan CSV", async () => {
    const s = await setup();
    const c1 = await api(s, "/items", { code: "C1", name: "Bahan C1", unit: "PCS", sellingPrice: "100" });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    const fg = await api(s, "/items", { code: "FG1", name: "Barang Jadi FG1", unit: "PCS", sellingPrice: "500" });
    expect(fg.status).toBe(201);
    const wh = await api(s, "/warehouses", { name: "Gudang Utama" });
    expect(wh.status).toBe(201);
    const adj = await api(s, "/item-adjustments", {
      itemId: c1.body.id, warehouseId: wh.body.id, date: "2026-03-01", qty: "30", unitCost: "100",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);
    const bom = await api(s, "/boms", { itemId: fg.body.id, qty: "1", lines: [{ itemId: c1.body.id, qty: "2" }] });
    expect(bom.status).toBe(201);
    const mo = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: bom.body.id, qty: "10" });
    expect(mo.status).toBe(201);
    await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
    const wo = await api(s, "/work-orders", { moId: mo.body.id, date: "2026-03-06", qty: "10" });
    expect(wo.status, JSON.stringify(wo.body)).toBe(201);

    const issue = await api(s, "/material-issues", {
      woId: wo.body.id, date: "2026-03-08", warehouseId: wh.body.id, lines: [{ itemId: c1.body.id, qty: "4" }],
    });
    expect(issue.status, JSON.stringify(issue.body)).toBe(201);
    expect(issue.body.total_cost).toBe("400.0000");
    const alloc = await api(s, "/cost-allocations", { woId: wo.body.id, date: "2026-03-09", amount: "150" });
    expect(alloc.status).toBe(201);
    const fgs = await api(s, "/finished-goods-receipts", { woId: wo.body.id, warehouseId: wh.body.id, date: "2026-03-10", qty: "2" });
    expect(fgs.status, JSON.stringify(fgs.body)).toBe(201);

    const r = await api(s, "/reports/wip-materials");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0]).toMatchObject({
      woNumber: wo.body.number, itemCode: "FG1", itemName: "Barang Jadi FG1",
      materialCode: "C1", materialName: "Bahan C1", qty: "4.0000", amount: "400.0000",
    });
    expect(r.body.byWorkOrder[0]).toMatchObject({
      woNumber: wo.body.number, status: "OPEN", lines: 1,
      materialCost: "400.0000", allocatedCost: "150.0000",
    });
    const fgAmt = Number(r.body.byWorkOrder[0].finishedGoodsAmount);
    expect(Number(r.body.byWorkOrder[0].wipValue)).toBeCloseTo(550 - fgAmt, 4);
    expect(r.body.totals).toMatchObject({ workOrders: 1, lines: 1, materialCost: "400.0000", allocatedCost: "150.0000" });
    expect(Number(r.body.totals.wipValue)).toBeCloseTo(550 - fgAmt, 4);
    expect(r.body.accounts.length).toBe(1);
    expect(Number(r.body.accounts[0].balance)).toBeCloseTo(550 - fgAmt, 4);
    expect(Number(r.body.totals.accountBalance)).toBeCloseTo(550 - fgAmt, 4);

    // filter tanggal & woId
    const before = await api(s, "/reports/wip-materials?from=2026-04-01");
    expect(before.status).toBe(200);
    expect(before.body.rows.length).toBe(0);
    expect(before.body.totals.wipValue).toBe("0.0000");
    const other = await api(s, `/reports/wip-materials?woId=${randomUUID()}`);
    expect(other.status).toBe(200);
    expect(other.body.totals.workOrders).toBe(0);
    const bad = await api(s, "/reports/wip-materials?from=2026-13-01");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
    const rev = await api(s, "/reports/wip-materials?from=2026-04-01&to=2026-03-01");
    expect(rev.status).toBe(400);
    expect(rev.body.message).toBe("from must be <= to");

    // CSV
    const csv = await call("/api/v1/reports/export?report=wip-materials", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("No Perintah Kerja,Tanggal WO,Kode Barang Jadi,Nama Barang Jadi,No Pengambilan,Tanggal Ambil,Kode Bahan,Nama Bahan,Qty,Nilai");
    expect(csv.text).toContain(`${wo.body.number},2026-03-06,FG1,Barang Jadi FG1,`);
    expect(csv.text).toContain("Bahan C1,4.0000,400.0000");
  });
});
