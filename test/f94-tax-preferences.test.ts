import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base: string;
async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, { method: opts.method ?? (opts.body ? "POST" : "GET"), headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
async function setup() {
  const r = await call("/api/v1/auth/register", { body: { email: `f94-${randomUUID()}@example.com`, password: "secret123", companyName: "Tax Co" } });
  return { token: r.body.token as string, companyId: r.body.company.id as string };
}

beforeAll(async () => { app = await NestFactory.create(AppModule, { logger: false }); app.useGlobalFilters(new DomainErrorFilter()); await app.listen(0); base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`; });
afterAll(async () => { await app?.close(); });

describe("F94 preferensi profil pajak perusahaan", () => {
  it("menyimpan sumber alamat pajak dan referensi e-Faktur", async () => {
    const s = await setup();
    const put = await call("/api/v1/settings", { token: s.token, companyId: s.companyId, method: "PUT", body: { taxAddressSource: "CUSTOMER", includeTaxInvoiceNumber: true, includePurchaseOrderNumber: true } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.taxAddressSource).toBe("CUSTOMER");
    expect(put.body.includeTaxInvoiceNumber).toBe(true);
    expect(put.body.includePurchaseOrderNumber).toBe(true);
    const get = await call("/api/v1/settings", { token: s.token, companyId: s.companyId });
    expect(get.body.taxAddressSource).toBe("CUSTOMER");
    expect(get.body.includeTaxInvoiceNumber).toBe(true);
    expect(get.body.includePurchaseOrderNumber).toBe(true);
  });

  it("menolak sumber alamat pajak yang tidak dikenal", async () => {
    const s = await setup();
    const r = await call("/api/v1/settings", { token: s.token, companyId: s.companyId, method: "PUT", body: { taxAddressSource: "HOME" } });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("Invalid taxAddressSource");
  });
});
