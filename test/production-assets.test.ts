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
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Produksi Aset Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

function assetBody(over: Record<string, unknown> = {}) {
  return {
    name: "Mesin",
    acquisitionDate: "2026-01-15",
    cost: "12000000",
    salvageValue: "0",
    usefulLifeMonths: 12,
    method: "SL",
    ...over,
  };
}

async function createAsset(s: Ctx, over: Record<string, unknown> = {}) {
  const r = await api(s, "/fixed-assets", assetBody(over));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; location: string };
}

async function makeItem(s: Ctx, code: string, name = code) {
  const r = await api(s, "/items", { code, name, unit: "PCS", sellingPrice: "5000" });
  expect(r.status).toBe(201);
  return r.body as { id: string; code: string };
}

async function makeWarehouse(s: Ctx, name = "Gudang Utama") {
  const r = await api(s, "/warehouses", { name });
  expect(r.status).toBe(201);
  return r.body as { id: string };
}

async function stockSet(s: Ctx, itemId: string, warehouseId: string, qty: string, unitCost: string, date = "2026-03-01") {
  const r = await api(s, "/item-adjustments", { itemId, warehouseId, date, qty, unitCost });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function makeBom(s: Ctx, itemId: string, lines: { itemId: string; qty: string }[], qty = "1") {
  const r = await api(s, "/boms", { itemId, qty, lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}

async function makeConfirmedMo(s: Ctx, bomId: string, qty: string, date = "2026-03-05") {
  const mo = await api(s, "/manufacturing-orders", { date, bomId, qty });
  expect(mo.status, JSON.stringify(mo.body)).toBe(201);
  const c = await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
  expect(c.status).toBe(201);
  return mo.body as { id: string; number: string };
}

async function makeWo(s: Ctx, moId: string, qty: string, date = "2026-03-06") {
  const r = await api(s, "/work-orders", { moId, date, qty });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function issue(s: Ctx, woId: string, warehouseId: string, itemId: string, qty: string, date: string) {
  const r = await api(s, "/material-issues", {
    woId, warehouseId, date, lines: [{ itemId, qty }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; total_cost: string };
}

async function allocate(s: Ctx, woId: string, amount: string, date: string) {
  const r = await api(s, "/cost-allocations", { woId, date, amount });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function receive(s: Ctx, woId: string, warehouseId: string, qty: string, date: string) {
  const r = await api(s, "/finished-goods-receipts", { woId, warehouseId, date, qty });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; amount: string };
}

/** FG needs 2x C1; C1 stock 100 @ 100.000. MO 10 confirmed, WO 10 open. */
async function woFixture(s: Ctx, opts: { woDate?: string; moQty?: string; woQty?: string; tag?: string } = {}) {
  const tag = opts.tag ?? "";
  const c1 = await makeItem(s, `C1${tag}`, "Komponen 1");
  const fg = await makeItem(s, `FG1${tag}`, "Barang Jadi 1");
  const wh = await makeWarehouse(s, `Gudang ${tag || "A"}`);
  await stockSet(s, c1.id, wh.id, "100", "100000");
  const bom = await makeBom(s, fg.id, [{ itemId: c1.id, qty: "2" }], "1");
  const mo = await makeConfirmedMo(s, bom.id, opts.moQty ?? "10");
  const wo = await makeWo(s, mo.id, opts.woQty ?? "10", opts.woDate ?? "2026-03-06");
  return { c1, fg, wh, bom, mo, wo };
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

describe("F14 production & asset location", () => {
  it("asset created with location stores and returns it on list and detail", async () => {
    const s = await setup();
    const fa = await createAsset(s, { location: "Gudang A" });
    expect(fa.location).toBe("Gudang A");
    const list = await api(s, "/fixed-assets");
    expect(list.body.data[0].location).toBe("Gudang A");
    const detail = await api(s, `/fixed-assets/${fa.id}`);
    expect(detail.body.location).toBe("Gudang A");
  });

  it("asset created without location defaults to empty string", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const detail = await api(s, `/fixed-assets/${fa.id}`);
    expect(detail.body.location).toBe("");
  });

  it("move updates asset location and records a movement", async () => {
    const s = await setup();
    const fa = await createAsset(s, { location: "Gudang A" });
    const m = await api(s, `/fixed-assets/${fa.id}/move`, {
      date: "2026-04-01", toLocation: "Cabang B", memo: "pindah",
    });
    expect(m.status, JSON.stringify(m.body)).toBe(201);
    expect(m.body.assetId).toBe(fa.id);
    expect(m.body.number).toBe(fa.number);
    expect(m.body.fromLocation).toBe("Gudang A");
    expect(m.body.toLocation).toBe("Cabang B");
    expect(m.body.location).toBe("Cabang B");
    expect(m.body.memo).toBe("pindah");
    const detail = await api(s, `/fixed-assets/${fa.id}`);
    expect(detail.body.location).toBe("Cabang B");
    const mv = await api(s, `/fixed-assets/${fa.id}/movements`);
    expect(mv.status).toBe(200);
    expect(mv.body.data.length).toBe(1);
    expect(mv.body.data[0].fromLocation).toBe("Gudang A");
    expect(mv.body.data[0].toLocation).toBe("Cabang B");
    expect(mv.body.data[0].memo).toBe("pindah");
  });

  it("move trims toLocation and rejects empty toLocation", async () => {
    const s = await setup();
    const fa = await createAsset(s, { location: "A" });
    const empty = await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-04-01", toLocation: "   " });
    expect(empty.status).toBe(400);
    expect(empty.body.message).toContain("toLocation required");
    const missing = await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-04-01" });
    expect(missing.status).toBe(400);
    const ok = await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-04-01", toLocation: "  B  " });
    expect(ok.status).toBe(201);
    expect(ok.body.location).toBe("B");
  });

  it("move to same location is rejected", async () => {
    const s = await setup();
    const fa = await createAsset(s, { location: "Gudang A" });
    const r = await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-04-01", toLocation: "Gudang A" });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("toLocation must differ");
    const mv = await api(s, `/fixed-assets/${fa.id}/movements`);
    expect(mv.body.data.length).toBe(0);
  });

  it("move DISPOSED asset is rejected with 400", async () => {
    const s = await setup();
    const fa = await createAsset(s, { location: "A" });
    const d = await api(s, `/fixed-assets/${fa.id}/dispose`, { date: "2026-02-01", proceeds: "0" });
    expect(d.status).toBe(201);
    const r = await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-04-01", toLocation: "B" });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("Only active assets can be moved");
  });

  it("move posts no journal", async () => {
    const s = await setup();
    const fa = await createAsset(s, { location: "A" });
    const before = await api(s, "/journals?limit=500");
    const countBefore = (before.body.data as unknown[]).length;
    const m = await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-04-01", toLocation: "B" });
    expect(m.status).toBe(201);
    const after = await api(s, "/journals?limit=500");
    expect((after.body.data as unknown[]).length).toBe(countBefore);
  });

  it("movements are ordered date DESC", async () => {
    const s = await setup();
    const fa = await createAsset(s, { location: "A" });
    await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-02-01", toLocation: "B" });
    await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-04-01", toLocation: "C" });
    await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-03-01", toLocation: "D" });
    const mv = await api(s, `/fixed-assets/${fa.id}/movements`);
    expect(mv.body.data.map((m: { date: string }) => m.date)).toEqual([
      "2026-04-01", "2026-03-01", "2026-02-01",
    ]);
    expect(mv.body.data[0].toLocation).toBe("C");
  });

  it("movements of unknown asset returns 404", async () => {
    const s = await setup();
    const r = await api(s, `/fixed-assets/${randomUUID()}/movements`);
    expect(r.status).toBe(404);
  });

  it("move validates date and unknown asset returns 404", async () => {
    const s = await setup();
    const fa = await createAsset(s, { location: "A" });
    const bad = await api(s, `/fixed-assets/${fa.id}/move`, { date: "2026-13-40", toLocation: "B" });
    expect(bad.status).toBe(400);
    const unknown = await api(s, `/fixed-assets/${randomUUID()}/move`, { date: "2026-04-01", toLocation: "B" });
    expect(unknown.status).toBe(404);
  });

  it("assets-by-location groups two assets at different locations", async () => {
    const s = await setup();
    await createAsset(s, { name: "A1", location: "Gudang A", cost: "10000000" });
    await createAsset(s, { name: "A2", location: "Gudang A", cost: "5000000" });
    await createAsset(s, { name: "B1", location: "Cabang B", cost: "20000000" });
    const r = await api(s, "/reports/assets-by-location");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(2);
    const gA = r.body.rows.find((x: { location: string }) => x.location === "Gudang A");
    const gB = r.body.rows.find((x: { location: string }) => x.location === "Cabang B");
    expect(gA.count).toBe(2);
    expect(Number(gA.cost)).toBe(15000000);
    expect(gB.count).toBe(1);
    expect(Number(gB.cost)).toBe(20000000);
    expect(r.body.totals.count).toBe(3);
    expect(Number(r.body.totals.cost)).toBe(35000000);
  });

  it("assets-by-location bookValue = cost - accumulated depreciation", async () => {
    const s = await setup();
    await createAsset(s, { name: "A1", location: "Gudang A", cost: "12000000", usefulLifeMonths: 12 });
    const run = await api(s, "/depreciation-runs", { date: "2026-03-01" });
    expect(run.status).toBe(201);
    const r = await api(s, "/reports/assets-by-location");
    const g = r.body.rows[0];
    expect(Number(g.accumulatedDepreciation)).toBe(3000000);
    expect(Number(g.bookValue)).toBe(9000000);
    expect(Number(g.cost)).toBe(12000000);
    expect(Number(r.body.totals.accumulatedDepreciation)).toBe(3000000);
    expect(Number(r.body.totals.bookValue)).toBe(9000000);
  });

  it("assets-by-location excludes DISPOSED and VOID assets", async () => {
    const s = await setup();
    const keep = await createAsset(s, { name: "Keep", location: "A", cost: "1000000" });
    const disp = await createAsset(s, { name: "Disp", location: "A", cost: "2000000" });
    const voided = await createAsset(s, { name: "Void", location: "A", cost: "3000000" });
    await api(s, `/fixed-assets/${disp.id}/dispose`, { date: "2026-02-01", proceeds: "0" });
    await api(s, `/fixed-assets/${voided.id}/void`, {});
    const r = await api(s, "/reports/assets-by-location");
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].count).toBe(1);
    expect(Number(r.body.rows[0].cost)).toBe(1000000);
    expect(r.body.totals.count).toBe(1);
    expect(keep.id).toBeTruthy();
  });

  it("assets-by-location keeps empty-string location in totals", async () => {
    const s = await setup();
    await createAsset(s, { name: "NoLoc", cost: "4000000" });
    await createAsset(s, { name: "Loc", location: "A", cost: "1000000" });
    const r = await api(s, "/reports/assets-by-location");
    const empty = r.body.rows.find((x: { location: string }) => x.location === "");
    expect(empty).toBeTruthy();
    expect(empty.count).toBe(1);
    expect(Number(empty.cost)).toBe(4000000);
    expect(r.body.totals.count).toBe(2);
    expect(Number(r.body.totals.cost)).toBe(5000000);
  });

  it("assets-by-location sorted by location ascending", async () => {
    const s = await setup();
    await createAsset(s, { name: "Z", location: "Gudang Z" });
    await createAsset(s, { name: "A", location: "Gudang A" });
    const r = await api(s, "/reports/assets-by-location");
    expect(r.body.rows.map((x: { location: string }) => x.location)).toEqual(["Gudang A", "Gudang Z"]);
  });

  it("WO history returns material issues, cost allocations, finished goods and timeline", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const ms = await issue(s, f.wo.id, f.wh.id, f.c1.id, "20", "2026-03-07");
    const cdt = await allocate(s, f.wo.id, "350000", "2026-03-08");
    const fgs = await receive(s, f.wo.id, f.wh.id, "10", "2026-03-09");
    const h = await api(s, `/work-orders/${f.wo.id}/history`);
    expect(h.status, JSON.stringify(h.body)).toBe(200);
    expect(h.body.id).toBe(f.wo.id);
    expect(h.body.number).toBe(f.wo.number);
    expect(h.body.status).toBe("OPEN");
    expect(h.body.itemCode).toBe("FG1");
    expect(h.body.itemName).toBe("Barang Jadi 1");
    expect(Number(h.body.qty)).toBe(10);
    expect(Number(h.body.receivedQty)).toBe(10);
    expect(h.body.materialIssues.length).toBe(1);
    expect(h.body.materialIssues[0].number).toBe(ms.number);
    expect(Number(h.body.materialIssues[0].totalCost)).toBe(2000000);
    expect(h.body.costAllocations.length).toBe(1);
    expect(h.body.costAllocations[0].number).toBe(cdt.number);
    expect(Number(h.body.costAllocations[0].amount)).toBe(350000);
    expect(h.body.finishedGoods.length).toBe(1);
    expect(h.body.finishedGoods[0].number).toBe(fgs.number);
    expect(Number(h.body.finishedGoods[0].qty)).toBe(10);
  });

  it("WO history timeline is ordered date ASC with type order on same date", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await issue(s, f.wo.id, f.wh.id, f.c1.id, "20", "2026-03-07");
    await allocate(s, f.wo.id, "100000", "2026-03-07");
    await receive(s, f.wo.id, f.wh.id, "5", "2026-03-07");
    await issue(s, f.wo.id, f.wh.id, f.c1.id, "10", "2026-03-08");
    const h = await api(s, `/work-orders/${f.wo.id}/history`);
    const types = h.body.timeline.map((t: { type: string }) => t.type);
    expect(types[0]).toBe("WO_CREATED");
    const after = types.slice(1);
    expect(after).toEqual([
      "MATERIAL_ISSUE", "COST_ALLOCATION", "FINISHED_GOODS", "MATERIAL_ISSUE",
    ]);
    const dates = h.body.timeline.map((t: { date: string }) => t.date);
    expect(dates).toEqual([...dates].sort());
  });

  it("WO history returns 404 for unknown id", async () => {
    const s = await setup();
    const r = await api(s, `/work-orders/${randomUUID()}/history`);
    expect(r.status).toBe(404);
  });

  it("production-cost sums 2 issues and 1 allocation with unitCost = total / receivedQty", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await issue(s, f.wo.id, f.wh.id, f.c1.id, "20", "2026-03-07");
    await issue(s, f.wo.id, f.wh.id, f.c1.id, "10", "2026-03-08");
    await allocate(s, f.wo.id, "300000", "2026-03-09");
    await receive(s, f.wo.id, f.wh.id, "10", "2026-03-10");
    const r = await api(s, "/reports/production-cost");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    const row = r.body.rows[0];
    expect(row.woId).toBe(f.wo.id);
    expect(Number(row.materialCost)).toBe(3000000);
    expect(Number(row.allocatedCost)).toBe(300000);
    expect(Number(row.totalCost)).toBe(3300000);
    expect(Number(row.receivedQty)).toBe(10);
    expect(Number(row.unitCost)).toBe(330000);
    expect(Number(row.finishedQty)).toBe(10);
    expect(row.varianceAmount).toBe("0.0000");
  });

  it("production-cost unitCost is 0 when receivedQty is 0", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await issue(s, f.wo.id, f.wh.id, f.c1.id, "20", "2026-03-07");
    const r = await api(s, "/reports/production-cost");
    const row = r.body.rows[0];
    expect(Number(row.receivedQty)).toBe(0);
    expect(row.unitCost).toBe("0.0000");
    expect(Number(row.finishedQty)).toBe(0);
  });

  it("production-cost excludes VOID work orders", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await issue(s, f.wo.id, f.wh.id, f.c1.id, "20", "2026-03-07");
    const db = await getDb();
    await db.query(`UPDATE work_orders SET status = 'VOID' WHERE id = $1`, [f.wo.id]);
    const r = await api(s, "/reports/production-cost");
    expect(r.body.rows.length).toBe(0);
    expect(Number(r.body.totals.totalCost)).toBe(0);
  });

  it("production-cost filters by itemId and date range", async () => {
    const s = await setup();
    const f = await woFixture(s, { woDate: "2026-03-06" });
    await issue(s, f.wo.id, f.wh.id, f.c1.id, "20", "2026-03-07");
    const f2 = await woFixture(s, { woDate: "2026-04-06", tag: "B" });
    const inRange = await api(s, `/reports/production-cost?itemId=${f.fg.id}&from=2026-03-01&to=2026-03-31`);
    expect(inRange.status).toBe(200);
    expect(inRange.body.rows.length).toBe(1);
    expect(inRange.body.rows[0].woId).toBe(f.wo.id);
    const all = await api(s, `/reports/production-cost?itemId=${f.fg.id}`);
    expect(all.body.rows.length).toBe(1);
    const byOtherItem = await api(s, `/reports/production-cost?itemId=${f2.fg.id}`);
    expect(byOtherItem.body.rows.length).toBe(1);
    expect(byOtherItem.body.rows[0].woId).toBe(f2.wo.id);
    const april = await api(s, "/reports/production-cost?from=2026-04-01&to=2026-04-30");
    expect(april.body.rows.length).toBe(1);
    expect(april.body.rows[0].woId).toBe(f2.wo.id);
    const none = await api(s, `/reports/production-cost?from=2027-01-01&to=2027-01-31`);
    expect(none.body.rows.length).toBe(0);
  });

  it("production-cost rejects invalid dates with 400", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/production-cost?from=2026-13-40");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
    const bad2 = await api(s, "/reports/production-cost?to=abc");
    expect(bad2.status).toBe(400);
    expect(bad2.body.message).toBe("Invalid date");
  });

  it("production-cost totals equal sum of rows and include finishedQty", async () => {
    const s = await setup();
    const f = await woFixture(s, { woQty: "10", moQty: "10" });
    await issue(s, f.wo.id, f.wh.id, f.c1.id, "20", "2026-03-07");
    await receive(s, f.wo.id, f.wh.id, "6", "2026-03-08");
    const fam = await woFixture(s, { woDate: "2026-03-07", tag: "B" });
    await allocate(s, fam.wo.id, "150000", "2026-03-08");
    const r = await api(s, "/reports/production-cost");
    expect(r.body.rows.length).toBe(2);
    const sumMaterial = r.body.rows.reduce((a: number, x: { materialCost: string }) => a + Number(x.materialCost), 0);
    const sumAlloc = r.body.rows.reduce((a: number, x: { allocatedCost: string }) => a + Number(x.allocatedCost), 0);
    const sumTotal = r.body.rows.reduce((a: number, x: { totalCost: string }) => a + Number(x.totalCost), 0);
    const sumFinished = r.body.rows.reduce((a: number, x: { finishedQty: string }) => a + Number(x.finishedQty), 0);
    const sumReceived = r.body.rows.reduce((a: number, x: { receivedQty: string }) => a + Number(x.receivedQty), 0);
    expect(Number(r.body.totals.materialCost)).toBe(sumMaterial);
    expect(Number(r.body.totals.allocatedCost)).toBe(sumAlloc);
    expect(Number(r.body.totals.totalCost)).toBe(sumTotal);
    expect(Number(r.body.totals.finishedQty)).toBe(sumFinished);
    expect(Number(r.body.totals.receivedQty)).toBe(sumReceived);
    expect(sumFinished).toBe(6);
  });

  it("production-summary aggregates two WOs of same item", async () => {
    const s = await setup();
    const c1 = await makeItem(s, "C1", "Komponen 1");
    const fg = await makeItem(s, "FG1", "Barang Jadi 1");
    const wh = await makeWarehouse(s, "Gudang Summary");
    await stockSet(s, c1.id, wh.id, "200", "100000");
    const bom = await makeBom(s, fg.id, [{ itemId: c1.id, qty: "2" }], "1");
    const mo = await makeConfirmedMo(s, bom.id, "20");
    const w1 = await makeWo(s, mo.id, "10", "2026-03-06");
    const w2 = await makeWo(s, mo.id, "10", "2026-03-07");
    await issue(s, w1.id, wh.id, c1.id, "20", "2026-03-07");
    const a1 = await allocate(s, w1.id, "100000", "2026-03-08");
    await receive(s, w1.id, wh.id, "10", "2026-03-08");
    await issue(s, w2.id, wh.id, c1.id, "20", "2026-03-08");
    const a2 = await allocate(s, w2.id, "100000", "2026-03-09");
    await receive(s, w2.id, wh.id, "5", "2026-03-09");
    const r = await api(s, "/reports/production-summary");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    const row = r.body.rows[0];
    expect(row.itemId).toBe(fg.id);
    expect(row.code).toBe("FG1");
    expect(row.woCount).toBe(2);
    expect(Number(row.qtyPlanned)).toBe(20);
    expect(Number(row.qtyProduced)).toBe(15);
    expect(Number(row.totalCost)).toBe(4200000);
    expect(Number(row.unitCost)).toBe(280000);
    expect(a1.id && a2.id).toBeTruthy();
    expect(Number(r.body.totals.qtyPlanned)).toBe(20);
    expect(Number(r.body.totals.qtyProduced)).toBe(15);
    expect(Number(r.body.totals.totalCost)).toBe(4200000);
  });

  it("production-summary unitCost is 0 when qtyProduced is 0", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await allocate(s, f.wo.id, "50000", "2026-03-07");
    const r = await api(s, "/reports/production-summary");
    expect(r.body.rows.length).toBe(1);
    expect(Number(r.body.rows[0].qtyProduced)).toBe(0);
    expect(r.body.rows[0].unitCost).toBe("0.0000");
    expect(Number(r.body.rows[0].totalCost)).toBe(50000);
  });

  it("production-summary filters by date range and separates items", async () => {
    const s = await setup();
    const f1 = await woFixture(s, { woDate: "2026-03-06" });
    const f2 = await woFixture(s, { woDate: "2026-04-06", tag: "B" });
    const all = await api(s, "/reports/production-summary");
    expect(all.body.rows.length).toBe(2);
    const march = await api(s, "/reports/production-summary?from=2026-03-01&to=2026-03-31");
    expect(march.body.rows.length).toBe(1);
    expect(march.body.rows[0].itemId).toBe(f1.fg.id);
    expect(Number(march.body.totals.qtyPlanned)).toBe(10);
    const invalid = await api(s, "/reports/production-summary?from=2026-99-99");
    expect(invalid.status).toBe(400);
    expect(invalid.body.message).toBe("Invalid date");
    expect(f2.fg.id).not.toBe(f1.fg.id);
  });

  it("listWorkOrders filters by status", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const open = await api(s, "/work-orders?status=OPEN");
    expect(open.status).toBe(200);
    expect(open.body.data.length).toBe(1);
    const closed = await api(s, "/work-orders?status=CLOSED");
    expect(closed.body.data.length).toBe(0);
    expect(f.wo.id).toBeTruthy();
  });

  it("listWorkOrders filters by itemId and date range", async () => {
    const s = await setup();
    const f1 = await woFixture(s, { woDate: "2026-03-06" });
    const f2 = await woFixture(s, { woDate: "2026-04-06", tag: "B" });
    const byItem = await api(s, `/work-orders?itemId=${f1.fg.id}`);
    expect(byItem.body.data.length).toBe(1);
    expect(byItem.body.data[0].id).toBe(f1.wo.id);
    const range = await api(s, "/work-orders?from=2026-04-01&to=2026-04-30");
    expect(range.body.data.length).toBe(1);
    expect(range.body.data[0].id).toBe(f2.wo.id);
    const bad = await api(s, "/work-orders?from=xx");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
  });

  it("listWorkOrders combines status and date filters", async () => {
    const s = await setup();
    const f = await woFixture(s, { woDate: "2026-03-06" });
    const db = await getDb();
    await db.query(`UPDATE work_orders SET status = 'CLOSED' WHERE id = $1`, [f.wo.id]);
    const matched = await api(s, "/work-orders?status=CLOSED&from=2026-03-01&to=2026-03-31");
    expect(matched.body.data.length).toBe(1);
    const miss = await api(s, "/work-orders?status=OPEN&from=2026-03-01&to=2026-03-31");
    expect(miss.body.data.length).toBe(0);
  });
});
