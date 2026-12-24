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

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Persediaan Lanjutan Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function makeItem(s: Ctx, body: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const res = await call("/api/v1/items", {
    token: s.token,
    companyId: s.companyId,
    body: { code: `BRG-${randomUUID().slice(0, 8)}`, name: "Barang A", unit: "PCS", sellingPrice: "5000", ...body },
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function makeWarehouse(s: Ctx, name = "Gudang Utama"): Promise<Record<string, any>> {
  const res = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name } });
  expect(res.status).toBe(201);
  return res.body;
}

async function adjust(s: Ctx, body: { itemId: string; warehouseId: string; qty: string | number; unitCost?: string | number; date?: string; memo?: string }) {
  return call("/api/v1/item-adjustments", {
    token: s.token,
    companyId: s.companyId,
    body: { date: "2026-03-01", ...body },
  });
}

async function makeDo(s: Ctx, opts: { itemId: string; qty: string; unitPrice?: string; date?: string; warehouseId?: string }) {
  const so = await call("/api/v1/sales-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-03-03",
      customerName: "Pelanggan A",
      lines: [{ description: "Barang A", qty: opts.qty, unitPrice: opts.unitPrice ?? "10000", itemId: opts.itemId }],
    },
  });
  expect(so.status).toBe(201);
  await call(`/api/v1/sales-orders/${so.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
  const detail = await call(`/api/v1/sales-orders/${so.body.id}`, { token: s.token, companyId: s.companyId });
  const lineId = (detail.body.lines as { id: string }[])[0].id;
  return call("/api/v1/deliveries", {
    token: s.token,
    companyId: s.companyId,
    body: { soId: so.body.id, date: opts.date ?? "2026-03-04", lines: [{ soLineId: lineId, qty: opts.qty, warehouseId: opts.warehouseId }] },
  });
}

async function journal(s: Ctx, journalId: string) {
  return call(`/api/v1/journals/${journalId}`, { token: s.token, companyId: s.companyId });
}

async function journalCount(s: Ctx): Promise<number> {
  const r = await call("/api/v1/journals?limit=500", { token: s.token, companyId: s.companyId });
  return r.body.total as number;
}

async function stockOf(s: Ctx, itemId: string, warehouseId: string): Promise<{ qty: number; value: number; uc: number }> {
  const rep = await call(`/api/v1/reports/stock?itemId=${itemId}&warehouseId=${warehouseId}`, {
    token: s.token, companyId: s.companyId,
  });
  const row = (rep.body.data as { warehouseId: string; qty: string; value: string; unit_cost: string }[]).find(
    (r) => r.warehouseId === warehouseId,
  );
  if (!row) return { qty: 0, value: 0, uc: 0 };
  return { qty: Number(row.qty), value: Number(row.value), uc: Number(row.unit_cost) };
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

describe("minimum stock", () => {
  it("minQty saved, defaults 0, negative rejected", async () => {
    const s = await setup();
    const a = await makeItem(s, { minQty: "10" });
    expect(Number(a.min_qty)).toBe(10);
    const b = await makeItem(s);
    expect(Number(b.min_qty)).toBe(0);
    const neg = await call("/api/v1/items", {
      token: s.token, companyId: s.companyId,
      body: { code: `NEG-${randomUUID().slice(0, 6)}`, name: "Neg", minQty: "-1" },
    });
    expect(neg.status).toBe(400);
    const patchNeg = await call(`/api/v1/items/${b.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH", body: { minQty: -5 },
    });
    expect(patchNeg.status).toBe(400);
    const patched = await call(`/api/v1/items/${b.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH", body: { minQty: "3.5" },
    });
    expect(patched.status).toBe(200);
    expect(Number(patched.body.min_qty)).toBe(3.5);
  });

  it("invalid costMethod rejected on create and update", async () => {
    const s = await setup();
    const bad = await call("/api/v1/items", {
      token: s.token, companyId: s.companyId,
      body: { code: "BAD-CM", name: "Bad", costMethod: "LIFO" },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("costMethod must be AVG or FIFO");
    const item = await makeItem(s);
    const patchBad = await call(`/api/v1/items/${item.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH", body: { costMethod: "LIFO" },
    });
    expect(patchBad.status).toBe(400);
    const ok = await call(`/api/v1/items/${item.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH", body: { costMethod: "FIFO" },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.cost_method).toBe("FIFO");
  });

  it("stock-minimum report shows only shortfall, ordered descending, disappears after restock", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const low = await makeItem(s, { minQty: "10" });
    const lower = await makeItem(s, { minQty: "20" });
    const fine = await makeItem(s, { minQty: "5" });
    const noMin = await makeItem(s, { minQty: "0" });
    await adjust(s, { itemId: low.id, warehouseId: wh.id, qty: "3", unitCost: "1000" });
    await adjust(s, { itemId: lower.id, warehouseId: wh.id, qty: "2", unitCost: "1000" });
    await adjust(s, { itemId: fine.id, warehouseId: wh.id, qty: "5", unitCost: "1000" });
    await adjust(s, { itemId: noMin.id, warehouseId: wh.id, qty: "0.0001", unitCost: "1000" }).catch(() => undefined);

    const rep = await call("/api/v1/reports/stock-minimum", { token: s.token, companyId: s.companyId });
    expect(rep.status).toBe(200);
    const rows = rep.body.rows as { itemId: string; shortfall: string; minQty: string; stockQty: string }[];
    expect(rows.map((r) => r.itemId)).toEqual([lower.id, low.id]);
    expect(Number(rows[0].shortfall)).toBe(18);
    expect(Number(rows[1].shortfall)).toBe(7);
    expect(rows[1].minQty).toBe("10.0000");
    expect(rows[1].stockQty).toBe("3.0000");
    expect(rows[1].shortfall).toBe("7.0000");
    expect(rows.some((r) => r.itemId === fine.id)).toBe(false);
    expect(rows.some((r) => r.itemId === noMin.id)).toBe(false);

    const alias = await call("/api/v1/reports/stock-low", { token: s.token, companyId: s.companyId });
    expect(alias.status).toBe(200);
    expect(alias.body.rows.length).toBe(2);

    await adjust(s, { itemId: low.id, warehouseId: wh.id, qty: "10", unitCost: "1000" });
    const after = await call("/api/v1/reports/stock-minimum", { token: s.token, companyId: s.companyId });
    expect(after.body.rows.some((r: { itemId: string }) => r.itemId === low.id)).toBe(false);
  });

  it("stock-minimum sums stock across warehouses", async () => {
    const s = await setup();
    const w1 = await makeWarehouse(s, "Gudang A");
    const w2 = await makeWarehouse(s, "Gudang B");
    const item = await makeItem(s, { minQty: "10" });
    await adjust(s, { itemId: item.id, warehouseId: w1.id, qty: "4", unitCost: "1000" });
    await adjust(s, { itemId: item.id, warehouseId: w2.id, qty: "4", unitCost: "1000" });
    const rep = await call("/api/v1/reports/stock-minimum", { token: s.token, companyId: s.companyId });
    expect(Number(rep.body.rows[0].stockQty)).toBe(8);
    expect(Number(rep.body.rows[0].shortfall)).toBe(2);
  });
});

describe("item locations & warehouse transfer", () => {
  it("transfer splits stock across two warehouses, total value unchanged, no new journal", async () => {
    const s = await setup();
    const w1 = await makeWarehouse(s, "Gudang A");
    const w2 = await makeWarehouse(s, "Gudang B");
    const item = await makeItem(s);
    await adjust(s, { itemId: item.id, warehouseId: w1.id, qty: "10", unitCost: "1000" });
    const journalsBefore = await journalCount(s);

    const t = await call("/api/v1/item-transfers", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-05", itemId: item.id, fromWarehouseId: w1.id, toWarehouseId: w2.id, qty: "4", memo: "Pindah" },
    });
    expect(t.status).toBe(201);
    expect(t.body.number).toMatch(/^TRF-/);
    expect(Number(t.body.unitCost)).toBe(1000);
    expect(Number(t.body.amount)).toBe(4000);

    expect((await stockOf(s, item.id, w1.id)).qty).toBe(6);
    expect((await stockOf(s, item.id, w1.id)).value).toBe(6000);
    expect((await stockOf(s, item.id, w2.id)).qty).toBe(4);
    expect((await stockOf(s, item.id, w2.id)).value).toBe(4000);
    expect(await journalCount(s)).toBe(journalsBefore);

    const loc = await call(`/api/v1/item-locations?itemId=${item.id}`, { token: s.token, companyId: s.companyId });
    expect(loc.status).toBe(200);
    const data = loc.body.data as { warehouseId: string; warehouseName: string; qty: string; value: string; avg: string }[];
    expect(data.map((d) => d.warehouseName)).toEqual(["Gudang A", "Gudang B"]);
    expect(Number(data[0].qty)).toBe(6);
    expect(Number(data[1].qty)).toBe(4);
    expect(Number(data[1].avg)).toBe(1000);

    const list = await call(`/api/v1/item-transfers?itemId=${item.id}&warehouseId=${w2.id}`, { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].from_warehouse_name).toBe("Gudang A");
    expect(list.body.data[0].to_warehouse_name).toBe("Gudang B");
    expect(list.body.data[0].item_name).toBe("Barang A");
  });

  it("transfer qty exceeding stock and same warehouse rejected", async () => {
    const s = await setup();
    const w1 = await makeWarehouse(s, "Gudang A");
    const w2 = await makeWarehouse(s, "Gudang B");
    const item = await makeItem(s);
    await adjust(s, { itemId: item.id, warehouseId: w1.id, qty: "5", unitCost: "1000" });
    const over = await call("/api/v1/item-transfers", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-05", itemId: item.id, fromWarehouseId: w1.id, toWarehouseId: w2.id, qty: "6" },
    });
    expect(over.status).toBe(400);
    expect(String(over.body.message)).toContain("Insufficient stock");
    const same = await call("/api/v1/item-transfers", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-05", itemId: item.id, fromWarehouseId: w1.id, toWarehouseId: w1.id, qty: "1" },
    });
    expect(same.status).toBe(400);
    expect(same.body.message).toBe("fromWarehouseId and toWarehouseId must differ");
    expect((await stockOf(s, item.id, w1.id)).qty).toBe(5);
  });

  it("void transfer restores balances, double void rejected", async () => {
    const s = await setup();
    const w1 = await makeWarehouse(s, "Gudang A");
    const w2 = await makeWarehouse(s, "Gudang B");
    const item = await makeItem(s);
    await adjust(s, { itemId: item.id, warehouseId: w1.id, qty: "10", unitCost: "1000" });
    const t = await call("/api/v1/item-transfers", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-05", itemId: item.id, fromWarehouseId: w1.id, toWarehouseId: w2.id, qty: "4" },
    });
    const v = await call(`/api/v1/item-transfers/${t.body.id}/void`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(v.status).toBe(201);
    expect(v.body.status).toBe("VOID");
    expect((await stockOf(s, item.id, w1.id)).qty).toBe(10);
    expect((await stockOf(s, item.id, w2.id)).qty).toBe(0);
    const again = await call(`/api/v1/item-transfers/${t.body.id}/void`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(again.status).toBe(400);
  });

  it("viewer cannot create transfer", async () => {
    const s = await setup();
    const w1 = await makeWarehouse(s, "Gudang A");
    const w2 = await makeWarehouse(s, "Gudang B");
    const item = await makeItem(s);
    const db = await getDb();
    const userId = randomUUID();
    const email = `viewer${randomUUID()}@example.com`;
    await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
    await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [s.companyId, userId]);
    const token = "viewer-" + randomUUID();
    const { hashToken } = await import("../src/auth/auth.service.js");
    await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [randomUUID(), userId, hashToken(token)]);
    const res = await call("/api/v1/item-transfers", {
      token, companyId: s.companyId,
      body: { date: "2026-03-05", itemId: item.id, fromWarehouseId: w1.id, toWarehouseId: w2.id, qty: "1" },
    });
    expect(res.status).toBe(403);
  });
});

describe("stock opname two-stage", () => {
  it("create DRAFT captures system qty; post before counting rejected", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "10", unitCost: "1000" });

    const op = await call("/api/v1/stock-opnames", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", warehouseId: wh.id, itemIds: [item.id] },
    });
    expect(op.status).toBe(201);
    expect(op.body.number).toMatch(/^OPN-/);
    expect(op.body.status).toBe("DRAFT");
    expect(op.body.lines.length).toBe(1);
    expect(Number(op.body.lines[0].systemQty)).toBe(10);
    expect(op.body.lines[0].countedQty).toBeNull();

    const early = await call(`/api/v1/stock-opnames/${op.body.id}/post`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(early.status).toBe(400);
    expect(early.body.message).toBe("All lines must be counted before posting");

    const list = await call("/api/v1/stock-opnames?status=DRAFT", { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.data.some((o: { id: string }) => o.id === op.body.id)).toBe(true);
    const none = await call("/api/v1/stock-opnames?status=POSTED", { token: s.token, companyId: s.companyId });
    expect(none.body.data.length).toBe(0);
  });

  it("partial count updates lines only, invalid counts rejected", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const a = await makeItem(s);
    const b = await makeItem(s);
    await adjust(s, { itemId: a.id, warehouseId: wh.id, qty: "10", unitCost: "1000" });
    await adjust(s, { itemId: b.id, warehouseId: wh.id, qty: "5", unitCost: "2000" });
    const op = await call("/api/v1/stock-opnames", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", warehouseId: wh.id, itemIds: [a.id, b.id] },
    });
    const partial = await call(`/api/v1/stock-opnames/${op.body.id}/count`, {
      token: s.token, companyId: s.companyId,
      body: { lines: [{ itemId: a.id, countedQty: "8" }] },
    });
    expect(partial.status).toBe(201);
    expect(partial.body.status).toBe("DRAFT");
    const lines = partial.body.lines as { itemId: string; countedQty: string | null; difference: string }[];
    expect(lines.find((l) => l.itemId === a.id)!.countedQty).toBe("8.0000");
    expect(lines.find((l) => l.itemId === a.id)!.difference).toBe("-2.0000");
    expect(lines.find((l) => l.itemId === b.id)!.countedQty).toBeNull();

    const notMember = await call(`/api/v1/stock-opnames/${op.body.id}/count`, {
      token: s.token, companyId: s.companyId,
      body: { lines: [{ itemId: randomUUID(), countedQty: "1" }] },
    });
    expect(notMember.status).toBe(400);

    const neg = await call(`/api/v1/stock-opnames/${op.body.id}/count`, {
      token: s.token, companyId: s.companyId,
      body: { lines: [{ itemId: a.id, countedQty: "-1" }] },
    });
    expect(neg.status).toBe(400);

    const blocked = await call(`/api/v1/stock-opnames/${op.body.id}/post`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(blocked.status).toBe(400);
  });

  it("post creates ADJ journals for plus and minus, stock equals counted, movement recorded", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const a = await makeItem(s);
    const b = await makeItem(s);
    const c = await makeItem(s);
    await adjust(s, { itemId: a.id, warehouseId: wh.id, qty: "10", unitCost: "1000" });
    await adjust(s, { itemId: b.id, warehouseId: wh.id, qty: "5", unitCost: "2000" });
    await adjust(s, { itemId: c.id, warehouseId: wh.id, qty: "4", unitCost: "500" });
    const op = await call("/api/v1/stock-opnames", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", warehouseId: wh.id, itemIds: [a.id, b.id, c.id] },
    });
    const counted = await call(`/api/v1/stock-opnames/${op.body.id}/count`, {
      token: s.token, companyId: s.companyId,
      body: { lines: [{ itemId: a.id, countedQty: "8" }, { itemId: b.id, countedQty: "9" }, { itemId: c.id, countedQty: "4" }] },
    });
    expect(counted.status).toBe(201);
    const posted = await call(`/api/v1/stock-opnames/${op.body.id}/post`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(posted.status).toBe(201);
    expect(posted.body.status).toBe("POSTED");
    expect(posted.body.journals.length).toBe(2);
    const adjs = posted.body.adjustments as { itemId: string; delta: string; amount: string }[];
    expect(adjs.length).toBe(2);
    const aAdj = adjs.find((x) => x.itemId === a.id)!;
    expect(Number(aAdj.delta)).toBe(-2);
    expect(Number(aAdj.amount)).toBe(-2000);
    const bAdj = adjs.find((x) => x.itemId === b.id)!;
    expect(Number(bAdj.delta)).toBe(4);
    expect(Number(bAdj.amount)).toBe(8000);

    const jb = await journal(s, posted.body.journals[0].id);
    const lines = jb.body.lines as { code: string; debit: string; credit: string }[];
    const minus = await journal(s, posted.body.journals.find((j: { number: string }) => j.number.startsWith("OPN-"))!.id);
    expect(minus.status).toBe(200);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const codeMap = (ls: { code: string; debit: string; credit: string }[]) => ({
      d5990: Number(ls.find((l) => l.code === "5990")?.debit ?? 0),
      c5990: Number(ls.find((l) => l.code === "5990")?.credit ?? 0),
      d1300: Number(ls.find((l) => l.code === "1300")?.debit ?? 0),
      c1300: Number(ls.find((l) => l.code === "1300")?.credit ?? 0),
    });
    const allMaps = await Promise.all(
      (posted.body.journals as { id: string }[]).map(async (j) => codeMap((await journal(s, j.id)).body.lines)),
    );
    expect(allMaps.some((m) => m.d5990 === 2000 && m.c1300 === 2000)).toBe(true);
    expect(allMaps.some((m) => m.d1300 === 8000 && m.c5990 === 8000)).toBe(true);

    expect((await stockOf(s, a.id, wh.id)).qty).toBe(8);
    expect((await stockOf(s, b.id, wh.id)).qty).toBe(9);
    expect((await stockOf(s, c.id, wh.id)).qty).toBe(4);

    const detail = await call(`/api/v1/stock-opnames/${op.body.id}`, { token: s.token, companyId: s.companyId });
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe("POSTED");
    expect(detail.body.lines.length).toBe(3);
    expect(detail.body.journal_refs.length).toBe(2);
    expect(detail.body.lines[0].itemCode).toBeTruthy();

    const rep = await call(`/api/v1/reports/stock?itemId=${a.id}&warehouseId=${wh.id}`, { token: s.token, companyId: s.companyId });
    const mv = (rep.body.movements as { type: string; refType: string; qty: string }[]).find((m) => m.refType === "OPN");
    expect(mv).toBeTruthy();
    expect(mv!.type).toBe("ADJUSTMENT");
    expect(Number(mv!.qty)).toBe(-2);

    const postAgain = await call(`/api/v1/stock-opnames/${op.body.id}/post`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(postAgain.status).toBe(400);
  });

  it("void opname reverses journals and stock, double void rejected", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "10", unitCost: "1000" });
    const op = await call("/api/v1/stock-opnames", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", warehouseId: wh.id, itemIds: [item.id] },
    });
    await call(`/api/v1/stock-opnames/${op.body.id}/count`, {
      token: s.token, companyId: s.companyId,
      body: { lines: [{ itemId: item.id, countedQty: "7" }] },
    });
    const posted = await call(`/api/v1/stock-opnames/${op.body.id}/post`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(posted.status).toBe(201);
    expect((await stockOf(s, item.id, wh.id)).qty).toBe(7);

    const v = await call(`/api/v1/stock-opnames/${op.body.id}/void`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(v.status).toBe(201);
    expect(v.body.status).toBe("VOID");
    expect((await stockOf(s, item.id, wh.id)).qty).toBe(10);
    expect((await stockOf(s, item.id, wh.id)).value).toBe(10000);

    const orig = await journal(s, posted.body.journals[0].id);
    expect(orig.body.status).toBe("VOID");

    const again = await call(`/api/v1/stock-opnames/${op.body.id}/void`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(again.status).toBe(400);
  });

  it("void DRAFT opname rejected", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s);
    const op = await call("/api/v1/stock-opnames", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", warehouseId: wh.id, itemIds: [item.id] },
    });
    const v = await call(`/api/v1/stock-opnames/${op.body.id}/void`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(v.status).toBe(400);
  });

  it("opname without itemIds picks active items with movements in warehouse", async () => {
    const s = await setup();
    const w1 = await makeWarehouse(s, "Gudang A");
    const w2 = await makeWarehouse(s, "Gudang B");
    const moved = await makeItem(s);
    const other = await makeItem(s);
    await adjust(s, { itemId: moved.id, warehouseId: w1.id, qty: "2", unitCost: "1000" });
    await adjust(s, { itemId: other.id, warehouseId: w2.id, qty: "2", unitCost: "1000" });
    const op = await call("/api/v1/stock-opnames", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", warehouseId: w1.id },
    });
    expect(op.status).toBe(201);
    const ids = (op.body.lines as { itemId: string }[]).map((l) => l.itemId);
    expect(ids).toEqual([moved.id]);
  });
});

describe("FIFO cost method", () => {
  it("FIFO delivery consumes oldest layers: 10@1000 + 10@1200, out 15 -> HPP 16000, remaining layer 5@1200", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s, { costMethod: "FIFO" });
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "10", unitCost: "1000", date: "2026-03-01" });
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "20", unitCost: "1200", date: "2026-03-02" });

    const layersBefore = await call(`/api/v1/items/${item.id}/layers?warehouseId=${wh.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(layersBefore.status).toBe(200);
    expect(layersBefore.body.layers.length).toBe(2);
    expect(Number(layersBefore.body.layers[0].qty)).toBe(10);
    expect(Number(layersBefore.body.layers[0].unitCost)).toBe(1000);
    expect(Number(layersBefore.body.layers[1].unitCost)).toBe(1200);

    const d = await makeDo(s, { itemId: item.id, qty: "15", warehouseId: wh.id });
    expect(d.status).toBe(201);
    const j = await journal(s, d.body.journalId);
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "5100")!.debit).toBe("16000.0000");
    expect(lines.find((l) => l.code === "1300")!.credit).toBe("16000.0000");

    const layers = await call(`/api/v1/items/${item.id}/layers?warehouseId=${wh.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(layers.body.layers.length).toBe(1);
    expect(Number(layers.body.layers[0].qty)).toBe(5);
    expect(Number(layers.body.layers[0].unitCost)).toBe(1200);
    expect(Number(layers.body.layers[0].value)).toBe(6000);
    expect((await stockOf(s, item.id, wh.id)).qty).toBe(5);
    expect((await stockOf(s, item.id, wh.id)).value).toBe(6000);
  });

  it("AVG item out 15 from 10@1000 + 10@1200 -> HPP 16500; layers endpoint 400 for AVG", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "10", unitCost: "1000", date: "2026-03-01" });
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "20", unitCost: "1200", date: "2026-03-02" });
    const d = await makeDo(s, { itemId: item.id, qty: "15", warehouseId: wh.id });
    expect(d.status).toBe(201);
    const j = await journal(s, d.body.journalId);
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "5100")!.debit).toBe("16500.0000");

    const layers = await call(`/api/v1/items/${item.id}/layers?warehouseId=${wh.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(layers.status).toBe(400);
    expect(layers.body.message).toBe("Item does not use FIFO");
  });

  it("FIFO negative adjustment uses FIFO cost", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s, { costMethod: "FIFO" });
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "10", unitCost: "1000", date: "2026-03-01" });
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "20", unitCost: "1200", date: "2026-03-02" });
    const res = await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "9", date: "2026-03-03" });
    expect(res.status).toBe(201);
    expect(Number(res.body.qty)).toBe(-11);
    expect(Number(res.body.amount)).toBe(-11200);
    const j = await journal(s, res.body.journalId);
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "5990")!.debit).toBe("11200.0000");
    expect(lines.find((l) => l.code === "1300")!.credit).toBe("11200.0000");

    const layers = await call(`/api/v1/items/${item.id}/layers?warehouseId=${wh.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(layers.body.layers.length).toBe(1);
    expect(Number(layers.body.layers[0].qty)).toBe(9);
    expect(Number(layers.body.layers[0].unitCost)).toBe(1200);
  });

  it("FIFO material issue uses FIFO cost", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const comp = await makeItem(s, { costMethod: "FIFO" });
    const fg = await makeItem(s);
    await adjust(s, { itemId: comp.id, warehouseId: wh.id, qty: "10", unitCost: "1000", date: "2026-03-01" });
    await adjust(s, { itemId: comp.id, warehouseId: wh.id, qty: "20", unitCost: "1200", date: "2026-03-02" });

    const bom = await call("/api/v1/boms", {
      token: s.token, companyId: s.companyId,
      body: { itemId: fg.id, qty: "1", lines: [{ itemId: comp.id, qty: "15" }] },
    });
    expect(bom.status).toBe(201);
    const mo = await call("/api/v1/manufacturing-orders", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-03", bomId: bom.body.id, qty: "1" },
    });
    expect(mo.status).toBe(201);
    await call(`/api/v1/manufacturing-orders/${mo.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    const wo = await call("/api/v1/work-orders", {
      token: s.token, companyId: s.companyId,
      body: { moId: mo.body.id, date: "2026-03-03", qty: "1" },
    });
    expect(wo.status).toBe(201);
    const ms = await call("/api/v1/material-issues", {
      token: s.token, companyId: s.companyId,
      body: { woId: wo.body.id, date: "2026-03-03", warehouseId: wh.id, lines: [{ itemId: comp.id, qty: "15" }] },
    });
    expect(ms.status).toBe(201);
    expect(Number(ms.body.total_cost)).toBe(16000);
  });

  it("partial layers after two deliveries and default warehouse", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s, { costMethod: "FIFO" });
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "10", unitCost: "1000", date: "2026-03-01" });
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "20", unitCost: "1200", date: "2026-03-02" });
    const d1 = await makeDo(s, { itemId: item.id, qty: "4", warehouseId: wh.id, date: "2026-03-03" });
    expect(d1.status).toBe(201);
    const d2 = await makeDo(s, { itemId: item.id, qty: "8", warehouseId: wh.id, date: "2026-03-04" });
    expect(d2.status).toBe(201);
    const j2 = await journal(s, d2.body.journalId);
    const lines2 = j2.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines2.find((l) => l.code === "5100")!.debit).toBe("8400.0000");

    const layers = await call(`/api/v1/items/${item.id}/layers`, { token: s.token, companyId: s.companyId });
    expect(layers.status).toBe(200);
    expect(layers.body.warehouseId).toBe(wh.id);
    expect(layers.body.layers.length).toBe(1);
    expect(Number(layers.body.layers[0].qty)).toBe(8);
    expect(Number(layers.body.layers[0].unitCost)).toBe(1200);
  });
});

