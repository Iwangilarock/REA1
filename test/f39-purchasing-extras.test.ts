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

interface Ctx { token: string; companyId: string; bank: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f39${randomUUID()}@example.com`, password: "secret123", companyName: "F39 Beli Extras" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, bank };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function makeInvoice(s: Ctx, amount = "1000"): Promise<Record<string, any>> {
  const r = await api(s, "/purchase-invoices", {
    date: "2026-04-01",
    supplierName: "PT Supplier F39",
    lines: [{ description: "Bahan baku", qty: 10, unitPrice: String(Number(amount) / 10) }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const a = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${a.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F39 Pembelian sisa", () => {
  it("Perintah Pembayaran: create OPEN, validasi sisa, approve, void", async () => {
    const s = await setup();
    const inv = await makeInvoice(s, "1000");

    const badDate = await api(s, "/payment-orders", {
      date: "01/04/2026",
      lines: [{ purchaseInvoiceId: inv.id, amount: 100 }],
    });
    expect(badDate.status).toBe(400);
    const noLines = await api(s, "/payment-orders", { date: "2026-04-02", lines: [] });
    expect(noLines.status).toBe(400);

    const over = await api(s, "/payment-orders", {
      date: "2026-04-02",
      supplierName: "PT Supplier F39",
      lines: [{ purchaseInvoiceId: inv.id, amount: 1500 }],
    });
    expect(over.status).toBe(400);

    const pyo = await api(s, "/payment-orders", {
      date: "2026-04-02",
      supplierName: "PT Supplier F39",
      memo: "Bayar supplier",
      lines: [{ purchaseInvoiceId: inv.id, amount: 400 }],
    });
    expect(pyo.status, JSON.stringify(pyo.body)).toBe(201);
    expect(pyo.body).toMatchObject({ status: "OPEN", total: "400.0000" });
    expect(pyo.body.number).toMatch(/^PYO/);
    expect(pyo.body.lines).toHaveLength(1);

    const list = await api(s, "/payment-orders");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);

    const approved = await api(s, `/payment-orders/${pyo.body.id}/approve`, {}, "POST");
    expect(approved.status).toBe(201);
    expect(approved.body.status).toBe("APPROVED");
    const approveAgain = await api(s, `/payment-orders/${pyo.body.id}/approve`, {}, "POST");
    expect(approveAgain.status).toBe(400);

    const pyo2 = await api(s, "/payment-orders", {
      date: "2026-04-03",
      lines: [{ purchaseInvoiceId: inv.id, amount: 100 }],
    });
    const voided = await api(s, `/payment-orders/${pyo2.body.id}/void`, {}, "POST");
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");
    const voidAgain = await api(s, `/payment-orders/${pyo2.body.id}/void`, {}, "POST");
    expect(voidAgain.status).toBe(400);
  });

  it("Transfer Pemasok: pakai perintah pembayaran APPROVED dan transfer langsung", async () => {
    const s = await setup();
    const inv = await makeInvoice(s, "1000");
    const pyo = await api(s, "/payment-orders", {
      date: "2026-04-02",
      supplierName: "PT Supplier F39",
      lines: [{ purchaseInvoiceId: inv.id, amount: 400 }],
    });
    expect(pyo.status).toBe(201);

    const early = await api(s, "/supplier-transfers", {
      date: "2026-04-03",
      paymentOrderId: pyo.body.id,
      bankAccountId: s.bank,
    });
    expect(early.status).toBe(400);

    await api(s, `/payment-orders/${pyo.body.id}/approve`, {}, "POST");
    const tf = await api(s, "/supplier-transfers", {
      date: "2026-04-03",
      paymentOrderId: pyo.body.id,
      bankAccountId: s.bank,
      reference: "TRF-001",
    });
    expect(tf.status, JSON.stringify(tf.body)).toBe(201);
    expect(tf.body.paymentOrderStatus).toBe("PAID");
    expect(tf.body.transfers).toHaveLength(1);
    expect(tf.body.transfers[0].amount).toBe("400.0000");

    const afterPo = await api(s, `/payment-orders/${pyo.body.id}`);
    expect(afterPo.body.status).toBe("PAID");

    const invAfter = await api(s, `/purchase-invoices/${inv.id}`);
    expect(invAfter.body.paid_amount).toBe("400.0000");
    expect(invAfter.body.remaining).toBe("600.0000");

    const over = await api(s, "/supplier-transfers", {
      date: "2026-04-04",
      purchaseInvoiceId: inv.id,
      bankAccountId: s.bank,
      amount: 700,
    });
    expect(over.status).toBe(400);

    const direct = await api(s, "/supplier-transfers", {
      date: "2026-04-04",
      purchaseInvoiceId: inv.id,
      bankAccountId: s.bank,
      amount: 600,
      reference: "TRF-002",
    });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);
    expect(direct.body.amount).toBe("600.0000");
    const invDone = await api(s, `/purchase-invoices/${inv.id}`);
    expect(invDone.body.remaining).toBe("0.0000");
    expect(invDone.body.status).toBe("PAID");

    const list = await api(s, "/supplier-transfers");
    expect(list.body.data).toHaveLength(2);
  });

  it("Klaim Pemasok: potong utang usaha, validasi sisa, refund kas, void", async () => {
    const s = await setup();
    const inv = await makeInvoice(s, "1000");

    const noSupplier = await api(s, "/supplier-claims", {
      date: "2026-04-05",
      amount: 100,
      purchaseInvoiceId: inv.id,
    });
    expect(noSupplier.status).toBe(400);

    const over = await api(s, "/supplier-claims", {
      date: "2026-04-05",
      supplierName: "PT Supplier F39",
      purchaseInvoiceId: inv.id,
      amount: 1200,
    });
    expect(over.status).toBe(400);

    const claim = await api(s, "/supplier-claims", {
      date: "2026-04-05",
      supplierName: "PT Supplier F39",
      purchaseInvoiceId: inv.id,
      description: "Barang rusak",
      qty: 2,
      amount: 300,
    });
    expect(claim.status, JSON.stringify(claim.body)).toBe(201);
    expect(claim.body).toMatchObject({ status: "POSTED", settlement: "AP_REDUCTION" });
    expect(claim.body.number).toMatch(/^SCL/);

    const invAfter = await api(s, `/purchase-invoices/${inv.id}`);
    expect(invAfter.body.remaining).toBe("700.0000");

    // Dr 2100 AP, Cr 1300 Persediaan
    expect(await balanceOf(s, "2100")).toBeCloseTo(-700, 2);
    expect(await balanceOf(s, "1300")).toBeCloseTo(700, 2);

    const refund = await api(s, "/supplier-claims", {
      date: "2026-04-06",
      supplierName: "PT Supplier F39",
      purchaseInvoiceId: inv.id,
      amount: 200,
      settlement: "CASH_REFUND",
    });
    expect(refund.status, JSON.stringify(refund.body)).toBe(201);
    expect(refund.body.settlement).toBe("CASH_REFUND");
    // persediaan 700 - 200 = 500, kas 1100 = 200
    expect(await balanceOf(s, "1300")).toBeCloseTo(500, 2);
    expect(await balanceOf(s, "1100")).toBeCloseTo(200, 2);
    // refund kas tidak mengurangi sisa utang
    const invRefund = await api(s, `/purchase-invoices/${inv.id}`);
    expect(invRefund.body.remaining).toBe("700.0000");

    const voided = await api(s, `/supplier-claims/${claim.body.id}/void`, {}, "POST");
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");
    // klaim AP dibalik: AP -1000, persediaan 1000 - 300 - 200 + 300 = 800
    expect(await balanceOf(s, "2100")).toBeCloseTo(-1000, 2);
    expect(await balanceOf(s, "1300")).toBeCloseTo(800, 2);

    const list = await api(s, "/supplier-claims");
    expect(list.body.data).toHaveLength(2);
  });

  it("Dilunasi pihak ketiga: kurangi utang usaha, timbul utang pihak ketiga, void", async () => {
    const s = await setup();
    const inv = await makeInvoice(s, "1000");

    const noParty = await api(s, "/third-party-payments", {
      date: "2026-04-07",
      purchaseInvoiceId: inv.id,
      amount: 500,
    });
    expect(noParty.status).toBe(400);

    const over = await api(s, "/third-party-payments", {
      date: "2026-04-07",
      purchaseInvoiceId: inv.id,
      partyName: "Koperasi Maju",
      amount: 2000,
    });
    expect(over.status).toBe(400);

    const tp = await api(s, "/third-party-payments", {
      date: "2026-04-07",
      purchaseInvoiceId: inv.id,
      partyName: "Koperasi Maju",
      amount: 500,
      memo: "Dibayar koperasi",
    });
    expect(tp.status, JSON.stringify(tp.body)).toBe(201);
    expect(tp.body).toMatchObject({ partyName: "Koperasi Maju", amount: "500.0000", status: "POSTED" });
    expect(tp.body.number).toMatch(/^TPP/);

    const invAfter = await api(s, `/purchase-invoices/${inv.id}`);
    expect(invAfter.body.remaining).toBe("500.0000");
    // Dr 2100 AP 500, Cr 2160 Utang Beban 500 (AP -500, 2160 -500 saldo kredit)
    expect(await balanceOf(s, "2100")).toBeCloseTo(-500, 2);
    expect(await balanceOf(s, "2160")).toBeCloseTo(-500, 2);

    const voided = await api(s, `/third-party-payments/${tp.body.id}/void`, {}, "POST");
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");
    const invBack = await api(s, `/purchase-invoices/${inv.id}`);
    expect(invBack.body.remaining).toBe("1000.0000");
    expect(await balanceOf(s, "2100")).toBeCloseTo(-1000, 2);

    const list = await api(s, "/third-party-payments");
    expect(list.body.data).toHaveLength(1);
  });

  it("PPN Impor Valas: DPP = valas x kurs, PPN = DPP x tarif, jurnal PPN Masukan", async () => {
    const s = await setup();
    const inv = await makeInvoice(s, "1000");

    const badRate = await api(s, "/purchase-import-vats", {
      date: "2026-04-08",
      purchaseInvoiceId: inv.id,
      currencyCode: "USD",
      foreignAmount: 100,
      exchangeRate: 0,
      vatRate: 11,
    });
    expect(badRate.status).toBe(400);
    const noInv = await api(s, "/purchase-import-vats", {
      date: "2026-04-08",
      foreignAmount: 100,
      exchangeRate: 16000,
    });
    expect(noInv.status).toBe(400);

    const before = await balanceOf(s, "1150");
    const iv = await api(s, "/purchase-import-vats", {
      date: "2026-04-08",
      purchaseInvoiceId: inv.id,
      currencyCode: "usd",
      foreignAmount: 100,
      exchangeRate: 16000,
      vatRate: 11,
      memo: "PPN impor mesin",
    });
    expect(iv.status, JSON.stringify(iv.body)).toBe(201);
    expect(iv.body).toMatchObject({
      currencyCode: "usd".toUpperCase(),
      dpp: "1600000.0000",
      vatAmount: "176000.0000",
      status: "POSTED",
    });
    expect(iv.body.number).toMatch(/^PIV/);
    expect((await balanceOf(s, "1150")) - before).toBeCloseTo(176000, 2);
    // default kredit Utang Usaha 2100
    expect(await balanceOf(s, "2100")).toBeCloseTo(-177000, 2);

    // dengan kas/bank: kredit bank, bukan AP
    const ivBank = await api(s, "/purchase-import-vats", {
      date: "2026-04-09",
      purchaseInvoiceId: inv.id,
      currencyCode: "USD",
      foreignAmount: 10,
      exchangeRate: 16000,
      vatRate: 10,
      bankAccountId: s.bank,
    });
    expect(ivBank.status, JSON.stringify(ivBank.body)).toBe(201);
    expect(ivBank.body.vatAmount).toBe("16000.0000");
    expect(await balanceOf(s, "2100")).toBeCloseTo(-177000, 2);

    const voided = await api(s, `/purchase-import-vats/${iv.body.id}/void`, {}, "POST");
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");
    expect(await balanceOf(s, "1150")).toBeCloseTo(before + 16000, 2);

    const list = await api(s, "/purchase-import-vats");
    expect(list.body.data).toHaveLength(2);
  });
});
