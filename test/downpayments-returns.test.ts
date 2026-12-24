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
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "DP Co" },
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

async function makeSalesInvoice(
  s: Ctx,
  opts: { customer?: string; date?: string; amount?: string; taxAmount?: string } = {},
) {
  const r = await api(s, "/sales-invoices", {
    date: opts.date ?? "2026-01-10",
    customerName: opts.customer ?? "Pelanggan A",
    taxAmount: opts.taxAmount ?? "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: opts.amount ?? "2000000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; journalId: string };
}

async function makePurchaseInvoice(
  s: Ctx,
  opts: { supplier?: string; date?: string; amount?: string; taxAmount?: string } = {},
) {
  const r = await api(s, "/purchase-invoices", {
    date: opts.date ?? "2026-01-10",
    supplierName: opts.supplier ?? "Supplier A",
    taxAmount: opts.taxAmount ?? "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: opts.amount ?? "2000000" }],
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

async function tbBalance(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const line = (tb.body.lines as { code: string; balance: string }[]).find((l) => l.code === code);
  return line ? Number(line.balance) : 0;
}

async function expectBalanced(s: Ctx) {
  const bs = await api(s, "/reports/balance-sheet");
  expect(bs.status, JSON.stringify(bs.body)).toBe(200);
  expect(bs.body.balanced).toBe(true);
  const tb = await api(s, "/reports/trial-balance");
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

describe("F11 COA", () => {
  it("seeds 1250 Uang Muka Pembelian and 2130 Uang Muka Penjualan", async () => {
    const s = await setup();
    const accounts = await api(s, "/accounts");
    const byCode = (c: string) => (accounts.body.data as { code: string; name: string; type: string }[]).find((a) => a.code === c);
    expect(byCode("1250")?.name).toBe("Uang Muka Pembelian");
    expect(byCode("1250")?.type).toBe("ASSET");
    expect(byCode("2130")?.name).toBe("Uang Muka Penjualan");
    expect(byCode("2130")?.type).toBe("LIABILITY");
  });
});

describe("F11 sales down payments", () => {
  it("POST creates journal Dr Bank / Cr 2130, list shows applied 0 and remaining", async () => {
    const s = await setup();
    const r = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "Pelanggan A",
      amount: "1000000",
      bankAccountId: s.bank,
      memo: "DP",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("SDP-000001");
    expect(r.body.status).toBe("POSTED");
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1110")!.debit).toBe("1000000.0000");
    expect(j.lines.find((l) => l.code === "2130")!.credit).toBe("1000000.0000");
    await expectBalanced(s);

    const list = await api(s, "/sales-down-payments");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(Number(list.body.data[0].applied_amount)).toBe(0);
    expect(Number(list.body.data[0].remaining)).toBe(1000000);
    expect(list.body.data[0].bank_name).toBe("Bank");
  });

  it("POST without bankAccountId uses Kas 1100", async () => {
    const s = await setup();
    const r = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "Pelanggan A",
      amount: "500000",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1100")!.debit).toBe("500000.0000");
    expect(j.lines.find((l) => l.code === "2130")!.credit).toBe("500000.0000");
  });

  it("rejects non-positive amount and foreign bank account", async () => {
    const s = await setup();
    for (const amount of ["0", "-5"]) {
      const r = await api(s, "/sales-down-payments", {
        date: "2026-01-10",
        customerName: "A",
        amount,
      });
      expect(r.status).toBe(400);
      expect(r.body.message).toContain("amount must be positive");
    }
    const other = await setup();
    const badBank = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "A",
      amount: "100",
      bankAccountId: other.bank,
    });
    expect(badBank.status).toBe(404);
  });

  it("apply partial reduces invoice remaining and posts Dr 2130 / Cr 1200", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "Pelanggan A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    const inv = await makeSalesInvoice(s, { amount: "2000000", taxAmount: "220000" });
    const app = await api(s, `/sales-down-payments/${dp.body.id}/apply`, {
      invoiceId: inv.id,
      amount: "400000",
    });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    expect(Number(app.body.amount)).toBe(400000);
    const j = await journalLines(s, app.body.journalId);
    expect(j.lines.find((l) => l.code === "2130")!.debit).toBe("400000.0000");
    expect(j.lines.find((l) => l.code === "1200")!.credit).toBe("400000.0000");
    const detail = await api(s, `/sales-invoices/${inv.id}`);
    expect(Number(detail.body.remaining)).toBe(1820000);

    const dpDetail = await api(s, `/sales-down-payments/${dp.body.id}`);
    expect(dpDetail.status).toBe(200);
    expect(Number(dpDetail.body.applied_amount)).toBe(400000);
    expect(Number(dpDetail.body.remaining)).toBe(600000);
    expect(dpDetail.body.applications.length).toBe(1);
    await expectBalanced(s);
  });

  it("apply rejects amount exceeding DP remaining and exceeding invoice remaining", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    const inv = await makeSalesInvoice(s, { amount: "2000000", taxAmount: "220000" });
    const overDp = await api(s, `/sales-down-payments/${dp.body.id}/apply`, {
      invoiceId: inv.id,
      amount: "1000001",
    });
    expect(overDp.status).toBe(400);
    expect(overDp.body.message).toBe("Amount exceeds down payment remaining");

    const smallInv = await makeSalesInvoice(s, { amount: "100" });
    const overInv = await api(s, `/sales-down-payments/${dp.body.id}/apply`, {
      invoiceId: smallInv.id,
      amount: "500000",
    });
    expect(overInv.status).toBe(400);
    expect(overInv.body.message).toBe("Amount exceeds invoice remaining");
  });

  it("apply default amount = min(DP remaining, invoice remaining)", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    const inv = await makeSalesInvoice(s, { amount: "700000" });
    const app = await api(s, `/sales-down-payments/${dp.body.id}/apply`, { invoiceId: inv.id });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    expect(Number(app.body.amount)).toBe(700000);
    expect(Number(app.body.invoiceRemaining)).toBe(0);
    expect(Number(app.body.downPaymentRemaining)).toBe(300000);
  });

  it("void blocked while applied, allowed when unused, journal reversed", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    const inv = await makeSalesInvoice(s, { amount: "1000000" });
    await api(s, `/sales-down-payments/${dp.body.id}/apply`, { invoiceId: inv.id, amount: "100" });
    const blocked = await api(s, `/sales-down-payments/${dp.body.id}/void`, {}, "POST");
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toBe("Down payment has applied amounts");

    const dp2 = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "B",
      amount: "250000",
      bankAccountId: s.bank,
    });
    expect(await tbBalance(s, "2130")).toBe(-1249900);
    const v = await api(s, `/sales-down-payments/${dp2.body.id}/void`, {}, "POST");
    expect(v.status).toBe(201);
    expect(v.body.status).toBe("VOID");
    expect(v.body.reversalNumber).toBeTruthy();
    await expectBalanced(s);
    const again = await api(s, `/sales-down-payments/${dp2.body.id}/void`, {}, "POST");
    expect(again.status).toBe(400);
  });

  it("invoice remaining accounts for receipts and applications", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, { amount: "1000000" });
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-10",
      customerName: "A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    await api(s, `/sales-down-payments/${dp.body.id}/apply`, { invoiceId: inv.id, amount: "300000" });
    const rec = await api(s, "/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-01-12", amount: "200000",
    });
    expect(rec.status).toBe(201);
    const detail = await api(s, `/sales-invoices/${inv.id}`);
    expect(Number(detail.body.remaining)).toBe(500000);
    const list = await api(s, "/sales-invoices");
    expect(Number(list.body.data[0].remaining)).toBe(500000);
  });
});