describe("additional coverage", () => {
  it("transfer FIFO item uses FIFO cost and preserves total value", async () => {
    const s = await setup();
    const w1 = await makeWarehouse(s, "Gudang A");
    const w2 = await makeWarehouse(s, "Gudang B");
    const item = await makeItem(s, { costMethod: "FIFO" });
    await adjust(s, { itemId: item.id, warehouseId: w1.id, qty: "10", unitCost: "1000", date: "2026-03-01" });
    await adjust(s, { itemId: item.id, warehouseId: w1.id, qty: "20", unitCost: "1200", date: "2026-03-02" });
    const t = await call("/api/v1/item-transfers", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-05", itemId: item.id, fromWarehouseId: w1.id, toWarehouseId: w2.id, qty: "15" },
    });
    expect(t.status).toBe(201);
    expect(Number(t.body.unitCost)).toBe(1066.6666);
    expect(Number(t.body.amount)).toBe(16000);
    expect((await stockOf(s, item.id, w2.id)).value).toBe(16000);
    expect((await stockOf(s, item.id, w1.id)).value).toBe(6000);
  });

  it("item-locations returns all active warehouses including zero qty, sorted by name", async () => {
    const s = await setup();
    await makeWarehouse(s, "Zeta");
    await makeWarehouse(s, "Alpha");
    const item = await makeItem(s);
    const loc = await call(`/api/v1/item-locations?itemId=${item.id}`, { token: s.token, companyId: s.companyId });
    expect(loc.status).toBe(200);
    const names = (loc.body.data as { warehouseName: string }[]).map((d) => d.warehouseName);
    expect(names).toEqual(["Alpha", "Zeta"]);
    expect((loc.body.data as { qty: string }[]).every((d) => Number(d.qty) === 0)).toBe(true);
  });

  it("inactive items excluded from stock-minimum", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s, { minQty: "10" });
    const inactive = await makeItem(s, { minQty: "10" });
    await call(`/api/v1/items/${inactive.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH", body: { isActive: false },
    });
    const rep = await call("/api/v1/reports/stock-minimum", { token: s.token, companyId: s.companyId });
    expect(rep.body.rows.length).toBe(1);
    expect(rep.body.rows[0].itemId).toBe(item.id);
    void wh;
  });

  it("opname with zero difference posts no journal and leaves stock unchanged", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "6", unitCost: "1000" });
    const before = await journalCount(s);
    const op = await call("/api/v1/stock-opnames", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", warehouseId: wh.id, itemIds: [item.id] },
    });
    await call(`/api/v1/stock-opnames/${op.body.id}/count`, {
      token: s.token, companyId: s.companyId,
      body: { lines: [{ itemId: item.id, countedQty: "6" }] },
    });
    const posted = await call(`/api/v1/stock-opnames/${op.body.id}/post`, {
      token: s.token, companyId: s.companyId, method: "POST",
    });
    expect(posted.status).toBe(201);
    expect(posted.body.journals.length).toBe(0);
    expect(posted.body.adjustments.length).toBe(0);
    expect(await journalCount(s)).toBe(before);
    expect((await stockOf(s, item.id, wh.id)).qty).toBe(6);
  });

  it("viewer cannot write opname or void, but can read lists", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s);
    await adjust(s, { itemId: item.id, warehouseId: wh.id, qty: "2", unitCost: "1000" });
    const op = await call("/api/v1/stock-opnames", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", warehouseId: wh.id, itemIds: [item.id] },
    });
    const t = await call("/api/v1/item-transfers", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-03-10", itemId: item.id, fromWarehouseId: wh.id, toWarehouseId: wh.id, qty: "1" },
    });
    void t;
    const db = await getDb();
    const userId = randomUUID();
    const email = `viewer${randomUUID()}@example.com`;
    await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
    await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [s.companyId, userId]);
    const token = "viewer-" + randomUUID();
    const { hashToken } = await import("../src/auth/auth.service.js");
    await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [randomUUID(), userId, hashToken(token)]);
    const create = await call("/api/v1/stock-opnames", {
      token, companyId: s.companyId, body: { date: "2026-03-10", warehouseId: wh.id, itemIds: [item.id] },
    });
    expect(create.status).toBe(403);
    const post = await call(`/api/v1/stock-opnames/${op.body.id}/post`, {
      token, companyId: s.companyId, method: "POST",
    });
    expect(post.status).toBe(403);
    const list = await call("/api/v1/stock-opnames", { token, companyId: s.companyId });
    expect(list.status).toBe(200);
    const loc = await call(`/api/v1/item-locations?itemId=${item.id}`, { token, companyId: s.companyId });
    expect(loc.status).toBe(200);
  });
});
