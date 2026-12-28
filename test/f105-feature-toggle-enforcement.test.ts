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
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; itemId: string }
let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f105-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F105 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const s: Ctx = { token: reg.body.token, companyId: reg.body.company.id, itemId: "" };
  const item = await api(s, "/items", { code: "BRG-105", name: "Barang F105", unit: "PCS", sellingPrice: "100000" });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  s.itemId = item.body.id;
  return s;
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F105 penegakan toggle fitur bisnis", () => {
  it("menolak transaksi modul yang dinonaktifkan dan kembali menerima setelah diaktifkan", async () => {
    const s = await setup();
    const off = await api(s, "/module-preferences/general", {
      salesEnabled: false, purchaseEnabled: false, inventoryEnabled: false, payrollEnabled: false, taxEnabled: false,
    }, "PUT");
    expect(off.status, JSON.stringify(off.body)).toBe(200);

    const inv = await api(s, "/sales-invoices", {
      date: "2026-03-01", customerName: "PT Pelanggan F105",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "100000" }],
    });
    expect(inv.status).toBe(403);
    expect(inv.body.message).toBe("Module sales is disabled");

    const so = await api(s, "/sales-orders", {
      date: "2026-03-01", customerName: "PT Pelanggan F105",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "100000" }],
    });
    expect(so.status).toBe(403);

    const po = await api(s, "/purchase-orders", {
      date: "2026-03-01", supplierName: "CV Pemasok F105",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "80000" }],
    });
    expect(po.status).toBe(403);
    expect(po.body.message).toBe("Module purchase is disabled");

    const adj = await api(s, "/item-adjustments", { itemId: s.itemId, date: "2026-03-01", qty: 1, unitCost: "80000" });
    expect(adj.status).toBe(403);
    expect(adj.body.message).toBe("Module inventory is disabled");

    const emp = await api(s, "/employees", { name: "Karyawan F105" });
    expect(emp.status).toBe(403);
    expect(emp.body.message).toBe("Module payroll is disabled");

    const tax = await api(s, "/taxes", { code: "PPN-OUT", name: "PPN Keluaran", kind: "PPN_OUT", rate: 11 });
    expect(tax.status).toBe(403);
    expect(tax.body.message).toBe("Module tax is disabled");

    const on = await api(s, "/module-preferences/general", { salesEnabled: true }, "PUT");
    expect(on.status).toBe(200);
    const invOk = await api(s, "/sales-invoices", {
      date: "2026-03-01", customerName: "PT Pelanggan F105",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "100000" }],
    });
    expect(invOk.status, JSON.stringify(invOk.body)).toBe(201);

    const poStillOff = await api(s, "/purchase-orders", {
      date: "2026-03-01", supplierName: "CV Pemasok F105",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "80000" }],
    });
    expect(poStillOff.status).toBe(403);
  });
});