describe("F11 purchase down payments", () => {
  it("POST posts Dr 1250 / Cr Bank and list shows remaining", async () => {
    const s = await setup();
    const r = await api(s, "/purchase-down-payments", {
      date: "2026-01-10",
      supplierName: "Supplier A",
      amount: "800000",
      bankAccountId: s.bank,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("PDP-000001");
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1250")!.debit).toBe("800000.0000");
    expect(j.lines.find((l) => l.code === "1110")!.credit).toBe("800000.0000");
    const list = await api(s, "/purchase-down-payments");
    expect(Number(list.body.data[0].applied_amount)).toBe(0);
    expect(Number(list.body.data[0].remaining)).toBe(800000);
    await expectBalanced(s);
  });

  it("apply posts Dr 2100 / Cr 1250 and reduces purchase invoice remaining", async () => {
    const s = await setup();
    const dp = await api(s, "/purchase-down-payments", {
      date: "2026-01-10",
      supplierName: "Supplier A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    const inv = await makePurchaseInvoice(s, { amount: "1500000", taxAmount: "165000" });
    const app = await api(s, `/purchase-down-payments/${dp.body.id}/apply`, {
      invoiceId: inv.id,
      amount: "500000",
    });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    const j = await journalLines(s, app.body.journalId);
    expect(j.lines.find((l) => l.code === "2100")!.debit).toBe("500000.0000");
    expect(j.lines.find((l) => l.code === "1250")!.credit).toBe("500000.0000");
    const detail = await api(s, `/purchase-invoices/${inv.id}`);
    expect(Number(detail.body.remaining)).toBe(1165000);
    const list = await api(s, "/purchase-invoices");
    expect(Number(list.body.data[0].remaining)).toBe(1165000);
    await expectBalanced(s);
  });

  it("purchase DP apply rejects excess and void blocked when applied", async () => {
    const s = await setup();
    const dp = await api(s, "/purchase-down-payments", {
      date: "2026-01-10",
      supplierName: "Supplier A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    const inv = await makePurchaseInvoice(s, { amount: "500000" });
    const over = await api(s, `/purchase-down-payments/${dp.body.id}/apply`, {
      invoiceId: inv.id,
      amount: "600000",
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toBe("Amount exceeds invoice remaining");
    const ok = await api(s, `/purchase-down-payments/${dp.body.id}/apply`, {
      invoiceId: inv.id,
      amount: "500000",
    });
    expect(ok.status).toBe(201);
    const blocked = await api(s, `/purchase-down-payments/${dp.body.id}/void`, {}, "POST");
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toBe("Down payment has applied amounts");
  });
});

describe("F11 sales returns", () => {
  it("non-refund return posts Dr 4100 / Dr 2110 / Cr 1200 and reduces remaining", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, { amount: "1000000" });
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      refNo: "RET-1",
      taxAmount: "11000",
      lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("SR-000001");
    expect(r.body.refNo).toBe("RET-1");
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "4100")!.debit).toBe("100000.0000");
    expect(j.lines.find((l) => l.code === "2110")!.debit).toBe("11000.0000");
    expect(j.lines.find((l) => l.code === "1200")!.credit).toBe("111000.0000");
    const detail = await api(s, `/sales-invoices/${inv.id}`);
    expect(Number(detail.body.remaining)).toBe(889000);
    await expectBalanced(s);
  });

  it("refund return credits bank account instead of 1200", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, { amount: "1000000" });
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      refundBankAccountId: s.bank,
      lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1110")!.credit).toBe("100000.0000");
    expect(j.lines.find((l) => l.code === "1200")).toBeUndefined();
    expect(j.lines.find((l) => l.code === "4100")!.debit).toBe("100000.0000");
  });

  it("rejects return exceeding remaining, empty lines and qty <= 0", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, { amount: "100000" });
    const over = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "2", unitPrice: "100000" }],
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toBe("Return exceeds invoice remaining");

    const empty = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [],
    });
    expect(empty.status).toBe(400);

    const zeroQty = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "0", unitPrice: "100" }],
    });
    expect(zeroQty.status).toBe(400);
  });

  it("list supports invoiceId filter and detail includes lines", async () => {
    const s = await setup();
    const inv1 = await makeSalesInvoice(s, { amount: "1000000" });
    const inv2 = await makeSalesInvoice(s, { amount: "1000000" });
    const r1 = await api(s, "/sales-returns", {
      invoiceId: inv1.id,
      date: "2026-01-15",
      lines: [{ description: "A", qty: "1", unitPrice: "50000" }],
    });
    await api(s, "/sales-returns", {
      invoiceId: inv2.id,
      date: "2026-01-16",
      lines: [{ description: "B", qty: "1", unitPrice: "70000" }],
    });
    const filtered = await api(s, `/sales-returns?invoiceId=${inv1.id}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.length).toBe(1);
    expect(filtered.body.data[0].id).toBe(r1.body.id);
    const detail = await api(s, `/sales-returns/${r1.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.lines.length).toBe(1);
    expect(Number(detail.body.lines[0].amount)).toBe(50000);
  });

  it("aging-receivable subtracts returns and hides fully returned invoice", async () => {
    const s = await setup();
    const full = await makeSalesInvoice(s, { amount: "500000", date: "2026-01-10" });
    await api(s, "/sales-returns", {
      invoiceId: full.id,
      date: "2026-01-12",
      lines: [{ description: "Retur penuh", qty: "1", unitPrice: "500000" }],
    });
    const partial = await makeSalesInvoice(s, { amount: "1000000", date: "2026-01-10" });
    await api(s, "/sales-returns", {
      invoiceId: partial.id,
      date: "2026-01-12",
      lines: [{ description: "Retur sebagian", qty: "1", unitPrice: "250000" }],
    });
    const r = await api(s, "/reports/aging-receivable?asOf=2026-01-20");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(Number(r.body.rows[0].outstanding)).toBe(750000);
    expect(Number(r.body.totals.total)).toBe(750000);
  });

  it("void return reverses journal, double void 400, and restores remaining", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, { amount: "1000000" });
    const r = await api(s, "/sales-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "Retur", qty: "1", unitPrice: "200000" }],
    });
    let detail = await api(s, `/sales-invoices/${inv.id}`);
    expect(Number(detail.body.remaining)).toBe(800000);
    const v = await api(s, `/sales-returns/${r.body.id}/void`, {}, "POST");
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe("VOID");
    detail = await api(s, `/sales-invoices/${inv.id}`);
    expect(Number(detail.body.remaining)).toBe(1000000);
    const again = await api(s, `/sales-returns/${r.body.id}/void`, {}, "POST");
    expect(again.status).toBe(400);
    await expectBalanced(s);
  });
});

