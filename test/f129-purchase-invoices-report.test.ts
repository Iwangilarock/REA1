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
    body: { email: `f129${randomUUID()}@example.com`, password: "secret123", companyName: "Faktur Pembelian Report Co" },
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

describe("F129: laporan Daftar dan Rincian Faktur Pembelian", () => {
  it("menampilkan daftar dan rincian faktur pembelian beserta total dan CSV", async () => {
    const s = await setup();
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "PB1", name: "Barang PB", unit: "PCS", sellingPrice: "300" },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const po = await call("/api/v1/purchase-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-01",
        supplierName: "Pemasok PB",
        lines: [{ description: "Barang PB", qty: "10", unitPrice: "100", itemId: item.body.id }],
      },
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    const poDetail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
    const poLine = (poDetail.body.lines as any[])[0];
    const gr = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: { poId: po.body.id, date: "2026-09-01", lines: [{ poLineId: poLine.id, qty: "5", warehouseId: wh.body.id }] },
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    const inv1 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-02",
        supplierName: "Pemasok PB",
        poId: po.body.id,
        taxAmount: "50",
        lines: [
          { description: "Barang PB", qty: "4", unitPrice: "100", itemId: item.body.id },
          { description: "Jasa Angkut", qty: "1", unitPrice: "100" },
        ],
      },
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);

    const inv2 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-15",
        supplierName: "Pemasok PB Dua",
        lines: [{ description: "Barang PB", qty: "2", unitPrice: "50", itemId: item.body.id }],
      },
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);

    const all = await call("/api/v1/reports/purchase-invoices", { token: s.token, companyId: s.companyId });
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.totals.invoices).toBe(2);
    expect(all.body.totals.lines).toBe(3);
    expect(all.body.totals.subtotal).toBe("600.0000");
    expect(all.body.totals.tax).toBe("50.0000");
    expect(all.body.totals.total).toBe("650.0000");
    const r1 = (all.body.rows as any[]).find((r) => r.number === inv1.body.number)!;
    expect(r1.supplier).toBe("Pemasok PB");
    expect(r1.poNumber).toBe(po.body.number);
    expect(r1.dateDisplay).toBe("2026-09-02");
    expect(r1.lineCount).toBe(2);
    expect(r1.subtotal).toBe("500.0000");
    expect(r1.total).toBe("550.0000");

    const sep = await call("/api/v1/reports/purchase-invoices?from=2026-09-01&to=2026-09-10", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(sep.status, JSON.stringify(sep.body)).toBe(200);
    expect(sep.body.rows).toHaveLength(1);
    expect(sep.body.rows[0].number).toBe(inv1.body.number);

    const detail = await call("/api/v1/reports/purchase-invoices-detail", { token: s.token, companyId: s.companyId });
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.totals.invoices).toBe(2);
    expect(detail.body.totals.lines).toBe(3);
    expect(detail.body.totals.qty).toBe("7.0000");
    expect(detail.body.totals.amount).toBe("600.0000");
    const itemLine = (detail.body.rows as any[]).find((r) => r.itemCode === "PB1")!;
    expect(itemLine.itemName).toBe("Barang PB");
    expect(itemLine.qty).toBe("4.0000");
    expect(itemLine.unitPrice).toBe("100.0000");

    const csv = await call("/api/v1/reports/export?report=purchase-invoices", { token: s.token, companyId: s.companyId });
    expect(csv.status, String(csv.text).slice(0, 200)).toBe(200);
    expect(String(csv.text).split("\n")[0]).toContain("Nomor,Tanggal,Pemasok");

    const csvDetail = await call("/api/v1/reports/export?report=purchase-invoices-detail", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csvDetail.status, String(csvDetail.text).slice(0, 200)).toBe(200);
    expect(String(csvDetail.text).split("\n")[0]).toContain("Nomor Faktur,Tanggal,Pemasok");
  });
});
