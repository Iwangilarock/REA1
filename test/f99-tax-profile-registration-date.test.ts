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
  const text = await res.text(); let body: any = text; try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body, text };
}
async function setup() {
  const r = await call("/api/v1/auth/register", { body: { email: `f99${randomUUID()}@example.com`, password: "secret123", companyName: "PT Pajak F99" } });
  expect(r.status).toBe(201); return { token: r.body.token as string, companyId: r.body.company.id as string };
}
async function api(s: any, path: string, body?: unknown, method?: string) { return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method }); }

beforeAll(async () => { await getDb(); app = await NestFactory.create(AppModule, { logger: false }); app.useGlobalFilters(new DomainErrorFilter()); await app.listen(0); base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`; });
afterAll(async () => { await app?.close(); });

describe("F99 tanggal pengukuhan PKP pada kelengkapan profil pajak", () => {
  it("menandai tanggal pengukuhan PKP sebagai field wajib dan menghapusnya dari missing setelah diisi", async () => {
    const s = await setup();
    const upd = await api(s, "/settings", { npwp: "01.234.567.8-999.000", isPkp: true, pkpNumber: "PKP-123", kluCode: "62010", nitku: "NITKU-9", taxAddress: "Jl. Pajak 9" }, "PUT");
    expect(upd.status).toBe(200);
    const incomplete = await api(s, "/settings/tax-profile-completeness");
    expect(incomplete.status).toBe(200);
    expect(incomplete.body.required).toContain("pkpRegistrationDate");
    expect(incomplete.body.missing).toContain("pkpRegistrationDate");
    expect(incomplete.body.complete).toBe(false);

    const complete = await api(s, "/settings", { pkpRegistrationDate: "2026-01-15" }, "PUT");
    expect(complete.status).toBe(200);
    const checked = await api(s, "/settings/tax-profile-completeness");
    expect(checked.body.missing).not.toContain("pkpRegistrationDate");
    expect(checked.body.complete).toBe(true);
  });
});
