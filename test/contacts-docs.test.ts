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

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body, text };
}

interface Ctx {
  api: (path: string, opts?: { body?: unknown; method?: string }) => Promise<{ status: number; body: any; text: string }>;
  customer: { id: string; name: string };
  supplier: { id: string; name: string };
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `cd${randomUUID()}@example.com`, password: "secret123", companyName: "Contacts Docs Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  const c = await api("/contacts", { body: { type: "CUSTOMER", code: "C1", name: "PT Pelanggan Uji" } });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const s = await api("/contacts", { body: { type: "SUPPLIER", code: "S1", name: "PT Supplier Uji" } });
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  return { api, customer: c.body, supplier: s.body };
}

const line = [{ description: "Jasa", qty: 1, unitPrice: 100000 }];

beforeAll(async () => {
  const mod = await NestFactory.create(AppModule, { logger: false });
  mod.useGlobalFilters(new DomainErrorFilter());
  await mod.init();
  await mod.listen(0, "127.0.0.1");
  app = mod;
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F24 #1 contacts master dipakai dokumen", () => {
  it("SO + SI resolve customer name from contactId", async () => {
    const s = await setup();
    const so = await s.api("/sales-orders", {
      body: { date: "2026-02-01", contactId: s.customer.id, lines: line },
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    expect(so.body.customerName).toBe("PT Pelanggan Uji");
    expect(so.body.contactId).toBe(s.customer.id);
    const soList = await s.api("/sales-orders");
    expect(soList.body.data.find((x: any) => x.id === so.body.id).contact_id).toBe(s.customer.id);

    const si = await s.api("/sales-invoices", {
      body: { date: "2026-02-02", contactId: s.customer.id, lines: line },
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    expect(si.body.customerName).toBe("PT Pelanggan Uji");
    expect(si.body.contactId).toBe(s.customer.id);
    const siList = await s.api("/sales-invoices");
    const row = siList.body.data.find((x: any) => x.id === si.body.id);
    expect(row.contact_id).toBe(s.customer.id);
    expect(row.customer_name).toBe("PT Pelanggan Uji");
  });

  it("PO + PI resolve supplier name from contactId", async () => {
    const s = await setup();
    const po = await s.api("/purchase-orders", {
      body: { date: "2026-02-01", contactId: s.supplier.id, lines: line },
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    expect(po.body.supplierName).toBe("PT Supplier Uji");
    expect(po.body.contactId).toBe(s.supplier.id);
    const poList = await s.api("/purchase-orders");
    expect(poList.body.data.find((x: any) => x.id === po.body.id).contact_id).toBe(s.supplier.id);

    const pi = await s.api("/purchase-invoices", {
      body: { date: "2026-02-02", contactId: s.supplier.id, lines: line },
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.supplierName).toBe("PT Supplier Uji");
    expect(pi.body.contactId).toBe(s.supplier.id);
    const piList = await s.api("/purchase-invoices");
    const row = piList.body.data.find((x: any) => x.id === pi.body.id);
    expect(row.contact_id).toBe(s.supplier.id);
    expect(row.supplier_name).toBe("PT Supplier Uji");
  });

  it("validates contact type and existence; free text still works", async () => {
    const s = await setup();
    const wrongType = await s.api("/sales-orders", {
      body: { date: "2026-02-01", contactId: s.supplier.id, lines: line },
    });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.message).toContain("CUSTOMER");

    const wrongSupplier = await s.api("/purchase-orders", {
      body: { date: "2026-02-01", contactId: s.customer.id, lines: line },
    });
    expect(wrongSupplier.status).toBe(400);

    const missing = await s.api("/sales-orders", {
      body: { date: "2026-02-01", contactId: randomUUID(), lines: line },
    });
    expect(missing.status).toBe(404);

    const manual = await s.api("/sales-orders", {
      body: { date: "2026-02-01", customerName: "Pelanggan Manual", lines: line },
    });
    expect(manual.status, JSON.stringify(manual.body)).toBe(201);
    expect(manual.body.customerName).toBe("Pelanggan Manual");
    expect(manual.body.contactId).toBeNull();

    const noName = await s.api("/sales-orders", { body: { date: "2026-02-01", lines: line } });
    expect(noName.status).toBe(400);
  });

  it("update draft SO/PO can attach contactId and rename", async () => {
    const s = await setup();
    const so = await s.api("/sales-orders", {
      body: { date: "2026-02-01", customerName: "Lama", lines: line },
    });
    const upd = await s.api(`/sales-orders/${so.body.id}`, {
      method: "PATCH",
      body: { contactId: s.customer.id },
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.customer_name ?? upd.body.customerName).toBe("PT Pelanggan Uji");
    expect(upd.body.contact_id ?? upd.body.contactId).toBe(s.customer.id);

    const po = await s.api("/purchase-orders", {
      body: { date: "2026-02-01", supplierName: "Lama", lines: line },
    });
    const updPo = await s.api(`/purchase-orders/${po.body.id}`, {
      method: "PATCH",
      body: { contactId: s.supplier.id },
    });
    expect(updPo.status, JSON.stringify(updPo.body)).toBe(200);
    expect(updPo.body.supplier_name ?? updPo.body.supplierName).toBe("PT Supplier Uji");
    expect(updPo.body.contact_id ?? updPo.body.contactId).toBe(s.supplier.id);
  });
});
