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
    body: { email: `f126${randomUUID()}@example.com`, password: "secret123", companyName: "Pembelian Belum Proses Co" },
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

describe("F126: laporan Pesanan Pembelian Belum Proses", () => {
  it("menghitung qty pesan vs qty terima dan sisa per PO dan per baris", async () => {
    const s = await setup();
    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "PO1", name: "Barang PO", unit: "PCS", sellingPrice: "200" },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const po = await call("/api/v1/purchase-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-05-02",
        supplierName: "Pemasok A",
        lines: [
          { description: "Barang PO", qty: "10", unitPrice: "100", itemId: item.body.id },
          { description: "Lain", qty: "4", unitPrice: "50" },
        ],
      },
    });
    expect(po.status).toBe(201);
    const confirm = await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(confirm.status).toBe(201);
    const detail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
    const lines = detail.body.lines as { id: string; itemId?: string; item_id?: string }[];
    const lineItem = lines.find((l) => (l.itemId ?? l.item_id) === item.body.id)!;

    const gr = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: {
        poId: po.body.id,
        date: "2026-05-03",
        lines: [{ poLineId: lineItem.id, qty: "6", warehouseId: wh.body.id }],
      },
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    const list = await call("/api/v1/reports/unprocessed-purchase-orders?from=2026-05-01&to=2026-05-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows).toHaveLength(1);
    expect(list.body.rows[0].number).toBe(po.body.number);
    expect(list.body.rows[0].supplier).toBe("Pemasok A");
    expect(list.body.rows[0].date).toBe("2026-05-02");
    expect(list.body.rows[0].dateDisplay).toBe("2026-05-02");
    expect(list.body.rows[0].orderedQty).toBe("14.0000");
    expect(list.body.rows[0].receivedQty).toBe("6.0000");
    expect(list.body.rows[0].remainingQty).toBe("8.0000");
    expect(list.body.totals.remainingQty).toBe("8.0000");

    const qty = await call("/api/v1/reports/unprocessed-purchase-qty?from=2026-05-01&to=2026-05-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(qty.status, JSON.stringify(qty.body)).toBe(200);
    const itemRow = (qty.body.rows as any[]).find((r) => r.poLineId === lineItem.id)!;
    expect(itemRow.itemCode).toBe("PO1");
    expect(itemRow.orderedQty).toBe("10.0000");
    expect(itemRow.receivedQty).toBe("6.0000");
    expect(itemRow.remainingQty).toBe("4.0000");
    expect(qty.body.rows).toHaveLength(2);
    expect(qty.body.totals.remainingQty).toBe("8.0000");
  });

  it("mengecualikan PO yang sudah difakturkan dan memfilter periode", async () => {
    const s = await setup();
    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "PO2", name: "Barang PO2", unit: "PCS", sellingPrice: "200" },
    });
    const mkPo = async (date: string) => {
      const po = await call("/api/v1/purchase-orders", {
        token: s.token,
        companyId: s.companyId,
        body: { date, supplierName: "Pemasok B", lines: [{ description: "Barang PO2", qty: "5", unitPrice: "100", itemId: item.body.id }] },
      });
      expect(po.status).toBe(201);
      await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
      const detail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
      return { id: po.body.id as string, number: po.body.number as string, lineId: (detail.body.lines as any[])[0].id as string };
    };
    const poBilled = await mkPo("2026-06-01");
    const poOpen = await mkPo("2026-07-05");

    const gr = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: { poId: poBilled.id, date: "2026-06-02", lines: [{ poLineId: poBilled.lineId, qty: "5", warehouseId: wh.body.id }] },
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);
    const pi = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-06-03", supplierName: "Pemasok B", poId: poBilled.id, lines: [{ description: "Barang PO2", qty: "5", unitPrice: "100", itemId: item.body.id }] },
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);

    const all = await call("/api/v1/reports/unprocessed-purchase-orders", { token: s.token, companyId: s.companyId });
    expect(all.status).toBe(200);
    const numbers = (all.body.rows as any[]).map((r) => r.number);
    expect(numbers).toContain(poOpen.number);
    expect(numbers).not.toContain(poBilled.number);

    const july = await call("/api/v1/reports/unprocessed-purchase-orders?from=2026-07-01&to=2026-07-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(july.body.rows).toHaveLength(1);
    expect(july.body.rows[0].number).toBe(poOpen.number);
    expect(july.body.rows[0].remainingQty).toBe("5.0000");

    const csv = await call("/api/v1/reports/export?report=unprocessed-purchase-orders&from=2026-07-01&to=2026-07-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csv.status, csv.text.slice(0, 200)).toBe(200);
    expect(csv.text).toContain(poOpen.number);
    const csvQty = await call("/api/v1/reports/export?report=unprocessed-purchase-qty", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csvQty.status, csvQty.text.slice(0, 200)).toBe(200);
    expect(csvQty.text).toContain("PO2");
  });
});
