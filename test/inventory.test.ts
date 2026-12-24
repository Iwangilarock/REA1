import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { hashToken } from "../src/auth/auth.service.js";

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
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Persediaan Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function makeItem(s: Ctx, code = "BRG-001", name = "Barang A"): Promise<Record<string, any>> {
  const res = await call("/api/v1/items", {
    token: s.token,
    companyId: s.companyId,
    body: { code, name, unit: "PCS", sellingPrice: "5000" },
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function makeWarehouse(s: Ctx, name = "Gudang Utama"): Promise<Record<string, any>> {
  const res = await call("/api/v1/warehouses", {
    token: s.token,
    companyId: s.companyId,
    body: { name },
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function adjust(
  s: Ctx,
  body: { itemId: string; warehouseId: string; qty: string | number; unitCost?: string | number; date?: string; memo?: string },
) {
  return call("/api/v1/item-adjustments", {
    token: s.token,
    companyId: s.companyId,
    body: { date: "2026-03-01", ...body },
  });
}

async function journal(s: Ctx, journalId: string) {
  return call(`/api/v1/journals/${journalId}`, { token: s.token, companyId: s.companyId });
}

async function makeGr(
  s: Ctx,
  opts: { itemId: string; qty: string; unitPrice: string; date?: string; warehouseId?: string },
) {
  const po = await call("/api/v1/purchase-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-03-01",
      supplierName: "Supplier A",
      lines: [{ description: "Barang A", qty: opts.qty, unitPrice: opts.unitPrice, itemId: opts.itemId }],
    },
  });
  expect(po.status).toBe(201);
  await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, {
    token: s.token,
    companyId: s.companyId,
    method: "POST",
  });
  const detail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
  const lineId = (detail.body.lines as { id: string }[])[0].id;
  const gr = await call("/api/v1/goods-receipts", {
    token: s.token,
    companyId: s.companyId,
    body: {
      poId: po.body.id,
      date: opts.date ?? "2026-03-02",
      lines: [{ poLineId: lineId, qty: opts.qty, warehouseId: opts.warehouseId }],
    },
  });
  expect(gr.status).toBe(201);
  return gr.body;
}

async function makeDo(
  s: Ctx,
  opts: { itemId: string; qty: string; saleQty?: string; unitPrice?: string; date?: string; warehouseId?: string },
) {
  const so = await call("/api/v1/sales-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-03-03",
      customerName: "Pelanggan A",
      lines: [
        {
          description: "Barang A",
          qty: opts.saleQty ?? opts.qty,
          unitPrice: opts.unitPrice ?? "10000",
          itemId: opts.itemId,
        },
      ],
    },
  });
  expect(so.status).toBe(201);
  await call(`/api/v1/sales-orders/${so.body.id}/confirm`, {
    token: s.token,
    companyId: s.companyId,
    method: "POST",
  });
  const detail = await call(`/api/v1/sales-orders/${so.body.id}`, { token: s.token, companyId: s.companyId });
  const lineId = (detail.body.lines as { id: string }[])[0].id;
  return call("/api/v1/deliveries", {
    token: s.token,
    companyId: s.companyId,
    body: {
      soId: so.body.id,
      date: opts.date ?? "2026-03-04",
      lines: [{ soLineId: lineId, qty: opts.qty, warehouseId: opts.warehouseId }],
    },
  });
}

async function makeViewer(s: Ctx): Promise<string> {
  const db = await getDb();
  const email = `viewer${randomUUID()}@example.com`;
  const userId = randomUUID();
  await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
  await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [s.companyId, userId]);
  const token = "viewer-" + randomUUID();
  await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [
    randomUUID(),
    userId,
    hashToken(token),
  ]);
  return token;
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

