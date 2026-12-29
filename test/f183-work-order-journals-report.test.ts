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
    body: { email: `f183-${randomUUID()}@example.com`, password: "secret123", companyName: "F183 Co" },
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

describe("F183 laporan jurnal perintah kerja", () => {
  it("mengumpulkan jurnal WO dari pengambilan bahan, alokasi, penyelesaian, dan tutup WO beserta filter dan CSV", async () => {
    const s = await setup();
    const c1 = await api(s, "/items", { code: "C1", name: "Bahan C1", unit: "PCS", sellingPrice: "100" });
    expect(c1.status).toBe(201);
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
      woId: wo.body.id, date: "2026-03-08", warehouseId: wh.body.id,
      lines: [{ itemId: c1.body.id, qty: "20" }],
    });
    expect(issue.status, JSON.stringify(issue.body)).toBe(201);
    const alloc = await api(s, "/cost-allocations", {
      woId: wo.body.id, date: "2026-03-09", amount: "50", memo: "Listrik pabrik",
    });
    expect(alloc.status).toBe(201);
    const alloc2 = await api(s, "/cost-allocations", {
      woId: wo.body.id, date: "2026-03-10", amount: "25", memo: "Batal",
    });
    expect(alloc2.status).toBe(201);
    const vd = await api(s, `/cost-allocations/${alloc2.body.id}/void`, {});
    expect(vd.status).toBe(201);
    const fgr = await api(s, "/finished-goods-receipts", {
      woId: wo.body.id, warehouseId: wh.body.id, date: "2026-03-11", qty: "10",
    });
    expect(fgr.status, JSON.stringify(fgr.body)).toBe(201);
    const closed = await api(s, `/work-orders/${wo.body.id}/close`, {});
    expect(closed.status, JSON.stringify(closed.body)).toBe(201);

    const r = await api(s, "/reports/work-order-journals");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = r.body.rows || [];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x: any) => x.woNumber === wo.body.number)).toBe(true);
    expect(rows.some((x: any) => x.docType === "MATERIAL" && x.docNumber === issue.body.number)).toBe(true);
    expect(rows.some((x: any) => x.docType === "OVERHEAD" && x.docNumber === alloc.body.number)).toBe(true);
    expect(rows.some((x: any) => x.docNumber === alloc2.body.number)).toBe(false);
    expect(rows.some((x: any) => x.docType === "FINISHED" && x.docNumber === fgr.body.number)).toBe(true);
    const journalNumbers = new Set(rows.map((x: any) => x.journalNumber));
    expect(journalNumbers.size).toBe(r.body.totals.journals);
    expect(journalNumbers.has(issue.body.journalNumber ?? issue.body.number)).toBe(false);
    const sumDebit = rows.reduce((a: number, x: any) => a + Number(x.debit), 0);
    const sumCredit = rows.reduce((a: number, x: any) => a + Number(x.credit), 0);
    expect(Number(r.body.totals.debit)).toBeCloseTo(sumDebit, 4);
    expect(Number(r.body.totals.credit)).toBeCloseTo(sumCredit, 4);
    expect(Number(r.body.totals.debit)).toBeCloseTo(Number(r.body.totals.credit), 4);
    expect(r.body.totals.workOrders).toBe(1);
    if (closed.body.journalNumber) {
      expect(rows.some((x: any) => x.docType === "CLOSE" && x.journalNumber === closed.body.journalNumber)).toBe(true);
    }

    // filter via woId & by number & date range
    const byId = await api(s, `/reports/work-order-journals?woId=${wo.body.id}`);
    expect(byId.status).toBe(200);
    expect(byId.body.rows.length).toBe(rows.length);
    const byNumber = await api(s, `/reports/work-order-journals?woId=${encodeURIComponent(wo.body.number)}`);
    expect(byNumber.status).toBe(200);
    expect(byNumber.body.rows.length).toBe(rows.length);
    const byRange = await api(s, "/reports/work-order-journals?from=2026-03-09&to=2026-03-09");
    expect(byRange.status).toBe(200);
    expect(byRange.body.rows.some((x: any) => x.docType === "OVERHEAD")).toBe(true);
    expect(byRange.body.rows.every((x: any) => x.journalDate === "2026-03-09")).toBe(true);
    const none = await api(s, "/reports/work-order-journals?from=2020-01-01&to=2020-01-31");
    expect(none.status).toBe(200);
    expect(none.body.rows.length).toBe(0);

    // validation
    const bad = await api(s, "/reports/work-order-journals?from=2026-03-10&to=2026-03-01");
    expect(bad.status).toBe(400);
    const badDate = await api(s, "/reports/work-order-journals?from=xx");
    expect(badDate.status).toBe(400);

    // CSV
    const csv = await api(s, "/reports/export?report=work-order-journals");
    expect(csv.status, JSON.stringify(csv.body)).toBe(200);
    expect(csv.text).toContain("No. WO");
    expect(csv.text).toContain("Jenis Dokumen");
    expect(csv.text).toContain(wo.body.number);
    expect(csv.text).toContain(issue.body.number);
    expect(csv.text).toContain("TOTAL");
  });
});
