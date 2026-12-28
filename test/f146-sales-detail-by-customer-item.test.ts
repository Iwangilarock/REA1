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
    body: { email: `f146-${randomUUID()}@example.com`, password: "secret123", companyName: "F146 Co" },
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

describe("F146 rincian penjualan per pelanggan & per barang", () => {
  it("baris rinci per pelanggan/barang, ringkasan porsi, filter, CSV", async () => {
    const s = await setup();
    const itemA = await call("/api/v1/items", {
      token: s.token, companyId: s.companyId,
      body: { code: "A1", name: "Barang A", unit: "PCS", sellingPrice: "100" },
    });
    expect(itemA.status, JSON.stringify(itemA.body)).toBe(201);
    const itemB = await call("/api/v1/items", {
      token: s.token, companyId: s.companyId,
      body: { code: "B1", name: "Barang B", unit: "PCS", sellingPrice: "50" },
    });
    expect(itemB.status, JSON.stringify(itemB.body)).toBe(201);

    const inv1 = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: {
        date: "2026-09-01", customerName: "Pelanggan A",
        lines: [
          { description: "Barang A", qty: "2", unitPrice: "100", itemId: itemA.body.id },
          { description: "Barang B", qty: "1", unitPrice: "50", itemId: itemB.body.id },
        ],
      },
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    const inv2 = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: {
        date: "2026-09-15", customerName: "Pelanggan B",
        lines: [{ description: "Barang A", qty: "3", unitPrice: "100", itemId: itemA.body.id }],
      },
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    const inv3 = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: {
        date: "2026-10-05", customerName: "Pelanggan A",
        lines: [{ description: "Barang B", qty: "10", unitPrice: "50", itemId: itemB.body.id }],
      },
    });
    expect(inv3.status, JSON.stringify(inv3.body)).toBe(201);

    // per pelanggan (periode September)
    const bc = await call("/api/v1/reports/sales-detail-by-customer?from=2026-09-01&to=2026-09-30", {
      token: s.token, companyId: s.companyId,
    });
    expect(bc.status, JSON.stringify(bc.body)).toBe(200);
    expect(bc.body.rows.length).toBe(3);
    expect(bc.body.totals).toMatchObject({ customers: 2, invoices: 2, lines: 3, qty: "6.0000", amount: "550.0000" });
    const pa = bc.body.byCustomer.find((x: any) => x.customer === "Pelanggan A");
    expect(pa).toMatchObject({ customer: "Pelanggan A", invoices: 1, lines: 2, qty: "3.0000", amount: "250.0000", percent: "45.45" });
    const pb = bc.body.byCustomer.find((x: any) => x.customer === "Pelanggan B");
    expect(pb).toMatchObject({ invoices: 1, lines: 1, qty: "3.0000", amount: "300.0000", percent: "54.54" });
    // urut nilai terbesar
    expect(bc.body.byCustomer[0].customer).toBe("Pelanggan B");
    const rowA = bc.body.rows.find((x: any) => x.customer === "Pelanggan A" && x.itemCode === "A1");
    expect(rowA).toMatchObject({ invoiceNumber: inv1.body.number, date: "2026-09-01", itemName: "Barang A", qty: "2.0000", unitPrice: "100.0000", amount: "200.0000" });
    // faktur Oktober tidak masuk periode
    expect(bc.body.rows.some((x: any) => x.date === "2026-10-05")).toBe(false);

    // filter pelanggan
    const bcA = await call("/api/v1/reports/sales-detail-by-customer?from=2026-09-01&to=2026-10-31&customer=Pelanggan%20A", {
      token: s.token, companyId: s.companyId,
    });
    expect(bcA.status, JSON.stringify(bcA.body)).toBe(200);
    expect(bcA.body.rows.length).toBe(3);
    expect(bcA.body.totals.customers).toBe(1);
    expect(bcA.body.totals.amount).toBe("750.0000");
    expect(bcA.body.totals.invoices).toBe(2);

    // per barang (periode September)
    const bi = await call("/api/v1/reports/sales-detail-by-item?from=2026-09-01&to=2026-09-30", {
      token: s.token, companyId: s.companyId,
    });
    expect(bi.status, JSON.stringify(bi.body)).toBe(200);
    expect(bi.body.rows.length).toBe(3);
    expect(bi.body.totals).toMatchObject({ items: 2, invoices: 2, lines: 3, qty: "6.0000", amount: "550.0000" });
    expect(bi.body.byItem[0]).toMatchObject({ itemCode: "A1", itemName: "Barang A", invoices: 2, qty: "5.0000", amount: "500.0000", percent: "90.90" });
    expect(bi.body.byItem[1]).toMatchObject({ itemCode: "B1", itemName: "Barang B", invoices: 1, qty: "1.0000", amount: "50.0000", percent: "9.09" });
    expect(bi.body.rows[0].itemCode).toBe("A1");

    // filter barang
    const biB = await call(`/api/v1/reports/sales-detail-by-item?from=2026-09-01&to=2026-10-31&itemId=${itemB.body.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(biB.status, JSON.stringify(biB.body)).toBe(200);
    expect(biB.body.rows.length).toBe(2);
    expect(biB.body.totals).toMatchObject({ items: 1, invoices: 2, qty: "11.0000", amount: "550.0000" });

    // validasi tanggal
    const bad = await call("/api/v1/reports/sales-detail-by-customer?from=2026-13-01", { token: s.token, companyId: s.companyId });
    expect(bad.status).toBe(400);

    // CSV
    const csvC = await call("/api/v1/reports/export?report=sales-detail-by-customer&from=2026-09-01&to=2026-09-30", {
      token: s.token, companyId: s.companyId,
    });
    expect(csvC.status, csvC.text).toBe(200);
    expect(csvC.text).toContain("Pelanggan,No Faktur,Tanggal,Kode Barang,Nama Barang");
    expect(csvC.text).toContain("Pelanggan A");
    expect(csvC.text).toContain("Barang B");

    const csvI = await call("/api/v1/reports/export?report=sales-detail-by-item&from=2026-09-01&to=2026-09-30", {
      token: s.token, companyId: s.companyId,
    });
    expect(csvI.status, csvI.text).toBe(200);
    expect(csvI.text).toContain("Kode Barang,Nama Barang,No Faktur,Tanggal,Pelanggan");
    expect(csvI.text).toContain("A1,Barang A");
  });
});
