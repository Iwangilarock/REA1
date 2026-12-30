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
    body: { email: `f237${randomUUID()}@example.com`, password: "secret123", companyName: "F237 Cetak Bupot 23" },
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

describe("F237: cetak Bukti Potong PPh 23 (BPPU)", () => {
  it("membuat template PPH23_BUPOT dan mencetak bukti potong WITHHELD/RECEIVED dengan variabel pajak", async () => {
    const s = await setup();
    const inv = await s.api("/purchase-invoices", {
      date: "2026-03-10",
      supplierName: "CV Pemasok F237",
      lines: [{ description: "Jasa Konsultan", qty: 1, unitPrice: "10000000", pph23ObjectCode: "24-104-03" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const certId = inv.body.pph23WithholdingId as string;
    expect(certId).toBeTruthy();

    // Laporan e-Bupot kini menyertakan id untuk tombol cetak.
    const rep = await s.api("/reports/pph23-bupot?month=2026-03");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows[0].id).toBe(certId);

    const t = await s.api("/print-templates", {
      docType: "PPH23_BUPOT", name: "Bupot PPh 23",
      layout: [{
        type: "TEXT", placement: "HEADER",
        text: "{{pph23_bupot_type}}|{{pph23_tax_object}}|{{pph23_tax_object_code}}|{{pph23_base}}|{{pph23_rate}}|{{pph23_tax}}|{{counterpart_npwp}}",
      }],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.docType).toBe("PPH23_BUPOT");

    const r = await call(`/api/v1/print/PPH23_BUPOT/${certId}?templateId=${t.body.id}`, { token: s.token, companyId: s.companyId });
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(r.text).toContain("BUKTI POTONG PPh 23");
    expect(r.text).toContain("CV Pemasok F237");
    expect(r.text).toContain("Jenis Potongan");
    expect(r.text).toContain("Objek Pajak");
    expect(r.text).toContain("Kode Objek Pajak");
    expect(r.text).toContain("24-104-03");
    expect(r.text).toContain("Penerima Penghasilan");
    expect(r.text).toContain("WITHHELD|Jasa Konsultan|24-104-03|");

    // Faktur penjualan → bukti potong RECEIVED berlabel Pemotong.
    const sale = await s.api("/sales-invoices", {
      date: "2026-04-15",
      customerName: "PT Pelanggan F237",
      lines: [{ description: "Jasa Teknik", qty: 1, unitPrice: "10000000", pph23ObjectCode: "24-104-01", pph23Rate: "2" }],
    });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    const r2 = await call(`/api/v1/print/PPH23_BUPOT/${sale.body.pph23WithholdingId}`, { token: s.token, companyId: s.companyId });
    expect(r2.status, r2.text.slice(0, 300)).toBe(200);
    expect(r2.text).toContain("PT Pelanggan F237");
    expect(r2.text).toContain("Pemotong");

    // id invalid → 400; tak ada → 404; isolasi perusahaan lain → 404.
    expect((await call(`/api/v1/print/PPH23_BUPOT/not-a-uuid`, { token: s.token, companyId: s.companyId })).status).toBe(400);
    expect((await call(`/api/v1/print/PPH23_BUPOT/${randomUUID()}`, { token: s.token, companyId: s.companyId })).status).toBe(404);
    const s2 = await setup();
    expect((await call(`/api/v1/print/PPH23_BUPOT/${certId}`, { token: s2.token, companyId: s2.companyId })).status).toBe(404);
  });
});
