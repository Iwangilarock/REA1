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
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }
let ctxSeq = 0;

async function setup(): Promise<Ctx> {
  ctxSeq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f30-${ctxSeq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `Lanjutan F30 ${ctxSeq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

function err(res: { body: any }) {
  return res.body?.message ?? res.body?.error?.message;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app?.close(); });

describe("F30 asset categories", () => {
  it("CRUD, validation, duplicate, seed account default for intangible", async () => {
    const s = await setup();
    const empty = await api(s, "/asset-categories");
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);

    const badName = await api(s, "/asset-categories", { name: "", usefulLifeMonths: 12 });
    expect(badName.status).toBe(400);
    expect(err(badName)).toBe("name required");

    const badType = await api(s, "/asset-categories", { name: "X", usefulLifeMonths: 12, assetType: "NOPE" });
    expect(badType.status).toBe(400);

    const badMethod = await api(s, "/asset-categories", { name: "X", usefulLifeMonths: 12, method: "ZZ" });
    expect(badMethod.status).toBe(400);

    const badLife = await api(s, "/asset-categories", { name: "X", usefulLifeMonths: 0 });
    expect(badLife.status).toBe(400);

    const c = await api(s, "/asset-categories", { name: "Mesin Produksi", usefulLifeMonths: 60, method: "DDB", assetType: "TANGIBLE" });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.assetType).toBe("TANGIBLE");
    expect(c.body.method).toBe("DDB");
    expect(c.body.usefulLifeMonths).toBe(60);
    expect(c.body.isActive).toBe(true);

    const dup = await api(s, "/asset-categories", { name: "Mesin Produksi", usefulLifeMonths: 12 });
    expect(dup.status).toBe(400);
    expect(err(dup)).toBe("Asset category name already exists");

    const up = await api(s, `/asset-categories/${c.body.id}`, { method: "SL", usefulLifeMonths: 48, isActive: false }, "PATCH");
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body.method).toBe("SL");
    expect(up.body.usefulLifeMonths).toBe(48);
    expect(up.body.isActive).toBe(false);

    const list = await api(s, "/asset-categories");
    expect(list.body.data.length).toBe(1);

    expect((await api(s, `/asset-categories/${randomUUID()}`, { name: "Y" }, "PATCH")).status).toBe(404);
    expect((await api(s, `/asset-categories/${randomUUID()}`, undefined, "DELETE")).status).toBe(404);
  });

  it("asset inherits category defaults (method, life, accounts); delete blocked when used", async () => {
    const s = await setup();
    const accs = await api(s, "/accounts");
    const accByCode = (code: string) => (accs.body.data as { id: string; code: string }[]).find((a) => a.code === code)!.id;

    const cat = await api(s, "/asset-categories", { name: "Mesin", usefulLifeMonths: 12, method: "SL", assetType: "TANGIBLE" });
    expect(cat.status).toBe(201);
    const fa = await api(s, "/fixed-assets", {
      name: "Genset", acquisitionDate: "2026-01-15", cost: "12000000", categoryId: cat.body.id,
    });
    expect(fa.status, JSON.stringify(fa.body)).toBe(201);
    expect(fa.body.method).toBe("SL");
    expect(fa.body.useful_life_months).toBe(12);
    expect(fa.body.asset_account_id).toBe(accByCode("1500"));
    expect(fa.body.accum_account_id).toBe(accByCode("1510"));
    expect(fa.body.depr_account_id).toBe(accByCode("6300"));
    expect(fa.body.category_id).toBe(cat.body.id);
    expect(fa.body.category_name).toBe("Mesin");

    const detail = await api(s, `/fixed-assets/${fa.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.category_id).toBe(cat.body.id);
    expect(detail.body.category_name).toBe("Mesin");

    const blocked = await api(s, `/asset-categories/${cat.body.id}`, undefined, "DELETE");
    expect(blocked.status).toBe(400);
    expect(err(blocked)).toBe("Asset category is used by fixed assets");

    const badCat = await api(s, "/fixed-assets", {
      name: "X", acquisitionDate: "2026-01-15", cost: "1000", categoryId: randomUUID(),
    });
    expect(badCat.status).toBe(404);
    expect(err(badCat)).toBe("Asset category not found");
  });

  it("intangible category uses 1520/1530/6320 and depreciation posts Dr 6320 Cr 1530", async () => {
    const s = await setup();
    const accs = await api(s, "/accounts");
    const byCode = (code: string) => (accs.body.data as { id: string; code: string }[]).find((a) => a.code === code)!.id;
    expect(byCode("1520")).toBeTruthy();
    expect(byCode("1530")).toBeTruthy();
    expect(byCode("6320")).toBeTruthy();

    const cat = await api(s, "/asset-categories", { name: "Software", assetType: "INTANGIBLE", usefulLifeMonths: 12, method: "SL" });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    const fa = await api(s, "/fixed-assets", {
      name: "Lisensi ERP", acquisitionDate: "2026-01-10", cost: "1200000", categoryId: cat.body.id,
    });
    expect(fa.status, JSON.stringify(fa.body)).toBe(201);
    expect(fa.body.asset_account_id).toBe(byCode("1520"));
    expect(fa.body.accum_account_id).toBe(byCode("1530"));
    expect(fa.body.depr_account_id).toBe(byCode("6320"));

    const run = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(Number(run.body.lines[0].amount)).toBe(100000);

    const tb = await api(s, "/reports/trial-balance");
    const rows = (tb.body.lines ?? []) as { code: string; balance: string }[];
    const bal = (code: string) => Number(rows.find((r) => r.code === code)?.balance ?? 0);
    expect(bal("6320")).toBe(100000);
    expect(bal("1530")).toBe(-100000);
  });
});