describe("F11 purchase returns", () => {
  it("non-refund purchase return posts Dr 2100 / Cr 1300 / Cr 1150", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, { amount: "1000000" });
    const r = await api(s, "/purchase-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      taxAmount: "11000",
      lines: [{ description: "Retur beli", qty: "1", unitPrice: "100000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("PR-000001");
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "2100")!.debit).toBe("111000.0000");
    expect(j.lines.find((l) => l.code === "1300")!.credit).toBe("100000.0000");
    expect(j.lines.find((l) => l.code === "1150")!.credit).toBe("11000.0000");
    const detail = await api(s, `/purchase-invoices/${inv.id}`);
    expect(Number(detail.body.remaining)).toBe(889000);
    await expectBalanced(s);
  });

  it("refund purchase return debits bank", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, { amount: "1000000" });
    const r = await api(s, "/purchase-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      refundBankAccountId: s.bank,
      lines: [{ description: "Retur beli", qty: "1", unitPrice: "50000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1110")!.debit).toBe("50000.0000");
    expect(j.lines.find((l) => l.code === "1300")!.credit).toBe("50000.0000");
    expect(j.lines.find((l) => l.code === "2100")).toBeUndefined();
  });

  it("rejects excess purchase return and detail/list work, void reverses", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, { amount: "100000" });
    const over = await api(s, "/purchase-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "X", qty: "2", unitPrice: "100000" }],
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toBe("Return exceeds invoice remaining");

    const ok = await api(s, "/purchase-returns", {
      invoiceId: inv.id,
      date: "2026-01-15",
      lines: [{ description: "X", qty: "1", unitPrice: "100000" }],
    });
    expect(ok.status).toBe(201);
    const list = await api(s, "/purchase-returns");
    expect(list.body.data.length).toBe(1);
    const detail = await api(s, `/purchase-returns/${ok.body.id}`);
    expect(detail.body.lines.length).toBe(1);
    const v = await api(s, `/purchase-returns/${ok.body.id}/void`, {}, "POST");
    expect(v.status).toBe(201);
    const again = await api(s, `/purchase-returns/${ok.body.id}/void`, {}, "POST");
    expect(again.status).toBe(400);
    await expectBalanced(s);
  });
});

