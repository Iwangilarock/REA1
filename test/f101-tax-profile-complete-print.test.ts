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
  const r = await call("/api/v1/auth/register", { body: { email: `f101${randomUUID()}@example.com`, password: "secret123", companyName: "PT Profil Pajak" } });
  expect(r.status).toBe(201); return { token: r.body.token as string, companyId: r.body.company.id as string };
}
async function api(s: any, path: string, body?: unknown, method?: string) { return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method }); }

beforeAll(async () => { await getDb(); app = await NestFactory.create(AppModule, { logger: false }); app.useGlobalFilters(new DomainErrorFilter()); await app.listen(0); base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`; });
afterAll(async () => { await app?.close(); });

describe("F101 status kelengkapan profil pajak pada cetakan", () => {
  it("merender BELUM LENGKAP lalu LENGKAP dari profil pajak terbaru", async () => {
    const s = await setup();
    const inv = await api(s, "/sales-invoices", { date: "2026-12-05", customerName: "Pelanggan", lines: [{ description: "Barang", qty: "1", unitPrice: "100" }] });
    expect(inv.status).toBe(201);
    const t = await api(s, "/print-templates", { docType: "SALES_INVOICE", name: "Status Pajak", layout: [{ type: "TEXT", text: "{{tax_profile_complete}}", placement: "HEADER" }] });
    expect(t.status).toBe(201);
    const render = () => call(`/api/v1/print/SALES_INVOICE/${inv.body.id}?templateId=${t.body.id}`, { token: s.token, companyId: s.companyId });
    expect((await render()).text).toContain("BELUM LENGKAP");
    expect((await api(s, "/settings", { isPkp: true, npwp: "12.345.678.9-012.345", pkpNumber: "PKP-1", pkpRegistrationDate: "2026-10-09", kluCode: "62010", nitku: "NITKU-1", taxAddress: "Jl. Pajak 1" }, "PUT")).status).toBe(200);
    expect((await render()).text).toContain("LENGKAP");
  });
});
