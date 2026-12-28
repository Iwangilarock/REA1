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
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* csv or empty */ }
  return { status: res.status, body, headers: res.headers, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f144-${randomUUID()}@example.com`, password: "secret123", companyName: "F144 Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F144 barang grup (bundle) dan laporan", () => {
  it("komponen, validasi, laporan, filter, CSV", async () => {
    const s = await setup();
    const mk = async (code: string, name: string, sellingPrice: string) => {
      const r = await call("/api/v1/items", {
        token: s.token, companyId: s.companyId,
        body: { code, name, unit: "PCS", sellingPrice },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    const a = await mk("A1", "Komponen A", "100");
    const b = await mk("B1", "Komponen B", "50");
    const pack = await mk("P1", "Paket Hemat", "200");

    const put = await call(`/api/v1/items/${pack}/bundles`, {
      token: s.token, companyId: s.companyId, method: "PUT",
      body: { components: [{ componentItemId: a, qty: "2" }, { componentItemId: b, qty: 1 }] },
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.components.length).toBe(2);

    const got = await call(`/api/v1/items/${pack}/bundles`, { token: s.token, companyId: s.companyId });
    expect(got.status).toBe(200);
    expect(got.body.components.map((c: any) => c.code).sort()).toEqual(["A1", "B1"]);

    // validasi
    const selfRef = await call(`/api/v1/items/${pack}/bundles`, {
      token: s.token, companyId: s.companyId, method: "PUT",
      body: { components: [{ componentItemId: pack, qty: 1 }] },
    });
    expect(selfRef.status).toBe(400);
    const dup = await call(`/api/v1/items/${pack}/bundles`, {
      token: s.token, companyId: s.companyId, method: "PUT",
      body: { components: [{ componentItemId: a }, { componentItemId: a }] },
    });
    expect(dup.status).toBe(400);
    const empty = await call(`/api/v1/items/${pack}/bundles`, {
      token: s.token, companyId: s.companyId, method: "PUT", body: { components: [] },
    });
    expect(empty.status).toBe(400);
    const unknown = await call(`/api/v1/items/${pack}/bundles`, {
      token: s.token, companyId: s.companyId, method: "PUT",
      body: { components: [{ componentItemId: randomUUID(), qty: 1 }] },
    });
    expect(unknown.status).toBe(404);

    // laporan
    const rep = await call("/api/v1/reports/item-bundles", { token: s.token, companyId: s.companyId });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(2);
    expect(rep.body.totals.bundles).toBe(1);
    expect(rep.body.totals.components).toBe(2);
    expect(rep.body.totals.bundleValue).toBe("200.0000");
    // 2*100 + 1*50
    expect(rep.body.totals.componentValue).toBe("250.0000");
    expect(rep.body.bundles[0].marginPrice).toBe("-50.0000");

    const filtered = await call(`/api/v1/reports/item-bundles?itemId=${a}`, { token: s.token, companyId: s.companyId });
    expect(filtered.status).toBe(200);
    expect(filtered.body.rows.length).toBe(0);
    const filtered2 = await call(`/api/v1/reports/item-bundles?itemId=${pack}`, { token: s.token, companyId: s.companyId });
    expect(filtered2.body.rows.length).toBe(2);

    // CSV
    const csv = await call("/api/v1/reports/export?report=item-bundles", { token: s.token, companyId: s.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Kode Barang Grup");
    expect(csv.text).toContain("Paket Hemat");
    expect(csv.text).toContain("Komponen A");

    // hapus komponen
    const del = await call(`/api/v1/items/${pack}/bundles/${a}`, {
      token: s.token, companyId: s.companyId, method: "DELETE",
    });
    expect(del.status).toBe(200);
    expect(del.body.components.length).toBe(1);
    const del2 = await call(`/api/v1/items/${pack}/bundles/${a}`, {
      token: s.token, companyId: s.companyId, method: "DELETE",
    });
    expect(del2.status).toBe(404);
  });
});
