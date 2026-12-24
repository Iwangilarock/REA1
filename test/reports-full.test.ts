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
  acc: (code: string) => string;
  banks: { id: string; name: string; accountId: string }[];
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Laporan Full Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => list.find((a) => a.code === code)!.id;
  const banksRaw = await call("/api/v1/bank-accounts", { token, companyId });
  const banks = (banksRaw.body.data as { id: string; name: string; account_id: string }[]).map((b) => ({
    id: b.id,
    name: b.name,
    accountId: b.account_id,
  }));
  return { token, companyId, acc, banks };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function journal(s: Ctx, date: string, lines: { accountId: string; debit?: string; credit?: string }[], memo = "") {
  const r = await api(s, "/journals", { date, memo, lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

const n = (v: unknown) => Number(v);

async function makeItem(s: Ctx, code: string, name: string) {
  const r = await api(s, "/items", { code, name, unit: "PCS", sellingPrice: "10000" });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; code: string };
}

async function makeWarehouse(s: Ctx, name = "Gudang") {
  const r = await api(s, "/warehouses", { name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}

async function buy(s: Ctx, itemId: string, whId: string, qty: string, unitPrice: string, date = "2026-01-02") {
  const po = await api(s, "/purchase-orders", {
    date,
    supplierName: "Supplier",
    lines: [{ description: "Barang", qty, unitPrice, itemId }],
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  await api(s, `/purchase-orders/${po.body.id}/confirm`, undefined, "POST");
  const detail = await api(s, `/purchase-orders/${po.body.id}`);
  const lineId = (detail.body.lines as { id: string }[])[0].id;
  const gr = await api(s, "/goods-receipts", {
    poId: po.body.id,
    date,
    lines: [{ poLineId: lineId, qty, warehouseId: whId }],
  });
  expect(gr.status, JSON.stringify(gr.body)).toBe(201);
  return gr.body;
}

async function sell(s: Ctx, itemId: string, whId: string, qty: string, unitPrice: string, date = "2026-01-05") {
  const so = await api(s, "/sales-orders", {
    date,
    customerName: "Pelanggan",
    lines: [{ description: "Barang", qty, unitPrice, itemId }],
  });
  expect(so.status, JSON.stringify(so.body)).toBe(201);
  await api(s, `/sales-orders/${so.body.id}/confirm`, undefined, "POST");
  const detail = await api(s, `/sales-orders/${so.body.id}`);
  const lineId = (detail.body.lines as { id: string }[])[0].id;
  const d = await api(s, "/deliveries", {
    soId: so.body.id,
    date,
    lines: [{ soLineId: lineId, qty, warehouseId: whId }],
  });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  return d.body;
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

describe("cash-flow-detail", () => {
  it("lists two bank accounts with zero opening and matching cashFlow totals", async () => {
    const s = await setup();
    expect(s.banks.length).toBe(2);
    const cf = await api(s, "/reports/cash-flow?from=2026-01-01&to=2026-01-31");
    const det = await api(s, "/reports/cash-flow-detail?from=2026-01-01&to=2026-01-31");
    expect(det.status).toBe(200);
    expect(det.body.accounts.length).toBe(2);
    for (const a of det.body.accounts) {
      expect(n(a.opening)).toBe(0);
      expect(n(a.closing)).toBe(0);
    }
    expect(det.body.opening).toBe(cf.body.opening);
    expect(det.body.closing).toBe(cf.body.closing);
    expect(det.body.netChange).toBe(cf.body.net_change);
  });

  it("cash sale is operating inflow attributed to revenue account", async () => {
    const s = await setup();
    await journal(s, "2026-01-10", [
      { accountId: s.acc("1100"), debit: "500" },
      { accountId: s.acc("4100"), credit: "500" },
    ]);
    const det = await api(s, "/reports/cash-flow-detail?from=2026-01-01&to=2026-01-31");
    expect(n(det.body.opening)).toBe(0);
    expect(n(det.body.netChange)).toBe(500);
    expect(n(det.body.closing)).toBe(500);
    expect(n(det.body.categories.operating.in)).toBe(500);
    expect(n(det.body.categories.operating.net)).toBe(500);
    const item = det.body.categories.operating.items.find((i: any) => i.accountCode === "4100");
    expect(item).toBeTruthy();
    expect(item.accountName).toBe("Pendapatan Penjualan");
    expect(n(item.in)).toBe(500);
    expect(n(item.net)).toBe(500);
    expect(item.journals).toBe(1);
  });

  it("asset purchase is investing outflow", async () => {
    const s = await setup();
    await journal(s, "2026-01-11", [
      { accountId: s.acc("1500"), debit: "300" },
      { accountId: s.acc("1110"), credit: "300" },
    ]);
    const det = await api(s, "/reports/cash-flow-detail?from=2026-01-01&to=2026-01-31");
    expect(n(det.body.categories.investing.out)).toBe(300);
    expect(n(det.body.categories.investing.net)).toBe(-300);
    expect(det.body.categories.investing.items[0].accountCode).toBe("1500");
    expect(n(det.body.netChange)).toBe(-300);
  });

  it("capital injection is financing inflow", async () => {
    const s = await setup();
    await journal(s, "2026-01-11", [
      { accountId: s.acc("1110"), debit: "2000" },
      { accountId: s.acc("3100"), credit: "2000" },
    ]);
    const det = await api(s, "/reports/cash-flow-detail?from=2026-01-01&to=2026-01-31");
    expect(n(det.body.categories.financing.in)).toBe(2000);
    expect(n(det.body.categories.financing.net)).toBe(2000);
    expect(det.body.categories.financing.items[0].accountCode).toBe("3100");
    expect(n(det.body.categories.operating.net)).toBe(0);
  });

  it("category totals and totals equal existing cashFlow for same inputs", async () => {
    const s = await setup();
    await journal(s, "2026-01-05", [
      { accountId: s.acc("1100"), debit: "500" },
      { accountId: s.acc("4100"), credit: "500" },
    ]);
    await journal(s, "2026-01-06", [
      { accountId: s.acc("1500"), debit: "120" },
      { accountId: s.acc("1110"), credit: "120" },
    ]);
    await journal(s, "2026-01-07", [
      { accountId: s.acc("1110"), debit: "800" },
      { accountId: s.acc("3100"), credit: "800" },
    ]);
    await journal(s, "2026-01-08", [
      { accountId: s.acc("6900"), debit: "50" },
      { accountId: s.acc("1100"), credit: "50" },
    ]);
    const cf = await api(s, "/reports/cash-flow?from=2026-01-01&to=2026-01-31");
    const det = await api(s, "/reports/cash-flow-detail?from=2026-01-01&to=2026-01-31");
    for (const k of ["operating", "investing", "financing"] as const) {
      expect(n(det.body.categories[k].in)).toBe(n(cf.body[k].in));
      expect(n(det.body.categories[k].out)).toBe(n(cf.body[k].out));
      expect(n(det.body.categories[k].net)).toBe(n(cf.body[k].net));
      const items = det.body.categories[k].items as { in: string; out: string; net: string }[];
      expect(items.reduce((a, i) => a + n(i.in), 0)).toBe(n(det.body.categories[k].in));
      expect(items.reduce((a, i) => a + n(i.out), 0)).toBe(n(det.body.categories[k].out));
      expect(items.reduce((a, i) => a + n(i.net), 0)).toBe(n(det.body.categories[k].net));
    }
    expect(det.body.opening).toBe(cf.body.opening);
    expect(det.body.closing).toBe(cf.body.closing);
    expect(det.body.netChange).toBe(cf.body.net_change);
  });

  it("per-bank account opening/in/out/net/closing are correct", async () => {
    const s = await setup();
    const kas = s.banks.find((b) => b.name === "Kas")!;
    const bank = s.banks.find((b) => b.name === "Bank")!;
    await journal(s, "2025-12-20", [
      { accountId: bank.accountId, debit: "700" },
      { accountId: s.acc("3100"), credit: "700" },
    ]);
    await journal(s, "2026-01-05", [
      { accountId: kas.accountId, debit: "100" },
      { accountId: s.acc("4100"), credit: "100" },
    ]);
    await journal(s, "2026-01-06", [
      { accountId: s.acc("1500"), debit: "40" },
      { accountId: bank.accountId, credit: "40" },
    ]);
    const det = await api(s, "/reports/cash-flow-detail?from=2026-01-01&to=2026-01-31");
    const kasRow = (det.body.accounts as any[]).find((a) => a.bankAccountId === kas.id);
    const bankRow = (det.body.accounts as any[]).find((a) => a.bankAccountId === bank.id);
    expect(n(kasRow.opening)).toBe(0);
    expect(n(kasRow.in)).toBe(100);
    expect(n(kasRow.out)).toBe(0);
    expect(n(kasRow.net)).toBe(100);
    expect(n(kasRow.closing)).toBe(100);
    expect(n(bankRow.opening)).toBe(700);
    expect(n(bankRow.in)).toBe(0);
    expect(n(bankRow.out)).toBe(40);
    expect(n(bankRow.net)).toBe(-40);
    expect(n(bankRow.closing)).toBe(660);
    expect(n(det.body.opening)).toBe(700);
    expect(n(det.body.closing)).toBe(760);
    expect(n(det.body.netChange)).toBe(60);
  });

  it("journal with multiple non-cash counterparts is bucketed as MULTI", async () => {
    const s = await setup();
    await journal(s, "2026-01-09", [
      { accountId: s.acc("1100"), debit: "300" },
      { accountId: s.acc("4100"), credit: "200" },
      { accountId: s.acc("1200"), credit: "100" },
    ]);
    const det = await api(s, "/reports/cash-flow-detail?from=2026-01-01&to=2026-01-31");
    const items = det.body.categories.operating.items as any[];
    const multi = items.find((i) => i.accountCode === "MULTI");
    expect(multi).toBeTruthy();
    expect(multi.accountName).toBe("Multi akun");
    expect(n(multi.in)).toBe(300);
    expect(multi.journals).toBe(1);
    expect(items.some((i) => i.accountCode === "4100")).toBe(false);
  });

  it("VOID journals are excluded", async () => {
    const s = await setup();
    const j = await journal(s, "2026-01-10", [
      { accountId: s.acc("1100"), debit: "999" },
      { accountId: s.acc("4100"), credit: "999" },
    ]);
    const db = await getDb();
    await db.query(`UPDATE journals SET status = 'VOID' WHERE id = $1`, [j.id]);
    const det = await api(s, "/reports/cash-flow-detail?from=2026-01-01&to=2026-01-31");
    expect(n(det.body.netChange)).toBe(0);
    expect(det.body.categories.operating.items.length).toBe(0);
  });

  it("validates dates", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/cash-flow-detail?from=2026-13-01&to=2026-01-31");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
    const missing = await api(s, "/reports/cash-flow-detail?from=2026-01-01");
    expect(missing.status).toBe(400);
  });
});

describe("cash-flow-indirect", () => {
  it("netProfit equals revenue minus expense", async () => {
    const s = await setup();
    await journal(s, "2026-01-05", [
      { accountId: s.acc("1100"), debit: "1000" },
      { accountId: s.acc("4100"), credit: "1000" },
    ]);
    await journal(s, "2026-01-06", [
      { accountId: s.acc("6200"), debit: "250" },
      { accountId: s.acc("1100"), credit: "250" },
    ]);
    const r = await api(s, "/reports/cash-flow-indirect?from=2026-01-01&to=2026-01-31");
    expect(r.status).toBe(200);
    expect(n(r.body.netProfit)).toBe(750);
    expect(n(r.body.netChangeCheck)).toBe(n(r.body.netChange));
  });

  it("adds back depreciation expense", async () => {
    const s = await setup();
    const asset = await api(s, "/fixed-assets", {
      name: "Mesin",
      acquisitionDate: "2026-01-05",
      cost: "1200000",
      salvageValue: "0",
      usefulLifeMonths: 12,
      method: "SL",
    });
    expect(asset.status, JSON.stringify(asset.body)).toBe(201);
    const dep = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(dep.status, JSON.stringify(dep.body)).toBe(201);
    const r = await api(s, "/reports/cash-flow-indirect?from=2026-01-01&to=2026-01-31");
    const adj = (r.body.adjustments as any[]).find((a) => a.accountCode === "6300");
    expect(adj).toBeTruthy();
    expect(n(adj.amount)).toBe(100000);
    expect(n(r.body.totalAdjustments)).toBe(100000);
    expect(n(r.body.operatingCash)).toBe(n(r.body.netProfit) + 100000 + n(r.body.totalWorkingCapital));
    expect(n(r.body.netChangeCheck)).toBe(n(r.body.netChange));
  });

  it("receivable increase produces negative working capital", async () => {
    const s = await setup();
    await journal(s, "2026-01-10", [
      { accountId: s.acc("1200"), debit: "400" },
      { accountId: s.acc("4100"), credit: "400" },
    ]);
    const r = await api(s, "/reports/cash-flow-indirect?from=2026-01-01&to=2026-01-31");
    const ar = (r.body.workingCapital as any[]).find((w) => w.accountCode === "1200");
    expect(ar).toBeTruthy();
    expect(n(ar.amount)).toBe(-400);
    expect(n(r.body.totalWorkingCapital)).toBe(-400);
    expect(n(r.body.operatingCash)).toBe(0);
    expect(n(r.body.netChangeCheck)).toBe(n(r.body.netChange));
  });

  it("payable increase produces positive working capital", async () => {
    const s = await setup();
    await journal(s, "2026-01-10", [
      { accountId: s.acc("1300"), debit: "300" },
      { accountId: s.acc("2100"), credit: "300" },
    ]);
    const r = await api(s, "/reports/cash-flow-indirect?from=2026-01-01&to=2026-01-31");
    const ap = (r.body.workingCapital as any[]).find((w) => w.accountCode === "2100");
    const inv = (r.body.workingCapital as any[]).find((w) => w.accountCode === "1300");
    expect(n(ap.amount)).toBe(300);
    expect(n(inv.amount)).toBe(-300);
    expect(n(r.body.totalWorkingCapital)).toBe(0);
    expect(n(r.body.netChangeCheck)).toBe(n(r.body.netChange));
  });

  it("working capital omits zero-change accounts", async () => {
    const s = await setup();
    const r = await api(s, "/reports/cash-flow-indirect?from=2026-01-01&to=2026-01-31");
    expect(r.body.workingCapital.length).toBe(0);
    expect(n(r.body.totalWorkingCapital)).toBe(0);
  });

  it("reconciles on mixed scenario and matches direct cashFlow", async () => {
    const s = await setup();
    const item = await makeItem(s, "BRG-1", "Barang 1");
    const wh = await makeWarehouse(s);
    await buy(s, item.id, wh.id, "10", "100", "2026-01-02");
    const so = await api(s, "/sales-orders", {
      date: "2026-01-03",
      customerName: "Pelanggan",
      lines: [{ description: "Barang", qty: "4", unitPrice: "150", itemId: item.id }],
    });
    await api(s, `/sales-orders/${so.body.id}/confirm`, undefined, "POST");
    const soDetail = await api(s, `/sales-orders/${so.body.id}`);
    const soLineId = (soDetail.body.lines as { id: string }[])[0].id;
    const del = await api(s, "/deliveries", {
      soId: so.body.id,
      date: "2026-01-04",
      lines: [{ soLineId, qty: "4", warehouseId: wh.id }],
    });
    expect(del.status, JSON.stringify(del.body)).toBe(201);
    const inv = await api(s, "/sales-invoices", {
      date: "2026-01-05",
      customerName: "Pelanggan",
      lines: [{ description: "Barang", qty: "4", unitPrice: "150" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const bank = s.banks.find((b) => b.name === "Bank")!;
    const rc = await api(s, "/sales-receipts", {
      invoiceId: inv.body.id,
      bankAccountId: bank.id,
      date: "2026-01-06",
      amount: "300",
    });
    expect(rc.status, JSON.stringify(rc.body)).toBe(201);
    await api(s, "/fixed-assets", {
      name: "Mesin",
      acquisitionDate: "2026-01-07",
      cost: "1000",
      salvageValue: "0",
      usefulLifeMonths: 10,
      method: "SL",
    });
    await api(s, "/depreciation-runs", { date: "2026-01-31" });
    const direct = await api(s, "/reports/cash-flow?from=2026-01-01&to=2026-01-31");
    const ind = await api(s, "/reports/cash-flow-indirect?from=2026-01-01&to=2026-01-31");
    expect(ind.body.from).toBe(direct.body.from);
    expect(ind.body.to).toBe(direct.body.to);
    expect(ind.body.opening).toBe(direct.body.opening);
    expect(ind.body.closing).toBe(direct.body.closing);
    expect(ind.body.netChange).toBe(direct.body.net_change);
    expect(ind.body.netChangeCheck).toBe(direct.body.net_change);
    expect(n(ind.body.investing.net)).toBe(n(direct.body.investing.net));
    expect(n(ind.body.financing.net)).toBe(n(direct.body.financing.net));
    expect(n(ind.body.netChange)).toBe(-700);
    expect(n(ind.body.netProfit)).toBe(700);
  });

  it("validates dates", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/cash-flow-indirect?from=2026-02-30&to=2026-03-01");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
  });
});

describe("cogs", () => {
  it("computes opening, purchases, closing, cogs, formula, revenue and margin", async () => {
    const s = await setup();
    await journal(s, "2026-01-02", [
      { accountId: s.acc("1300"), debit: "10000" },
      { accountId: s.acc("2100"), credit: "10000" },
    ]);
    await journal(s, "2026-01-05", [
      { accountId: s.acc("5100"), debit: "4000" },
      { accountId: s.acc("1300"), credit: "4000" },
    ]);
    await journal(s, "2026-01-05", [
      { accountId: s.acc("1200"), debit: "6000" },
      { accountId: s.acc("4100"), credit: "6000" },
    ]);
    const r = await api(s, "/reports/cogs?from=2026-01-01&to=2026-01-31");
    expect(r.status).toBe(200);
    expect(n(r.body.openingInventory)).toBe(0);
    expect(n(r.body.purchases)).toBe(10000);
    expect(n(r.body.closingInventory)).toBe(6000);
    expect(n(r.body.cogs)).toBe(4000);
    expect(n(r.body.cogsFormula)).toBe(4000);
    expect(n(r.body.adjustments)).toBe(0);
    expect(n(r.body.revenue)).toBe(6000);
    expect(n(r.body.grossProfit)).toBe(2000);
    expect(r.body.grossMarginPct).toBe("33.33");
  });

  it("returns zeros and null margin with no transactions", async () => {
    const s = await setup();
    const r = await api(s, "/reports/cogs?from=2026-01-01&to=2026-01-31");
    expect(n(r.body.openingInventory)).toBe(0);
    expect(n(r.body.purchases)).toBe(0);
    expect(n(r.body.closingInventory)).toBe(0);
    expect(n(r.body.cogs)).toBe(0);
    expect(n(r.body.revenue)).toBe(0);
    expect(n(r.body.grossProfit)).toBe(0);
    expect(r.body.grossMarginPct).toBeNull();
    expect(r.body.actualUsage).toBe("0.0000");
  });

  it("second period opening equals previous closing", async () => {
    const s = await setup();
    await journal(s, "2026-01-02", [
      { accountId: s.acc("1300"), debit: "10000" },
      { accountId: s.acc("2100"), credit: "10000" },
    ]);
    await journal(s, "2026-01-20", [
      { accountId: s.acc("5100"), debit: "4000" },
      { accountId: s.acc("1300"), credit: "4000" },
    ]);
    await journal(s, "2026-02-10", [
      { accountId: s.acc("5100"), debit: "2000" },
      { accountId: s.acc("1300"), credit: "2000" },
    ]);
    const p1 = await api(s, "/reports/cogs?from=2026-01-01&to=2026-01-31");
    const p2 = await api(s, "/reports/cogs?from=2026-02-01&to=2026-02-28");
    expect(n(p2.body.openingInventory)).toBe(n(p1.body.closingInventory));
    expect(n(p1.body.closingInventory)).toBe(6000);
    expect(n(p2.body.openingInventory)).toBe(6000);
    expect(n(p2.body.closingInventory)).toBe(4000);
    expect(n(p2.body.cogs)).toBe(2000);
  });

  it("void invoice excluded from revenue and cogs", async () => {
    const s = await setup();
    const inv = await api(s, "/sales-invoices", {
      date: "2026-01-10",
      customerName: "Pelanggan",
      lines: [{ description: "Barang", qty: "1", unitPrice: "500" }],
    });
    expect(inv.status).toBe(201);
    const del = await api(s, `/sales-invoices/${inv.body.id}/void`, undefined, "POST");
    expect(del.status).toBe(201);
    const r = await api(s, "/reports/cogs?from=2026-01-01&to=2026-12-31");
    expect(n(r.body.revenue)).toBe(0);
    expect(n(r.body.cogs)).toBe(0);
  });

  it("validates dates", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/cogs?from=2026-01-01&to=bad");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
  });
});

describe("gross-profit-by-item", () => {
  it("computes qty, revenue, cogs, gross profit per item and totals", async () => {
    const s = await setup();
    const a = await makeItem(s, "A-001", "Barang A");
    const b = await makeItem(s, "B-001", "Barang B");
    const wh = await makeWarehouse(s);
    await buy(s, a.id, wh.id, "10", "1000", "2026-01-02");
    await buy(s, b.id, wh.id, "10", "500", "2026-01-02");
    await sell(s, a.id, wh.id, "4", "1500", "2026-01-05");
    await sell(s, b.id, wh.id, "2", "800", "2026-01-06");
    const r = await api(s, "/reports/gross-profit-by-item?from=2026-01-01&to=2026-01-31");
    expect(r.status).toBe(200);
    const rows = r.body.rows as any[];
    expect(rows.length).toBe(2);
    const ra = rows.find((x) => x.code === "A-001");
    const rb = rows.find((x) => x.code === "B-001");
    expect(n(ra.qtySold)).toBe(4);
    expect(n(ra.revenue)).toBe(6000);
    expect(n(ra.cogs)).toBe(4000);
    expect(n(ra.grossProfit)).toBe(2000);
    expect(ra.grossMarginPct).toBe("33.33");
    expect(n(rb.qtySold)).toBe(2);
    expect(n(rb.revenue)).toBe(1600);
    expect(n(rb.cogs)).toBe(1000);
    expect(n(rb.grossProfit)).toBe(600);
    expect(rb.grossMarginPct).toBe("37.50");
    expect(n(r.body.totals.qtySold)).toBe(6);
    expect(n(r.body.totals.revenue)).toBe(7600);
    expect(n(r.body.totals.cogs)).toBe(5000);
    expect(n(r.body.totals.grossProfit)).toBe(2600);
    expect(n(r.body.totals.grossProfit)).toBe(n(r.body.totals.revenue) - n(r.body.totals.cogs));
  });

  it("excludes voided deliveries", async () => {
    const s = await setup();
    const a = await makeItem(s, "A-001", "Barang A");
    const wh = await makeWarehouse(s);
    await buy(s, a.id, wh.id, "10", "100", "2026-01-02");
    const d = await sell(s, a.id, wh.id, "2", "200", "2026-01-05");
    const v = await api(s, `/deliveries/${d.id}/void`, undefined, "POST");
    expect(v.status).toBe(201);
    const r = await api(s, "/reports/gross-profit-by-item?from=2026-01-01&to=2026-01-31");
    expect(r.body.rows.length).toBe(0);
    expect(n(r.body.totals.qtySold)).toBe(0);
    expect(n(r.body.totals.revenue)).toBe(0);
    expect(n(r.body.totals.cogs)).toBe(0);
  });

  it("returns zero totals with no deliveries", async () => {
    const s = await setup();
    const r = await api(s, "/reports/gross-profit-by-item?from=2026-01-01&to=2026-01-31");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(0);
    expect(n(r.body.totals.revenue)).toBe(0);
    expect(n(r.body.totals.cogs)).toBe(0);
  });

  it("margin is null when revenue is zero", async () => {
    const s = await setup();
    const a = await makeItem(s, "A-001", "Barang A");
    const wh = await makeWarehouse(s);
    await buy(s, a.id, wh.id, "5", "100", "2026-01-02");
    const d = await sell(s, a.id, wh.id, "1", "100", "2026-01-05");
    const db = await getDb();
    await db.query(`UPDATE delivery_lines SET amount = '0.0000', unit_price = '0.0000' WHERE delivery_id = $1`, [d.id]);
    const r = await api(s, "/reports/gross-profit-by-item?from=2026-01-01&to=2026-01-31");
    expect(r.body.rows.length).toBe(1);
    expect(n(r.body.rows[0].revenue)).toBe(0);
    expect(r.body.rows[0].grossMarginPct).toBeNull();
    expect(n(r.body.rows[0].grossProfit)).toBe(-100);
  });

  it("validates dates", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/gross-profit-by-item?from=nope&to=2026-01-31");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
  });
});
