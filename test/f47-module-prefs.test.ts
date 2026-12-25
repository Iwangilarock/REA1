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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f47${randomUUID()}@example.com`, password: "secret123", companyName: "Prefs Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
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
  if (app) await app.close();
});

describe("F47 module preferences", () => {
  it("exposes defaults, validates account codes, and persists preferences", async () => {
    const s = await setup();
    const initial = await api(s, "/settings");
    expect(initial.status).toBe(200);
    expect(initial.body.defaultSalesAccount).toBe("4100");
    expect(initial.body.defaultPurchaseAccount).toBe("1300");
    expect(initial.body.salesInvoiceMemo).toBe("");
    expect(initial.body.purchaseInvoiceMemo).toBe("");

    const bad = await api(s, "/settings", { defaultSalesAccount: "9999" }, "PUT");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Account code not found: 9999");

    const badPurchase = await api(s, "/settings", { defaultPurchaseAccount: "9998" }, "PUT");
    expect(badPurchase.status).toBe(400);
    expect(badPurchase.body.message).toBe("Account code not found: 9998");

    const put = await api(
      s,
      "/settings",
      {
        defaultSalesAccount: "4200",
        defaultPurchaseAccount: "6200",
        salesInvoiceMemo: "Harga belum termasuk PPN",
        purchaseInvoiceMemo: "Bayar 14 hari",
      },
      "PUT",
    );
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.defaultSalesAccount).toBe("4200");
    expect(put.body.defaultPurchaseAccount).toBe("6200");
    expect(put.body.salesInvoiceMemo).toBe("Harga belum termasuk PPN");
    expect(put.body.purchaseInvoiceMemo).toBe("Bayar 14 hari");

    const after = await api(s, "/settings");
    expect(after.body.defaultSalesAccount).toBe("4200");
    expect(after.body.purchaseInvoiceMemo).toBe("Bayar 14 hari");
  });

  it("applies sales/purchase default account and memo when not supplied", async () => {
    const s = await setup();
    await api(
      s,
      "/settings",
      {
        defaultSalesAccount: "4200",
        defaultPurchaseAccount: "6200",
        salesInvoiceMemo: "Harga belum termasuk PPN",
        purchaseInvoiceMemo: "Bayar 14 hari",
      },
      "PUT",
    );

    const si = await api(s, "/sales-invoices", {
      date: "2026-03-01",
      customerName: "Pelanggan Pref",
      taxAmount: "0",
      lines: [{ description: "Jasa", qty: "1", unitPrice: "500000" }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const sj = await api(s, `/journals/${si.body.journalId}`);
    expect(sj.body.memo).toBe("Harga belum termasuk PPN");
    const slines = sj.body.lines as { code: string; debit: string; credit: string }[];
    expect(slines.find((l) => l.code === "4200")!.credit).toBe("500000.0000");
    expect(slines.some((l) => l.code === "4100")).toBe(false);

    const pi = await api(s, "/purchase-invoices", {
      date: "2026-03-02",
      supplierName: "Supplier Pref",
      taxAmount: "0",
      lines: [{ description: "Sewa", qty: "1", unitPrice: "250000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    const pj = await api(s, `/journals/${pi.body.journalId}`);
    expect(pj.body.memo).toBe("Bayar 14 hari");
    const plines = pj.body.lines as { code: string; debit: string; credit: string }[];
    expect(plines.find((l) => l.code === "6200")!.debit).toBe("250000.0000");
    expect(plines.some((l) => l.code === "1300")).toBe(false);

    const db = await getDb();
    const siRow = await db.query(`SELECT memo FROM sales_invoices WHERE id = $1`, [si.body.id]);
    expect(siRow.rows[0].memo).toBe("Harga belum termasuk PPN");
    const piRow = await db.query(`SELECT memo FROM purchase_invoices WHERE id = $1`, [pi.body.id]);
    expect(piRow.rows[0].memo).toBe("Bayar 14 hari");

    const explicit = await api(s, "/sales-invoices", {
      date: "2026-03-03",
      customerName: "Pelanggan Pref",
      taxAmount: "0",
      memo: "Catatan manual",
      lines: [{ description: "Jasa", qty: "1", unitPrice: "100000" }],
    });
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(201);
    const ej = await api(s, `/journals/${explicit.body.journalId}`);
    expect(ej.body.memo).toBe("Catatan manual");
  });
});
