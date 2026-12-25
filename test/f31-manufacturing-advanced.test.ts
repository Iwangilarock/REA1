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
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Manufaktur Lanjutan Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function makeItem(s: Ctx, code: string) {
  const r = await api(s, "/items", { code, name: code, unit: "PCS", sellingPrice: "5000" });
  expect(r.status).toBe(201);
  return r.body as { id: string; code: string };
}

async function makeWarehouse(s: Ctx) {
  const r = await api(s, "/warehouses", { name: "Gudang Utama" });
  expect(r.status).toBe(201);
  return r.body as { id: string };
}

async function stockSet(s: Ctx, itemId: string, warehouseId: string, qty: string, unitCost: string) {
  const r = await api(s, "/item-adjustments", { itemId, warehouseId, date: "2026-03-01", qty, unitCost });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function journalBySource(s: Ctx, source: string) {
  const list = await api(s, "/journals?limit=500");
  const j = (list.body.data as { id: string; source: string }[]).filter((x) => x.source === source);
  if (!j.length) return null;
  const d = await api(s, `/journals/${j[j.length - 1].id}`);
  return d.body as { id: string; number: string; source: string; lines: { code: string; debit: string; credit: string }[] };
}

function lineAmount(j: { lines: { code: string; debit: string; credit: string }[] }, code: string, side: "D" | "C") {
  return j.lines.filter((l) => l.code === code).reduce((acc, l) => acc + Number(side === "D" ? l.debit : l.credit), 0);
}

async function viewerToken(s: Ctx) {
  const db = await getDb();
  const email = `viewer${randomUUID()}@example.com`;
  const userId = randomUUID();
  await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
  await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [s.companyId, userId]);
  const token = "viewer-" + randomUUID();
  await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [
    randomUUID(), userId, hashToken(token),
  ]);
  return token;
}