describe("F11 aging payable", () => {
  it("buckets by asOf and subtracts payments, returns and DP applications", async () => {
    const s = await setup();
    const old = await makePurchaseInvoice(s, { amount: "1000000", date: "2026-01-01" });
    const fresh = await makePurchaseInvoice(s, { amount: "2000000", date: "2026-02-15" });
    const dp = await api(s, "/purchase-down-payments", {
      date: "2026-02-16",
      supplierName: "Supplier A",
      amount: "500000",
      bankAccountId: s.bank,
    });
    await api(s, `/purchase-down-payments/${dp.body.id}/apply`, { invoiceId: old.id, amount: "100000" });
    await api(s, "/purchase-returns", {
      invoiceId: fresh.id,
      date: "2026-02-16",
      lines: [{ description: "Retur", qty: "1", unitPrice: "200000" }],
    });
    const pay = await api(s, "/purchase-payments", {
      invoiceId: old.id, bankAccountId: s.bank, date: "2026-02-16", amount: "300000",
    });
    expect(pay.status).toBe(201);

    const r = await api(s, "/reports/aging-payable?asOf=2026-02-20");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.as_of).toBe("2026-02-20");
    expect(r.body.rows.length).toBe(2);
    const oldRow = (r.body.rows as { invoice_id: string }[]).find((x) => x.invoice_id === old.id)! as unknown as {
      days: number; bucket: string; payable: string; paid: string; outstanding: string;
    };
    expect(oldRow.days).toBe(50);
    expect(oldRow.bucket).toBe("31_60");
    expect(Number(oldRow.payable)).toBe(1000000);
    expect(Number(oldRow.paid)).toBe(300000);
    expect(Number(oldRow.outstanding)).toBe(600000);
    const freshRow = (r.body.rows as { invoice_id: string }[]).find((x) => x.invoice_id === fresh.id)! as unknown as {
      days: number; bucket: string; outstanding: string;
    };
    expect(freshRow.days).toBe(5);
    expect(freshRow.bucket).toBe("1_30");
    expect(Number(freshRow.outstanding)).toBe(1800000);
    expect(Number(r.body.totals.d31_60)).toBe(600000);
    expect(Number(r.body.totals.d1_30)).toBe(1800000);
    expect(Number(r.body.totals.total)).toBe(2400000);
  });

  it("requires asOf and excludes invoices after asOf", async () => {
    const s = await setup();
    await makePurchaseInvoice(s, { amount: "100000", date: "2026-03-01" });
    const missing = await api(s, "/reports/aging-payable");
    expect(missing.status).toBe(400);
    const bad = await api(s, "/reports/aging-payable?asOf=2026-99-99");
    expect(bad.status).toBe(400);
    const before = await api(s, "/reports/aging-payable?asOf=2026-02-01");
    expect(before.status).toBe(200);
    expect(before.body.rows.length).toBe(0);
  });
});

