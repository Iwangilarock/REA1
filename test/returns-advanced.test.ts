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
  bank: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "AdvRet Co" },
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

async function makeSalesInvoice(s: Ctx, amount = "1000000", customer = "Pelanggan A") {
  const r = await api(s, "/sales-invoices", {
    date: "2026-01-10",
    customerName: customer,
    taxAmount: "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; journalId: string };
}

async function makePurchaseInvoice(s: Ctx, amount = "1000000", supplier = "Supplier A") {
  const r = await api(s, "/purchase-invoices", {
    date: "2026-01-10",
    supplierName: supplier,
    taxAmount: "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; journalId: string };
}

async function journalLines(s: Ctx, journalId: string) {
  const j = await api(s, `/journals/${journalId}`);
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  return j.body as {
    lines: { code: string; debit: string; credit: string }[];
    totalDebit: string;
    totalCredit: string;
    balanced: boolean;
  };
}

async function invoiceDetail(s: Ctx, path: string) {
  const d = await api(s, path);
  expect(d.status, JSON.stringify(d.body)).toBe(200);
  return d.body as Record<string, any>;
}

async function expectBalanced(s: Ctx) {
  const bs = await api(s, "/reports/balance-sheet");
  expect(bs.status, JSON.stringify(bs.body)).toBe(200);
  expect(bs.body.balanced).toBe(true);
  const tb = await api(s, "/reports/trial-balance");
  expect(tb.status, JSON.stringify(tb.body)).toBe(200);
  expect(tb.body.balanced).toBe(true);
  expect(tb.body.totalDebit).toBe(tb.body.totalCredit);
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

describe("F25.4 sales return with exchange", () => {
  it("equal-value exchange nets revenue to zero, settlement NONE", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "1000000");
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "Retur A", qty: "1", unitPrice: "1000000" }],
      exchangeLines: [{ description: "Tukar B", qty: "1", unitPrice: "1000000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.total).toBe("1000000.0000");
    expect(r.body.exchangeTotal).toBe("1000000.0000");
    expect(r.body.settlementType).toBe("NONE");
    expect(r.body.settlementAmount).toBe("0.0000");
    expect(r.body.exchangeLines).toHaveLength(1);
    expect(r.body.exchangeLines[0].description).toBe("Tukar B");

    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "4100" && l.debit !== "0.0000")!.debit).toBe("1000000.0000");
    expect(j.lines.find((l) => l.code === "4100" && l.credit !== "0.0000")!.credit).toBe("1000000.0000");
    expect(j.lines.find((l) => l.code === "1200")).toBeUndefined();

    // invoice remains outstanding at its original value: AR unchanged
    const detail = await invoiceDetail(s, `/sales-invoices/${inv.id}`);
    expect(Number(detail.remaining)).toBe(1000000);

    const ret = await invoiceDetail(s, `/sales-returns/${r.body.id}`);
    expect(ret.exchangeLines).toHaveLength(1);
    expect(ret.applications).toHaveLength(0);
    await expectBalanced(s);
  });

  it("cheaper exchange creates CREDIT settlement (Cr AR diff)", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "1000000");
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "1000000" }],
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "600000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.exchangeTotal).toBe("600000.0000");
    expect(r.body.settlementType).toBe("CREDIT");
    expect(r.body.settlementAmount).toBe("400000.0000");

    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "4100" && l.debit !== "0.0000")!.debit).toBe("1000000.0000");
    expect(j.lines.find((l) => l.code === "4100" && l.credit !== "0.0000")!.credit).toBe("600000.0000");
    expect(j.lines.find((l) => l.code === "1200")!.credit).toBe("400000.0000");

    const detail = await invoiceDetail(s, `/sales-invoices/${inv.id}`);
    expect(Number(detail.remaining)).toBe(600000);
    await expectBalanced(s);
  });

  it("with tax: exchange tax included, settlement diff computed on gross", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "1110000");
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      taxAmount: "110000",
      lines: [{ description: "Retur", qty: "1", unitPrice: "1000000" }],
      exchangeTaxAmount: "66000",
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "600000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.taxAmount).toBe("110000.0000");
    expect(r.body.exchangeTaxAmount).toBe("66000.0000");
    expect(r.body.exchangeTotalWithTax).toBe("666000.0000");
    expect(r.body.settlementType).toBe("CREDIT");
    expect(r.body.settlementAmount).toBe("444000.0000");

    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "2110" && l.debit !== "0.0000")!.debit).toBe("110000.0000");
    expect(j.lines.find((l) => l.code === "2110" && l.credit !== "0.0000")!.credit).toBe("66000.0000");
    expect(j.lines.find((l) => l.code === "1200")!.credit).toBe("444000.0000");
    await expectBalanced(s);
  });

  it("more expensive exchange creates CHARGE settlement (Dr AR extra)", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "1000000");
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "500000" }],
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "800000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.settlementType).toBe("CHARGE");
    expect(r.body.settlementAmount).toBe("300000.0000");

    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "4100" && l.credit !== "0.0000")!.credit).toBe("800000.0000");
    expect(j.lines.find((l) => l.code === "1200")!.debit).toBe("300000.0000");

    const detail = await invoiceDetail(s, `/sales-invoices/${inv.id}`);
    expect(Number(detail.remaining)).toBe(1300000);
    await expectBalanced(s);
  });

  it("exchange with refund bank credits bank for positive diff", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "1000000");
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      refundBankAccountId: s.bank,
      lines: [{ description: "Retur", qty: "1", unitPrice: "1000000" }],
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "700000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.settlementType).toBe("REFUND");
    expect(r.body.settlementAmount).toBe("300000.0000");
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1110")!.credit).toBe("300000.0000");
    expect(j.lines.find((l) => l.code === "1200")).toBeUndefined();
    await expectBalanced(s);
  });

  it("rejects refund bank when exchange exceeds return value", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "1000000");
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      refundBankAccountId: s.bank,
      lines: [{ description: "Retur", qty: "1", unitPrice: "500000" }],
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "800000" }],
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("Cannot refund when exchange value exceeds return value");
  });
});

