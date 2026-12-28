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

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
  api: (path: string, opts?: { body?: unknown; method?: string }) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: {
      email: `me${randomUUID()}@example.com`,
      password: "secret123",
      companyName: "Akhir Bulan Manufaktur Co",
    },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  return { token, companyId, api };
}

async function makeItem(s: Ctx, code: string) {
  const r = await s.api("/items", { body: { code, name: code, unit: "PCS", sellingPrice: "5000" } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; code: string };
}

async function makeWarehouse(s: Ctx) {
  const r = await s.api("/warehouses", { body: { name: "Gudang Utama" } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}

async function stockSet(s: Ctx, itemId: string, warehouseId: string, qty: string, unitCost: string) {
  const r = await s.api("/item-adjustments", {
    body: { itemId, warehouseId, date: "2026-03-01", qty, unitCost },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function journalBySource(s: Ctx, source: string) {
  const list = await s.api("/journals?limit=500");
  const rows = (list.body.data as { id: string; source: string }[]).filter((x) => x.source === source);
  if (!rows.length) return null;
  const d = await s.api(`/journals/${rows[rows.length - 1].id}`);
  return d.body as {
    id: string;
    number: string;
    date: string;
    source: string;
    lines: { code: string; debit: string; credit: string }[];
  };
}

function lineAmount(
  j: { lines: { code: string; debit: string; credit: string }[] },
  code: string,
  side: "D" | "C",
) {
  return j.lines
    .filter((l) => l.code === code)
    .reduce((acc, l) => acc + Number(side === "D" ? l.debit : l.credit), 0);
}

async function insertOutMovement(s: Ctx, itemId: string, warehouseId: string, qty: string) {
  const db = await getDb();
  await db.query(
    `INSERT INTO item_movements
       (id, company_id, item_id, warehouse_id, type, date, qty, unit_cost, amount, memo)
     VALUES ($1,$2,$3,$4,'OUT',$5,$6,$7,$8,$9)`,
    [randomUUID(), s.companyId, itemId, warehouseId, "2026-03-10", qty, "1000", "3000", "test"],
  );
}

/** C1 stok 30 @100, FG1 butuh 2 C1. MO 10 + WO 10 (2026-03-06). */
async function woBase(s: Ctx) {
  const c1 = await makeItem(s, "C1");
  const fg = await makeItem(s, "FG1");
  const wh = await makeWarehouse(s);
  await stockSet(s, c1.id, wh.id, "30", "100");
  const bom = await s.api("/boms", {
    body: { itemId: fg.id, qty: "1", lines: [{ itemId: c1.id, qty: "2" }] },
  });
  expect(bom.status, JSON.stringify(bom.body)).toBe(201);
  const mo = await s.api("/manufacturing-orders", {
    body: { date: "2026-03-05", bomId: bom.body.id, qty: "10" },
  });
  expect(mo.status, JSON.stringify(mo.body)).toBe(201);
  expect((await s.api(`/manufacturing-orders/${mo.body.id}/confirm`, { body: {} })).status).toBe(201);
  const wo = await s.api("/work-orders", {
    body: { moId: mo.body.id, date: "2026-03-06", qty: "10" },
  });
  expect(wo.status, JSON.stringify(wo.body)).toBe(201);
  return { c1, fg, wh, bom: bom.body, mo: mo.body, wo: wo.body as { id: string; number: string } };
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

describe("F125 proses akhir bulan: selisih biaya produksi & opsi cegah stok minus", () => {
  it("preview menampilkan opsi cegah stok minus dan daftar selisih biaya produksi kosong; langkah manufaktur SKIPPED", async () => {
    const s = await setup();
    const prev = await s.api("/month-end/preview?period=2026-03");
    expect(prev.status, JSON.stringify(prev.body)).toBe(200);
    expect(prev.body.preventNegativeStock).toBe(true);
    expect(prev.body.workOrderVariances).toEqual([]);
    expect(prev.body.negativeStock).toEqual([]);

    const proc = await s.api("/month-end/process", {
      body: { period: "2026-03", steps: ["manufacturing"] },
    });
    expect(proc.status, JSON.stringify(proc.body)).toBe(200);
    expect(proc.body.ok).toBe(true);
    expect(proc.body.steps).toHaveLength(1);
    expect(proc.body.steps[0]).toMatchObject({
      name: "manufacturing",
      status: "SKIPPED",
      count: 0,
      message: "Tidak ada selisih biaya produksi",
    });
  });

  it("langkah manufaktur menutup work order yang diterima penuh, memposting selisih biaya produksi bertanggal akhir periode", async () => {
    const s = await setup();
    const f = await woBase(s);

    const issue = await s.api("/material-issues", {
      body: {
        woId: f.wo.id,
        date: "2026-03-08",
        warehouseId: f.wh.id,
        lines: [{ itemId: f.c1.id, qty: "20" }],
      },
    });
    expect(issue.status, JSON.stringify(issue.body)).toBe(201);
    const fgs = await s.api("/finished-goods-receipts", {
      body: { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-10", qty: "10" },
    });
    expect(fgs.status, JSON.stringify(fgs.body)).toBe(201);
    const alloc = await s.api("/cost-allocations", {
      body: { woId: f.wo.id, date: "2026-03-10", amount: "500" },
    });
    expect(alloc.status, JSON.stringify(alloc.body)).toBe(201);

    const prev = await s.api("/month-end/preview?period=2026-03");
    expect(prev.status, JSON.stringify(prev.body)).toBe(200);
    expect(prev.body.workOrderVariances).toHaveLength(1);
    expect(prev.body.workOrderVariances[0]).toMatchObject({
      id: f.wo.id,
      number: f.wo.number,
      date: "2026-03-06",
      qty: "10.0000",
      receivedQty: "10.0000",
      wipBalance: "500.0000",
      eligible: true,
    });

    const proc = await s.api("/month-end/process", {
      body: { period: "2026-03", steps: ["manufacturing"] },
    });
    expect(proc.status, JSON.stringify(proc.body)).toBe(200);
    expect(proc.body.ok).toBe(true);
    expect(proc.body.steps[0]).toMatchObject({
      name: "manufacturing",
      status: "DONE",
      count: 1,
    });
    expect(proc.body.steps[0].items[0]).toMatchObject({
      id: f.wo.id,
      number: f.wo.number,
      varianceAmount: "500.0000",
    });

    const wo = await s.api(`/work-orders/${f.wo.id}`);
    expect(wo.body.status).toBe("CLOSED");
    expect(wo.body.variance_amount).toBe("500.0000");

    const j = await journalBySource(s, f.wo.number);
    expect(j).not.toBeNull();
    expect(String(j!.date).slice(0, 10)).toBe("2026-03-31");
    expect(lineAmount(j!, "5320", "D")).toBe(500);
    expect(lineAmount(j!, "1350", "C")).toBe(500);

    const prevAfter = await s.api("/month-end/preview?period=2026-03");
    expect(prevAfter.body.workOrderVariances).toEqual([]);
    const again = await s.api("/month-end/process", {
      body: { period: "2026-03", steps: ["manufacturing"] },
    });
    expect(again.body.steps[0].status).toBe("SKIPPED");
  });

  it("work order yang belum diterima penuh dilewati dan tetap OPEN", async () => {
    const s = await setup();
    const f = await woBase(s);
    const issue = await s.api("/material-issues", {
      body: {
        woId: f.wo.id,
        date: "2026-03-08",
        warehouseId: f.wh.id,
        lines: [{ itemId: f.c1.id, qty: "20" }],
      },
    });
    expect(issue.status).toBe(201);
    const fgs = await s.api("/finished-goods-receipts", {
      body: { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-10", qty: "5" },
    });
    expect(fgs.status).toBe(201);

    const prev = await s.api("/month-end/preview?period=2026-03");
    expect(prev.body.workOrderVariances).toHaveLength(1);
    expect(prev.body.workOrderVariances[0]).toMatchObject({
      id: f.wo.id,
      receivedQty: "5.0000",
      wipBalance: "1000.0000",
      eligible: false,
    });

    const proc = await s.api("/month-end/process", {
      body: { period: "2026-03", steps: ["manufacturing"] },
    });
    expect(proc.status, JSON.stringify(proc.body)).toBe(200);
    expect(proc.body.steps[0]).toMatchObject({
      name: "manufacturing",
      status: "SKIPPED",
      count: 0,
      message: "Work order belum diterima penuh",
    });
    const wo = await s.api(`/work-orders/${f.wo.id}`);
    expect(wo.body.status).toBe("OPEN");
    expect(await journalBySource(s, f.wo.number)).toBeNull();
  });

  it("preferensi cegah stok minus default true; bila dimatikan proses akhir bulan tetap jalan", async () => {
    const s = await setup();
    const c1 = await makeItem(s, "C1");
    const wh = await makeWarehouse(s);
    await insertOutMovement(s, c1.id, wh.id, "3");
    const j = await s.api("/journals", {
      body: {
        date: "2026-03-15",
        lines: [
          { code: "6100", debit: "100000" },
          { code: "1110", credit: "100000" },
        ],
      },
    });
    expect(j.status, JSON.stringify(j.body)).toBe(201);

    const prev = await s.api("/month-end/preview?period=2026-03");
    expect(prev.status, JSON.stringify(prev.body)).toBe(200);
    expect(prev.body.preventNegativeStock).toBe(true);
    expect(prev.body.negativeStock).toHaveLength(1);
    expect(prev.body.negativeStock[0].qty).toBe("-3.0000");

    const blocked = await s.api("/month-end/process", {
      body: { period: "2026-03", steps: ["closing"] },
    });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(400);
    expect(blocked.body.message).toBe("Stok minus: C1 C1 di Gudang Utama = -3.0000");

    const off = await s.api("/module-preferences/general", {
      body: { preventMonthEndNegativeStock: false },
      method: "PUT",
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.values.preventMonthEndNegativeStock).toBe(false);

    const prev2 = await s.api("/month-end/preview?period=2026-03");
    expect(prev2.body.preventNegativeStock).toBe(false);
    expect(prev2.body.negativeStock).toHaveLength(1);

    const proc = await s.api("/month-end/process", {
      body: { period: "2026-03", steps: ["closing"] },
    });
    expect(proc.status, JSON.stringify(proc.body)).toBe(200);
    expect(proc.body.ok).toBe(true);
    expect(proc.body.closed).toBe(true);
    expect(proc.body.steps[0]).toMatchObject({ name: "closing", status: "DONE" });
  });

  it("akun selisih biaya produksi mengikuti preferensi modul manufaktur", async () => {
    const s = await setup();
    const f = await woBase(s);
    const pref = await s.api("/module-preferences/manufacturing", {
      body: { varianceAccount: "5990" },
      method: "PUT",
    });
    expect(pref.status, JSON.stringify(pref.body)).toBe(200);
    expect(pref.body.values.varianceAccount).toBe("5990");

    const issue = await s.api("/material-issues", {
      body: {
        woId: f.wo.id,
        date: "2026-03-08",
        warehouseId: f.wh.id,
        lines: [{ itemId: f.c1.id, qty: "20" }],
      },
    });
    expect(issue.status).toBe(201);
    const fgs = await s.api("/finished-goods-receipts", {
      body: { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-10", qty: "10" },
    });
    expect(fgs.status).toBe(201);
    const alloc = await s.api("/cost-allocations", {
      body: { woId: f.wo.id, date: "2026-03-10", amount: "250" },
    });
    expect(alloc.status).toBe(201);

    const proc = await s.api("/month-end/process", {
      body: { period: "2026-03", steps: ["manufacturing"] },
    });
    expect(proc.status, JSON.stringify(proc.body)).toBe(200);
    expect(proc.body.steps[0].status).toBe("DONE");
    expect(proc.body.steps[0].items[0].varianceAmount).toBe("250.0000");

    const j = await journalBySource(s, f.wo.number);
    expect(j).not.toBeNull();
    expect(String(j!.date).slice(0, 10)).toBe("2026-03-31");
    expect(lineAmount(j!, "5990", "D")).toBe(250);
    expect(lineAmount(j!, "1350", "C")).toBe(250);
  });
});
