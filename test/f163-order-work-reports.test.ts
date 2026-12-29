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
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text };
}

interface Ctx { token: string; companyId: string; warehouseId: string; raw1: string; raw2: string; finished: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f163-${randomUUID()}@example.com`, password: "secret123", companyName: "F163 Laporan Pekerjaan Pesanan" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const wh = await call("/api/v1/warehouses", { token, companyId, body: { name: "Gudang Utama" } });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const mkItem = async (body: Record<string, unknown>) => {
    const r = await call("/api/v1/items", { token, companyId, body });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const raw1 = await mkItem({ code: "BB-1", name: "Bahan Baku 1", unit: "KG" });
  const raw2 = await mkItem({ code: "BB-2", name: "Bahan Baku 2", unit: "KG" });
  const finished = await mkItem({ code: "FG-1", name: "Barang Jadi 1", unit: "PCS", sellingPrice: "100000" });
  return { token, companyId, warehouseId: wh.body.id, raw1, raw2, finished };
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

describe("F163 laporan pekerjaan pesanan", () => {
  it("daftar pekerjaan pesanan, penambahan bahan baku, penyelesaian pesanan + jurnal & CSV", async () => {
    const s = await setup();
    const adj1 = await api(s, "/item-adjustments", { itemId: s.raw1, warehouseId: s.warehouseId, date: "2026-05-01", qty: "10", unitCost: "1000" });
    expect(adj1.status, JSON.stringify(adj1.body)).toBe(201);
    const adj2 = await api(s, "/item-adjustments", { itemId: s.raw2, warehouseId: s.warehouseId, date: "2026-05-01", qty: "20", unitCost: "500" });
    expect(adj2.status, JSON.stringify(adj2.body)).toBe(201);

    const work = await api(s, "/order-works", {
      date: "2026-05-02", itemId: s.finished, qty: 2, memo: "Rakit",
      lines: [{ itemId: s.raw1, qty: 4 }, { itemId: s.raw2, qty: 10 }],
    });
    expect(work.status, JSON.stringify(work.body)).toBe(201);
    const added = await api(s, `/order-works/${work.body.id}/materials`, { lines: [{ itemId: s.raw2, qty: 5 }] });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const done = await api(s, `/order-works/${work.body.id}/complete`, {}, "POST");
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body.totalCost).toBe("11500.0000");

    const work2 = await api(s, "/order-works", {
      date: "2026-05-03", itemId: s.finished, qty: 1, lines: [{ itemId: s.raw1, qty: 1 }],
    });
    expect(work2.status, JSON.stringify(work2.body)).toBe(201);

    // Daftar Pekerjaan Pesanan
    const rep = await api(s, "/reports/order-works");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows).toHaveLength(2);
    expect(rep.body.totals.workOrders).toBe(2);
    expect(rep.body.totals.materialLines).toBe(4);
    expect(rep.body.totals.completedCount).toBe(1);
    expect(rep.body.totals.completedQty).toBe("2.0000");
    expect(rep.body.totals.completedCost).toBe("11500.0000");
    expect(rep.body.totals.materialCost).toBe("11500.0000");
    expect(rep.body.byMonth).toHaveLength(1);
    expect(rep.body.byMonth[0]).toMatchObject({ month: "2026-05", workOrders: 2, completedCount: 1, completedCost: "11500.0000" });
    const doneRow = rep.body.rows.find((x: any) => x.number === done.body.number);
    expect(doneRow.status).toBe("COMPLETED");
    expect(doneRow.itemCode).toBe("FG-1");
    expect(doneRow.materialLines).toBe(3);
    expect(doneRow.finishedQty).toBe("2.0000");
    expect(doneRow.finishedUnitCost).toBe("5750.0000");

    const openOnly = await api(s, "/reports/order-works?status=OPEN");
    expect(openOnly.status).toBe(200);
    expect(openOnly.body.rows).toHaveLength(1);
    expect(openOnly.body.rows[0].number).toBe(work2.body.number);

    const range = await api(s, "/reports/order-works?from=2026-05-03&to=2026-05-03");
    expect(range.status).toBe(200);
    expect(range.body.rows).toHaveLength(1);
    expect(range.body.totals.completedCount).toBe(0);

    expect((await api(s, "/reports/order-works?status=BOGUS")).status).toBe(400);
    expect((await api(s, "/reports/order-works?from=05/02/2026")).status).toBe(400);
    expect((await api(s, "/reports/order-works?from=2026-05-05&to=2026-05-01")).status).toBe(400);

    // Penambahan Bahan Baku
    const mats = await api(s, "/reports/order-work-materials");
    expect(mats.status, JSON.stringify(mats.body)).toBe(200);
    expect(mats.body.rows).toHaveLength(4);
    expect(mats.body.byWorkOrder).toHaveLength(2);
    expect(mats.body.totals.amount).toBe("11500.0000");
    const matsById = await api(s, `/reports/order-work-materials?woId=${work.body.id}`);
    expect(matsById.status).toBe(200);
    expect(matsById.body.rows).toHaveLength(3);
    expect(matsById.body.byWorkOrder).toHaveLength(1);

    // Penyelesaian Pesanan
    const comp = await api(s, "/reports/order-work-completions");
    expect(comp.status, JSON.stringify(comp.body)).toBe(200);
    expect(comp.body.rows).toHaveLength(1);
    expect(comp.body.rows[0].number).toBe(done.body.number);
    expect(comp.body.rows[0].unitCost).toBe("5750.0000");
    expect(comp.body.rows[0].totalCost).toBe("11500.0000");
    expect(comp.body.rows[0].journalNumber).toBeTruthy();
    expect(comp.body.rows[0].journalLines).toHaveLength(2);
    expect(comp.body.rows[0].journalLines[0].accountCode).toBe("1300");
    expect(comp.body.byMonth[0]).toMatchObject({ month: "2026-05", completions: 1, qty: "2.0000", cost: "11500.0000" });
    expect(comp.body.totals).toMatchObject({ completions: 1, qty: "2.0000", cost: "11500.0000" });

    const compEmpty = await api(s, "/reports/order-work-completions?woId=" + work2.body.id);
    expect(compEmpty.status).toBe(200);
    expect(compEmpty.body.rows).toHaveLength(0);

    // CSV
    for (const [report, needle] of [
      ["order-works", "FG-1"],
      ["order-work-materials", "Bahan Baku 1"],
      ["order-work-completions", "11500.0000"],
    ] as const) {
      const csv = await api(s, `/reports/export?report=${report}`);
      expect(csv.status, csv.text.slice(0, 200)).toBe(200);
      expect(csv.text).toContain(needle);
      expect(csv.text).toContain("Total");
    }

    // Void → laporan tidak menghitung pekerjaan VOID (bahan/bahan baku dikecualikan)
    const voided = await api(s, `/order-works/${work.body.id}/void`, {}, "POST");
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    const matsAfter = await api(s, "/reports/order-work-materials");
    expect(matsAfter.body.rows).toHaveLength(1);
    const compAfter = await api(s, "/reports/order-work-completions");
    expect(compAfter.body.rows).toHaveLength(0);
  });
});