describe("F25.4 apply return credit to another invoice", () => {
  it("applies return credit to another invoice, updates remaining and posts balanced control journal", async () => {
    const s = await setup();
    const invA = await makeSalesInvoice(s, "1000000", "Pelanggan A");
    const invB = await makeSalesInvoice(s, "800000", "Pelanggan B");
    const r = await api(s, "/sales-returns", {
      invoiceId: invA.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "400000" }],
      applyToInvoiceId: invB.id,
      applyAmount: "300000",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.application.invoiceId).toBe(invB.id);
    expect(r.body.application.invoiceNumber).toBe(invB.number);
    expect(r.body.application.amount).toBe("300000.0000");

    const appJournal = await journalLines(s, r.body.application.journalId);
    expect(appJournal.lines.find((l) => l.code === "1200" && l.debit !== "0.0000")!.debit).toBe("300000.0000");
    expect(appJournal.lines.find((l) => l.code === "1200" && l.credit !== "0.0000")!.credit).toBe("300000.0000");

    const detailA = await invoiceDetail(s, `/sales-invoices/${invA.id}`);
    expect(Number(detailA.remaining)).toBe(600000);
    const detailB = await invoiceDetail(s, `/sales-invoices/${invB.id}`);
    expect(Number(detailB.remaining)).toBe(500000);

    const ret = await invoiceDetail(s, `/sales-returns/${r.body.id}`);
    expect(ret.applications).toHaveLength(1);
    expect(ret.applications[0].invoice_id).toBe(invB.id);
    expect(ret.applications[0].amount).toBe("300000.0000");
    await expectBalanced(s);

    // list exposes F25.4 columns
    const list = await api(s, `/sales-returns?invoiceId=${invA.id}`);
    expect(list.body.data[0].settlement_type).toBe("CREDIT");
    expect(list.body.data[0].exchange_total).toBe("0.0000");
  });

  it("defaults apply amount to min(available credit, target remaining) and rejects overflow", async () => {
    const s = await setup();
    const invA = await makeSalesInvoice(s, "1000000");
    const invB = await makeSalesInvoice(s, "300000");
    const invC = await makeSalesInvoice(s, "900000");
    const r = await api(s, "/sales-returns", {
      invoiceId: invA.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "500000" }],
      applyToInvoiceId: invB.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.application.amount).toBe("300000.0000");
    const detailB = await invoiceDetail(s, `/sales-invoices/${invB.id}`);
    expect(Number(detailB.remaining)).toBe(0);

    const over = await api(s, "/sales-returns", {
      invoiceId: invA.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
      applyToInvoiceId: invC.id,
      applyAmount: "200000",
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toContain("Amount exceeds return credit");

    const same = await api(s, "/sales-returns", {
      invoiceId: invA.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
      applyToInvoiceId: invA.id,
    });
    expect(same.status).toBe(400);
    expect(same.body.message).toContain("Cannot apply return to the same invoice");
  });

  it("exchange credit is the positive settlement diff, not the full return", async () => {
    const s = await setup();
    const invA = await makeSalesInvoice(s, "1000000");
    const invB = await makeSalesInvoice(s, "500000");
    const r = await api(s, "/sales-returns", {
      invoiceId: invA.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "1000000" }],
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "600000" }],
      applyToInvoiceId: invB.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.application.amount).toBe("400000.0000");
    const detailB = await invoiceDetail(s, `/sales-invoices/${invB.id}`);
    expect(Number(detailB.remaining)).toBe(100000);
  });

  it("void return with applications is rejected; without is allowed", async () => {
    const s = await setup();
    const invA = await makeSalesInvoice(s, "1000000");
    const invB = await makeSalesInvoice(s, "800000");
    const r = await api(s, "/sales-returns", {
      invoiceId: invA.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "400000" }],
      applyToInvoiceId: invB.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const blocked = await api(s, `/sales-returns/${r.body.id}/void`, {}, "POST");
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toContain("Return has applied credits");

    const r2 = await api(s, "/sales-returns", {
      invoiceId: invA.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "100000" }],
    });
    expect(r2.status, JSON.stringify(r2.body)).toBe(201);
    const ok = await api(s, `/sales-returns/${r2.body.id}/void`, {}, "POST");
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const detailA = await invoiceDetail(s, `/sales-invoices/${invA.id}`);
    // 1000000 - 400000 (posted return) - (100000-100000) = 600000
    expect(Number(detailA.remaining)).toBe(600000);
    await expectBalanced(s);
  });
});

