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
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `ref${randomUUID()}@example.com`, password: "secret123", companyName: "e-Faktur Ref Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const ser = await call("/api/v1/tax-invoice-serials", {
    token, companyId, body: { prefix: "FP", year: 2026, startNo: 1, endNo: 100 },
  });
  expect(ser.status, JSON.stringify(ser.body)).toBe(201);
  return { token, companyId };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function rawApi(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return { status: res.status, text: await res.text(), type: res.headers.get("content-type") ?? "" };
}

async function createRefInvoice(s: Ctx) {
  const it = await api(s, "/items", { code: `IT-${randomUUID().slice(0, 8)}`, name: "Barang A", unit: "PCS", sellingPrice: "500000" });
  expect(it.status, JSON.stringify(it.body)).toBe(201);
  const wh = await api(s, "/warehouses", { name: `Gudang ${randomUUID().slice(0, 6)}` });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const adj = await api(s, "/item-adjustments", { date: "2026-01-04", itemId: it.body.id, warehouseId: wh.body.id, qty: "5", unitCost: "100000" });
  expect(adj.status, JSON.stringify(adj.body)).toBe(201);
  const so = await api(s, "/sales-orders", {
    date: "2026-01-05", customerName: "PT Pembeli",
    lines: [{ description: "Barang A", qty: "2", unitPrice: "500000", itemId: it.body.id }],
  });
  expect(so.status, JSON.stringify(so.body)).toBe(201);
  const conf = await api(s, `/sales-orders/${so.body.id}/confirm`, {}, "POST");
  expect(conf.status, JSON.stringify(conf.body)).toBe(201);
  const detail = await api(s, `/sales-orders/${so.body.id}`);
  const lineId = (detail.body.lines as { id: string }[])[0].id;
  const delivery = await api(s, "/deliveries", {
    soId: so.body.id, date: "2026-01-08",
    lines: [{ soLineId: lineId, qty: "2", warehouseId: wh.body.id }],
  });
  expect(delivery.status, JSON.stringify(delivery.body)).toBe(201);
  const inv = await api(s, "/sales-invoices", {
    date: "2026-01-10", customerName: "PT Pembeli", soId: so.body.id, taxAmount: "110000",
    lines: [{ description: "Barang A", qty: "2", unitPrice: "500000" }],
  });
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  const ti = await api(s, "/tax-invoices", {
    date: "2026-01-10", direction: "OUT", partnerName: "PT Pembeli", partnerNpwp: "012345678901234",
    salesInvoiceId: inv.body.id, transactionCode: "01", description: "Penjualan barang",
  });
  expect(ti.status, JSON.stringify(ti.body)).toBe(201);
  return { soNumber: so.body.number as string, invoiceNumber: inv.body.number as string, taxInvoiceNo: ti.body.tax_invoice_no as string };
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

describe("F156 referensi nomor faktur & pesanan pembelian pada output e-Faktur", () => {
  it("menambahkan referensi ke CSV ringkasan, legacy/ctas, dan XML sesuai preferensi pajak", async () => {
    const s = await setup();
    const ref = await createRefInvoice(s);

    // default preferensi false → tanpa referensi
    const plainCsv = await rawApi(s, "/reports/efaktur.csv?month=2026-01");
    expect(plainCsv.status, plainCsv.text).toBe(200);
    const plainRow = plainCsv.text.split(/\r?\n/).filter(Boolean)[1].split(",");
    expect(plainRow[plainRow.length - 1]).toBe("Penjualan barang");
    const plainXml = await rawApi(s, "/reports/efaktur.xml?month=2026-01");
    expect(plainXml.text).not.toContain("<Referensi>");
    const plainLegacy = await rawApi(s, "/reports/efaktur.csv?format=legacy&month=2026-01");
    const plainFk = plainLegacy.text.split(/\r?\n/).filter(Boolean)[1];
    expect(plainFk.endsWith(",")).toBe(true);

    // aktifkan kedua preferensi
    const put = await api(s, "/settings", { includeTaxInvoiceNumber: true, includePurchaseOrderNumber: true }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.includeTaxInvoiceNumber).toBe(true);
    expect(put.body.includePurchaseOrderNumber).toBe(true);

    const expectedRef = `${ref.taxInvoiceNo} / ${ref.soNumber}`;

    const summary = await rawApi(s, "/reports/efaktur.csv?month=2026-01");
    expect(summary.status, summary.text).toBe(200);
    expect(summary.text).toContain(`Penjualan barang | ${expectedRef}`);

    const legacy = await rawApi(s, "/reports/efaktur.csv?format=legacy&month=2026-01");
    const legacyFk = legacy.text.split(/\r?\n/).filter(Boolean)[1];
    expect(legacyFk.endsWith(`,${expectedRef}`)).toBe(true);

    const ctas = await rawApi(s, "/reports/efaktur.csv?format=ctas&month=2026-01");
    const ctasFk = ctas.text.split(/\r?\n/).filter(Boolean)[1];
    expect(ctasFk.endsWith(`,${expectedRef}`)).toBe(true);

    const xml = await rawApi(s, "/reports/efaktur.xml?month=2026-01");
    expect(xml.status, xml.text).toBe(200);
    expect(xml.text).toContain(`<Referensi>${expectedRef}</Referensi>`);

    // hanya nomor pesanan
    const onlyPo = await api(s, "/settings", { includeTaxInvoiceNumber: false }, "PUT");
    expect(onlyPo.status, JSON.stringify(onlyPo.body)).toBe(200);
    const poSummary = await rawApi(s, "/reports/efaktur.csv?month=2026-01");
    expect(poSummary.text).toContain(`Penjualan barang | ${ref.soNumber}`);
    expect(poSummary.text).not.toContain(ref.taxInvoiceNo);
    expect(poSummary.text).not.toContain(ref.invoiceNumber);

    // hanya nomor faktur pajak
    const onlyTi = await api(s, "/settings", { includeTaxInvoiceNumber: true, includePurchaseOrderNumber: false }, "PUT");
    expect(onlyTi.status, JSON.stringify(onlyTi.body)).toBe(200);
    const tiSummary = await rawApi(s, "/reports/efaktur.csv?month=2026-01");
    expect(tiSummary.text).toContain(`Penjualan barang | ${ref.taxInvoiceNo}`);
    expect(tiSummary.text).not.toContain(ref.soNumber);
  });
});
