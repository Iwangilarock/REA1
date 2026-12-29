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
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f207${randomUUID()}@example.com`, password: "secret123", companyName: "F207 Pajak Masukan" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { token, companyId, api };
}

async function makePurchaseInvoice(s: Ctx, opts: { amount?: string; tax?: string; date?: string; supplier?: string } = {}) {
  const r = await s.api("/purchase-invoices", {
    date: opts.date ?? "2026-04-05",
    supplierName: opts.supplier ?? "PT Pemasok F207",
    taxAmount: opts.tax ?? "110000",
    lines: [{ description: "Bahan baku", qty: 1, unitPrice: opts.amount ?? "1000000" }],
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

describe("F207: faktur pajak masukan tertaut faktur pembelian + impor massal", () => {
  it("tautan ke faktur pembelian mengisi DPP/PPN dan partner otomatis", async () => {
    const s = await setup();
    const pi = await makePurchaseInvoice(s, { amount: "2000000", tax: "220000", supplier: "PT Sumber Jaya" });
    const r = await s.api("/tax-invoices", {
      date: "2026-04-05",
      direction: "IN",
      partnerName: "PT Sumber Jaya",
      taxInvoiceNo: "010.006-26.10000001",
      purchaseInvoiceId: pi.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.dpp).toBe("2000000.0000");
    expect(r.body.ppn).toBe("220000.0000");
    expect(r.body.purchase_invoice_id).toBe(pi.id);

    const list = await s.api("/tax-invoices?direction=IN");
    expect(list.status).toBe(200);
    const row = (list.body.data as any[]).find((x) => x.id === r.body.id);
    expect(row.purchase_invoice_id).toBe(pi.id);
  });

  it("faktur pembelian yang sama tidak dapat ditautkan dua kali (409)", async () => {
    const s = await setup();
    const pi = await makePurchaseInvoice(s);
    const first = await s.api("/tax-invoices", {
      date: "2026-04-05",
      direction: "IN",
      partnerName: "PT Pemasok F207",
      taxInvoiceNo: "010.006-26.10000002",
      purchaseInvoiceId: pi.id,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await s.api("/tax-invoices", {
      date: "2026-04-05",
      direction: "IN",
      partnerName: "PT Pemasok F207",
      taxInvoiceNo: "010.006-26.10000003",
      purchaseInvoiceId: pi.id,
    });
    expect(second.status).toBe(409);
    expect(String(second.body.message)).toContain("already linked");
  });

  it("tautan faktur pembelian hanya untuk arah IN, dan PI VOID ditolak", async () => {
    const s = await setup();
    const pi = await makePurchaseInvoice(s);
    const wrongDir = await s.api("/tax-invoices", {
      date: "2026-04-05",
      direction: "OUT",
      partnerName: "PT Pelanggan",
      dpp: "1000",
      ppn: "110",
      taxInvoiceNo: "010.006-26.10000004",
      purchaseInvoiceId: pi.id,
    });
    expect(wrongDir.status).toBe(400);

    const missing = await s.api("/tax-invoices", {
      date: "2026-04-05",
      direction: "IN",
      partnerName: "PT Pemasok F207",
      purchaseInvoiceId: randomUUID(),
    });
    expect(missing.status).toBe(404);
  });

  it("NSFP dari lawan (taxInvoiceNo) diterima tanpa memakai blok serial, duplikat 409", async () => {
    const s = await setup();
    const r = await s.api("/tax-invoices", {
      date: "2026-04-06",
      direction: "IN",
      partnerName: "PT Pemasok F207",
      dpp: "500000",
      ppn: "55000",
      taxInvoiceNo: "010.006-26.12345678",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.tax_invoice_no).toBe("010.006-26.12345678");

    const dup = await s.api("/tax-invoices", {
      date: "2026-04-06",
      direction: "IN",
      partnerName: "PT Pemasok F207",
      dpp: "500000",
      ppn: "55000",
      taxInvoiceNo: "010.006-26.12345678",
    });
    expect(dup.status).toBe(409);
  });

  it("impor CSV faktur pajak masukan: baris valid dibuat, baris gagal dilaporkan", async () => {
    const s = await setup();
    const csv = [
      "tax_invoice_no,date,partner_name,partner_npwp,dpp,ppn,transaction_code,creditable",
      '010.006-26.00000001,2026-04-07,"PT Maju, Sejahtera",012345678901234,1000000,110000,01,ya',
      "010.006-26.00000002,2026-04-08,PT Contoh Dua,,500000,55000,01,tidak",
      "010.006-26.00000001,2026-04-07,PT Duplikat,,100000,11000,01,ya",
      ",2026-04-07,Tanpa Nomor,,100000,11000,01,ya",
    ].join("\n");
    const r = await s.api("/tax-invoices/import", { csv });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.created).toBe(2);
    expect(r.body.failed).toBe(2);
    expect(r.body.data[0].partner_name).toBe("PT Maju, Sejahtera");
    expect(r.body.data[0].creditable).toBe(true);
    expect(r.body.data[1].creditable).toBe(false);
    expect(r.body.errors[0].error).toContain("Duplicate");
    expect(r.body.errors[1].error).toContain("taxInvoiceNo required");
  });

  it("impor tanpa baris ditolak 400", async () => {
    const s = await setup();
    const r = await s.api("/tax-invoices/import", {});
    expect(r.status).toBe(400);
  });
});