describe("F25.4 purchase return with exchange", () => {
  it("cheaper exchange: Dr Inv exch, Cr Inv ret, Dr AP diff", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, "1000000");
    const r = await api(s, "/purchase-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "1000000" }],
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "700000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.settlementType).toBe("CREDIT");
    expect(r.body.settlementAmount).toBe("300000.0000");
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1300" && l.debit !== "0.0000")!.debit).toBe("700000.0000");
    expect(j.lines.find((l) => l.code === "1300" && l.credit !== "0.0000")!.credit).toBe("1000000.0000");
    expect(j.lines.find((l) => l.code === "2100")!.debit).toBe("300000.0000");
    const detail = await invoiceDetail(s, `/purchase-invoices/${inv.id}`);
    expect(Number(detail.remaining)).toBe(700000);
    await expectBalanced(s);
  });

  it("more expensive exchange: Cr AP extra", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, "1000000");
    const r = await api(s, "/purchase-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "500000" }],
      exchangeLines: [{ description: "Tukar", qty: "1", unitPrice: "800000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.settlementType).toBe("CHARGE");
    expect(r.body.settlementAmount).toBe("300000.0000");
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1300" && l.debit !== "0.0000")!.debit).toBe("800000.0000");
    expect(j.lines.find((l) => l.code === "2100")!.credit).toBe("300000.0000");
    const detail = await invoiceDetail(s, `/purchase-invoices/${inv.id}`);
    expect(Number(detail.remaining)).toBe(1300000);
    await expectBalanced(s);
  });

  it("purchase return credit can be applied to another purchase invoice", async () => {
    const s = await setup();
    const invA = await makePurchaseInvoice(s, "1000000");
    const invB = await makePurchaseInvoice(s, "800000");
    const r = await api(s, "/purchase-returns", {
      invoiceId: invA.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "400000" }],
      applyToInvoiceId: invB.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.application.amount).toBe("400000.0000");
    const j = await journalLines(s, r.body.application.journalId);
    expect(j.lines.find((l) => l.code === "2100" && l.debit !== "0.0000")!.debit).toBe("400000.0000");
    expect(j.lines.find((l) => l.code === "2100" && l.credit !== "0.0000")!.credit).toBe("400000.0000");
    const detailB = await invoiceDetail(s, `/purchase-invoices/${invB.id}`);
    expect(Number(detailB.remaining)).toBe(400000);
    await expectBalanced(s);
  });
});