describe("inventory master data", () => {
  it("item CRUD: create, list, detail, patch", async () => {
    const s = await setup();
    const item = await makeItem(s, "BRG-001", "Kopi");
    expect(item.code).toBe("BRG-001");
    expect(item.unit).toBe("PCS");
    const list = await call("/api/v1/items", { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.data.some((x: { id: string }) => x.id === item.id)).toBe(true);

    const detail = await call(`/api/v1/items/${item.id}`, { token: s.token, companyId: s.companyId });
    expect(detail.status).toBe(200);
    expect(detail.body.name).toBe("Kopi");

    const patched = await call(`/api/v1/items/${item.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: { name: "Kopi Bubuk", unit: "KG", sellingPrice: "75000", isActive: false },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe("Kopi Bubuk");
    expect(patched.body.unit).toBe("KG");
    expect(Number(patched.body.selling_price)).toBe(75000);
    expect(patched.body.is_active).toBe(false);
  });

  it("duplicate item code returns 400", async () => {
    const s = await setup();
    await makeItem(s, "BRG-DUP");
    const dup = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "BRG-DUP", name: "Duplikat" },
    });
    expect(dup.status).toBe(400);
  });

  it("warehouse CRUD and duplicate name 400", async () => {
    const s = await setup();
    const w = await makeWarehouse(s, "Gudang A");
    const list = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].name).toBe("Gudang A");

    const patched = await call(`/api/v1/warehouses/${w.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: { name: "Gudang A2", isActive: false },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe("Gudang A2");
    expect(patched.body.is_active).toBe(false);

    const dup = await call("/api/v1/warehouses", {
      token: s.token,
      companyId: s.companyId,
      body: { name: "Gudang A2" },
    });
    expect(dup.status).toBe(400);
  });

  it("item patch cannot use another item code", async () => {
    const s = await setup();
    const a = await makeItem(s, "CODE-A");
    await makeItem(s, "CODE-B");
    const res = await call(`/api/v1/items/${a.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: { code: "CODE-B" },
    });
    expect(res.status).toBe(400);
  });
});

describe("item adjustments", () => {
  it("adjustment increasing stock posts Dr Persediaan 1300 / Cr Selisih Persediaan 5990", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    const res = await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "5", unitCost: "1000", memo: "Stok awal" });
    expect(res.status).toBe(201);
    expect(Number(res.body.qty)).toBe(5);

    const j = await journal(s, res.body.journalId);
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1300")!.debit).toBe("5000.0000");
    expect(lines.find((l) => l.code === "5990")!.credit).toBe("5000.0000");

    const rep = await call(`/api/v1/reports/stock?itemId=${item.id}&warehouseId=${wh.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(rep.status).toBe(200);
    expect(Number(rep.body.data[0].qty)).toBe(5);
    expect(Number(rep.body.data[0].unit_cost)).toBe(1000);
    expect(Number(rep.body.data[0].value)).toBe(5000);
    expect(rep.body.movements[0].type).toBe("ADJUSTMENT");
    expect(Number(rep.body.movements[0].qty)).toBe(5);
  });

  it("adjustment decreasing stock posts Dr 5990 / Cr 1300 at average cost", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "5", unitCost: "1000" });

    const res = await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "2", memo: "Kurang" });
    expect(res.status).toBe(201);
    expect(Number(res.body.qty)).toBe(-3);

    const j = await journal(s, res.body.journalId);
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "5990")!.debit).toBe("3000.0000");
    expect(lines.find((l) => l.code === "1300")!.credit).toBe("3000.0000");

    const rep = await call(`/api/v1/reports/stock?itemId=${item.id}`, { token: s.token, companyId: s.companyId });
    const row = rep.body.data.find((r: { warehouseId: string }) => r.warehouseId === wh.id);
    expect(Number(row.qty)).toBe(2);
    expect(Number(row.unit_cost)).toBe(1000);
    expect(Number(row.value)).toBe(2000);
    const last = rep.body.movements[rep.body.movements.length - 1];
    expect(last.type).toBe("ADJUSTMENT");
    expect(Number(last.qty)).toBe(-3);
  });

  it("adjustment above current stock without unitCost returns 400", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "2", unitCost: "1000" });

    const blocked = await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "5" });
    expect(blocked.status).toBe(400);

    const ok = await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "5", unitCost: "1200" });
    expect(ok.status).toBe(201);
    const j = await journal(s, ok.body.journalId);
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1300")!.debit).toBe("3600.0000");
    expect(lines.find((l) => l.code === "5990")!.credit).toBe("3600.0000");

    const rep = await call(`/api/v1/reports/stock?itemId=${item.id}`, { token: s.token, companyId: s.companyId });
    expect(Number(rep.body.data[0].qty)).toBe(5);
    expect(Number(rep.body.data[0].unit_cost)).toBe(1120);
    expect(Number(rep.body.data[0].value)).toBe(5600);
  });

  it("adjustment to same current stock returns 400", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "2", unitCost: "1000" });
    const res = await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "2" });
    expect(res.status).toBe(400);
  });

  it("stock report saldo, nilai, and date filter", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, date: "2026-03-01", qty: "3", unitCost: "1000" });
    await adjust(s, { itemId: item.id, warehouseId: wh.id, date: "2026-03-05", qty: "5", unitCost: "2000" });

    const early = await call(
      `/api/v1/reports/stock?itemId=${item.id}&warehouseId=${wh.id}&date=2026-03-01`,
      { token: s.token, companyId: s.companyId },
    );
    expect(early.status).toBe(200);
    expect(Number(early.body.data[0].qty)).toBe(3);
    expect(Number(early.body.data[0].unit_cost)).toBe(1000);
    expect(Number(early.body.data[0].value)).toBe(3000);
    expect(early.body.movements.length).toBe(1);

    const all = await call(`/api/v1/reports/stock?itemId=${item.id}&warehouseId=${wh.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(Number(all.body.data[0].qty)).toBe(5);
    expect(Number(all.body.data[0].unit_cost)).toBe(1400);
    expect(Number(all.body.data[0].value)).toBe(7000);
    expect(Number(all.body.totalValue)).toBe(7000);
    expect(all.body.movements.length).toBe(2);
  });
});

describe("purchasing & sales inventory integration", () => {
  it("GR with item adds stock; running average 2x1000 then 2x2000 is 1500", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    await makeGr(s, { itemId: item.id, qty: "2", unitPrice: "1000", warehouseId: wh.id });
    await makeGr(s, { itemId: item.id, qty: "2", unitPrice: "2000", date: "2026-03-03", warehouseId: wh.id });

    const rep = await call(`/api/v1/reports/stock?itemId=${item.id}&warehouseId=${wh.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(rep.body.data.length).toBe(1);
    expect(Number(rep.body.data[0].qty)).toBe(4);
    expect(Number(rep.body.data[0].unit_cost)).toBe(1500);
    expect(Number(rep.body.data[0].value)).toBe(6000);
    expect(rep.body.movements.length).toBe(2);
    expect(rep.body.movements[0].type).toBe("IN");
    expect(Number(rep.body.movements[0].unit_cost)).toBe(1000);
    expect(Number(rep.body.movements[1].unit_cost)).toBe(2000);
  });

  it("GR with item uses first warehouse when warehouseId not sent", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const w1 = await makeWarehouse(s, "Gudang Pertama");
    const w2 = await makeWarehouse(s, "Gudang Kedua");
    await makeGr(s, { itemId: item.id, qty: "3", unitPrice: "750" });

    const rep = await call(`/api/v1/reports/stock?itemId=${item.id}`, { token: s.token, companyId: s.companyId });
    expect(rep.body.data.length).toBe(1);
    expect(rep.body.data[0].warehouseId).toBe(w1.id);
    expect(Number(rep.body.data[0].qty)).toBe(3);
    expect(Number(rep.body.data[0].value)).toBe(2250);
    expect(rep.body.data.some((r: { warehouseId: string }) => r.warehouseId === w2.id)).toBe(false);
  });

  it("GR without item still works and creates no stock movement", async () => {
    const s = await setup();
    const po = await call("/api/v1/purchase-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-03-01",
        supplierName: "Supplier A",
        lines: [{ description: "Jasa", qty: "1", unitPrice: "100" }],
      },
    });
    await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    const detail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
    const gr = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: {
        poId: po.body.id,
        date: "2026-03-02",
        lines: [{ poLineId: detail.body.lines[0].id, qty: "1" }],
      },
    });
    expect(gr.status).toBe(201);
    const rep = await call("/api/v1/reports/stock", { token: s.token, companyId: s.companyId });
    expect(rep.status).toBe(200);
    expect(rep.body.movements.length).toBe(0);
  });

  it("DO with item reduces stock at running average and posts HPP 5100/1300", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    await makeGr(s, { itemId: item.id, qty: "2", unitPrice: "1000", warehouseId: wh.id });
    await makeGr(s, { itemId: item.id, qty: "2", unitPrice: "2000", date: "2026-03-03", warehouseId: wh.id });

    const d = await makeDo(s, { itemId: item.id, qty: "2", unitPrice: "5000" });
    expect(d.status).toBe(201);
    const j = await journal(s, d.body.journalId);
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "5100")!.debit).toBe("3000.0000");
    expect(lines.find((l) => l.code === "1300")!.credit).toBe("3000.0000");
    expect(lines.find((l) => l.code === "1190")!.debit).toBe("10000.0000");
    expect(lines.find((l) => l.code === "4100")!.credit).toBe("10000.0000");
    expect(j.body.totalDebit).toBe(j.body.totalCredit);

    const rep = await call(`/api/v1/reports/stock?itemId=${item.id}&warehouseId=${wh.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(Number(rep.body.data[0].qty)).toBe(2);
    expect(Number(rep.body.data[0].unit_cost)).toBe(1500);
    expect(Number(rep.body.data[0].value)).toBe(3000);
    const out = rep.body.movements.find((m: { type: string }) => m.type === "OUT");
    expect(Number(out.unit_cost)).toBe(1500);
    expect(Number(out.amount)).toBe(3000);
  });

  it("OUT uses average cost at that time, later purchases do not change past HPP", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    await makeGr(s, { itemId: item.id, qty: "2", unitPrice: "1000", warehouseId: wh.id });
    const d = await makeDo(s, { itemId: item.id, qty: "1", warehouseId: wh.id });
    expect(d.status).toBe(201);
    const j = await journal(s, d.body.journalId);
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "5100")!.debit).toBe("1000.0000");
    expect(lines.find((l) => l.code === "1300")!.credit).toBe("1000.0000");

    await makeGr(s, { itemId: item.id, qty: "2", unitPrice: "2000", date: "2026-03-06", warehouseId: wh.id });
    const rep = await call(`/api/v1/reports/stock?itemId=${item.id}&warehouseId=${wh.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(Number(rep.body.data[0].qty)).toBe(3);
    expect(Number(rep.body.data[0].value)).toBe(5000);
    expect(Number(rep.body.data[0].unit_cost)).toBe(1666.6666);
    const out = rep.body.movements.find((m: { type: string }) => m.type === "OUT");
    expect(Number(out.unit_cost)).toBe(1000);
  });

  it("DO with item when stock is insufficient returns 400 with clear message", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    await makeGr(s, { itemId: item.id, qty: "2", unitPrice: "1000", warehouseId: wh.id });
    const d = await makeDo(s, { itemId: item.id, qty: "3" });
    expect(d.status).toBe(400);
    expect(String(d.body.message).toLowerCase()).toContain("insufficient stock");

    const rep = await call(`/api/v1/reports/stock?itemId=${item.id}&warehouseId=${wh.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(Number(rep.body.data[0].qty)).toBe(2);
  });

  it("DO without item remains backward compatible without HPP", async () => {
    const s = await setup();
    const so = await call("/api/v1/sales-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-03-03",
        customerName: "Pelanggan A",
        lines: [{ description: "Jasa", qty: "1", unitPrice: "500" }],
      },
    });
    await call(`/api/v1/sales-orders/${so.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    const detail = await call(`/api/v1/sales-orders/${so.body.id}`, { token: s.token, companyId: s.companyId });
    const d = await call("/api/v1/deliveries", {
      token: s.token,
      companyId: s.companyId,
      body: {
        soId: so.body.id,
        date: "2026-03-04",
        lines: [{ soLineId: detail.body.lines[0].id, qty: "1" }],
      },
    });
    expect(d.status).toBe(201);
    const j = await journal(s, d.body.journalId);
    const lines = j.body.lines as { code: string }[];
    expect(lines.some((l) => l.code === "5100")).toBe(false);
  });

  it("viewer gets 403 on inventory writes but can read", async () => {
    const s = await setup();
    const item = await makeItem(s);
    const wh = await makeWarehouse(s);
    const viewer = await makeViewer(s);
    const postItem = await call("/api/v1/items", {
      token: viewer,
      companyId: s.companyId,
      body: { code: "V-1", name: "Viewer Item" },
    });
    expect(postItem.status).toBe(403);
    const postWh = await call("/api/v1/warehouses", {
      token: viewer,
      companyId: s.companyId,
      body: { name: "Viewer WH" },
    });
    expect(postWh.status).toBe(403);
    const postAdj = await adjust(
      { token: viewer, companyId: s.companyId },
      { itemId: item.id, warehouseId: wh.id, qty: "1", unitCost: "10" },
    );
    expect(postAdj.status).toBe(403);
    const list = await call("/api/v1/items", { token: viewer, companyId: s.companyId });
    expect(list.status).toBe(200);
  });
});
