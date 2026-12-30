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
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f228-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F228 NSFP Cetak" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const ser = await call("/api/v1/tax-invoice-serials", { token, companyId, body: { prefix: "FP", year: 2026, startNo: 1, endNo: 100 } });
  expect(ser.status, JSON.stringify(ser.body)).toBe(201);
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const html = async (p: string) => {
    const res = await fetch(`${base}/api/v1${p}`, { headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId } });
    return { status: res.status, text: await res.text() };
  };
  return { token, companyId, api, html };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => { if (app) await app.close(); });

describe("F228: NSFP dan No. PO pada cetakan faktur penjualan", () => {
  it("menampilkan NSFP faktur pajak tertaut dan No. PO sesuai preferensi", async () => {
    const s = await setup();
    const it = await s.api("/items", { code: `IT-${randomUUID().slice(0, 8)}`, name: "Barang F228", unit: "PCS", sellingPrice: "500000" });
    expect(it.status, JSON.stringify(it.body)).toBe(201);
    const wh = await s.api("/warehouses", { name: `Gudang ${randomUUID().slice(0, 6)}` });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    const adj = await s.api("/item-adjustments", { date: "2026-12-01", itemId: it.body.id, warehouseId: wh.body.id, qty: "5", unitCost: "100000" });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);
    const so = await s.api("/sales-orders", {
      date: "2026-12-02", customerName: "PT Pembeli F228",
      lines: [{ description: "Barang F228", qty: "2", unitPrice: "500000", itemId: it.body.id }],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    expect((await s.api(`/sales-orders/${so.body.id}/confirm`, {}, "POST")).status).toBe(201);
    const detail = await s.api(`/sales-orders/${so.body.id}`);
    const lineId = (detail.body.lines as { id: string }[])[0].id;
    const delivery = await s.api("/deliveries", {
      soId: so.body.id, date: "2026-12-03",
      lines: [{ soLineId: lineId, qty: "2", warehouseId: wh.body.id }],
    });
    expect(delivery.status, JSON.stringify(delivery.body)).toBe(201);
    const inv = await s.api("/sales-invoices", {
      date: "2026-12-05", customerName: "PT Pembeli F228", soId: so.body.id,
      lines: [{ description: "Barang F228", qty: "2", unitPrice: "500000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const ti = await s.api("/tax-invoices", {
      date: "2026-12-05", direction: "OUT", salesInvoiceId: inv.body.id,
      partnerName: "PT Pembeli F228", partnerNpwp: "012345678901234",
      transactionCode: "01", description: "Penjualan barang",
    });
    expect(ti.status, JSON.stringify(ti.body)).toBe(201);
    const tiNo = ti.body.tax_invoice_no as string;
    expect(tiNo).toBeTruthy();

    const before = await s.html(`/print/SALES_INVOICE/${inv.body.id}`);
    expect(before.status).toBe(200);
    expect(before.text).not.toContain(tiNo);
    expect(before.text).not.toContain(so.body.number);

    const put = await s.api("/settings", { includeTaxInvoiceNumber: true, includePurchaseOrderNumber: true }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const tpl = await s.api("/print-templates", {
      docType: "SALES_INVOICE", name: "Ref NSFP",
      layout: [{ type: "TEXT", text: "REF={{tax_invoice_no}}|PO={{so_number}}", placement: "HEADER" }],
    });
    expect(tpl.status, JSON.stringify(tpl.body)).toBe(201);

    const after = await s.html(`/print/SALES_INVOICE/${inv.body.id}?templateId=${tpl.body.id}`);
    expect(after.status).toBe(200);
    expect(after.text).toContain("No. Faktur Pajak");
    expect(after.text).toContain(tiNo);
    expect(after.text).toContain("No. PO");
    expect(after.text).toContain(so.body.number);
    expect(after.text).toContain(`REF=${tiNo}|PO=${so.body.number}`);

    // Faktur pajak VOID tidak dipakai sebagai sumber NSFP.
    const v = await s.api(`/tax-invoices/${ti.body.id}/void`, {});
    expect([200, 201]).toContain(v.status);
    const voided = await s.html(`/print/SALES_INVOICE/${inv.body.id}`);
    expect(voided.status).toBe(200);
    expect(voided.text).not.toContain(tiNo);
  });
});
