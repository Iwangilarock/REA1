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

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f222-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F222 Tarif Bermasa" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { api };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => { if (app) await app.close(); });

describe("F222: tarif pajak berlaku-mulai-tanggal", () => {
  it("faktur memakai tarif sesuai tanggal; master dipakai sebelum tanggal berlaku", async () => {
    const s = await setup();
    const tax = await s.api("/taxes", { code: "PPN-OUT-F222", name: "PPN Keluaran", kind: "PPN_OUT", rate: "11" });
    expect(tax.status, JSON.stringify(tax.body)).toBe(201);
    const tid = tax.body.id;

    const add = await s.api(`/taxes/${tid}/rates`, { effectiveFrom: "2026-01-01", rate: "12" });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect(add.body.rate).toBe("12.0000");
    // upsert tanggal sama menimpa
    const upd = await s.api(`/taxes/${tid}/rates`, { effectiveFrom: "2026-01-01", rate: "12" });
    expect(upd.status).toBe(201);
    const add2 = await s.api(`/taxes/${tid}/rates`, { effectiveFrom: "2026-07-01", rate: "13" });
    expect(add2.status).toBe(201);

    const list = await s.api(`/taxes/${tid}/rates`);
    expect(list.status).toBe(200);
    expect(list.body.currentRate).toBe("11.0000");
    expect(list.body.data.length).toBe(2);
    expect(list.body.data[0].effectiveFrom).toBe("2026-07-01");

    const before = await s.api("/sales-invoices", {
      date: "2025-12-31", customerName: "PT Lama", taxId: tid,
      lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    });
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    expect(before.body.taxAmount).toBe("110000.0000");

    const jan = await s.api("/sales-invoices", {
      date: "2026-01-15", customerName: "PT Jan", taxId: tid,
      lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    });
    expect(jan.status, JSON.stringify(jan.body)).toBe(201);
    expect(jan.body.taxAmount).toBe("120000.0000");

    const jul = await s.api("/sales-invoices", {
      date: "2026-07-01", customerName: "PT Jul", taxId: tid,
      lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    });
    expect(jul.status, JSON.stringify(jul.body)).toBe(201);
    expect(jul.body.taxAmount).toBe("130000.0000");

    const pin = await s.api("/taxes", { code: "PPN-IN-F222", name: "PPN Masukan", kind: "PPN_IN", rate: "11" });
    const pinId = pin.body.id;
    expect((await s.api(`/taxes/${pinId}/rates`, { effectiveFrom: "2026-01-01", rate: "12" })).status).toBe(201);
    const pi = await s.api("/purchase-invoices", {
      date: "2026-02-01", supplierName: "PT Supplier", taxId: pinId,
      lines: [{ description: "Bahan", qty: "1", unitPrice: "500000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.taxAmount).toBe("60000.0000");

    // validasi
    expect((await s.api(`/taxes/${tid}/rates`, { effectiveFrom: "01-01-2026", rate: "12" })).status).toBe(400);
    expect((await s.api(`/taxes/${tid}/rates`, { effectiveFrom: "2026-01-01", rate: "150" })).status).toBe(400);
    expect((await s.api(`/taxes/${randomUUID()}/rates`)).status).toBe(404);
    const del = await s.api(`/taxes/${tid}/rates/${add2.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect((await s.api(`/taxes/${tid}/rates`)).body.data.length).toBe(1);
    const back = await s.api("/sales-invoices", {
      date: "2026-08-01", customerName: "PT Agu", taxId: tid,
      lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    });
    expect(back.body.taxAmount).toBe("120000.0000");
  });
});