describe("F30 fixed asset adjustments & summary", () => {
  async function createAsset(s: Ctx, over: Record<string, unknown> = {}) {
    const r = await api(s, "/fixed-assets", {
      name: "Genset", acquisitionDate: "2026-01-15", cost: "12000000", salvageValue: "0",
      usefulLifeMonths: 12, method: "SL", ...over,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; number: string };
  }

  it("positive adjustment raises cost and posts Dr 1500 / Cr 3100", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const adj = await api(s, `/fixed-assets/${fa.id}/adjustments`, { date: "2026-02-01", amount: "3000000", memo: "Upgrade" });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);
    expect(Number(adj.body.cost)).toBe(15000000);
    expect(adj.body.journalNumber).toBeTruthy();

    const detail = await api(s, `/fixed-assets/${fa.id}`);
    expect(Number(detail.body.cost)).toBe(15000000);
    expect(Number(detail.body.book_value)).toBe(15000000);

    const list = await api(s, `/fixed-assets/${fa.id}/adjustments`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(Number(list.body.data[0].amount)).toBe(3000000);

    const tb = await api(s, "/reports/trial-balance");
    const rows = (tb.body.lines ?? []) as { code: string; balance: string }[];
    const bal = (code: string) => Number(rows.find((r) => r.code === code)?.balance ?? 0);
    expect(bal("1500")).toBe(15000000);
    expect(bal("3100")).toBe(-3000000);
    expect(bal("1110")).toBe(-12000000);
  });

  it("negative adjustment lowers cost; validations", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const neg = await api(s, `/fixed-assets/${fa.id}/adjustments`, { date: "2026-02-01", amount: "-2000000" });
    expect(neg.status, JSON.stringify(neg.body)).toBe(201);
    expect(Number(neg.body.cost)).toBe(10000000);

    const missingAmount = await api(s, `/fixed-assets/${fa.id}/adjustments`, { date: "2026-02-01" });
    expect(missingAmount.status).toBe(400);
    const zero = await api(s, `/fixed-assets/${fa.id}/adjustments`, { date: "2026-02-01", amount: "0" });
    expect(zero.status).toBe(400);
    const badDate = await api(s, `/fixed-assets/${fa.id}/adjustments`, { date: "2026-13-01", amount: "100" });
    expect(badDate.status).toBe(400);
    const tooMuch = await api(s, `/fixed-assets/${fa.id}/adjustments`, { date: "2026-02-01", amount: "-10000000" });
    expect(tooMuch.status).toBe(400);
    const missingAsset = await api(s, `/fixed-assets/${randomUUID()}/adjustments`, { date: "2026-02-01", amount: "100" });
    expect(missingAsset.status).toBe(404);
    expect(err(missingAsset)).toBe("Fixed asset not found");
    const unknownAccount = await api(s, `/fixed-assets/${fa.id}/adjustments`, { date: "2026-02-01", amount: "100", accountId: randomUUID() });
    expect(unknownAccount.status).toBe(404);
  });

  it("summary report groups by category & location and includes depreciation", async () => {
    const s = await setup();
    const cat = await api(s, "/asset-categories", { name: "Mesin", usefulLifeMonths: 12, method: "SL" });
    expect(cat.status).toBe(201);
    await createAsset(s, { name: "Genset A", location: "Pabrik 1", categoryId: cat.body.id, cost: "12000000" });
    await createAsset(s, { name: "Truck B", location: "Gudang", cost: "6000000" });

    const run = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);

    const rep = await api(s, "/reports/fixed-assets-summary");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.total.assetCount).toBe(2);
    expect(Number(rep.body.total.cost)).toBe(18000000);
    expect(Number(rep.body.total.accumulatedDepreciation)).toBe(1500000);
    expect(Number(rep.body.total.bookValue)).toBe(16500000);

    const byCat = rep.body.byCategory as { label: string; assetCount: number; cost: string }[];
    expect(byCat.find((c) => c.label === "Mesin")?.assetCount).toBe(1);
    expect(Number(byCat.find((c) => c.label === "Mesin")?.cost)).toBe(12000000);
    expect(byCat.find((c) => c.label === "Tanpa Kategori")?.assetCount).toBe(1);

    const byLoc = rep.body.byLocation as { label: string; assetCount: number }[];
    expect(byLoc.find((l) => l.label === "Pabrik 1")?.assetCount).toBe(1);
    expect(byLoc.find((l) => l.label === "Gudang")?.assetCount).toBe(1);
  });
});