describe("F25.4 down payment refunds", () => {
  it("refunds sales down payment: Dr 2130 / Cr bank, tracks refunded and remaining", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "Pelanggan A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);

    const rf = await api(s, `/sales-down-payments/${dp.body.id}/refund`, {
      date: "2026-01-20",
      amount: "400000",
      memo: "Batal sebagian",
    });
    expect(rf.status, JSON.stringify(rf.body)).toBe(201);
    expect(rf.body.number).toBe("SDPR-000001");
    expect(rf.body.kind).toBe("SALES");
    expect(rf.body.amount).toBe("400000.0000");
    expect(rf.body.downPaymentRemaining).toBe("600000.0000");
    expect(rf.body.status).toBe("POSTED");

    const j = await journalLines(s, rf.body.journalId);
    expect(j.lines.find((l) => l.code === "2130")!.debit).toBe("400000.0000");
    expect(j.lines.find((l) => l.code === "1110")!.credit).toBe("400000.0000");

    const detail = await api(s, `/sales-down-payments/${dp.body.id}`);
    expect(detail.body.refunded_amount).toBe("400000.0000");
    expect(detail.body.remaining).toBe("600000.0000");
    expect(detail.body.refunds).toHaveLength(1);
    expect(detail.body.refunds[0].number).toBe("SDPR-000001");

    const list = await api(s, "/sales-down-payments");
    expect(list.body.data[0].refunded_amount).toBe("400000.0000");
    expect(list.body.data[0].remaining).toBe("600000.0000");

    // default amount = remaining
    const rest = await api(s, `/sales-down-payments/${dp.body.id}/refund`, { date: "2026-01-21" });
    expect(rest.status, JSON.stringify(rest.body)).toBe(201);
    expect(rest.body.number).toBe("SDPR-000002");
    expect(rest.body.amount).toBe("600000.0000");
    expect(rest.body.downPaymentRemaining).toBe("0.0000");

    const none = await api(s, `/sales-down-payments/${dp.body.id}/refund`, { date: "2026-01-22" });
    expect(none.status).toBe(400);
    expect(none.body.message).toContain("No refundable down payment remaining");
    await expectBalanced(s);
  });

  it("rejects refund above remaining and void when refunds exist", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "Pelanggan A",
      amount: "500000",
      bankAccountId: s.bank,
    });
    const over = await api(s, `/sales-down-payments/${dp.body.id}/refund`, {
      date: "2026-01-20",
      amount: "600000",
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toContain("Amount exceeds down payment remaining");

    const ok = await api(s, `/sales-down-payments/${dp.body.id}/refund`, {
      date: "2026-01-20",
      amount: "100000",
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const blocked = await api(s, `/sales-down-payments/${dp.body.id}/void`, {}, "POST");
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toContain("Down payment has refunds");
  });

  it("refund respects amounts already applied to an invoice", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "2000000");
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "Pelanggan A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    const app = await api(s, `/sales-down-payments/${dp.body.id}/apply`, {
      invoiceId: inv.id,
      amount: "300000",
    });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    const rf = await api(s, `/sales-down-payments/${dp.body.id}/refund`, { date: "2026-01-21" });
    expect(rf.status, JSON.stringify(rf.body)).toBe(201);
    expect(rf.body.amount).toBe("700000.0000");
    expect(rf.body.downPaymentRemaining).toBe("0.0000");
    await expectBalanced(s);
  });

  it("refunds purchase down payment: Dr bank / Cr 1250", async () => {
    const s = await setup();
    const dp = await api(s, "/purchase-down-payments", {
      date: "2026-01-10",
      supplierName: "Supplier A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    const rf = await api(s, `/purchase-down-payments/${dp.body.id}/refund`, {
      date: "2026-01-20",
      amount: "400000",
    });
    expect(rf.status, JSON.stringify(rf.body)).toBe(201);
    expect(rf.body.number).toBe("PDPR-000001");
    expect(rf.body.kind).toBe("PURCHASE");
    expect(rf.body.downPaymentRemaining).toBe("600000.0000");
    const j = await journalLines(s, rf.body.journalId);
    expect(j.lines.find((l) => l.code === "1110")!.debit).toBe("400000.0000");
    expect(j.lines.find((l) => l.code === "1250")!.credit).toBe("400000.0000");

    const detail = await api(s, `/purchase-down-payments/${dp.body.id}`);
    expect(detail.body.refunded_amount).toBe("400000.0000");
    expect(detail.body.remaining).toBe("600000.0000");
    await expectBalanced(s);
  });
});
