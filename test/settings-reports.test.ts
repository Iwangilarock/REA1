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
  bank: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Lapor Co" },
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

async function makeInvoice(
  s: Ctx,
  opts: { customer?: string; date?: string; amount?: string; taxAmount?: string } = {},
) {
  const r = await api(s, "/sales-invoices", {
    date: opts.date ?? "2026-01-10",
    customerName: opts.customer ?? "Pelanggan A",
    taxAmount: opts.taxAmount ?? "0",
    memo: "Faktur uji",
    lines: [{ description: "Barang", qty: "1", unitPrice: opts.amount ?? "10000000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function makeReceipt(s: Ctx, invoiceId: string, amount: string, date = "2026-01-15") {
  return api(s, "/sales-receipts", { invoiceId, bankAccountId: s.bank, date, amount, memo: "Bayar" });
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

describe("F9 settings", () => {
  it("GET /settings returns defaults and companyName", async () => {
    const s = await setup();
    const r = await api(s, "/settings");
    expect(r.status).toBe(200);
    expect(r.body.fiscalYearStartMonth).toBe(1);
    expect(["0", "0.0000"]).toContain(r.body.taxRate);
    expect(r.body.taxEnabled).toBe(false);
    expect(r.body.companyName).toBe("Lapor Co");
  });

  it("PUT /settings updates address, taxRate, taxEnabled and persists", async () => {
    const s = await setup();
    const put = await api(s, "/settings", { address: "Jl. Uji 1", taxRate: "11", taxEnabled: true }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.address).toBe("Jl. Uji 1");
    expect(Number(put.body.taxRate)).toBe(11);
    expect(put.body.taxEnabled).toBe(true);
    const get = await api(s, "/settings");
    expect(get.body.address).toBe("Jl. Uji 1");
    expect(Number(get.body.taxRate)).toBe(11);
    expect(get.body.taxEnabled).toBe(true);
  });

  it("PUT rejects invalid fiscal year start month", async () => {
    const s = await setup();
    const r = await api(s, "/settings", { fiscalYearStartMonth: 13 }, "PUT");
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("Invalid fiscal year start month");
  });

  it("PUT rejects negative tax rate", async () => {
    const s = await setup();
    const r = await api(s, "/settings", { taxRate: "-1" }, "PUT");
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("Invalid tax rate");
  });

  it("PUT rejects tax rate above 100", async () => {
    const s = await setup();
    const r = await api(s, "/settings", { taxRate: "150" }, "PUT");
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("Invalid tax rate");
  });

  it("PUT rejects invalid email", async () => {
    const s = await setup();
    const r = await api(s, "/settings", { email: "x" }, "PUT");
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("Invalid email");
  });

  it("viewer cannot PUT /settings", async () => {
    const s = await setup();
    const token = await viewerToken(s);
    const r = await call("/api/v1/settings", {
      token, companyId: s.companyId, method: "PUT", body: { address: "X" },
    });
    expect(r.status).toBe(403);
  });
});

describe("F9 aging receivable", () => {
  it("buckets outstanding invoice by days within 1_30", async () => {
    const s = await setup();
    const inv = await makeInvoice(s, { date: "2026-01-10", amount: "10000000" });
    const r = await api(s, "/reports/aging-receivable?asOf=2026-01-20");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].invoice_id).toBe(inv.id);
    expect(Number(r.body.rows[0].days)).toBe(10);
    expect(r.body.rows[0].bucket).toBe("1_30");
    expect(Number(r.body.rows[0].outstanding)).toBe(10000000);
    expect(Number(r.body.rows[0].receivable)).toBe(10000000);
  });

  it("reduces outstanding by posted receipt", async () => {
    const s = await setup();
    await makeInvoice(s, { date: "2026-01-10", amount: "10000000" });
    const list = await api(s, "/sales-invoices");
    const id = (list.body.data as { id: string }[])[0].id;
    const sr = await makeReceipt(s, id, "4000000");
    expect(sr.status, JSON.stringify(sr.body)).toBe(201);
    const r = await api(s, "/reports/aging-receivable?asOf=2026-01-20");
    expect(r.body.rows.length).toBe(1);
    expect(Number(r.body.rows[0].paid)).toBe(4000000);
    expect(Number(r.body.rows[0].outstanding)).toBe(6000000);
    expect(Number(r.body.totals.d1_30)).toBe(6000000);
  });

  it("buckets >90 days as OVER_90", async () => {
    const s = await setup();
    await makeInvoice(s, { date: "2026-01-10", amount: "10000000" });
    const r = await api(s, "/reports/aging-receivable?asOf=2026-04-20");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(Number(r.body.rows[0].days)).toBe(100);
    expect(r.body.rows[0].bucket).toBe("OVER_90");
    expect(Number(r.body.totals.over_90)).toBe(10000000);
  });

  it("excludes invoices dated after asOf", async () => {
    const s = await setup();
    await makeInvoice(s, { date: "2026-01-10", amount: "10000000" });
    const r = await api(s, "/reports/aging-receivable?asOf=2026-01-05");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(0);
    expect(Number(r.body.totals.total)).toBe(0);
  });

  it("requires asOf and validates date", async () => {
    const s = await setup();
    const missing = await api(s, "/reports/aging-receivable");
    expect(missing.status).toBe(400);
    const bad = await api(s, "/reports/aging-receivable?asOf=2026-99-99");
    expect(bad.status).toBe(400);
  });

  it("ignores VOID and fully paid invoices", async () => {
    const s = await setup();
    const voided = await makeInvoice(s, { date: "2026-01-10", amount: "5000000" });
    await api(s, `/sales-invoices/${voided.id}/void`, {});
    const paid = await makeInvoice(s, { date: "2026-01-10", amount: "3000000" });
    await makeReceipt(s, paid.id, "3000000");
    const r = await api(s, "/reports/aging-receivable?asOf=2026-01-20");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(0);
  });
});

describe("F9 cash flow", () => {
  async function postJournal(s: Ctx, date: string, lines: { code: string; debit?: string; credit?: string }[]) {
    const r = await api(s, "/journals", { date, memo: "uji", lines });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  }

  it("classifies financing, investing, operating flows", async () => {
    const s = await setup();
    await postJournal(s, "2026-01-02", [
      { code: "1110", debit: "50000000" },
      { code: "3100", credit: "50000000" },
    ]);
    await postJournal(s, "2026-01-05", [
      { code: "1500", debit: "20000000" },
      { code: "1110", credit: "20000000" },
    ]);
    await postJournal(s, "2026-01-08", [
      { code: "1110", debit: "5000000" },
      { code: "1200", credit: "5000000" },
    ]);
    const r = await api(s, "/reports/cash-flow?from=2026-01-01&to=2026-01-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(Number(r.body.financing.in)).toBe(50000000);
    expect(Number(r.body.investing.out)).toBe(20000000);
    expect(Number(r.body.operating.in)).toBe(5000000);
    expect(Number(r.body.opening)).toBe(0);
    expect(Number(r.body.net_change)).toBe(35000000);
    expect(Number(r.body.closing)).toBe(35000000);
  });

  it("computes opening from prior journals and range net", async () => {
    const s = await setup();
    await postJournal(s, "2025-12-20", [
      { code: "1110", debit: "10000000" },
      { code: "3100", credit: "10000000" },
    ]);
    await postJournal(s, "2026-01-05", [
      { code: "1500", debit: "2000000" },
      { code: "1110", credit: "2000000" },
    ]);
    const r = await api(s, "/reports/cash-flow?from=2026-01-01&to=2026-01-31");
    expect(r.status).toBe(200);
    expect(Number(r.body.opening)).toBe(10000000);
    expect(Number(r.body.investing.out)).toBe(2000000);
    expect(Number(r.body.closing)).toBe(8000000);
  });

  it("rejects invalid from/to", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/cash-flow?from=2026-13-01&to=2026-01-31");
    expect(bad.status).toBe(400);
    const missing = await api(s, "/reports/cash-flow?from=2026-01-01");
    expect(missing.status).toBe(400);
  });
});

describe("F9 sales by customer", () => {
  it("groups invoices by customer within range", async () => {
    const s = await setup();
    await makeInvoice(s, { customer: "A", date: "2026-01-10", amount: "10000000" });
    await makeInvoice(s, { customer: "A", date: "2026-01-12", amount: "5000000" });
    await makeInvoice(s, { customer: "B", date: "2026-01-15", amount: "7000000" });
    const r = await api(s, "/reports/sales-by-customer?from=2026-01-01&to=2026-01-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(2);
    expect(r.body.rows[0].customer_name).toBe("A");
    expect(r.body.rows[0].invoices).toBe(2);
    expect(Number(r.body.rows[0].total)).toBe(15000000);
    expect(Number(r.body.rows[1].total)).toBe(7000000);
    expect(Number(r.body.grand_total)).toBe(22000000);
  });

  it("excludes out-of-range and VOID invoices", async () => {
    const s = await setup();
    await makeInvoice(s, { customer: "A", date: "2026-01-10", amount: "10000000" });
    await makeInvoice(s, { customer: "A", date: "2025-12-20", amount: "4000000" });
    const voided = await makeInvoice(s, { customer: "A", date: "2026-01-15", amount: "3000000" });
    await api(s, `/sales-invoices/${voided.id}/void`, {});
    const r = await api(s, "/reports/sales-by-customer?from=2026-01-01&to=2026-01-31");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].invoices).toBe(1);
    expect(Number(r.body.rows[0].total)).toBe(10000000);
    expect(Number(r.body.grand_total)).toBe(10000000);
  });

  it("includes tax in customer total", async () => {
    const s = await setup();
    await makeInvoice(s, { customer: "A", date: "2026-01-10", amount: "10000000", taxAmount: "1100000" });
    const r = await api(s, "/reports/sales-by-customer?from=2026-01-01&to=2026-01-31");
    expect(r.status).toBe(200);
    expect(Number(r.body.rows[0].gross)).toBe(10000000);
    expect(Number(r.body.rows[0].tax)).toBe(1100000);
    expect(Number(r.body.rows[0].total)).toBe(11100000);
    expect(Number(r.body.grand_total)).toBe(11100000);
  });

  it("rejects missing/invalid params", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/sales-by-customer?from=bad&to=2026-01-31");
    expect(bad.status).toBe(400);
    const missing = await api(s, "/reports/sales-by-customer");
    expect(missing.status).toBe(400);
  });
});
