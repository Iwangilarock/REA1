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
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Manufaktur Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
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

async function stockOf(s: Ctx, itemId: string, warehouseId: string) {
  const r = await api(s, `/reports/stock?itemId=${itemId}&warehouseId=${warehouseId}`);
  expect(r.status).toBe(200);
  return r.body as { data: { qty: string; unit_cost: string }[] };
}

async function makeBom(s: Ctx, itemId: string, lines: { itemId: string; qty: string }[], qty = "1") {
  return api(s, "/boms", { itemId, qty, lines });
}

async function makeConfirmedMo(s: Ctx, bomId: string, qty: string, date = "2026-03-05") {
  const mo = await api(s, "/manufacturing-orders", { date, bomId, qty });
  expect(mo.status, JSON.stringify(mo.body)).toBe(201);
  const c = await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
  expect(c.status).toBe(201);
  return mo.body as { id: string; number: string };
}

async function makeWo(s: Ctx, moId: string, qty: string, date = "2026-03-06") {
  return api(s, "/work-orders", { moId, date, qty });
}

async function journalBySource(s: Ctx, source: string) {
  const list = await api(s, "/journals?limit=500");
  expect(list.status).toBe(200);
  const j = (list.body.data as { id: string; source: string }[]).filter((x) => x.source === source);
  if (!j.length) return null;
  const d = await api(s, `/journals/${j[j.length - 1].id}`);
  expect(d.status).toBe(200);
  return d.body as {
    id: string;
    number: string;
    source: string;
    memo: string;
    lines: { code: string; debit: string; credit: string }[];
  };
}

function lineAmount(j: { lines: { code: string; debit: string; credit: string }[] }, code: string, side: "D" | "C") {
  return j.lines.filter((l) => l.code === code).reduce((acc, l) => acc + Number(side === "D" ? l.debit : l.credit), 0);
}

