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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f238${randomUUID()}@example.com`, password: "secret123", companyName: "F238 Pajak Default Kontak" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { token, companyId, api };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F238: pajak default per pelanggan/pemasok", () => {
  it("menyimpan defaultTaxId kontak dan memakainya otomatis di faktur penjualan/pembelian", async () => {
    const s = await setup();
    const ppnOut = await s.api("/taxes", { code: "PPN-OUT-12", name: "PPN Keluaran 12%", kind: "PPN_OUT", rate: 12 });
    expect(ppnOut.status, JSON.stringify(ppnOut.body)).toBe(201);
    const ppnIn = await s.api("/taxes", { code: "PPN-IN-12", name: "PPN Masukan 12%", kind: "PPN_IN", rate: 12 });
    expect(ppnIn.status, JSON.stringify(ppnIn.body)).toBe(201);

    const cust = await s.api("/contacts", {
      type: "CUSTOMER", code: "C-F238", name: "PT Pelanggan F238", defaultTaxId: ppnOut.body.id,
    });
    expect(cust.status, JSON.stringify(cust.body)).toBe(201);
    expect(cust.body.defaultTaxId).toBe(ppnOut.body.id);
    expect(cust.body.defaultTaxName).toBe("PPN Keluaran 12%");

    const list = await s.api("/contacts?type=CUSTOMER");
    expect(list.status).toBe(200);
    expect(list.body.data.find((c: any) => c.id === cust.body.id)?.defaultTaxId).toBe(ppnOut.body.id);

    // Faktur tanpa taxId/taxAmount → PPN dari pajak default pelanggan (12% × 10.000.000).
    const inv = await s.api("/sales-invoices", {
      date: "2026-02-10", contactId: cust.body.id,
      lines: [{ description: "Barang", qty: 1, unitPrice: "10000000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(Number(inv.body.taxAmount)).toBe(1200000);

    // taxAmount eksplisit tetap menang (tidak memakai pajak default kontak).
    const inv2 = await s.api("/sales-invoices", {
      date: "2026-02-11", contactId: cust.body.id, taxAmount: 0,
      lines: [{ description: "Barang", qty: 1, unitPrice: "5000000" }],
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    expect(Number(inv2.body.taxAmount)).toBe(0);

    const sup = await s.api("/contacts", {
      type: "SUPPLIER", code: "S-F238", name: "CV Pemasok F238", defaultTaxId: ppnIn.body.id,
    });
    expect(sup.status, JSON.stringify(sup.body)).toBe(201);
    const pinv = await s.api("/purchase-invoices", {
      date: "2026-02-12", contactId: sup.body.id,
      lines: [{ description: "Jasa", qty: 1, unitPrice: "2000000" }],
    });
    expect(pinv.status, JSON.stringify(pinv.body)).toBe(201);
    expect(Number(pinv.body.taxAmount)).toBe(240000);

    // PUT dapat mengosongkan / mengganti pajak default.
    const upd = await s.api(`/contacts/${cust.body.id}`, { defaultTaxId: null }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.defaultTaxId).toBeNull();
  });

  it("menolak defaultTaxId tidak valid (400) / tidak ada (404) / beda perusahaan (404)", async () => {
    const a = await setup();
    const b = await setup();
    const taxB = await b.api("/taxes", { code: "PPN-OUT-X", name: "PPN B", kind: "PPN_OUT", rate: 11 });
    expect(taxB.status).toBe(201);

    const bad = await a.api("/contacts", { type: "CUSTOMER", code: "C-BAD", name: "X", defaultTaxId: "bukan-uuid" });
    expect(bad.status).toBe(400);
    const missing = await a.api("/contacts", {
      type: "CUSTOMER", code: "C-MISS", name: "X", defaultTaxId: randomUUID(),
    });
    expect(missing.status).toBe(404);
    const cross = await a.api("/contacts", {
      type: "CUSTOMER", code: "C-CROSS", name: "X", defaultTaxId: taxB.body.id,
    });
    expect(cross.status).toBe(404);
  });
});
