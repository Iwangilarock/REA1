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
    body: { email: `f132${randomUUID()}@example.com`, password: "secret123", companyName: "F132 Pesanan Penjualan Co" },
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

describe("F132: laporan Daftar dan Rincian Pesanan Penjualan", () => {
  it("menampilkan daftar & rincian pesanan penjualan, total, filter periode, dan CSV", async () => {
    const s = await setup();
    const so1 = await call("/api/v1/sales-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-01",
        customerName: "Pelanggan F132",
        memo: "Pesanan pertama",
        discountAmount: "100",
        lines: [{ description: "Barang A", qty: "10", unitPrice: "100" }],
      },
    });
    expect(so1.status, JSON.stringify(so1.body)).toBe(201);
    const so2 = await call("/api/v1/sales-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-10",
        customerName: "Pelanggan F132 Dua",
        memo: "Pesanan dua baris",
        lines: [
          { description: "Barang B", qty: "5", unitPrice: "200" },
          { description: "Barang C", qty: "2", unitPrice: "150" },
        ],
      },
    });
    expect(so2.status, JSON.stringify(so2.body)).toBe(201);

    const list = await call("/api/v1/reports/sales-orders", { token: s.token, companyId: s.companyId });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.totals.orders).toBe(2);
    expect(list.body.totals.lines).toBe(3);
    expect(list.body.totals.discount).toBe("100.0000");
    expect(list.body.totals.subtotal).toBe("2300.0000");
    expect(list.body.totals.total).toBe("2200.0000");
    const row1 = (list.body.rows as any[]).find((r) => r.number === so1.body.number)!;
    expect(row1.customer).toBe("Pelanggan F132");
    expect(row1.dateDisplay).toBe("2026-09-01");
    expect(row1.status).toBe("DRAFT");
    expect(row1.lineCount).toBe(1);
    expect(row1.discount).toBe("100.0000");
    expect(row1.total).toBe("900.0000");
    const row2 = (list.body.rows as any[]).find((r) => r.number === so2.body.number)!;
    expect(row2.lineCount).toBe(2);
    expect(row2.total).toBe("1300.0000");

    const filtered = await call("/api/v1/reports/sales-orders?from=2026-09-10&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.rows).toHaveLength(1);
    expect(filtered.body.rows[0].number).toBe(so2.body.number);
    expect(filtered.body.totals.total).toBe("1300.0000");

    const detail = await call("/api/v1/reports/sales-orders-detail", { token: s.token, companyId: s.companyId });
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.totals.orders).toBe(2);
    expect(detail.body.totals.lines).toBe(3);
    expect(detail.body.totals.qty).toBe("17.0000");
    expect(detail.body.totals.amount).toBe("2300.0000");
    const d1 = (detail.body.rows as any[]).find((r) => r.orderNumber === so1.body.number)!;
    expect(d1.description).toBe("Barang A");
    expect(d1.qty).toBe("10.0000");
    expect(d1.unitPrice).toBe("100.0000");
    expect(d1.amount).toBe("1000.0000");
    const d2 = (detail.body.rows as any[]).find((r) => r.orderNumber === so2.body.number && r.description === "Barang C")!;
    expect(d2.amount).toBe("300.0000");

    const detailFiltered = await call("/api/v1/reports/sales-orders-detail?from=2026-09-01&to=2026-09-06", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(detailFiltered.status, JSON.stringify(detailFiltered.body)).toBe(200);
    expect(detailFiltered.body.rows).toHaveLength(1);
    expect(detailFiltered.body.rows[0].orderNumber).toBe(so1.body.number);

    const csvList = await call("/api/v1/reports/export?report=sales-orders", { token: s.token, companyId: s.companyId });
    expect(csvList.status, String(csvList.text).slice(0, 200)).toBe(200);
    expect(String(csvList.text).split("\n")[0]).toContain("Nomor,Tanggal,Pelanggan,Status,Penjual");
    const csvDetail = await call("/api/v1/reports/export?report=sales-orders-detail", { token: s.token, companyId: s.companyId });
    expect(csvDetail.status, String(csvDetail.text).slice(0, 200)).toBe(200);
    expect(String(csvDetail.text).split("\n")[0]).toContain("Nomor SO,Tanggal,Pelanggan,Status,Kode Item");
  });
});
