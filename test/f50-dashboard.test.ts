import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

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
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  acc: (code: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `dash50${randomUUID()}@example.com`, password: "secret123", companyName: "Dashboard F50" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  return { token, companyId, acc };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function journal(
  s: Ctx,
  date: string,
  lines: { accountId: string; debit?: string; credit?: string; branchId?: string }[],
) {
  const r = await api(s, "/journals", { date, memo: "test", lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F50 Dashboard: widget, grafik, agenda mendatang, laba per cabang", () => {
  it("widget bisa diatur (simpan & urutkan)", async () => {
    const s = await setup();
    const def = await api(s, "/dashboard/widgets");
    expect(def.status, JSON.stringify(def.body)).toBe(200);
    expect(def.body.widgets).toEqual([
      "cash", "receivable", "payable", "month", "stock", "lowStock",
      "topCustomers", "recentJournals", "upcomingEvents", "chart", "branchProfit",
    ]);
    expect(def.body.available).toHaveLength(11);

    const put = await api(s, "/dashboard/widgets", { widgets: ["month", "cash", "chart"] }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.widgets).toEqual(["month", "cash", "chart"]);

    const again = await api(s, "/dashboard/widgets");
    expect(again.status).toBe(200);
    expect(again.body.widgets).toEqual(["month", "cash", "chart"]);

    expect((await api(s, "/dashboard/widgets", { widgets: ["foo"] }, "PUT")).status).toBe(400);
    expect((await api(s, "/dashboard/widgets", { widgets: ["cash", "cash"] }, "PUT")).status).toBe(400);
    expect((await api(s, "/dashboard/widgets", { widgets: [] }, "PUT")).status).toBe(400);
    expect((await api(s, "/dashboard/widgets", { widgets: "cash" }, "PUT")).status).toBe(400);
    expect((await api(s, "/dashboard/widgets", { widgets: [1] }, "PUT")).status).toBe(400);
    expect((await call("/api/v1/dashboard/widgets")).status).toBe(401);
  });

  it("grafik bulanan dan laba per cabang", async () => {
    const s = await setup();
    const brA = await api(s, "/branches", { name: "Cabang Jakarta" });
    expect(brA.status, JSON.stringify(brA.body)).toBe(201);
    const brB = await api(s, "/branches", { name: "Cabang Bandung" });
    expect(brB.status, JSON.stringify(brB.body)).toBe(201);
    const a = brA.body.id as string;
    const b = brB.body.id as string;

    await journal(s, "2026-02-10", [
      { accountId: s.acc("1110"), debit: "100000000", branchId: a },
      { accountId: s.acc("4100"), credit: "100000000", branchId: a },
    ]);
    await journal(s, "2026-02-15", [
      { accountId: s.acc("6200"), debit: "40000000", branchId: a },
      { accountId: s.acc("1110"), credit: "40000000", branchId: a },
    ]);
    await journal(s, "2026-03-05", [
      { accountId: s.acc("1110"), debit: "60000000", branchId: b },
      { accountId: s.acc("4100"), credit: "60000000", branchId: b },
    ]);
    await journal(s, "2026-03-06", [
      { accountId: s.acc("6200"), debit: "25000000", branchId: b },
      { accountId: s.acc("1110"), credit: "25000000", branchId: b },
    ]);
    await journal(s, "2026-04-01", [
      { accountId: s.acc("1110"), debit: "10000000" },
      { accountId: s.acc("4100"), credit: "10000000" },
    ]);
    await journal(s, "2027-01-01", [
      { accountId: s.acc("1110"), debit: "5000000", branchId: a },
      { accountId: s.acc("4100"), credit: "5000000", branchId: a },
    ]);

    const bp = await api(s, "/dashboard/branch-profit?from=2026-01-01&to=2026-12-31");
    expect(bp.status, JSON.stringify(bp.body)).toBe(200);
    expect(bp.body.from).toBe("2026-01-01");
    expect(bp.body.to).toBe("2026-12-31");
    expect(bp.body.rows).toEqual([
      {
        branchId: b, name: "Cabang Bandung",
        revenue: "60000000.0000", expense: "25000000.0000", profit: "35000000.0000",
      },
      {
        branchId: a, name: "Cabang Jakarta",
        revenue: "100000000.0000", expense: "40000000.0000", profit: "60000000.0000",
      },
      {
        branchId: null, name: "Tanpa Cabang",
        revenue: "10000000.0000", expense: "0.0000", profit: "10000000.0000",
      },
    ]);
    expect(bp.body.totals).toEqual({
      revenue: "170000000.0000", expense: "65000000.0000", profit: "105000000.0000",
    });
    expect((await api(s, "/dashboard/branch-profit?from=2026-05-01&to=2026-01-01")).status).toBe(400);
    expect((await api(s, "/dashboard/branch-profit?from=2026-13-01")).status).toBe(400);

    // Faktur untuk bulan Maret (mempengaruhi revenue cabang Tanpa Cabang + grafik penjualan)
    const inv1 = await api(s, "/sales-invoices", {
      date: "2026-03-10",
      customerName: "Toko A",
      dueDate: "2026-03-25",
      lines: [{ description: "Barang A", qty: "1", unitPrice: "500000" }],
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    const inv2 = await api(s, "/sales-invoices", {
      date: "2026-03-11",
      customerName: "Toko B",
      dueDate: "2026-04-10",
      lines: [{ description: "Barang B", qty: "1", unitPrice: "200000" }],
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    const pinn = await api(s, "/purchase-invoices", {
      date: "2026-03-12",
      supplierName: "Supplier X",
      dueDate: "2026-04-05",
      taxAmount: "0",
      lines: [{ description: "Bahan", qty: "1", unitPrice: "300000" }],
    });
    expect(pinn.status, JSON.stringify(pinn.body)).toBe(201);

    const chart = await api(s, "/dashboard/chart?year=2026");
    expect(chart.status, JSON.stringify(chart.body)).toBe(200);
    expect(chart.body.year).toBe("2026");
    expect(chart.body.months).toHaveLength(12);
    expect(chart.body.months[0]).toEqual({
      period: "2026-01", month: 1,
      revenue: "0.0000", expense: "0.0000", netProfit: "0.0000",
      salesTotal: "0.0000", purchaseTotal: "0.0000",
    });
    expect(chart.body.months[1]).toEqual({
      period: "2026-02", month: 2,
      revenue: "100000000.0000", expense: "40000000.0000", netProfit: "60000000.0000",
      salesTotal: "0.0000", purchaseTotal: "0.0000",
    });
    expect(chart.body.months[2]).toEqual({
      period: "2026-03", month: 3,
      revenue: "60700000.0000", expense: "25000000.0000", netProfit: "35700000.0000",
      salesTotal: "700000.0000", purchaseTotal: "300000.0000",
    });
    expect(chart.body.months[3]).toEqual({
      period: "2026-04", month: 4,
      revenue: "10000000.0000", expense: "0.0000", netProfit: "10000000.0000",
      salesTotal: "0.0000", purchaseTotal: "0.0000",
    });
    expect(chart.body.totals).toEqual({
      revenue: "170700000.0000",
      expense: "65000000.0000",
      netProfit: "105700000.0000",
      salesTotal: "700000.0000",
      purchaseTotal: "300000.0000",
    });
    expect((await api(s, "/dashboard/chart?year=26")).status).toBe(400);
    expect((await call("/api/v1/dashboard/chart?year=2026")).status).toBe(401);
  });

  it("agenda mendatang: jatuh tempo piutang/utang dan jadwal akrual", async () => {
    const s = await setup();
    const inv1 = await api(s, "/sales-invoices", {
      date: "2026-03-10",
      customerName: "Toko A",
      dueDate: "2026-03-25",
      lines: [{ description: "Barang A", qty: "1", unitPrice: "500000" }],
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    const inv2 = await api(s, "/sales-invoices", {
      date: "2026-03-11",
      customerName: "Toko B",
      dueDate: "2026-04-10",
      lines: [{ description: "Barang B", qty: "1", unitPrice: "200000" }],
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    const pinn = await api(s, "/purchase-invoices", {
      date: "2026-03-12",
      supplierName: "Supplier X",
      dueDate: "2026-04-05",
      taxAmount: "0",
      lines: [{ description: "Bahan", qty: "1", unitPrice: "300000" }],
    });
    expect(pinn.status, JSON.stringify(pinn.body)).toBe(201);
    const acs = await api(s, "/accrual-schedules", {
      expenseAccountId: s.acc("6900"),
      payableAccountId: s.acc("2160"),
      amount: "250000",
      memo: "Sewa kantor",
      dayOfMonth: 20,
      startPeriod: "2026-03",
      endPeriod: "2026-03",
    });
    expect(acs.status, JSON.stringify(acs.body)).toBe(201);

    const ev30 = await api(s, "/dashboard/upcoming-events?asOf=2026-03-01&days=30");
    expect(ev30.status, JSON.stringify(ev30.body)).toBe(200);
    expect(ev30.body.asOf).toBe("2026-03-01");
    expect(ev30.body.days).toBe(30);
    expect(ev30.body.to).toBe("2026-03-31");
    expect(ev30.body.count).toBe(2);
    expect(ev30.body.events.map((e: any) => [e.type, e.dueDate, e.daysLeft])).toEqual([
      ["ACCRUAL", "2026-03-20", 19],
      ["AR_DUE", "2026-03-25", 24],
    ]);
    expect(ev30.body.events[0].total).toBe("250000.0000");
    expect(ev30.body.events[0].description).toBe("Sewa kantor");
    expect(ev30.body.events[1].number).toBe(inv1.body.number);
    expect(ev30.body.events[1].partner).toBe("Toko A");
    expect(ev30.body.events[1].total).toBe("500000.0000");

    // generate akrual Maret → jadwal Maret selesai
    const run = await api(s, "/accruals/run-due", { through: "2026-03" });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body.generated).toBe(1);
    const ev30b = await api(s, "/dashboard/upcoming-events?asOf=2026-03-01&days=30");
    expect(ev30b.body.count).toBe(1);
    expect(ev30b.body.events[0].type).toBe("AR_DUE");

    const ev45 = await api(s, "/dashboard/upcoming-events?asOf=2026-03-01&days=45");
    expect(ev45.body.count).toBe(3);
    expect(ev45.body.events.map((e: any) => [e.type, e.dueDate, e.daysLeft, e.total])).toEqual([
      ["AR_DUE", "2026-03-25", 24, "500000.0000"],
      ["AP_DUE", "2026-04-05", 35, "300000.0000"],
      ["AR_DUE", "2026-04-10", 40, "200000.0000"],
    ]);
    expect(ev45.body.events[1].partner).toBe("Supplier X");
    expect(ev45.body.events[2].number).toBe(inv2.body.number);

    // default asOf = hari ini,
    expect((await api(s, "/dashboard/upcoming-events")).status).toBe(200);
    expect((await api(s, "/dashboard/upcoming-events?asOf=2026-13-01")).status).toBe(400);
    expect((await api(s, "/dashboard/upcoming-events?asOf=2026-03-01&days=abc")).status).toBe(400);
    expect((await call("/api/v1/dashboard/upcoming-events")).status).toBe(401);
  });
});