describe("F11 mixed transactions", () => {
  it("balance sheet and trial balance stay balanced after mixed sales/purchase flows", async () => {
    const s = await setup();
    const si = await makeSalesInvoice(s, { amount: "3000000", taxAmount: "330000" });
    const pi = await makePurchaseInvoice(s, { amount: "1500000", taxAmount: "165000" });
    const sdp = await api(s, "/sales-down-payments", {
      date: "2026-01-11",
      customerName: "Pelanggan A",
      amount: "1000000",
      bankAccountId: s.bank,
    });
    expect(sdp.status).toBe(201);
    const pdp = await api(s, "/purchase-down-payments", {
      date: "2026-01-11",
      supplierName: "Supplier A",
      amount: "500000",
      bankAccountId: s.bank,
    });
    expect(pdp.status).toBe(201);
    const appS = await api(s, `/sales-down-payments/${sdp.body.id}/apply`, { invoiceId: si.id, amount: "400000" });
    expect(appS.status).toBe(201);
    const appP = await api(s, `/purchase-down-payments/${pdp.body.id}/apply`, { invoiceId: pi.id, amount: "200000" });
    expect(appP.status).toBe(201);
    const sr = await api(s, "/sales-returns", {
      invoiceId: si.id,
      date: "2026-01-12",
      taxAmount: "11000",
      lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
    });
    expect(sr.status).toBe(201);
    const pr = await api(s, "/purchase-returns", {
      invoiceId: pi.id,
      date: "2026-01-12",
      refundBankAccountId: s.bank,
      lines: [{ description: "Retur", qty: "1", unitPrice: "50000" }],
    });
    expect(pr.status).toBe(201);
    const voided = await api(s, `/sales-returns/${sr.body.id}/void`, {}, "POST");
    expect(voided.status).toBe(201);
    await expectBalanced(s);
  });
});