async function balance(s: Ctx, code: string) {
  const tb = await api(s, "/reports/trial-balance");
  expect(tb.status).toBe(200);
  const rows = (tb.body.lines ?? []) as { code: string; balance: string }[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

async function viewerToken(s: Ctx) {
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

/** FG (1 unit requires 2 C1) with 30 C1 in stock at 100.000, MO 10 confirmed, WO 10 open. */
async function woFixture(s: Ctx) {
  const c1 = await makeItem(s, "C1", "Komponen 1");
  const fg = await makeItem(s, "FG1", "Barang Jadi 1");
  const wh = await makeWarehouse(s);
  await stockSet(s, c1.id, wh.id, "30", "100000");
  const bom = await makeBom(s, fg.id, [{ itemId: c1.id, qty: "2" }], "1");
  expect(bom.status, JSON.stringify(bom.body)).toBe(201);
  const mo = await makeConfirmedMo(s, bom.body.id, "10");
  const wo = await makeWo(s, mo.id, "10");
  expect(wo.status, JSON.stringify(wo.body)).toBe(201);
  return { c1, fg, wh, bom: bom.body as { id: string; number: string }, mo, wo: wo.body as { id: string; number: string } };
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

describe("F6 manufacturing", () => {
  it("register seeds accounts 1350, 5210, 5320", async () => {
    const s = await setup();
    const acc = await api(s, "/accounts");
    expect(acc.status).toBe(200);
    const list = (acc.body.data ?? acc.body) as { code: string }[];
    for (const code of ["1350", "5210", "5320"]) expect(list.some((a) => a.code === code)).toBe(true);
  });

  it("create BOM returns BOM-000001 with lines", async () => {
    const s = await setup();
    const c1 = await makeItem(s, "C1");
    const fg = await makeItem(s, "FG1");
    const r = await makeBom(s, fg.id, [{ itemId: c1.id, qty: "2" }], "1");
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("BOM-000001");
    const detail = await api(s, `/boms/${r.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.lines.length).toBe(1);
    expect(Number(detail.body.lines[0].qty)).toBe(2);
    const list = await api(s, "/boms");
    expect(list.body.data.length).toBe(1);
  });

  it("BOM rejects component equal to finished good", async () => {
    const s = await setup();
    const fg = await makeItem(s, "FG1");
    const r = await makeBom(s, fg.id, [{ itemId: fg.id, qty: "1" }]);
    expect(r.status).toBe(400);
  });

  it("BOM rejects duplicate component", async () => {
    const s = await setup();
    const c1 = await makeItem(s, "C1");
    const fg = await makeItem(s, "FG1");
    const r = await makeBom(s, fg.id, [
      { itemId: c1.id, qty: "1" },
      { itemId: c1.id, qty: "2" },
    ]);
    expect(r.status).toBe(400);
  });

  it("BOM rejects unknown item and empty lines", async () => {
    const s = await setup();
    const fg = await makeItem(s, "FG1");
    const unknown = await makeBom(s, fg.id, [{ itemId: randomUUID(), qty: "1" }]);
    expect(unknown.status).toBe(404);
    const empty = await makeBom(s, fg.id, []);
    expect(empty.status).toBe(400);
  });

  it("MO create DRAFT then confirm, confirm twice 400, void", async () => {
    const s = await setup();
    const c1 = await makeItem(s, "C1");
    const fg = await makeItem(s, "FG1");
    const bom = await makeBom(s, fg.id, [{ itemId: c1.id, qty: "1" }]);
    const mo = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: bom.body.id, qty: "5" });
    expect(mo.status).toBe(201);
    expect(mo.body.number).toBe("MO-000001");
    expect(mo.body.status).toBe("DRAFT");
    const c1res = await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
    expect(c1res.status).toBe(201);
    expect(c1res.body.status).toBe("CONFIRMED");
    const c2res = await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
    expect(c2res.status).toBe(400);
    const v = await api(s, `/manufacturing-orders/${mo.body.id}/void`, {});
    expect(v.status).toBe(201);
    const detail = await api(s, `/manufacturing-orders/${mo.body.id}`);
    expect(detail.body.status).toBe("VOID");
  });

  it("MO with pending WO cannot be voided", async () => {
    const s = await setup();
    const c1 = await makeItem(s, "C1");
    const fg = await makeItem(s, "FG1");
    const bom = await makeBom(s, fg.id, [{ itemId: c1.id, qty: "1" }]);
    const mo = await makeConfirmedMo(s, bom.body.id, "5");
    const wo = await makeWo(s, mo.id, "2");
    expect(wo.status).toBe(201);
    const v = await api(s, `/manufacturing-orders/${mo.id}/void`, {});
    expect(v.status).toBe(400);
  });

  it("WO requires CONFIRMED MO and qty limited to remaining MO qty", async () => {
    const s = await setup();
    const c1 = await makeItem(s, "C1");
    const fg = await makeItem(s, "FG1");
    const bom = await makeBom(s, fg.id, [{ itemId: c1.id, qty: "1" }]);
    const draft = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: bom.body.id, qty: "5" });
    const woDraft = await makeWo(s, draft.body.id, "1");
    expect(woDraft.status).toBe(400);
    const mo = await makeConfirmedMo(s, bom.body.id, "5");
    const first = await makeWo(s, mo.id, "3");
    expect(first.status).toBe(201);
    expect(first.body.number).toBe("WO-000001");
    const over = await makeWo(s, mo.id, "3");
    expect(over.status).toBe(400);
    const rest = await makeWo(s, mo.id, "2");
    expect(rest.status).toBe(201);
  });

  it("MS rejected when stock insufficient", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const ms = await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      memo: "uang 31",
      lines: [{ itemId: f.c1.id, qty: "31" }],
    });
    expect(ms.status).toBe(400);
  });

  it("MS posts movement OUT at average cost and journal Dr 1350 / Cr 1300", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const ms = await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      memo: "kebutuhan produksi",
      lines: [{ itemId: f.c1.id, qty: "20" }],
    });
    expect(ms.status, JSON.stringify(ms.body)).toBe(201);
    expect(ms.body.number).toBe("MS-000001");
    expect(Number(ms.body.total_cost)).toBe(2000000);
    expect(ms.body.lines[0].unit_cost).toBe("100000.0000");
    const stock = await stockOf(s, f.c1.id, f.wh.id);
    expect(Number(stock.data[0].qty)).toBe(10);
    const j = await journalBySource(s, ms.body.number);
    expect(j).not.toBeNull();
    expect(lineAmount(j!, "1350", "D")).toBe(2000000);
    expect(lineAmount(j!, "1300", "C")).toBe(2000000);
  });

  it("CDT defaults credit to 5210 and posts Dr 1350", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const cdt = await api(s, "/cost-allocations", {
      woId: f.wo.id,
      date: "2026-03-08",
      amount: "350000",
      memo: "upah borongan",
    });
    expect(cdt.status, JSON.stringify(cdt.body)).toBe(201);
    expect(cdt.body.number).toBe("CDT-000001");
    const j = await journalBySource(s, cdt.body.number);
    expect(lineAmount(j!, "1350", "D")).toBe(350000);
    expect(lineAmount(j!, "5210", "C")).toBe(350000);
  });

  it("CDT amount zero rejected, explicit credit account used", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const zero = await api(s, "/cost-allocations", { woId: f.wo.id, date: "2026-03-08", amount: "0" });
    expect(zero.status).toBe(400);
    const acc = await api(s, "/accounts");
    const overhead = (acc.body.data ?? acc.body) as { id: string; code: string }[];
    const c5220 = overhead.find((a) => a.code === "5220")!;
    const cdt = await api(s, "/cost-allocations", {
      woId: f.wo.id,
      date: "2026-03-08",
      amount: "90000",
      creditAccountId: c5220.id,
    });
    expect(cdt.status).toBe(201);
    const j = await journalBySource(s, cdt.body.number);
    expect(lineAmount(j!, "5220", "C")).toBe(90000);
  });

  it("FGS uses standard cost from BOM and component avg", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      lines: [{ itemId: f.c1.id, qty: "20" }],
    });
    const fgs = await api(s, "/finished-goods-receipts", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-09",
      qty: "10",
    });
    expect(fgs.status, JSON.stringify(fgs.body)).toBe(201);
    expect(fgs.body.number).toBe("FGS-000001");
    expect(Number(fgs.body.unit_cost)).toBe(200000);
    expect(Number(fgs.body.amount)).toBe(2000000);
    expect(Number(fgs.body.received_qty)).toBe(10);
    const stock = await stockOf(s, f.fg.id, f.wh.id);
    expect(Number(stock.data[0].qty)).toBe(10);
    expect(Number(stock.data[0].unit_cost)).toBe(200000);
    const j = await journalBySource(s, fgs.body.number);
    expect(lineAmount(j!, "1300", "D")).toBe(2000000);
    expect(lineAmount(j!, "1350", "C")).toBe(2000000);
  });

  it("FGS exceeding WO qty is rejected", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const fgs = await api(s, "/finished-goods-receipts", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-09",
      qty: "11",
    });
    expect(fgs.status).toBe(400);
  });

  it("close WO before full FGS is rejected", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const close = await api(s, `/work-orders/${f.wo.id}/close`, {});
    expect(close.status).toBe(400);
    await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-09", qty: "4" });
    const close2 = await api(s, `/work-orders/${f.wo.id}/close`, {});
    expect(close2.status).toBe(400);
  });

  it("unfavorable variance posts Dr 5320 / Cr 1350 and clears WIP", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      lines: [{ itemId: f.c1.id, qty: "20" }],
    });
    await api(s, "/cost-allocations", { woId: f.wo.id, date: "2026-03-08", amount: "50000" });
    await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-09", qty: "10" });
    const close = await api(s, `/work-orders/${f.wo.id}/close`, {});
    expect(close.status, JSON.stringify(close.body)).toBe(201);
    expect(close.body.status).toBe("CLOSED");
    expect(Number(close.body.variance_amount)).toBe(50000);
    const j = await journalBySource(s, f.wo.number);
    expect(j).not.toBeNull();
    expect(lineAmount(j!, "5320", "D")).toBe(50000);
    expect(lineAmount(j!, "1350", "C")).toBe(50000);
    expect(await balance(s, "1350")).toBe(0);
    const detail = await api(s, `/work-orders/${f.wo.id}`);
    expect(detail.body.status).toBe("CLOSED");
  });

  it("favorable variance posts Dr 1350 / Cr 5320", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      lines: [{ itemId: f.c1.id, qty: "20" }],
    });
    // stock C1 now 10 @ 100.000; top up 10 @ 200.000 → avg 150.000 → std 2×150.000 = 300.000
    await stockSet(s, f.c1.id, f.wh.id, "20", "200000", "2026-03-08");
    const stock = await stockOf(s, f.c1.id, f.wh.id);
    expect(Number(stock.data[0].unit_cost)).toBe(150000);
    const fgs = await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-09", qty: "10" });
    expect(Number(fgs.body.unit_cost)).toBe(300000);
    const close = await api(s, `/work-orders/${f.wo.id}/close`, {});
    expect(close.status, JSON.stringify(close.body)).toBe(201);
    expect(Number(close.body.variance_amount)).toBe(-1000000);
    const j = await journalBySource(s, f.wo.number);
    expect(lineAmount(j!, "1350", "D")).toBe(1000000);
    expect(lineAmount(j!, "5320", "C")).toBe(1000000);
    expect(await balance(s, "1350")).toBe(0);
  });

  it("zero variance close posts no variance journal", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      lines: [{ itemId: f.c1.id, qty: "20" }],
    });
    await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-09", qty: "10" });
    const close = await api(s, `/work-orders/${f.wo.id}/close`, {});
    expect(close.status).toBe(201);
    expect(Number(close.body.variance_amount)).toBe(0);
    expect(await journalBySource(s, f.wo.number)).toBeNull();
  });

  it("partial FGS then remaining closes cleanly", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      lines: [{ itemId: f.c1.id, qty: "20" }],
    });
    const r1 = await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-09", qty: "4" });
    const r2 = await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-10", qty: "6" });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(Number(r2.body.received_qty)).toBe(10);
    const close = await api(s, `/work-orders/${f.wo.id}/close`, {});
    expect(close.status).toBe(201);
    expect(await balance(s, "1350")).toBe(0);
  });

  it("void MS reverses journal and restores stock", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const ms = await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      lines: [{ itemId: f.c1.id, qty: "20" }],
    });
    const v = await api(s, `/material-issues/${ms.body.id}/void`, {});
    expect(v.status).toBe(201);
    const stock = await stockOf(s, f.c1.id, f.wh.id);
    expect(Number(stock.data[0].qty)).toBe(30);
    expect(await balance(s, "1350")).toBe(0);
    const again = await api(s, `/material-issues/${ms.body.id}/void`, {});
    expect(again.status).toBe(400);
  });

  it("void CDT reverses journal", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const cdt = await api(s, "/cost-allocations", { woId: f.wo.id, date: "2026-03-08", amount: "100000" });
    expect(await balance(s, "1350")).toBe(100000);
    const v = await api(s, `/cost-allocations/${cdt.body.id}/void`, {});
    expect(v.status).toBe(201);
    expect(await balance(s, "1350")).toBe(0);
    expect(await balance(s, "5210")).toBe(0);
  });

  it("void FGS reverses journal, decrements received_qty and stock", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const fgs = await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-09", qty: "10" });
    expect(fgs.status).toBe(201);
    const v = await api(s, `/finished-goods-receipts/${fgs.body.id}/void`, {});
    expect(v.status).toBe(201);
    const stock = await stockOf(s, f.fg.id, f.wh.id);
    expect(Number(stock.data[0].qty ?? 0)).toBe(0);
    const detail = await api(s, `/work-orders/${f.wo.id}`);
    expect(Number(detail.body.received_qty)).toBe(0);
    expect(await balance(s, "1350")).toBe(0);
  });

  it("cannot void MS after WO is CLOSED", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const ms = await api(s, "/material-issues", {
      woId: f.wo.id,
      warehouseId: f.wh.id,
      date: "2026-03-07",
      lines: [{ itemId: f.c1.id, qty: "20" }],
    });
    await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-09", qty: "10" });
    const close = await api(s, `/work-orders/${f.wo.id}/close`, {});
    expect(close.status).toBe(201);
    const v = await api(s, `/material-issues/${ms.body.id}/void`, {});
    expect(v.status).toBe(400);
  });

  it("viewer cannot POST manufacturing endpoints", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const vt = await viewerToken(s);
    const calls: [string, unknown][] = [
      ["/boms", { itemId: f.fg.id, qty: "1", lines: [{ itemId: f.c1.id, qty: "1" }] }],
      ["/cost-allocations", { woId: f.wo.id, date: "2026-03-08", amount: "1000" }],
    ];
    for (const [path, body] of calls) {
      const r = await call(`/api/v1${path}`, { token: vt, companyId: s.companyId, body });
      expect(r.status).toBe(403);
    }
  });
});
