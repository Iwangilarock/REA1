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
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; api: (p: string, b?: unknown, m?: string) => Promise<{ status: number; body: any }>; html: (p: string) => Promise<{ status: number; text: string }>; }

async function setup(): Promise<Ctx> {
  const email = `f225-${randomUUID().slice(0, 8)}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "F225 Cetakan Bagian" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (p: string, body?: unknown, method?: string) =>
    call(`/api/v1${p}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const html = async (p: string) => {
    const res = await fetch(`${base}/api/v1${p}`, { headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId } });
    return { status: res.status, text: await res.text() };
  };
  return { token, companyId, api, html };
}

async function makeInvoice(s: Ctx) {
  const accs = (await s.api("/accounts")).body.data as { id: string; code: string }[];
  const revAcc = accs.find((a) => a.code === "4100")!;
  const res = await s.api("/sales-invoices", {
    date: "2026-05-10",
    customerName: "PT Bagian Dokumen",
    taxAmount: "110000",
    withholdingAmount: "20000",
    withholdingNumber: "BUPOT-225",
    lines: [
      { description: "Barang A", qty: "2", unitPrice: "500000" },
      { description: "Barang B", qty: "1", unitPrice: "150000" },
    ],
    otherCosts: [{ accountId: revAcc.id, description: "Ongkos kirim", amount: "25000", allocateToTax: false }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => { if (app) await app.close(); });

describe("F225: elemen SECTION dokumen + pratinjau layout cetakan", () => {
  it("SECTION memesan tabel baris, biaya lainnya, dan total; tabel bawaan tidak dobel", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);
    const t = await s.api("/print-templates", {
      docType: "SALES_INVOICE", name: "Bagian",
      layout: [
        { type: "SECTION", text: "Rincian Barang", placement: "BODY",
          parts: ["title", "lines", "otherCosts", "subtotal", "tax", "withholding", "total"], border: true },
      ],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.layout[0].parts).toEqual(["title", "lines", "otherCosts", "subtotal", "tax", "withholding", "total"]);

    const r = await s.html(`/print/SALES_INVOICE/${inv.id}?templateId=${t.body.id}`);
    expect(r.status).toBe(200);
    expect(r.text).toContain("Rincian Barang");
    expect(r.text).toContain("Barang A");
    expect(r.text).toContain("Ongkos kirim");
    expect(r.text).toContain("Potongan PPh");
    expect(r.text).not.toContain("<!--SECTION_LINES-->");
    // hanya satu tabel baris, satu tabel total
    expect(r.text.match(/<table class="lines">/g)?.length).toBe(1);
    expect(r.text.match(/<table class="totals">/g)?.length).toBe(1);
  });

  it("SECTION tanpa bagian lines tetap menampilkan tabel baris bawaan", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);
    const t = await s.api("/print-templates", {
      docType: "SALES_INVOICE", name: "Total Saja",
      layout: [{ type: "SECTION", text: "Ringkasan", placement: "BODY", parts: ["title", "subtotal", "total"] }],
    });
    expect(t.status).toBe(201);
    const r = await s.html(`/print/SALES_INVOICE/${inv.id}?templateId=${t.body.id}`);
    expect(r.status).toBe(200);
    expect(r.text).toContain("Ringkasan");
    expect(r.text.match(/<table class="lines">/g)?.length).toBe(1);
    expect(r.text.match(/<table class="totals">/g)?.length).toBe(1);
  });

  it("kolom tabel baru: taxCodeRef, unit, attributes, taxRate, discount", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);
    const t = await s.api("/print-templates", {
      docType: "SALES_INVOICE", name: "Kolom Lengkap",
      layout: [{ type: "TABLE", placement: "BODY",
        columns: ["no", "description", "qty", "unit", "unitPrice", "discount", "taxRate", "taxCodeRef", "attributes", "amount"] }],
    });
    expect(t.status).toBe(201);
    const r = await s.html(`/print/SALES_INVOICE/${inv.id}?templateId=${t.body.id}`);
    expect(r.status).toBe(200);
    for (const label of ["Kode Pajak", "Satuan", "Atribut", "Tarif Pajak (%)", "Diskon"]) {
      expect(r.text).toContain(label);
    }
  });

  it("menolak parts pada non-SECTION dan bagian tak dikenal", async () => {
    const s = await setup();
    const bad = await s.api("/print-templates", {
      docType: "SALES_INVOICE", name: "Salah",
      layout: [{ type: "TEXT", text: "x", parts: ["lines"] }],
    });
    expect(bad.status).toBe(400);
    const badPart = await s.api("/print-templates", {
      docType: "SALES_INVOICE", name: "Salah 2",
      layout: [{ type: "SECTION", parts: ["title", "entah"] }],
    });
    expect(badPart.status).toBe(400);
    const none = await s.api("/print-templates", {
      docType: "SALES_INVOICE", name: "Salah 3",
      layout: [{ type: "SECTION", parts: [] }],
    });
    expect(none.status).toBe(400);
  });

  it("pratinjau merender layout dengan dokumen terbaru tanpa menyimpan template", async () => {
    const s = await setup();
    const empty = await s.api("/print-templates/preview", {
      docType: "SALES_INVOICE",
      layout: [{ type: "SECTION", text: "Pratinjau", parts: ["title", "total"] }],
    });
    expect(empty.status).toBe(404);

    const inv = await makeInvoice(s);
    const pv = await s.api("/print-templates/preview", {
      docType: "SALES_INVOICE",
      layout: [
        { type: "SECTION", text: "Pratinjau Dokumen", placement: "BODY", parts: ["title", "lines", "total"] },
        { type: "TEXT", text: "Nomor {{doc_number}}", placement: "HEADER" },
      ],
    });
    expect(pv.status, JSON.stringify(pv.body)).toBe(201);
    expect(pv.body).toContain("Pratinjau Dokumen");
    expect(pv.body).toContain(inv.number);

    const list = (await s.api("/print-templates")).body.data as any[];
    expect(list.filter((x) => x.name === "Pratinjau")).toHaveLength(0);

    const badType = await s.api("/print-templates/preview", { docType: "DELIVERY_ORDER", layout: [] });
    expect(badType.status).toBe(400);
    const badLayout = await s.api("/print-templates/preview", {
      docType: "SALES_INVOICE",
      layout: [{ type: "SECTION", parts: ["entah"] }],
    });
    expect(badLayout.status).toBe(400);
  });
});
