import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";

let app: INestApplication; let base: string;
async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, { method: opts.method ?? (opts.body ? "POST" : "GET"), headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text(); let body: any = text; try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, body, text };
}
async function setup() {
  const r = await call("/api/v1/auth/register", { body: { email: `f211${randomUUID()}@example.com`, password: "secret123", companyName: "PT Faktur Cetak" } });
  expect(r.status).toBe(201); return { token: r.body.token as string, companyId: r.body.company.id as string };
}
async function api(s: any, path: string, body?: unknown, method?: string) { return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method }); }
beforeAll(async () => { await getDb(); app = await NestFactory.create(AppModule, { logger: false }); app.useGlobalFilters(new DomainErrorFilter()); await app.listen(0); base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`; });
afterAll(async () => { await app?.close(); });

describe("F211 cetak Faktur Pajak", () => {
  it("merender faktur pajak dengan template TAX_INVOICE dan variabel pajak", async () => {
    const s = await setup();
    const ti = await api(s, "/tax-invoices", { date: "2026-12-05", direction: "OUT", partnerName: "PT Pembeli", partnerNpwp: "012345678901234", transactionCode: "04", dpp: "100000", ppn: "11000", ppnbm: "0", taxInvoiceNo: "04000000000000001", description: "Penjualan barang kena pajak" });
    expect(ti.status).toBe(201);
    const t = await api(s, "/print-templates", { docType: "TAX_INVOICE", name: "Faktur Pajak", layout: [{ type: "TEXT", text: "{{tax_invoice_no}}|{{partner_npwp}}|{{transaction_code}}|{{dpp}}|{{ppn}}|{{creditable}}", placement: "HEADER" }] });
    expect(t.status).toBe(201);
    const r = await call(`/api/v1/print/TAX_INVOICE/${ti.body.id}?templateId=${t.body.id}`, { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.text).toContain("FAKTUR PAJAK");
    expect(r.text).toContain(`${ti.body.tax_invoice_no}|012345678901234|04|100.000,00|11.000,00|Ya`);
    expect(r.text).toContain("PT Pembeli");
    expect(r.text).toContain("Penjualan barang kena pajak");
  });
});
