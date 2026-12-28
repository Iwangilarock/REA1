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
    body: { email: `f157-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F157 DPP 11/12" },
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

describe("F157: preferensi DPP Nilai Lain 11/12 pada faktur", () => {
  it("PPN 12% memakai DPP 11/12 saat preferensi aktif, tarif lain tetap", async () => {
    const s = await setup();
    const t12 = await s.api("/taxes", { code: "PPN12-OUT", name: "PPN 12% Keluaran", kind: "PPN_OUT", rate: "12" });
    expect(t12.status, JSON.stringify(t12.body)).toBe(201);
    const t12in = await s.api("/taxes", { code: "PPN12-IN", name: "PPN 12% Masukan", kind: "PPN_IN", rate: "12" });
    expect(t12in.status, JSON.stringify(t12in.body)).toBe(201);

    // default: faktor 1 → PPN 12% penuh
    const before = await s.api("/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju F157",
      taxId: t12.body.id,
      lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    });
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    expect(before.body.taxAmount).toBe("120000.0000");
    expect(before.body.totalReceivable).toBe("1120000.0000");

    const save = await s.api("/module-preferences/tax", { dppFactor: "11/12" }, "PUT");
    expect(save.status, JSON.stringify(save.body)).toBe(200);
    expect(save.body.values.dppFactor).toBe("11/12");

    // 1.000.000 → DPP 916.666,6667 × 12% = 110.000
    const after = await s.api("/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju F157",
      taxId: t12.body.id,
      lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    });
    expect(after.status, JSON.stringify(after.body)).toBe(201);
    expect(after.body.taxAmount).toBe("110000.0000");
    expect(after.body.totalReceivable).toBe("1110000.0000");

    // pembelian juga memakai DPP 11/12
    const pi = await s.api("/purchase-invoices", {
      date: "2026-12-05",
      supplierName: "PT Sumber F157",
      taxId: t12in.body.id,
      lines: [{ description: "Bahan", qty: "2", unitPrice: "500000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.taxAmount).toBe("110000.0000");

    // tarif 11% tidak terpengaruh faktor DPP
    const t11 = await s.api("/taxes", { code: "PPN11-OUT", name: "PPN 11% Keluaran", kind: "PPN_OUT", rate: "11" });
    expect(t11.status, JSON.stringify(t11.body)).toBe(201);
    const inv11 = await s.api("/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju F157",
      taxId: t11.body.id,
      lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    });
    expect(inv11.status, JSON.stringify(inv11.body)).toBe(201);
    expect(inv11.body.taxAmount).toBe("110000.0000");
  });
});
