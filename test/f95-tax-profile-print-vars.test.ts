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
  const r = await call("/api/v1/auth/register", { body: { email: `f95${randomUUID()}@example.com`, password: "secret123", companyName: "PT Profil Pajak" } });
  expect(r.status).toBe(201); return { token: r.body.token as string, companyId: r.body.company.id as string };
}
async function api(s: any, path: string, body?: unknown, method?: string) { return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method }); }
beforeAll(async () => { await getDb(); app = await NestFactory.create(AppModule, { logger: false }); app.useGlobalFilters(new DomainErrorFilter()); await app.listen(0); base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`; });
afterAll(async () => { await app?.close(); });

describe("F95 profil pajak pada output desain cetakan", () => {
  it("menyediakan variabel profil pajak dan alamat pajak pada cetakan", async () => {
    const s = await setup();
    const upd = await api(s, "/settings", { isPkp: true, pkpNumber: "PKP-123", kluCode: "62010", nitku: "NITKU-9", taxAddress: "Jl. Pajak 9" }, "PUT");
    expect(upd.status).toBe(200);
    const inv = await api(s, "/sales-invoices", { date: "2026-12-05", customerName: "Pelanggan", lines: [{ description: "Barang", qty: "1", unitPrice: "100" }] });
    expect(inv.status).toBe(201);
    const t = await api(s, "/print-templates", { docType: "SALES_INVOICE", name: "Pajak", layout: [{ type: "TEXT", text: "{{tax_pkp_number}}|{{tax_klu}}|{{tax_nitku}}|{{tax_address}}", placement: "HEADER" }] });
    expect(t.status).toBe(201);
    const r = await call(`/api/v1/print/SALES_INVOICE/${inv.body.id}?templateId=${t.body.id}`, { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200); expect(r.text).toContain("PKP-123|62010|NITKU-9|Jl. Pajak 9");
  });
});
