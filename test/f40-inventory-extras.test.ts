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
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
  warehouseId: string;
  raw1: string;
  raw2: string;
  finished: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f40${randomUUID()}@example.com`, password: "secret123", companyName: "F40 Persediaan Extras" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const wh = await call("/api/v1/warehouses", {
    token, companyId, body: { name: "Gudang Utama" },
  });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const warehouseId = wh.body.id as string;

  const mkItem = async (body: Record<string, unknown>) => {
    const r = await call("/api/v1/items", { token, companyId, body });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const raw1 = await mkItem({ code: "BB-1", name: "Bahan Baku 1", unit: "KG" });
  const raw2 = await mkItem({ code: "BB-2", name: "Bahan Baku 2", unit: "KG" });
  const finished = await mkItem({ code: "FG-1", name: "Barang Jadi 1", unit: "PCS", sellingPrice: "100000" });
  return { token, companyId, warehouseId, raw1, raw2, finished };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function stockQty(s: Ctx, itemId: string): Promise<number> {
  const r = await api(s, `/reports/stock?itemId=${itemId}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const rows = (r.body.data ?? []) as any[];
  return rows.reduce((acc, x) => acc + Number(x.qty), 0);
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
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

describe("F40 Persediaan sisa", () => {
  it("Pekerjaan Pesanan → Penambahan Bahan Baku → Penyelesaian Pesanan", async () => {
    const s = await setup();
    const adj1 = await api(s, "/item-adjustments", {
      itemId: s.raw1, warehouseId: s.warehouseId, date: "2026-05-01", qty: "10", unitCost: "1000",
    });
    expect(adj1.status, JSON.stringify(adj1.body)).toBe(201);
    const adj2 = await api(s, "/item-adjustments", {
      itemId: s.raw2, warehouseId: s.warehouseId, date: "2026-05-01", qty: "20", unitCost: "500",
    });
    expect(adj2.status, JSON.stringify(adj2.body)).toBe(201);

    const badLines = await api(s, "/order-works", {
      date: "2026-05-02", itemId: s.finished, qty: 2, lines: [],
    });
    expect(badLines.status).toBe(400);
    const badDate = await api(s, "/order-works", {
      date: "02/05/2026", itemId: s.finished, qty: 2, lines: [{ itemId: s.raw1, qty: 4 }],
    });
    expect(badDate.status).toBe(400);

    const work = await api(s, "/order-works", {
      date: "2026-05-02",
      itemId: s.finished,
      qty: 2,
      memo: "Rakit barang jadi",
      lines: [
        { itemId: s.raw1, qty: 4 },
        { itemId: s.raw2, qty: 10 },
      ],
    });
    expect(work.status, JSON.stringify(work.body)).toBe(201);
    expect(work.body.number).toMatch(/^OWK/);
    expect(work.body.status).toBe("OPEN");
    expect(work.body.lines).toHaveLength(2);
    expect(work.body.lines[0].description).toBe("Bahan Baku 1");

    // Penambahan Bahan Baku
    const added = await api(s, `/order-works/${work.body.id}/materials`, {
      lines: [{ itemId: s.raw2, qty: 5 }],
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.lines).toHaveLength(3);

    // Penyelesaian Pesanan: 4*1000 + 15*500 = 11500 → barang jadi 2 @ 5750
    const done = await api(s, `/order-works/${work.body.id}/complete`, {}, "POST");
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body.status).toBe("COMPLETED");
    expect(done.body.totalCost).toBe("11500.0000");
    expect(done.body.lines[0].unitCost).toBe("1000.0000");
    expect(await stockQty(s, s.raw1)).toBe(6);
    expect(await stockQty(s, s.raw2)).toBe(5);
    expect(await stockQty(s, s.finished)).toBe(2);
    expect(await balanceOf(s, "1300")).toBe(20000);

    // Selesai tidak bisa diselesaikan/ditambah bahan lagi
    const again = await api(s, `/order-works/${work.body.id}/complete`, {}, "POST");
    expect(again.status).toBe(400);
    const addAgain = await api(s, `/order-works/${work.body.id}/materials`, {
      lines: [{ itemId: s.raw1, qty: 1 }],
    });
    expect(addAgain.status).toBe(400);

    // Void mengembalikan stok & jurnal
    const voided = await api(s, `/order-works/${work.body.id}/void`, {}, "POST");
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(voided.body.status).toBe("VOID");
    expect(await stockQty(s, s.raw1)).toBe(10);
    expect(await stockQty(s, s.raw2)).toBe(20);
    expect(await stockQty(s, s.finished)).toBe(0);
    expect(await balanceOf(s, "1300")).toBe(20000);

    const list = await api(s, "/order-works");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].status).toBe("VOID");
  });

  it("Validasi stok kurang & item tidak ditemukan", async () => {
    const s = await setup();
    const adj = await api(s, "/item-adjustments", {
      itemId: s.raw1, warehouseId: s.warehouseId, date: "2026-05-01", qty: "3", unitCost: "1000",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const notFound = await api(s, "/order-works", {
      date: "2026-05-02", itemId: randomUUID(), qty: 1, lines: [{ itemId: s.raw1, qty: 1 }],
    });
    expect(notFound.status).toBe(404);

    const work = await api(s, "/order-works", {
      date: "2026-05-02", itemId: s.finished, qty: 1, lines: [{ itemId: s.raw1, qty: 5 }],
    });
    expect(work.status, JSON.stringify(work.body)).toBe(201);
    const failComplete = await api(s, `/order-works/${work.body.id}/complete`, {}, "POST");
    expect(failComplete.status).toBe(400);
    expect(String(failComplete.body.message)).toMatch(/Insufficient stock/);
    expect(await stockQty(s, s.raw1)).toBe(3);

    // Void OPEN tidak mengubah stok
    const voided = await api(s, `/order-works/${work.body.id}/void`, {}, "POST");
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");
    expect(await stockQty(s, s.raw1)).toBe(3);
    const voidAgain = await api(s, `/order-works/${work.body.id}/void`, {}, "POST");
    expect(voidAgain.status).toBe(400);
  });

  it("Pemenuhan Pesanan: sisa pesanan penjualan per baris", async () => {
    const s = await setup();
    const so = await api(s, "/sales-orders", {
      date: "2026-05-03",
      customerName: "PT Pelanggan F40",
      lines: [{ itemId: s.finished, description: "Barang Jadi 1", qty: 5, unitPrice: "100000" }],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    const confirmed = await api(s, `/sales-orders/${so.body.id}/confirm`, {}, "POST");
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(201);

    const soDetail = await api(s, `/sales-orders/${so.body.id}`);
    expect(soDetail.status).toBe(200);
    const soLineId = soDetail.body.lines[0].id as string;

    // stok utk kirim
    const adj = await api(s, "/item-adjustments", {
      itemId: s.finished, warehouseId: s.warehouseId, date: "2026-05-03", qty: "10", unitCost: "5000",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const delivery = await api(s, "/deliveries", {
      soId: so.body.id,
      date: "2026-05-04",
      lines: [{ soLineId, qty: 2 }],
    });
    expect(delivery.status, JSON.stringify(delivery.body)).toBe(201);

    const work = await api(s, "/order-works", {
      date: "2026-05-04", soId: so.body.id, itemId: s.finished, qty: 3,
      lines: [{ itemId: s.raw1, qty: 1 }],
    });
    expect(work.status, JSON.stringify(work.body)).toBe(201);
    expect(work.body.salesOrderId).toBe(so.body.id);

    const ful = await api(s, `/sales-orders/${so.body.id}/fulfillment`);
    expect(ful.status, JSON.stringify(ful.body)).toBe(200);
    expect(ful.body.salesOrder.number).toBe(so.body.number);
    expect(ful.body.lines).toHaveLength(1);
    expect(ful.body.lines[0].orderedQty).toBe("5.0000");
    expect(ful.body.lines[0].deliveredQty).toBe("2.0000");
    expect(ful.body.lines[0].remainingQty).toBe("3.0000");
    expect(ful.body.lines[0].fulfilled).toBe(false);
    expect(ful.body.pendingLines).toBe(1);
    expect(ful.body.fulfilled).toBe(false);
    expect(ful.body.orderWorks).toHaveLength(1);

    const notFound = await api(s, `/sales-orders/${randomUUID()}/fulfillment`);
    expect(notFound.status).toBe(404);
  });

  it("Alert stok minimum & beli otomatis per pemasok", async () => {
    const s = await setup();
    const sup = await api(s, "/contacts", { type: "SUPPLIER", code: "SUP40", name: "PT Supplier F40" });
    expect(sup.status, JSON.stringify(sup.body)).toBe(201);

    const mkMin = async (body: Record<string, unknown>) => {
      const r = await api(s, "/items", { ...body, unit: "KG" });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    const a = await mkMin({ code: "MIN-1", name: "Minimal 1", minQty: "10", reorderQty: "25", preferredSupplierId: sup.body.id });
    const b = await mkMin({ code: "MIN-2", name: "Minimal 2", minQty: "5" });
    const c = await mkMin({ code: "MIN-3", name: "Cukup", minQty: "2" });

    const adjA = await api(s, "/item-adjustments", {
      itemId: a, warehouseId: s.warehouseId, date: "2026-05-05", qty: "4", unitCost: "2000",
    });
    expect(adjA.status, JSON.stringify(adjA.body)).toBe(201);
    const adjB = await api(s, "/item-adjustments", {
      itemId: b, warehouseId: s.warehouseId, date: "2026-05-05", qty: "1", unitCost: "3000",
    });
    expect(adjB.status, JSON.stringify(adjB.body)).toBe(201);
    const adjC = await api(s, "/item-adjustments", {
      itemId: c, warehouseId: s.warehouseId, date: "2026-05-05", qty: "5", unitCost: "1000",
    });
    expect(adjC.status, JSON.stringify(adjC.body)).toBe(201);

    const alerts = await api(s, "/reports/stock-alerts");
    expect(alerts.status, JSON.stringify(alerts.body)).toBe(200);
    expect(alerts.body.hasAlert).toBe(true);
    expect(alerts.body.count).toBe(2);
    const codes = (alerts.body.items as any[]).map((x) => x.code).sort();
    expect(codes).toEqual(["MIN-1", "MIN-2"]);
    const min1 = (alerts.body.items as any[]).find((x) => x.code === "MIN-1");
    expect(min1.shortfall).toBe("6.0000");
    expect(min1.suggestedQty).toBe("25.0000");
    expect(min1.preferredSupplierId).toBe(sup.body.id);

    const gen = await api(s, "/purchase-orders/from-minimum", { date: "2026-05-06" });
    expect(gen.status, JSON.stringify(gen.body)).toBe(201);
    expect(gen.body.totalItems).toBe(2);
    expect(gen.body.purchaseOrders).toHaveLength(2);
    const withSup = (gen.body.purchaseOrders as any[]).find((x) => x.supplierName === "PT Supplier F40");
    expect(withSup).toBeTruthy();
    expect(withSup.contactId).toBe(sup.body.id);
    expect(withSup.status).toBe("DRAFT");
    expect(withSup.total).toBe("50000.0000");
    const noSup = (gen.body.purchaseOrders as any[]).find((x) => x.supplierName === "Belum ditentukan");
    expect(noSup).toBeTruthy();
    expect(noSup.total).toBe("12000.0000");

    const pos = await api(s, "/purchase-orders");
    expect(pos.status).toBe(200);
    expect(pos.body.data).toHaveLength(2);

    // setelah stok cukup, alert kosong dan from-minimum menolak
    const s2 = await setup();
    const okItem = await api(s2, "/items", { code: "OK-1", name: "Cukup", unit: "PCS", minQty: "2" });
    expect(okItem.status).toBe(201);
    const adjOk = await api(s2, "/item-adjustments", {
      itemId: okItem.body.id, warehouseId: s2.warehouseId, date: "2026-05-05", qty: "5", unitCost: "1000",
    });
    expect(adjOk.status).toBe(201);
    const noAlerts = await api(s2, "/reports/stock-alerts");
    expect(noAlerts.status).toBe(200);
    expect(noAlerts.body.hasAlert).toBe(false);
    expect(noAlerts.body.count).toBe(0);
    const genEmpty = await api(s2, "/purchase-orders/from-minimum", { date: "2026-05-06" });
    expect(genEmpty.status).toBe(400);
  });
});