/** FG (1 unit needs 2 x C1), 30 C1 in stock at 100, MO 10 confirmed, WO 10 open. */
async function woFixture(s: Ctx) {
  const c1 = await makeItem(s, "C1");
  const fg = await makeItem(s, "FG1");
  const wh = await makeWarehouse(s);
  await stockSet(s, c1.id, wh.id, "30", "100");
  const bom = await api(s, "/boms", { itemId: fg.id, qty: "1", lines: [{ itemId: c1.id, qty: "2" }] });
  expect(bom.status, JSON.stringify(bom.body)).toBe(201);
  const mo = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: bom.body.id, qty: "10" });
  expect(mo.status).toBe(201);
  await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
  const wo = await api(s, "/work-orders", { moId: mo.body.id, date: "2026-03-06", qty: "10" });
  expect(wo.status, JSON.stringify(wo.body)).toBe(201);
  return { c1, fg, wh, bom: bom.body as { id: string; number: string }, mo: mo.body, wo: wo.body as { id: string; number: string } };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F31 manufaktur lanjutan", () => {
  it("mengatur standar biaya produksi per BOM dan menampilkannya di list/detail", async () => {
    const s = await setup();
    const f = await woFixture(s);

    const missing = await api(s, `/boms/${f.bom.id}/standard-cost`, {}, "PUT");
    expect(missing.status).toBe(400);
    expect(missing.body.message).toBe("standardCost required");

    const neg = await api(s, `/boms/${f.bom.id}/standard-cost`, { standardCost: "-1" }, "PUT");
    expect(neg.status).toBe(400);
    expect(neg.body.message).toBe("standardCost cannot be negative");

    const ok = await api(s, `/boms/${f.bom.id}/standard-cost`, { standardCost: "500" }, "PUT");
    expect(ok.status).toBe(200);
    expect(ok.body.standardCost).toBe("500.0000");

    const detail = await api(s, `/boms/${f.bom.id}`);
    expect(detail.body.standard_cost).toBe("500.0000");
    const list = await api(s, "/boms");
    expect(list.body.data[0].standard_cost).toBe("500.0000");

    const notFound = await api(s, `/boms/${randomUUID()}/standard-cost`, { standardCost: "1" }, "PUT");
    expect(notFound.status).toBe(404);
    expect(notFound.body.message).toBe("BOM not found");
  });

  it("penerimaan barang jadi memakai standar biaya BOM bila diisi", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await api(s, `/boms/${f.bom.id}/standard-cost`, { standardCost: "500" }, "PUT");

    const fgs = await api(s, "/finished-goods-receipts", {
      woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-10", qty: "2",
    });
    expect(fgs.status, JSON.stringify(fgs.body)).toBe(201);
    expect(fgs.body.unit_cost).toBe("500.0000");
    expect(fgs.body.amount).toBe("1000.0000");

    const j = await journalBySource(s, fgs.body.number);
    expect(j).not.toBeNull();
    expect(lineAmount(j!, "1300", "D")).toBe(1000);
    expect(lineAmount(j!, "1350", "C")).toBe(1000);

    const stock = await api(s, `/reports/stock?itemId=${f.fg.id}&warehouseId=${f.wh.id}`);
    expect(stock.body.data[0].unit_cost).toBe("500.0000");
  });

  it("subkon biaya produksi tercatat sebagai cost allocation kind SUBCON dengan jurnal WIP", async () => {
    const s = await setup();
    const f = await woFixture(s);

    const sub = await api(s, "/subcontract-costs", {
      woId: f.wo.id, date: "2026-03-08", amount: "250000", vendorName: "PT Subkon Jaya",
    });
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    expect(sub.body.number).toMatch(/^SUB-/);
    expect(sub.body.kind).toBe("SUBCON");
    expect(sub.body.vendorName).toBe("PT Subkon Jaya");

    const j = await journalBySource(s, sub.body.number);
    expect(lineAmount(j!, "1350", "D")).toBe(250000);
    expect(lineAmount(j!, "5210", "C")).toBe(250000);

    const list = await api(s, "/subcontract-costs");
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].vendor_name).toBe("PT Subkon Jaya");

    const overhead = await api(s, "/cost-allocations?kind=OVERHEAD");
    expect(overhead.body.data).toHaveLength(0);
    const bad = await api(s, "/cost-allocations?kind=XX");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid kind");
  });

  it("validasi subkon: vendor wajib, amount positif, WO harus OPEN", async () => {
    const s = await setup();
    const f = await woFixture(s);

    const noVendor = await api(s, "/subcontract-costs", { woId: f.wo.id, date: "2026-03-08", amount: "1000" });
    expect(noVendor.status).toBe(400);
    expect(noVendor.body.message).toBe("vendorName required");

    const zero = await api(s, "/subcontract-costs", { woId: f.wo.id, date: "2026-03-08", amount: "0", vendorName: "X" });
    expect(zero.status).toBe(400);

    const noWo = await api(s, "/subcontract-costs", { woId: randomUUID(), date: "2026-03-08", amount: "1000", vendorName: "X" });
    expect(noWo.status).toBe(404);
  });

  it("work order menerima due date; jadwal produksi mengurutkan dan menandai terlambat", async () => {
    const s = await setup();
    const f = await woFixture(s);

    const mo2 = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: f.bom.id, qty: "10" });
    await api(s, `/manufacturing-orders/${mo2.body.id}/confirm`, {});

    const bad = await api(s, "/work-orders", { moId: mo2.body.id, date: "2026-03-06", qty: "1", dueDate: "2026-13-01" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");

    const late = await api(s, "/work-orders", { moId: mo2.body.id, date: "2026-03-06", qty: "1", dueDate: "2000-01-01" });
    expect(late.status, JSON.stringify(late.body)).toBe(201);
    expect(late.body.dueDate).toBe("2000-01-01");
    const future = await api(s, "/work-orders", { moId: mo2.body.id, date: "2026-03-07", qty: "1", dueDate: "2999-12-31" });
    expect(future.status).toBe(201);

    const sch = await api(s, "/reports/production-schedule?from=2026-03-01&to=2026-03-31");
    expect(sch.status).toBe(200);
    expect(sch.body.rows).toHaveLength(3);
    expect(sch.body.rows[0].number).toBe(late.body.number);
    expect(sch.body.rows[0].overdue).toBe(true);
    expect(sch.body.rows[0].progressPct).toBe("0.0000");
    expect(sch.body.rows[0].remainingQty).toBe("1.0000");
    const fut = sch.body.rows.find((r: { number: string }) => r.number === future.body.number);
    expect(fut.overdue).toBe(false);
    expect(sch.body.totals.plannedQty).toBe("12.0000");
  });

  it("pemenuhan bahan baku menghitung kebutuhan BOM, stok, yang sudah diambil, dan kekurangan", async () => {
    const s = await setup();
    const f = await woFixture(s);

    const ok = await api(s, `/work-orders/${f.wo.id}/material-fulfillment`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.rows).toHaveLength(1);
    expect(ok.body.rows[0].requiredQty).toBe("20.0000");
    expect(ok.body.rows[0].stockQty).toBe("30.0000");
    expect(ok.body.rows[0].shortageQty).toBe("0.0000");
    expect(ok.body.rows[0].sufficient).toBe(true);
    expect(ok.body.rows[0].estimatedCost).toBe("2000.0000");
    expect(ok.body.totals.allSufficient).toBe(true);

    const issue = await api(s, "/material-issues", {
      woId: f.wo.id, date: "2026-03-08", warehouseId: f.wh.id, lines: [{ itemId: f.c1.id, qty: "4" }],
    });
    expect(issue.status, JSON.stringify(issue.body)).toBe(201);

    const after = await api(s, `/work-orders/${f.wo.id}/material-fulfillment`);
    expect(after.body.rows[0].issuedQty).toBe("4.0000");
    expect(after.body.rows[0].stockQty).toBe("26.0000");

    const c2 = await makeItem(s, "C2");
    const bom2 = await api(s, "/boms", { itemId: f.fg.id, qty: "1", lines: [{ itemId: c2.id, qty: "3" }] });
    const mo2 = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: bom2.body.id, qty: "2" });
    await api(s, `/manufacturing-orders/${mo2.body.id}/confirm`, {});
    const wo2 = await api(s, "/work-orders", { moId: mo2.body.id, date: "2026-03-06", qty: "2" });
    const short = await api(s, `/work-orders/${wo2.body.id}/material-fulfillment`);
    expect(short.body.rows[0].requiredQty).toBe("6.0000");
    expect(short.body.rows[0].shortageQty).toBe("6.0000");
    expect(short.body.totals.shortageCount).toBe(1);
    expect(short.body.totals.allSufficient).toBe(false);
  });

  it("monitor WO merangkum WO terbuka, WIP, dan WO selesai", async () => {
    const s = await setup();
    const f = await woFixture(s);

    const issue = await api(s, "/material-issues", {
      woId: f.wo.id, date: "2026-03-08", warehouseId: f.wh.id, lines: [{ itemId: f.c1.id, qty: "4" }],
    });
    expect(issue.status).toBe(201);
    const alloc = await api(s, "/cost-allocations", { woId: f.wo.id, date: "2026-03-08", amount: "100" });
    expect(alloc.status).toBe(201);

    const mon = await api(s, "/reports/work-order-monitor");
    expect(mon.status).toBe(200);
    expect(mon.body.summary.openCount).toBe(1);
    expect(mon.body.summary.closedCount).toBe(0);
    expect(mon.body.rows[0].materialCost).toBe("400.0000");
    expect(mon.body.rows[0].allocatedCost).toBe("100.0000");
    expect(mon.body.rows[0].wipCost).toBe("500.0000");
    expect(mon.body.summary.openWipCost).toBe("500.0000");
    expect(mon.body.summary.openRemainingQty).toBe("10.0000");
  });

  it("laporan selisih standar vs aktual menandai favorable/unfavorable", async () => {
    const s = await setup();
    const f = await woFixture(s);
    await api(s, `/boms/${f.bom.id}/standard-cost`, { standardCost: "500" }, "PUT");

    await api(s, "/material-issues", {
      woId: f.wo.id, date: "2026-03-08", warehouseId: f.wh.id, lines: [{ itemId: f.c1.id, qty: "4" }],
    });
    await api(s, "/cost-allocations", { woId: f.wo.id, date: "2026-03-08", amount: "200" });
    const fgs = await api(s, "/finished-goods-receipts", { woId: f.wo.id, warehouseId: f.wh.id, date: "2026-03-10", qty: "2" });
    expect(fgs.status).toBe(201);

    const rep = await api(s, "/reports/production-variance?from=2026-03-01&to=2026-03-31");
    expect(rep.status).toBe(200);
    expect(rep.body.rows[0].actualCost).toBe("600.0000");
    expect(rep.body.rows[0].standardUnitCost).toBe("500.0000");
    expect(rep.body.rows[0].standardCost).toBe("1000.0000");
    expect(rep.body.rows[0].variance).toBe("-400.0000");
    expect(rep.body.rows[0].variancePerUnit).toBe("-200.0000");
    expect(rep.body.rows[0].result).toBe("FAVORABLE");
    expect(rep.body.totals.variance).toBe("-400.0000");
  });

  it("viewer tidak boleh mengubah standar biaya atau membuat subkon", async () => {
    const s = await setup();
    const f = await woFixture(s);
    const vt = await viewerToken(s);

    const put = await call(`/api/v1/boms/${f.bom.id}/standard-cost`, {
      token: vt, companyId: s.companyId, body: { standardCost: "1" }, method: "PUT",
    });
    expect(put.status).toBe(403);
    expect(put.body.message).toBe("Viewer cannot write");

    const sub = await call("/api/v1/subcontract-costs", {
      token: vt, companyId: s.companyId, body: { woId: f.wo.id, date: "2026-03-08", amount: "1", vendorName: "X" },
    });
    expect(sub.status).toBe(403);
  });
});
