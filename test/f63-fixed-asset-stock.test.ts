import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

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
    body: { email: `f63-${ctxSeq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `Aset Stok F63 ${ctxSeq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function journalLines(s: Ctx, journalId: string) {
  const j = await api(s, `/journals/${journalId}`);
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  const lines = j.body.lines as { code: string; debit: string; credit: string }[];
  const totalDebit = lines.reduce((a, l) => a + Number(l.debit), 0);
  const totalCredit = lines.reduce((a, l) => a + Number(l.credit), 0);
  return {
    lines,
    totalDebit: j.body.totalDebit ?? totalDebit.toFixed(4),
    totalCredit: j.body.totalCredit ?? totalCredit.toFixed(4),
    balanced: j.body.balanced ?? totalDebit === totalCredit,
  };
}

async function expectBalanced(s: Ctx) {
  const bs = await api(s, "/reports/balance-sheet");
  expect(bs.status, JSON.stringify(bs.body)).toBe(200);
  expect(bs.body.balanced).toBe(true);
  const tb = await api(s, "/reports/trial-balance");
  expect(tb.body.balanced).toBe(true);
  expect(tb.body.totalDebit).toBe(tb.body.totalCredit);
}

async function stockRow(s: Ctx, itemId: string, warehouseId: string) {
  const r = await api(s, `/reports/stock?itemId=${itemId}&warehouseId=${warehouseId}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const rows = (r.body.data ?? []) as { qty: string; value: string }[];
  if (rows.length === 0) return { qty: 0, value: 0 };
  return { qty: Number(rows[0].qty), value: Number(rows[0].value) };
}

async function seedStock(s: Ctx, qty: string, unitCost: string) {
  const item = await api(s, "/items", { code: `BRG-${ctxSeq}`, name: "Mesin Bubut", unit: "PCS", sellingPrice: "300000" });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  const wh = await api(s, "/warehouses", { name: `Gudang F63 ${ctxSeq}` });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const adj = await api(s, "/item-adjustments", {
    itemId: item.body.id, warehouseId: wh.body.id, date: "2026-01-05", qty, unitCost,
  });
  expect(adj.status, JSON.stringify(adj.body)).toBe(201);
  return { itemId: item.body.id as string, warehouseId: wh.body.id as string };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F63 aset tetap <-> stok", () => {
  it("stok -> aset: mengurangi stok, jurnal debit aset tetap 1500 kredit persediaan 1300, cost dari stok bila kosong", async () => {
    const s = await setup();
    const { itemId, warehouseId } = await seedStock(s, "5", "200000");
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 5, value: 1000000 });

    const r = await api(s, "/fixed-assets/from-stock", {
      itemId,
      warehouseId,
      qty: "2",
      acquisitionDate: "2026-01-15",
      name: "Mesin Bubut Produksi",
      usefulLifeMonths: 24,
      method: "SL",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.name).toBe("Mesin Bubut Produksi");
    expect(r.body.cost).toBe("400000.0000");
    expect(r.body.status).toBe("ACTIVE");
    expect(r.body.item_id).toBe(itemId);
    expect(r.body.warehouse_id).toBe(warehouseId);
    expect(r.body.qty).toBe("2.0000");

    const j = await journalLines(s, r.body.journal_id);
    expect(j.balanced).toBe(true);
    expect(j.lines.find((l) => l.code === "1500")).toMatchObject({ debit: "400000.0000", credit: "0.0000" });
    expect(j.lines.find((l) => l.code === "1300")).toMatchObject({ debit: "0.0000", credit: "400000.0000" });
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 3, value: 600000 });

    // qty melebihi stok ditolak
    const over = await api(s, "/fixed-assets/from-stock", {
      itemId, warehouseId, qty: "10", acquisitionDate: "2026-01-16", usefulLifeMonths: 24, method: "SL",
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toMatch(/Insufficient stock/);
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 3, value: 600000 });

    // cost eksplisit: unit cost turunan = cost / qty
    const r2 = await api(s, "/fixed-assets/from-stock", {
      itemId, warehouseId, qty: "1", cost: "250000", acquisitionDate: "2026-01-20", usefulLifeMonths: 12, method: "SL",
    });
    expect(r2.status, JSON.stringify(r2.body)).toBe(201);
    expect(r2.body.name).toBe("Mesin Bubut");
    expect(r2.body.cost).toBe("250000.0000");
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 2, value: 350000 });

    await expectBalanced(s);
  });

  it("aset -> stok: aset DISPOSED, jurnal debit persediaan 1300 kredit aset tetap 1500, stok bertambah", async () => {
    const s = await setup();
    const { itemId, warehouseId } = await seedStock(s, "5", "200000");

    const a = await api(s, "/fixed-assets/from-stock", {
      itemId, warehouseId, qty: "2", acquisitionDate: "2026-01-15", usefulLifeMonths: 24, method: "SL",
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 3, value: 600000 });

    const back = await api(s, `/fixed-assets/${a.body.id}/to-stock`, { warehouseId, date: "2026-02-01" });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    expect(back.body.status).toBe("DISPOSED");
    expect(back.body.returnQty).toBe("2.0000");
    expect(back.body.returnUnitCost).toBe("200000.0000");
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 5, value: 1000000 });

    const detail = await api(s, `/fixed-assets/${a.body.id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    const j = await journalLines(s, detail.body.journal_id);
    expect(j.balanced).toBe(true);
    // jurnal konversi ada di journal terpisah (source JV) — cek lewat daftar jurnal
    const list = await api(s, "/journals");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const journals = (list.body.data ?? list.body) as { id: string; memo?: string; lines?: unknown[] }[];
    const conv = journals.find((x) => (x.memo ?? "").includes(`Konversi aset tetap ${a.body.number}`));
    expect(conv, JSON.stringify(journals.map((x) => x.memo))).toBeTruthy();
    const cj = await journalLines(s, conv!.id);
    expect(cj.balanced).toBe(true);
    expect(cj.lines.find((l) => l.code === "1300")).toMatchObject({ debit: "400000.0000", credit: "0.0000" });
    expect(cj.lines.find((l) => l.code === "1500")).toMatchObject({ debit: "0.0000", credit: "400000.0000" });

    // sudah DISPOSED -> tidak bisa konversi lagi
    const again = await api(s, `/fixed-assets/${a.body.id}/to-stock`, { warehouseId });
    expect(again.status).toBe(400);
    expect(again.body.message).toMatch(/not ACTIVE/);

    // aset yang sudah disusutkan tidak bisa dikonversi
    const a2 = await api(s, "/fixed-assets/from-stock", {
      itemId, warehouseId, qty: "1", acquisitionDate: "2026-01-15", usefulLifeMonths: 24, method: "SL",
    });
    expect(a2.status, JSON.stringify(a2.body)).toBe(201);
    const run = await api(s, "/depreciation-runs", { date: "2026-02-28", memo: "Susut Feb" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const dep = await api(s, `/fixed-assets/${a2.body.id}`);
    expect(Number(dep.body.accumulated_depreciation)).toBeGreaterThan(0);
    const blocked = await api(s, `/fixed-assets/${a2.body.id}/to-stock`, { warehouseId });
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toMatch(/depreciated/);

    await expectBalanced(s);
  });

  it("void aset hasil stok mengembalikan stok; aset non-stok tetap bisa di-void tanpa efek stok", async () => {
    const s = await setup();
    const { itemId, warehouseId } = await seedStock(s, "5", "200000");

    const a = await api(s, "/fixed-assets/from-stock", {
      itemId, warehouseId, qty: "2", acquisitionDate: "2026-01-15", usefulLifeMonths: 24, method: "SL",
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 3, value: 600000 });

    const v = await api(s, `/fixed-assets/${a.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe("VOID");
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 5, value: 1000000 });

    const plain = await api(s, "/fixed-assets", {
      name: "Laptop", acquisitionDate: "2026-01-10", cost: "15000000", usefulLifeMonths: 36, method: "SL",
    });
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
    expect(plain.body.item_id ?? null).toBeNull();
    const pv = await api(s, `/fixed-assets/${plain.body.id}/void`, {});
    expect(pv.status, JSON.stringify(pv.body)).toBe(201);
    expect(await stockRow(s, itemId, warehouseId)).toMatchObject({ qty: 5, value: 1000000 });

    await expectBalanced(s);
  });
});
