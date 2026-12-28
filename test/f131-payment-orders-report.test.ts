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
    body: { email: `f131${randomUUID()}@example.com`, password: "secret123", companyName: "F131 Perintah Pembayaran Co" },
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

describe("F131: laporan Daftar dan Rincian Perintah Pembayaran", () => {
  it("menampilkan daftar & rincian perintah pembayaran, total, filter periode, dan CSV", async () => {
    const s = await setup();
    const inv1 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-01",
        supplierName: "Pemasok F131",
        lines: [{ description: "Bahan baku", qty: "10", unitPrice: "100" }],
      },
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    const inv2 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-10",
        supplierName: "Pemasok F131 Dua",
        lines: [{ description: "Barang lain", qty: "5", unitPrice: "100" }],
      },
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);

    const po1 = await call("/api/v1/payment-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-05",
        supplierName: "Pemasok F131",
        memo: "Bayar sebagian",
        lines: [{ purchaseInvoiceId: inv1.body.id, amount: "400" }],
      },
    });
    expect(po1.status, JSON.stringify(po1.body)).toBe(201);
    const po2 = await call("/api/v1/payment-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-20",
        supplierName: "Pemasok F131 Campur",
        memo: "Bayar dua faktur",
        lines: [
          { purchaseInvoiceId: inv1.body.id, amount: "100" },
          { purchaseInvoiceId: inv2.body.id, amount: "500" },
        ],
      },
    });
    expect(po2.status, JSON.stringify(po2.body)).toBe(201);

    const list = await call("/api/v1/reports/payment-orders", { token: s.token, companyId: s.companyId });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.totals.orders).toBe(2);
    expect(list.body.totals.lines).toBe(3);
    expect(list.body.totals.total).toBe("1000.0000");
    const row1 = (list.body.rows as any[]).find((r) => r.number === po1.body.number)!;
    expect(row1.supplierName).toBe("Pemasok F131");
    expect(row1.dateDisplay).toBe("2026-09-05");
    expect(row1.status).toBe("OPEN");
    expect(row1.lineCount).toBe(1);
    expect(row1.total).toBe("400.0000");
    const row2 = (list.body.rows as any[]).find((r) => r.number === po2.body.number)!;
    expect(row2.lineCount).toBe(2);
    expect(row2.total).toBe("600.0000");

    const filtered = await call("/api/v1/reports/payment-orders?from=2026-09-10&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.rows).toHaveLength(1);
    expect(filtered.body.rows[0].number).toBe(po2.body.number);
    expect(filtered.body.totals.total).toBe("600.0000");

    const detail = await call("/api/v1/reports/payment-orders-detail", { token: s.token, companyId: s.companyId });
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.totals.orders).toBe(2);
    expect(detail.body.totals.lines).toBe(3);
    expect(detail.body.totals.amount).toBe("1000.0000");
    const d1 = (detail.body.rows as any[]).find((r) => r.orderNumber === po1.body.number)!;
    expect(d1.invoiceNumber).toBe(inv1.body.number);
    expect(d1.invoiceDate).toBe("2026-09-01");
    expect(d1.amount).toBe("400.0000");
    const d2 = (detail.body.rows as any[]).find((r) => r.orderNumber === po2.body.number && r.invoiceNumber === inv2.body.number)!;
    expect(d2.amount).toBe("500.0000");

    const detailFiltered = await call("/api/v1/reports/payment-orders-detail?from=2026-09-01&to=2026-09-06", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(detailFiltered.status, JSON.stringify(detailFiltered.body)).toBe(200);
    expect(detailFiltered.body.rows).toHaveLength(1);
    expect(detailFiltered.body.rows[0].orderNumber).toBe(po1.body.number);

    const csvList = await call("/api/v1/reports/export?report=payment-orders", { token: s.token, companyId: s.companyId });
    expect(csvList.status, String(csvList.text).slice(0, 200)).toBe(200);
    expect(String(csvList.text).split("\n")[0]).toContain("Nomor,Tanggal,Pemasok,Status,Bank");
    const csvDetail = await call("/api/v1/reports/export?report=payment-orders-detail", { token: s.token, companyId: s.companyId });
    expect(csvDetail.status, String(csvDetail.text).slice(0, 200)).toBe(200);
    expect(String(csvDetail.text).split("\n")[0]).toContain("Nomor,Tanggal,Pemasok,Status,Nomor Faktur");
  });
});
