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
  userId: string;
  bank: string;
  bankAccountId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `m${randomUUID()}@example.com`, password: "secret123", companyName: "Misc Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const userId = reg.body.user.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const list = banks.body.data as { id: string; name: string; accountId?: string; account_id?: string }[];
  const bankRow = list.find((b) => b.name === "Bank")!;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const accts = accounts.body.data as { id: string; code: string }[];
  const bankAcct = accts.find((a) => a.code === "1110")!;
  return { token, companyId, userId, bank: bankRow.id, bankAccountId: bankAcct.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function accountByCode(s: Ctx, code: string): Promise<string> {
  const r = await api(s, "/accounts");
  const a = (r.body.data as { id: string; code: string }[]).find((x) => x.code === code);
  if (!a) throw new Error(`account ${code} missing`);
  return a.id;
}

async function journal(s: Ctx, date: string, lines: { code: string; debit?: string; credit?: string }[]) {
  const r = await api(s, "/journals", { date, memo: "uji", lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function invoice(s: Ctx, extra: Record<string, unknown> = {}) {
  const r = await api(s, "/sales-invoices", {
    date: "2026-02-10",
    customerName: "Pelanggan A",
    lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; dueDate: string };
}

async function makeItem(s: Ctx, minQty = "0") {
  const r = await api(s, "/items", { code: `IT-${randomUUID().slice(0, 6)}`, name: "Barang", unit: "PCS", minQty });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; code: string };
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

describe("F13 payment terms", () => {
  it("creates, lists and patches payment terms", async () => {
    const s = await setup();
    const c = await api(s, "/payment-terms", { name: "Net 30", days: 30 });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.days).toBe(30);
    expect(c.body.isActive).toBe(true);
    const list = await api(s, "/payment-terms");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    const p = await api(s, `/payment-terms/${c.body.id}`, { days: 14, isActive: false }, "PATCH");
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.days).toBe(14);
    expect(p.body.isActive).toBe(false);
  });

  it("rejects duplicate payment term name with 400", async () => {
    const s = await setup();
    await api(s, "/payment-terms", { name: "Net 30", days: 30 });
    const dup = await api(s, "/payment-terms", { name: "Net 30", days: 45 });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toContain("Payment term name already exists");
  });

  it("sales invoice with paymentTerm days 30 sets due_date = date + 30", async () => {
    const s = await setup();
    const t = await api(s, "/payment-terms", { name: "Net 30", days: 30 });
    const inv = await invoice(s, { date: "2026-02-10", paymentTermId: t.body.id });
    expect(inv.dueDate).toBe("2026-03-12");
    const get = await api(s, `/sales-invoices/${inv.id}`);
    expect(get.status, JSON.stringify(get.body)).toBe(200);
    expect(String(get.body.due_date).slice(0, 10)).toBe("2026-03-12");
  });

  it("sales invoice with explicit dueDate uses it; without either uses date", async () => {
    const s = await setup();
    const a = await invoice(s, { date: "2026-02-10", dueDate: "2026-02-25" });
    expect(a.dueDate).toBe("2026-02-25");
    const b = await invoice(s, { date: "2026-02-10" });
    expect(b.dueDate).toBe("2026-02-10");
  });

  it("purchase invoice with paymentTerm sets due_date", async () => {
    const s = await setup();
    const t = await api(s, "/payment-terms", { name: "Net 15", days: 15 });
    const r = await api(s, "/purchase-invoices", {
      date: "2026-02-10",
      supplierName: "Supplier A",
      paymentTermId: t.body.id,
      lines: [{ description: "Bahan", qty: "1", unitPrice: "500000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.dueDate).toBe("2026-02-25");
    const get = await api(s, `/purchase-invoices/${r.body.id}`);
    expect(String(get.body.due_date).slice(0, 10)).toBe("2026-02-25");
  });
});

describe("F13 aging with due_date", () => {
  it("invoice not yet due lands in CURRENT bucket", async () => {
    const s = await setup();
    const t = await api(s, "/payment-terms", { name: "Net 30", days: 30 });
    const inv = await invoice(s, { date: "2026-02-10", paymentTermId: t.body.id });
    const r = await api(s, "/reports/aging-receivable?asOf=2026-02-20");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].bucket).toBe("CURRENT");
    expect(r.body.rows[0].invoice_id).toBe(inv.id);
    expect(Number(r.body.rows[0].days)).toBeLessThanOrEqual(0);
    expect(String(r.body.rows[0].due_date).slice(0, 10)).toBe("2026-03-12");
    expect(String(r.body.rows[0].invoice_date).slice(0, 10)).toBe("2026-02-10");
    expect(Number(r.body.totals.current)).toBe(1000000);
  });

  it("invoice 5 days past due lands in 1_30 bucket", async () => {
    const s = await setup();
    const inv = await invoice(s, { date: "2026-02-10", dueDate: "2026-02-15" });
    const r = await api(s, "/reports/aging-receivable?asOf=2026-02-20");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(Number(r.body.rows[0].days)).toBe(5);
    expect(r.body.rows[0].bucket).toBe("1_30");
    expect(r.body.rows[0].invoice_id).toBe(inv.id);
  });

  it("payable aging also uses due_date", async () => {
    const s = await setup();
    const t = await api(s, "/payment-terms", { name: "Net 10", days: 10 });
    const pi = await api(s, "/purchase-invoices", {
      date: "2026-02-01",
      supplierName: "Supplier B",
      paymentTermId: t.body.id,
      lines: [{ description: "Bahan", qty: "1", unitPrice: "700000" }],
    });
    expect(pi.status).toBe(201);
    const r1 = await api(s, "/reports/aging-payable?asOf=2026-02-05");
    expect(r1.body.rows[0].bucket).toBe("CURRENT");
    expect(String(r1.body.rows[0].due_date).slice(0, 10)).toBe("2026-02-11");
    const r2 = await api(s, "/reports/aging-payable?asOf=2026-02-16");
    expect(Number(r2.body.rows[0].days)).toBe(5);
    expect(r2.body.rows[0].bucket).toBe("1_30");
  });
});

describe("F13 quotations", () => {
  async function makeQuote(s: Ctx, extra: Record<string, unknown> = {}) {
    const r = await api(s, "/quotations", {
      date: "2026-03-01",
      validUntil: "2026-03-31",
      customerName: "Pelanggan Q",
      memo: "Penawaran",
      taxAmount: "10000",
      lines: [
        { description: "Barang A", qty: "2", unitPrice: "50000" },
        { description: "Barang B", qty: "1", unitPrice: "30000" },
      ],
      ...extra,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; number: string; total: string; status: string; lines: any[] };
  }

  it("creates DRAFT quotation with correct total qty*price + tax", async () => {
    const s = await setup();
    const q = await makeQuote(s);
    expect(q.status).toBe("DRAFT");
    expect(q.number.startsWith("QT-")).toBe(true);
    expect(Number(q.total)).toBe(140000);
    expect(q.lines.length).toBe(2);
  });

  it("rejects invalid validUntil", async () => {
    const s = await setup();
    const r = await api(s, "/quotations", {
      date: "2026-03-01",
      validUntil: "2026-99-99",
      customerName: "X",
      lines: [{ description: "A", qty: "1", unitPrice: "100" }],
    });
    expect(r.status).toBe(400);
  });

  it("GET list filters by status and GET by id returns lines", async () => {
    const s = await setup();
    const q = await makeQuote(s);
    await api(s, `/quotations/${q.id}/accept`, {});
    const drafts = await api(s, "/quotations?status=DRAFT");
    expect(drafts.body.data.length).toBe(0);
    const accepted = await api(s, "/quotations?status=ACCEPTED");
    expect(accepted.body.data.length).toBe(1);
    const get = await api(s, `/quotations/${q.id}`);
    expect(get.status).toBe(200);
    expect(get.body.lines.length).toBe(2);
  });

  it("PATCH DRAFT updates header and lines and recomputes total", async () => {
    const s = await setup();
    const q = await makeQuote(s);
    const p = await api(
      s,
      `/quotations/${q.id}`,
      {
        memo: "Revisi",
        taxAmount: "20000",
        lines: [{ description: "Barang C", qty: "3", unitPrice: "10000" }],
      },
      "PATCH",
    );
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.memo).toBe("Revisi");
    expect(p.body.lines.length).toBe(1);
    expect(Number(p.body.total)).toBe(50000);
  });

  it("PATCH after ACCEPTED is rejected 400", async () => {
    const s = await setup();
    const q = await makeQuote(s);
    await api(s, `/quotations/${q.id}/accept`, {});
    const p = await api(s, `/quotations/${q.id}`, { memo: "x" }, "PATCH");
    expect(p.status).toBe(400);
  });

  it("accept transitions DRAFT to ACCEPTED", async () => {
    const s = await setup();
    const q = await makeQuote(s);
    const a = await api(s, `/quotations/${q.id}/accept`, {});
    expect(a.status).toBe(201);
    expect(a.body.status).toBe("ACCEPTED");
  });

  it("convert of ACCEPTED creates DRAFT SO, marks CONVERTED, double convert 400", async () => {
    const s = await setup();
    const q = await makeQuote(s);
    await api(s, `/quotations/${q.id}/accept`, {});
    const conv = await api(s, `/quotations/${q.id}/convert`, {});
    expect(conv.status, JSON.stringify(conv.body)).toBe(201);
    expect(conv.body.status).toBe("CONVERTED");
    expect(conv.body.salesOrderId).toBeTruthy();
    expect(String(conv.body.salesOrderNumber).startsWith("SO-")).toBe(true);
    const sos = await api(s, "/sales-orders");
    const so = (sos.body.data as { id: string; status: string }[]).find((x) => x.id === conv.body.salesOrderId);
    expect(so?.status).toBe("DRAFT");
    const get = await api(s, `/quotations/${q.id}`);
    expect(get.body.status).toBe("CONVERTED");
    const again = await api(s, `/quotations/${q.id}/convert`, {});
    expect(again.status).toBe(400);
  });

  it("convert without customer rejects 400", async () => {
    const s = await setup();
    const q = await makeQuote(s, { customerName: "" });
    await api(s, `/quotations/${q.id}/accept`, {});
    const conv = await api(s, `/quotations/${q.id}/convert`, {});
    expect(conv.status).toBe(400);
    expect(conv.body.message).toContain("customer");
  });

  it("void from DRAFT works; void CONVERTED rejected 400; double void 400", async () => {
    const s = await setup();
    const q1 = await makeQuote(s);
    const v1 = await api(s, `/quotations/${q1.id}/void`, {});
    expect(v1.status).toBe(201);
    expect(v1.body.status).toBe("VOID");
    const v1b = await api(s, `/quotations/${q1.id}/void`, {});
    expect(v1b.status).toBe(400);

    const q2 = await makeQuote(s);
    await api(s, `/quotations/${q2.id}/accept`, {});
    await api(s, `/quotations/${q2.id}/convert`, {});
    const v2 = await api(s, `/quotations/${q2.id}/void`, {});
    expect(v2.status).toBe(400);
  });
});

describe("F13 budgets", () => {
  it("upsert twice keeps one row with latest amount", async () => {
    const s = await setup();
    const acct = await accountByCode(s, "5100");
    const a = await api(s, "/budgets", { accountId: acct, period: "2026-03", amount: "100000", memo: "awal" });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await api(s, "/budgets", { accountId: acct, period: "2026-03", amount: "250000", memo: "ubah" });
    expect(b.status).toBe(201);
    const list = await api(s, "/budgets?period=2026-03");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(Number(list.body.data[0].amount)).toBe(250000);
    expect(list.body.data[0].accountCode).toBe("5100");
  });

  it("rejects budget on non-expense account", async () => {
    const s = await setup();
    const acct = await accountByCode(s, "1100");
    const r = await api(s, "/budgets", { accountId: acct, period: "2026-03", amount: "100000" });
    expect(r.status).toBe(400);
  });

  it("deletes budget", async () => {
    const s = await setup();
    const acct = await accountByCode(s, "5100");
    const a = await api(s, "/budgets", { accountId: acct, period: "2026-03", amount: "100000" });
    const d = await api(s, `/budgets/${a.body.id}`, undefined, "DELETE");
    expect(d.status).toBe(200);
    expect(d.body.deleted).toBe(true);
    const list = await api(s, "/budgets?period=2026-03");
    expect(list.body.data.length).toBe(0);
  });
});

describe("F13 budget variance", () => {
  it("actual below budget: variance positive and not over budget", async () => {
    const s = await setup();
    const acct = await accountByCode(s, "5100");
    await api(s, "/budgets", { accountId: acct, period: "2026-03", amount: "2000000" });
    await journal(s, "2026-03-15", [
      { code: "5100", debit: "1500000" },
      { code: "1110", credit: "1500000" },
    ]);
    const r = await api(s, "/reports/budget-variance?period=2026-03");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    const row = r.body.rows[0];
    expect(Number(row.budget)).toBe(2000000);
    expect(Number(row.actual)).toBe(1500000);
    expect(Number(row.variance)).toBe(500000);
    expect(row.overBudget).toBe(false);
    expect(row.variancePct).toBe("33.33");
    expect(Number(r.body.totals.variance)).toBe(500000);
  });

  it("actual above budget: overBudget true and variance negative", async () => {
    const s = await setup();
    const acct = await accountByCode(s, "5100");
    await api(s, "/budgets", { accountId: acct, period: "2026-03", amount: "1000000" });
    await journal(s, "2026-03-15", [
      { code: "5100", debit: "1500000" },
      { code: "1110", credit: "1500000" },
    ]);
    const r = await api(s, "/reports/budget-variance?period=2026-03");
    expect(r.status).toBe(200);
    const row = r.body.rows[0];
    expect(Number(row.variance)).toBe(-500000);
    expect(row.overBudget).toBe(true);
  });

  it("missing or invalid period rejected 400", async () => {
    const s = await setup();
    const missing = await api(s, "/reports/budget-variance");
    expect(missing.status).toBe(400);
    const bad = await api(s, "/reports/budget-variance?period=2026-13");
    expect(bad.status).toBe(400);
  });
});

describe("F13 dashboard", () => {
  it("aggregates cash, receivable, payable, month P&L, stock, journals", async () => {
    const s = await setup();
    const item = await makeItem(s, "5");
    const wh = await api(s, "/warehouses", { name: `WH-${randomUUID().slice(0, 6)}` });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    await api(s, "/purchase-orders", {
      date: "2026-04-01",
      supplierName: "Sup",
      lines: [{ description: "Barang", qty: "10", unitPrice: "100000", itemId: item.id }],
    });
    const pos = await api(s, "/purchase-orders");
    const poId = (pos.body.data as { id: string; number: string }[])[0].id;
    await api(s, `/purchase-orders/${poId}/confirm`, {});
    const po = await api(s, `/purchase-orders/${poId}`);
    const poLine = (po.body.lines as { id: string }[])[0].id;
    const gr = await api(s, "/goods-receipts", {
      poId,
      date: "2026-04-02",
      lines: [{ poLineId: poLine, qty: "4" }],
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    await invoice(s, { date: "2026-04-10", lines: [{ description: "Jasa", qty: "1", unitPrice: "3000000" }] });
    await api(s, "/purchase-invoices", {
      date: "2026-04-11",
      supplierName: "Sup",
      lines: [{ description: "Bahan", qty: "1", unitPrice: "1200000" }],
    });
    await journal(s, "2026-04-12", [
      { code: "1110", debit: "5000000" },
      { code: "3100", credit: "5000000" },
    ]);
    await journal(s, "2026-04-13", [
      { code: "6100", debit: "800000" },
      { code: "1110", credit: "800000" },
    ]);

    const r = await api(s, "/dashboard?asOf=2026-04-30");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.asOf).toBe("2026-04-30");
    expect(r.body.month.period).toBe("2026-04");
    expect(Number(r.body.cash.bankTotal)).toBe(5000000 - 800000);
    expect(r.body.cash.accounts.length).toBeGreaterThan(0);
    expect(Number(r.body.receivable.total)).toBe(3000000);
    expect(r.body.receivable.count).toBe(1);
    expect(Number(r.body.payable.total)).toBe(1200000);
    expect(r.body.payable.count).toBe(1);
    expect(Number(r.body.month.revenue)).toBe(3000000);
    expect(Number(r.body.month.expense)).toBe(800000);
    expect(Number(r.body.month.netProfit)).toBe(3000000 - 800000);
    expect(Number(r.body.stockValue)).toBe(400000);
    expect(r.body.lowStockCount).toBe(1);
    expect(r.body.recentJournals.length).toBeLessThanOrEqual(5);
    expect(r.body.recentJournals.length).toBeGreaterThan(0);
  });

  it("validates asOf", async () => {
    const s = await setup();
    const r = await api(s, "/dashboard?asOf=2026-99-99");
    expect(r.status).toBe(400);
  });
});

describe("F13 audit logs", () => {
  it("lists entries with total, filters by entity, honours limit", async () => {
    const s = await setup();
    await invoice(s);
    await api(s, "/payment-terms", { name: "Net 7", days: 7 });
    const all = await api(s, "/audit-logs");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.total).toBeGreaterThan(0);
    expect(all.body.data.length).toBeGreaterThan(0);
    expect(all.body.data[0].userEmail).toBeTruthy();
    expect(all.body.data[0].createdAt).toBeTruthy();

    const filtered = await api(s, "/audit-logs?entity=payment_term");
    expect(filtered.status).toBe(200);
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.data[0].entity).toBe("payment_term");

    const limited = await api(s, "/audit-logs?limit=1");
    expect(limited.body.data.length).toBe(1);
    expect(limited.body.total).toBeGreaterThan(1);
  });

  it("rejects invalid limit", async () => {
    const s = await setup();
    const r = await api(s, "/audit-logs?limit=abc");
    expect(r.status).toBe(400);
  });
});