describe("F30 inventory advanced", () => {
  async function base(s: Ctx) {
    const wh = await api(s, "/warehouses", { name: "Gudang Utama" });
    expect(wh.status).toBe(201);
    const sup = await api(s, "/contacts", { type: "SUPPLIER", code: "SUP1", name: "PT Supplier" });
    expect(sup.status, JSON.stringify(sup.body)).toBe(201);
    return { warehouseId: wh.body.id as string, supplierId: sup.body.id as string };
  }

  it("item reorderQty & preferredSupplier persisted, validated", async () => {
    const s = await setup();
    const { supplierId } = await base(s);
    const bad = await api(s, "/items", { code: "I1", name: "Baut", reorderQty: "-1" });
    expect(bad.status).toBe(400);
    const badSup = await api(s, "/items", { code: "I1", name: "Baut", preferredSupplierId: randomUUID() });
    expect(badSup.status).toBe(404);
    expect(err(badSup)).toBe("Contact not found");

    const it1 = await api(s, "/items", { code: "I1", name: "Baut", minQty: "10", reorderQty: "25", preferredSupplierId: supplierId });
    expect(it1.status, JSON.stringify(it1.body)).toBe(201);
    expect(it1.body.reorderQty).toBe("25.0000");
    expect(it1.body.preferredSupplierId).toBe(supplierId);
    expect(it1.body.preferredSupplierName).toBe("PT Supplier");

    const up = await api(s, `/items/${it1.body.id}`, { reorderQty: "30" }, "PATCH");
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body.reorderQty).toBe("30.0000");

    const cleared = await api(s, `/items/${it1.body.id}`, { preferredSupplierId: null }, "PATCH");
    expect(cleared.status).toBe(200);
    expect(cleared.body.preferredSupplierId).toBeNull();
  });

  it("stock-minimum exposes suggestedQty & supplier; stock-low matches; from-minimum creates PRQ", async () => {
    const s = await setup();
    const { warehouseId, supplierId } = await base(s);
    const it1 = await api(s, "/items", {
      code: "I1", name: "Baut", unit: "Pcs", minQty: "50", reorderQty: "100", preferredSupplierId: supplierId,
    });
    expect(it1.status).toBe(201);
    const adj = await api(s, "/item-adjustments", { itemId: it1.body.id, warehouseId, date: "2026-01-05", qty: "30", unitCost: "2500" });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const min = await api(s, "/reports/stock-minimum");
    expect(min.status).toBe(200);
    expect(min.body.rows.length).toBe(1);
    expect(Number(min.body.rows[0].shortfall)).toBe(20);
    expect(Number(min.body.rows[0].suggestedQty)).toBe(100);
    expect(min.body.rows[0].preferredSupplierId).toBe(supplierId);

    const low = await api(s, "/reports/stock-low");
    expect(low.status).toBe(200);
    expect(low.body.rows.length).toBe(1);
    expect(low.body.rows[0].itemId).toBe(it1.body.id);

    const gen = await api(s, "/purchase-requisitions/from-minimum", { date: "2026-02-01", neededDate: "2026-02-10" });
    expect(gen.status, JSON.stringify(gen.body)).toBe(201);
    expect(gen.body.requisition.number).toBe("PRQ-000001");
    expect(gen.body.requisition.status).toBe("DRAFT");
    expect(gen.body.requisition.lines.length).toBe(1);
    expect(Number(gen.body.requisition.lines[0].qty)).toBe(100);
    expect(Number(gen.body.requisition.lines[0].unit_price ?? gen.body.requisition.lines[0].unitPrice)).toBe(2500);

    const topup = await api(s, "/item-adjustments", { itemId: it1.body.id, warehouseId, date: "2026-01-06", qty: "80", unitCost: "2500" });
    expect(topup.status, JSON.stringify(topup.body)).toBe(201);
    const none = await api(s, "/purchase-requisitions/from-minimum", { date: "2026-02-02" });
    expect(none.status).toBe(400);
    expect(err(none)).toBe("No items below minimum stock");
  });

  it("stock-by-warehouse shows quantity split across warehouses", async () => {
    const s = await setup();
    const { warehouseId } = await base(s);
    const wh2 = await api(s, "/warehouses", { name: "Gudang Cabang" });
    expect(wh2.status).toBe(201);
    const it1 = await api(s, "/items", { code: "I1", name: "Baut", unit: "Pcs" });
    expect(it1.status).toBe(201);
    await api(s, "/item-adjustments", { itemId: it1.body.id, warehouseId, date: "2026-01-05", qty: "40", unitCost: "1000" });
    await api(s, "/item-adjustments", { itemId: it1.body.id, warehouseId: wh2.body.id, date: "2026-01-05", qty: "10", unitCost: "1000" });

    const rep = await api(s, "/reports/stock-by-warehouse");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(1);
    const row = rep.body.rows[0];
    expect(Number(row.totalQty)).toBe(50);
    expect(row.warehouses.length).toBe(2);
    const main = row.warehouses.find((w: { warehouseId: string }) => w.warehouseId === warehouseId);
    expect(Number(main.qty)).toBe(40);

    const filtered = await api(s, `/reports/stock-by-warehouse?warehouseId=${wh2.body.id}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.rows.length).toBe(1);
    expect(filtered.body.rows[0].warehouses.length).toBe(1);
    expect(Number(filtered.body.rows[0].totalQty)).toBe(10);
  });

  it("serial-numbers validates status filter and returns rows shape", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/serial-numbers?status=NOPE");
    expect(bad.status).toBe(400);
    expect(err(bad)).toBe("Invalid status");
    const ok = await api(s, "/reports/serial-numbers");
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.body.rows)).toBe(true);
    expect(ok.body.total).toBe(0);
  });
});
