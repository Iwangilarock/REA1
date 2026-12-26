import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base: string;

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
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
  bank: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Fin Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, bank };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function journal(
  s: Ctx,
  date: string,
  lines: { code: string; debit?: string; credit?: string }[],
): Promise<void> {
  const r = await api(s, "/journals", { date, memo: "test", lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

interface Seeded extends Ctx {
  invA: string;
  invB: string;
  pinvA: string;
}

/** Seeded company covering AR, AP, DP, returns across Jan–Feb 2026. */
async function seedLedger(): Promise<Seeded> {
  const s = await setup();
  const post = async (path: string, body: unknown, expected = 201) => {
    const r = await api(s, path, body);
    expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(expected);
    return r.body;
  };

  const sdp = await post("/sales-down-payments", {
    date: "2026-01-05",
    customerName: "Pelanggan A",
    amount: "1000000",
    bankAccountId: s.bank,
  });
  const invA = await post("/sales-invoices", {
    date: "2026-01-10",
    customerName: "Pelanggan A",
    taxAmount: "220000",
    lines: [{ description: "Barang", qty: "1", unitPrice: "2000000" }],
  });
  await post(`/sales-down-payments/${sdp.id}/apply`, {
    invoiceId: invA.id,
    amount: "400000",
    date: "2026-01-11",
  });
  await post("/sales-receipts", {
    invoiceId: invA.id,
    bankAccountId: s.bank,
    date: "2026-01-12",
    amount: "200000",
  });
  await post("/sales-returns", {
    invoiceId: invA.id,
    date: "2026-01-15",
    refundBankAccountId: s.bank,
    taxAmount: "11000",
    lines: [{ description: "Retur bank", qty: "1", unitPrice: "100000" }],
  });
  await post("/sales-returns", {
    invoiceId: invA.id,
    date: "2026-01-16",
    lines: [{ description: "Retur AR", qty: "1", unitPrice: "50000" }],
  });
  const invB = await post("/sales-invoices", {
    date: "2026-02-02",
    customerName: "Pelanggan B",
    taxAmount: "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: "500000" }],
  });

  const pdp = await post("/purchase-down-payments", {
    date: "2026-01-05",
    supplierName: "Supplier A",
    amount: "800000",
    bankAccountId: s.bank,
  });
  const pinvA = await post("/purchase-invoices", {
    date: "2026-01-11",
    supplierName: "Supplier A",
    taxAmount: "165000",
    lines: [{ description: "Barang", qty: "1", unitPrice: "1500000" }],
  });
  await post(`/purchase-down-payments/${pdp.id}/apply`, {
    invoiceId: pinvA.id,
    amount: "500000",
    date: "2026-01-12",
  });
  await post("/purchase-payments", {
    invoiceId: pinvA.id,
    bankAccountId: s.bank,
    date: "2026-01-13",
    amount: "300000",
  });
  await post("/purchase-returns", {
    invoiceId: pinvA.id,
    date: "2026-01-17",
    refundBankAccountId: s.bank,
    taxAmount: "11000",
    lines: [{ description: "Retur beli bank", qty: "1", unitPrice: "100000" }],
  });
  await post("/purchase-returns", {
    invoiceId: pinvA.id,
    date: "2026-01-18",
    lines: [{ description: "Retur beli", qty: "1", unitPrice: "60000" }],
  });

  return { ...s, invA: invA.id, invB: invB.id, pinvA: pinvA.id };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F26.2 AR/AP subsidiary ledger", () => {
  it("AR ledger computes running balance, excludes refunded return, and keeps prior balance out of period", async () => {
    const s = await seedLedger();
    const r = await api(
      s,
      "/reports/ar-ledger?customer=Pelanggan%20A&from=2026-01-01&to=2026-01-31",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.customer).toBe("Pelanggan A");
    expect(r.body.openingBalance).toBe("0.0000");
    expect(r.body.rows.map((x: any) => x.type)).toEqual([
      "INVOICE",
      "DP_APPLICATION",
      "RECEIPT",
      "RETURN",
    ]);
    expect(r.body.rows[0]).toMatchObject({
      date: "2026-01-10",
      number: "SI-000001",
      debit: "2220000.0000",
      credit: "0.0000",
      balance: "2220000.0000",
    });
    expect(r.body.rows[1]).toMatchObject({
      number: "SDP-000001",
      debit: "0.0000",
      credit: "400000.0000",
      balance: "1820000.0000",
    });
    expect(r.body.rows[2]).toMatchObject({
      number: "SPY-000001",
      credit: "200000.0000",
      balance: "1620000.0000",
    });
    expect(r.body.rows[3]).toMatchObject({
      number: "SR-000002",
      credit: "50000.0000",
      balance: "1570000.0000",
    });
    expect(r.body.totals).toEqual({
      debit: "2220000.0000",
      credit: "650000.0000",
      closingBalance: "1570000.0000",
    });
    expect(r.body.byCustomer).toEqual([
      {
        customer: "Pelanggan A",
        debit: "2220000.0000",
        credit: "650000.0000",
        balance: "1570000.0000",
      },
    ]);

    const feb = await api(s, "/reports/ar-ledger?from=2026-02-01&to=2026-02-28");
    expect(feb.status, JSON.stringify(feb.body)).toBe(200);
    expect(feb.body.openingBalance).toBe("1570000.0000");
    expect(feb.body.rows.length).toBe(1);
    expect(feb.body.rows[0]).toMatchObject({
      date: "2026-02-02",
      type: "INVOICE",
      party: "Pelanggan B",
      debit: "500000.0000",
      balance: "2070000.0000",
    });
    expect(feb.body.totals.closingBalance).toBe("2070000.0000");
    expect(feb.body.byCustomer.map((x: any) => x.customer)).toEqual(["Pelanggan A", "Pelanggan B"]);
  });

  it("AP ledger computes running balance with credit - debit sign", async () => {
    const s = await seedLedger();
    const r = await api(
      s,
      "/reports/ap-ledger?supplier=Supplier%20A&from=2026-01-01&to=2026-01-31",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.openingBalance).toBe("0.0000");
    expect(r.body.rows.map((x: any) => x.type)).toEqual([
      "INVOICE",
      "DP_APPLICATION",
      "PAYMENT",
      "RETURN",
    ]);
    expect(r.body.rows[0]).toMatchObject({
      number: "PI-000001",
      debit: "0.0000",
      credit: "1665000.0000",
      balance: "1665000.0000",
    });
    expect(r.body.rows[1]).toMatchObject({
      number: "PDP-000001",
      debit: "500000.0000",
      credit: "0.0000",
      balance: "1165000.0000",
    });
    expect(r.body.rows[2]).toMatchObject({
      number: "PPY-000001",
      debit: "300000.0000",
      balance: "865000.0000",
    });
    expect(r.body.rows[3]).toMatchObject({
      number: "PR-000002",
      debit: "60000.0000",
      balance: "805000.0000",
    });
    expect(r.body.totals).toEqual({
      debit: "860000.0000",
      credit: "1665000.0000",
      closingBalance: "805000.0000",
    });
    expect(r.body.bySupplier.length).toBe(1);
    expect(r.body.bySupplier[0]).toMatchObject({
      supplier: "Supplier A",
      balance: "805000.0000",
    });
  });
});

describe("F26.2 payments/receipts list", () => {
  it("lists sales receipts and purchase payments in period with totals and type filter", async () => {
    const s = await seedLedger();
    const r = await api(s, "/reports/payments-receipts?from=2026-01-01&to=2026-01-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(2);
    expect(r.body.rows[0]).toMatchObject({
      date: "2026-01-12",
      type: "SALES",
      number: "SPY-000001",
      party: "Pelanggan A",
      invoiceNumber: "SI-000001",
      bank: "Bank",
      amount: "200000.0000",
    });
    expect(r.body.rows[1]).toMatchObject({
      date: "2026-01-13",
      type: "PURCHASE",
      number: "PPY-000001",
      party: "Supplier A",
      invoiceNumber: "PI-000001",
      amount: "300000.0000",
    });
    expect(r.body.totals).toEqual({
      receipts: "200000.0000",
      payments: "300000.0000",
      net: "-100000.0000",
      count: "2",
    });

    const salesOnly = await api(
      s,
      "/reports/payments-receipts?from=2026-01-01&to=2026-01-31&type=SALES",
    );
    expect(salesOnly.status).toBe(200);
    expect(salesOnly.body.rows.length).toBe(1);
    expect(salesOnly.body.totals.payments).toBe("0.0000");
  });
});

describe("F26.2 down payment card", () => {
  it("shows amount, applied, refunded, remaining per DP and application details", async () => {
    const s = await seedLedger();
    const r = await api(s, "/reports/down-payment-card?from=2026-01-01&to=2026-01-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(2);
    const salesRow = r.body.rows.find((x: any) => x.kind === "SALES");
    const purchaseRow = r.body.rows.find((x: any) => x.kind === "PURCHASE");
    expect(salesRow).toMatchObject({
      kind: "SALES",
      number: "SDP-000001",
      party: "Pelanggan A",
      amount: "1000000.0000",
      applied: "400000.0000",
      refunded: "0.0000",
      remaining: "600000.0000",
      status: "AVAILABLE",
    });
    expect(purchaseRow).toMatchObject({
      kind: "PURCHASE",
      number: "PDP-000001",
      party: "Supplier A",
      amount: "800000.0000",
      applied: "500000.0000",
      remaining: "300000.0000",
    });
    expect(r.body.applications.length).toBe(2);
    expect(r.body.applications.find((a: any) => a.kind === "SALES")).toMatchObject({
      invoiceNumber: "SI-000001",
      amount: "400000.0000",
    });
    expect(r.body.totals).toEqual({
      amount: "1800000.0000",
      applied: "900000.0000",
      refunded: "0.0000",
      remaining: "900000.0000",
      count: "2",
    });

    const salesOnly = await api(s, "/reports/down-payment-card?kind=SALES");
    expect(salesOnly.status, JSON.stringify(salesOnly.body)).toBe(200);
    expect(salesOnly.body.rows.length).toBe(1);
    expect(salesOnly.body.rows[0].kind).toBe("SALES");
    expect(salesOnly.body.applications.length).toBe(1);
  });
});

describe("F26.2 returns by item", () => {
  it("aggregates returned qty and amount per description for both kinds", async () => {
    const s = await seedLedger();
    const r = await api(s, "/reports/returns-by-item?from=2026-01-01&to=2026-01-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(4);
    const find = (kind: string, desc: string) =>
      r.body.rows.find((x: any) => x.kind === kind && x.description === desc);
    expect(find("SALES", "Retur bank")).toMatchObject({
      qty: "1.0000",
      amount: "100000.0000",
      returns: "1",
    });
    expect(find("SALES", "Retur AR")).toMatchObject({
      qty: "1.0000",
      amount: "50000.0000",
      returns: "1",
    });
    expect(find("PURCHASE", "Retur beli")).toMatchObject({
      qty: "1.0000",
      amount: "60000.0000",
      returns: "1",
    });
    expect(r.body.totals).toEqual({ qty: "4.0000", amount: "310000.0000", returns: "4" });

    const purchaseOnly = await api(
      s,
      "/reports/returns-by-item?from=2026-01-01&to=2026-01-31&type=PURCHASE",
    );
    expect(purchaseOnly.body.rows.length).toBe(2);
    expect(purchaseOnly.body.totals.amount).toBe("160000.0000");
  });
});

describe("F26.2 retained earnings", () => {
  it("splits unclosed profit from retained earnings and moves it after period closing", async () => {
    const s = await setup();
    await journal(s, "2026-01-10", [
      { code: "1110", debit: "1000000" },
      { code: "4100", credit: "1000000" },
    ]);
    await journal(s, "2026-01-15", [
      { code: "6100", debit: "250000" },
      { code: "1110", credit: "250000" },
    ]);

    const before = await api(s, "/reports/retained-earnings?asOf=2026-02-01");
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.retainedEarnings).toBe("0.0000");
    expect(before.body.unclosedNetIncome).toBe("750000.0000");
    expect(before.body.total).toBe("750000.0000");
    expect(before.body.rows.map((r: any) => r.component)).toEqual([
      "retainedEarnings",
      "unclosedNetIncome",
      "total",
    ]);

    const close = await api(s, "/period-closings", { period: "2026-01" });
    expect(close.status, JSON.stringify(close.body)).toBe(201);

    const after = await api(s, "/reports/retained-earnings?asOf=2026-02-01");
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect(after.body.retainedEarnings).toBe("750000.0000");
    expect(after.body.unclosedNetIncome).toBe("0.0000");
    expect(after.body.total).toBe("750000.0000");
    expect(after.body.totals.total).toBe("750000.0000");
  });
});

describe("F26.2 equity changes", () => {
  it("rolls forward equity accounts plus current-period earnings", async () => {
    const s = await setup();
    await journal(s, "2026-01-10", [
      { code: "1110", debit: "1000000" },
      { code: "3100", credit: "1000000" },
    ]);
    await journal(s, "2026-01-20", [
      { code: "6100", debit: "100000" },
      { code: "1110", credit: "100000" },
    ]);

    const jan = await api(s, "/reports/equity-changes?from=2026-01-01&to=2026-01-31");
    expect(jan.status, JSON.stringify(jan.body)).toBe(200);
    const modal = jan.body.rows.find((r: any) => r.code === "3100");
    const earn = jan.body.rows.find((r: any) => r.name === "Laba (Rugi) Berjalan");
    expect(modal).toMatchObject({
      opening: "0.0000",
      additions: "1000000.0000",
      deductions: "0.0000",
      closing: "1000000.0000",
    });
    expect(earn).toMatchObject({
      opening: "0.0000",
      additions: "0.0000",
      deductions: "100000.0000",
      closing: "-100000.0000",
    });
    expect(jan.body.totals).toEqual({
      opening: "0.0000",
      additions: "1000000.0000",
      deductions: "100000.0000",
      closing: "900000.0000",
      netIncome: "-100000.0000",
    });

    const feb = await api(s, "/reports/equity-changes?from=2026-02-01&to=2026-02-28");
    expect(feb.status, JSON.stringify(feb.body)).toBe(200);
    expect(feb.body.totals).toEqual({
      opening: "900000.0000",
      additions: "0.0000",
      deductions: "0.0000",
      closing: "900000.0000",
      netIncome: "0.0000",
    });
  });
});

describe("F26.2 cash flow multi-period", () => {
  it("builds one row per month and quarter with running cash", async () => {
    const s = await setup();
    await journal(s, "2026-01-05", [
      { code: "1110", debit: "500000" },
      { code: "4100", credit: "500000" },
    ]);
    await journal(s, "2026-01-10", [
      { code: "6100", debit: "100000" },
      { code: "1110", credit: "100000" },
    ]);
    await journal(s, "2026-02-10", [
      { code: "1110", debit: "300000" },
      { code: "4100", credit: "300000" },
    ]);

    const monthly = await api(
      s,
      "/reports/cash-flow-multi?from=2026-01-01&to=2026-02-28&granularity=month",
    );
    expect(monthly.status, JSON.stringify(monthly.body)).toBe(200);
    expect(monthly.body.columns.map((c: any) => c.key)).toEqual(["2026-01", "2026-02"]);
    expect(monthly.body.rows.length).toBe(2);
    expect(monthly.body.rows[0]).toMatchObject({
      period: "Jan 2026",
      opening: "0.0000",
      operatingIn: "500000.0000",
      operatingOut: "100000.0000",
      operatingNet: "400000.0000",
      netChange: "400000.0000",
      closing: "400000.0000",
    });
    expect(monthly.body.rows[1]).toMatchObject({
      period: "Feb 2026",
      opening: "400000.0000",
      operatingIn: "300000.0000",
      operatingOut: "0.0000",
      operatingNet: "300000.0000",
      netChange: "300000.0000",
      closing: "700000.0000",
    });
    expect(monthly.body.totals).toMatchObject({
      opening: "0.0000",
      operatingIn: "800000.0000",
      operatingOut: "100000.0000",
      operatingNet: "700000.0000",
      netChange: "700000.0000",
      closing: "700000.0000",
    });

    const quarterly = await api(
      s,
      "/reports/cash-flow-multi?from=2026-01-01&to=2026-02-28&granularity=quarter",
    );
    expect(quarterly.status, JSON.stringify(quarterly.body)).toBe(200);
    expect(quarterly.body.columns.map((c: any) => c.key)).toEqual(["2026-Q1"]);
    expect(quarterly.body.rows.length).toBe(1);
    expect(quarterly.body.rows[0].period).toBe("Q1 2026");
    expect(quarterly.body.rows[0].closing).toBe("700000.0000");
  });
});

describe("F26.2 period comparison", () => {
  it("compares current period against immediately preceding equal-length period", async () => {
    const s = await setup();
    await journal(s, "2026-01-05", [
      { code: "1110", debit: "100000" },
      { code: "4100", credit: "100000" },
    ]);
    await journal(s, "2026-01-20", [
      { code: "6100", debit: "30000" },
      { code: "1110", credit: "30000" },
    ]);
    await journal(s, "2026-02-05", [
      { code: "1110", debit: "150000" },
      { code: "4100", credit: "150000" },
    ]);
    await journal(s, "2026-02-20", [
      { code: "6100", debit: "50000" },
      { code: "1110", credit: "50000" },
    ]);

    const r = await api(s, "/reports/period-comparison?from=2026-02-01&to=2026-02-28");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.compareFrom).toBe("2026-01-04");
    expect(r.body.compareTo).toBe("2026-01-31");
    expect(r.body.rows.length).toBe(2);
    const rev = r.body.rows.find((x: any) => x.code === "4100");
    const exp = r.body.rows.find((x: any) => x.code === "6100");
    expect(rev).toMatchObject({
      type: "REVENUE",
      current: "150000.0000",
      previous: "100000.0000",
      change: "50000.0000",
      changePct: "50.00",
    });
    expect(exp).toMatchObject({
      type: "EXPENSE",
      current: "50000.0000",
      previous: "30000.0000",
      change: "20000.0000",
      changePct: "66.66",
    });
    expect(r.body.totals).toMatchObject({
      currentRevenue: "150000.0000",
      previousRevenue: "100000.0000",
      revenueChange: "50000.0000",
      revenueChangePct: "50.00",
      currentExpense: "50000.0000",
      previousExpense: "30000.0000",
      expenseChange: "20000.0000",
      expenseChangePct: "66.66",
      currentNetIncome: "100000.0000",
      previousNetIncome: "70000.0000",
      netIncomeChange: "30000.0000",
      netIncomeChangePct: "42.85",
    });

    const custom = await api(
      s,
      "/reports/period-comparison?from=2026-02-01&to=2026-02-28&compareFrom=2026-01-01&compareTo=2026-01-31",
    );
    expect(custom.status).toBe(200);
    expect(custom.body.compareFrom).toBe("2026-01-01");
    expect(custom.body.compareTo).toBe("2026-01-31");
  });
});

describe("F26.2 validation", () => {
  it("returns 400 with specific messages for bad inputs", async () => {
    const s = await setup();
    const noFrom = await api(s, "/reports/ar-ledger?to=2026-01-31");
    expect(noFrom.status).toBe(400);
    expect(noFrom.body.message).toBe("from required");

    const invalidDate = await api(s, "/reports/ap-ledger?from=2026-99-99&to=2026-01-31");
    expect(invalidDate.status).toBe(400);
    expect(invalidDate.body.message).toBe("Invalid date");

    const reversed = await api(s, "/reports/payments-receipts?from=2026-02-01&to=2026-01-31");
    expect(reversed.status).toBe(400);
    expect(reversed.body.message).toBe("from must be before or equal to to");

    const badKind = await api(s, "/reports/down-payment-card?kind=OTHER");
    expect(badKind.status).toBe(400);
    expect(badKind.body.message).toBe("Invalid kind");

    const noAsOf = await api(s, "/reports/retained-earnings");
    expect(noAsOf.status).toBe(400);
    expect(noAsOf.body.message).toBe("asOf required");

    const badGran = await api(
      s,
      "/reports/cash-flow-multi?from=2026-01-01&to=2026-01-31&granularity=week",
    );
    expect(badGran.status).toBe(400);
    expect(badGran.body.message).toBe("Invalid granularity");

    const badType = await api(
      s,
      "/reports/returns-by-item?from=2026-01-01&to=2026-01-31&type=BAD",
    );
    expect(badType.status).toBe(400);
    expect(badType.body.message).toBe("Invalid kind");

    const badCompare = await api(
      s,
      "/reports/period-comparison?from=2026-02-01&to=2026-02-28&compareFrom=2026-01-31",
    );
    expect(badCompare.status).toBe(400);
    expect(badCompare.body.message).toBe("to required");
  });
});

describe("F26.2 CSV export", () => {
  it("exports AR ledger, down payment card and period comparison as CSV", async () => {
    const s = await seedLedger();
    const csv = async (qs: string) => {
      const res = await fetch(`${base}/api/v1/reports/export?${qs}`, {
        headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
      });
      return { status: res.status, disposition: res.headers.get("content-disposition") ?? "", text: await res.text() };
    };
    const ar = await csv("report=ar-ledger&customer=Pelanggan%20A&from=2026-01-01&to=2026-01-31");
    expect(ar.status).toBe(200);
    expect(ar.disposition).toContain("ar-ledger");
    expect(ar.text.split("\r\n")[0]).toBe(
      "Tanggal,Tipe,Nomor,Pelanggan,Keterangan,Debit,Kredit,Saldo",
    );
    expect(ar.text).toContain("2026-01-10,INVOICE,SI-000001,Pelanggan A");

    const dp = await csv("report=down-payment-card&kind=SALES&from=2026-01-01&to=2026-01-31");
    expect(dp.status).toBe(200);
    expect(dp.text).toContain("SALES,SDP-000001,2026-01-05,Pelanggan A,1000000.0000,400000.0000,0.0000,600000.0000,AVAILABLE");
    expect(dp.text).not.toContain("PDP-000001");

    const cmp = await csv("report=period-comparison&from=2026-02-01&to=2026-02-28");
    expect(cmp.status).toBe(200);
    expect(cmp.text.split("\r\n")[0]).toBe(
      "Tipe,Kode Akun,Nama Akun,Periode Ini,Periode Lalu,Perubahan,Perubahan (%)",
    );

    const bad = await csv("report=nope");
    expect(bad.status).toBe(400);
  });

  it("exports the account ledger with opening and closing rows", async () => {
    const s = await seedLedger();
    const accounts = await api(s, "/accounts");
    const acc = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "4100")!;
    const rep = await api(
      s,
      `/reports/ledger?accountId=${acc.id}&from=2026-01-01&to=2026-01-31`,
    );
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.lines.length).toBeGreaterThan(0);

    const res = await fetch(
      `${base}/api/v1/reports/export?report=ledger&accountId=${acc.id}&from=2026-01-01&to=2026-01-31`,
      { headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("ledger-4100");
    const text = (await res.text()).trimEnd();
    const rows = text.split("\r\n");
    expect(rows[0]).toBe("Tanggal,Nomor,Memo,Debit,Kredit,Saldo");
    expect(rows[1]).toBe(`,,Saldo Awal,,,${rep.body.openingBalance}`);
    expect(rows[rows.length - 1]).toBe(`,,Saldo Akhir,,,${rep.body.closingBalance}`);
    expect(rows.length).toBe(rep.body.lines.length + 3);
    expect(rows[2]).toContain(rep.body.lines[0].number);
    expect(rows[2]).toContain(rep.body.lines[0].balance);
  });
});

