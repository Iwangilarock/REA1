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
    /* non-json (CSV) */
  }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f128${randomUUID()}@example.com`, password: "secret123", companyName: "Faktur Penjualan Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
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
  if (app) await app.close();
});

describe("F128: laporan Daftar dan Rincian Faktur Penjualan", () => {
  it("menampilkan daftar dan rincian faktur penjualan dengan total", async () => {
    const s = await setup();
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "SI1", name: "Barang Jual", unit: "PCS", sellingPrice: "100" },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const inv1 = await call("/api/v1/sales-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-01",
        customerName: "Pelanggan A",
        lines: [
          { description: "Barang Jual", qty: "2", unitPrice: "100", itemId: item.body.id },
          { description: "Jasa Angkut", qty: "1", unitPrice: "150" },
        ],
      },
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    const inv2 = await call("/api/v1/sales-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-15",
        customerName: "Pelanggan B",
        lines: [{ description: "Barang Jual", qty: "1", unitPrice: "300", itemId: item.body.id }],
      },
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);

    const list = await call("/api/v1/reports/sales-invoices?from=2026-09-01&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.totals.invoices).toBe(2);
    expect(list.body.totals.lines).toBe(3);
    expect(list.body.totals.subtotal).toBe("650.0000");
    expect(list.body.totals.total).toBe("650.0000");
    const first = list.body.rows.find((x: any) => x.customer === "Pelanggan A");
    expect(first).toBeTruthy();
    expect(first.number).toBe(inv1.body.number);
    expect(first.lineCount).toBe(2);
    expect(first.soNumber).toBe("");

    const detail = await call("/api/v1/reports/sales-invoices-detail?from=2026-09-01&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.totals.invoices).toBe(2);
    expect(detail.body.totals.lines).toBe(3);
    expect(detail.body.totals.qty).toBe("4.0000");
    expect(detail.body.totals.amount).toBe("650.0000");
    const itemLine = detail.body.rows.find((x: any) => x.itemCode === "SI1");
    expect(itemLine).toBeTruthy();
    expect(itemLine.itemName).toBe("Barang Jual");
    expect(itemLine.invoiceNumber).toBe(inv1.body.number);

    const csv = await call("/api/v1/reports/export?report=sales-invoices&from=2026-09-01&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csv.status, csv.text.slice(0, 300)).toBe(200);
    expect(csv.text).toContain("Nomor,Tanggal,Pelanggan");
    expect(csv.text).toContain("Pelanggan A");
    const csvDetail = await call("/api/v1/reports/export?report=sales-invoices-detail&from=2026-09-01&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csvDetail.status, csvDetail.text.slice(0, 300)).toBe(200);
    expect(csvDetail.text).toContain("Nomor Faktur,Tanggal,Pelanggan");
    expect(csvDetail.text).toContain("Jasa Angkut");
  });
});
