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

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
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
  bank: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f185${randomUUID()}@example.com`, password: "secret123", companyName: "F185 PPh23 Payment" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body,
      method: method ?? (body !== undefined ? "POST" : "GET"),
    });
  const banks = await api("/bank-accounts");
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, bank, api };
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await s.api("/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

async function makePurchaseInvoice(s: Ctx, amount = "10000000") {
  const r = await s.api("/purchase-invoices", {
    date: "2026-03-01",
    supplierName: "PT Jasa F185",
    lines: [{ description: "Jasa konsultasi", qty: 1, unitPrice: amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function makeSalesInvoice(s: Ctx, amount = "10000000") {
  const r = await s.api("/sales-invoices", {
    date: "2026-03-01",
    customerName: "PT Pelanggan F185",
    lines: [{ description: "Jasa F185", qty: 1, unitPrice: amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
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
  if (app) await app.close();
});

describe("F185: PPh 23 pada pembayaran pembelian + bukti potong otomatis", () => {
  it("pembayaran pembelian dengan PPh 23: jurnal bruto/neto, bukti potong otomatis, void sinkron", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s, "10000000");

    const noNumber = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-05", amount: "10000000",
      withholdingAmount: "200000",
    });
    expect(noNumber.status).toBe(400);

    const tooBig = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-05", amount: "10000000",
      withholdingAmount: "10000000", withholdingNumber: "BP-001",
    });
    expect(tooBig.status).toBe(400);

    const negative = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-05", amount: "10000000",
      withholdingAmount: "-1", withholdingNumber: "BP-001",
    });
    expect(negative.status).toBe(400);

    const pay = await s.api("/purchase-payments", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-05", amount: "10000000",
      withholdingAmount: "200000", withholdingNumber: "BP-001", taxObject: "Jasa",
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.withholdingAmount).toBe("200000.0000");
    expect(pay.body.withholdingNumber).toBe("BP-001");
    expect(pay.body.invoiceStatus).toBe("PAID");
    expect(pay.body.pph23WithholdingId).toBeTruthy();

    // Dr Utang Usaha 10.000.000; Cr Utang PPh 23 200.000; Cr Bank 9.800.000
    expect(await balanceOf(s, "1110")).toBe(-9800000);
    expect(await balanceOf(s, "2200")).toBe(-200000);
    expect(await balanceOf(s, "2100")).toBe(0);

    const wh = await s.api("/pph23-withholdings?type=WITHHELD&month=2026-03");
    expect(wh.status, JSON.stringify(wh.body)).toBe(200);
    const row = (wh.body.data as any[]).find((r) => r.id === pay.body.pph23WithholdingId);
    expect(row).toBeTruthy();
    expect(row.autoGenerated).toBe(true);
    expect(row.sourceType).toBe("PURCHASE_PAYMENT");
    expect(row.sourceId).toBe(pay.body.id);
    expect(row.certificateNumber).toBe("BP-001");
    expect(row.counterpartName).toBe("PT Jasa F185");
    expect(row.amount).toBe("200000.0000");
    expect(row.taxObject).toBe("Jasa");

    const bupot = await s.api("/reports/pph23-bupot?month=2026-03");
    expect(bupot.status, JSON.stringify(bupot.body)).toBe(200);
    expect((bupot.body.rows as any[]).some((r) => r.number === row.number)).toBe(true);

    const directVoid = await s.api(`/pph23-withholdings/${row.id}/void`, {});
    expect(directVoid.status).toBe(400);
    expect(directVoid.body.message).toContain("source document");

    const getPay = await s.api(`/purchase-payments/${pay.body.id}`);
    expect(getPay.status).toBe(200);
    expect(getPay.body.withholding_amount).toBe("200000.0000");
    expect(getPay.body.withholding_number).toBe("BP-001");
    expect(getPay.body.pph23_withholding_id).toBe(row.id);

    const v = await s.api(`/purchase-payments/${pay.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.invoiceStatus).toBe("POSTED");
    expect(await balanceOf(s, "1110")).toBe(0);
    expect(await balanceOf(s, "2200")).toBe(0);

    const after = await s.api(`/pph23-withholdings/${row.id}`);
    expect(after.status).toBe(200);
    expect(after.body.status).toBe("VOID");
  });

  it("penerimaan penjualan dengan PPh 23: bukti potong RECEIVED otomatis + void sinkron", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "10000000");

    const rc = await s.api("/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-06",
      amount: "9800000", withholdingAmount: "200000", withholdingNumber: "BPN-001", taxObject: "Jasa",
    });
    expect(rc.status, JSON.stringify(rc.body)).toBe(201);
    expect(rc.body.pph23WithholdingId).toBeTruthy();
    expect(await balanceOf(s, "1160")).toBe(200000);

    const wh = await s.api("/pph23-withholdings?type=RECEIVED&month=2026-03");
    expect(wh.status).toBe(200);
    const row = (wh.body.data as any[]).find((r) => r.id === rc.body.pph23WithholdingId);
    expect(row).toBeTruthy();
    expect(row.autoGenerated).toBe(true);
    expect(row.sourceType).toBe("SALES_RECEIPT");
    expect(row.sourceId).toBe(rc.body.id);
    expect(row.certificateNumber).toBe("BPN-001");
    expect(row.counterpartName).toBe("PT Pelanggan F185");
    expect(row.baseAmount).toBe("10000000.0000");
    expect(row.amount).toBe("200000.0000");

    const gsr = await s.api(`/sales-receipts/${rc.body.id}`);
    expect(gsr.status).toBe(200);
    expect(gsr.body.pph23_withholding_id).toBe(row.id);

    const v = await s.api(`/sales-receipts/${rc.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(await balanceOf(s, "1160")).toBe(0);

    const after = await s.api(`/pph23-withholdings/${row.id}`);
    expect(after.status).toBe(200);
    expect(after.body.status).toBe("VOID");
  });
});
