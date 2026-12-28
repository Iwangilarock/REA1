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
    body: { email: `f127${randomUUID()}@example.com`, password: "secret123", companyName: "Penerimaan Barang Co" },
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

describe("F127: laporan Daftar dan Rincian Penerimaan Barang", () => {
  it("menampilkan daftar dan rincian penerimaan barang terkait PO", async () => {
    const s = await setup();
    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "GR1", name: "Barang Terima", unit: "PCS", sellingPrice: "200" },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const po = await call("/api/v1/purchase-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-08-02",
        supplierName: "Pemasok GR",
        lines: [
          { description: "Barang Terima", qty: "10", unitPrice: "100", itemId: item.body.id },
          { description: "Jasa Pasang", qty: "4", unitPrice: "50" },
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
    const poDetail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
    const poLines = poDetail.body.lines as { id: string; itemId?: string; item_id?: string }[];
    const itemLine = poLines.find((l) => (l.itemId ?? l.item_id) === item.body.id)!;
    const serviceLine = poLines.find((l) => l.id !== itemLine.id)!;

    const gr1 = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: {
        poId: po.body.id,
        date: "2026-08-03",
        memo: "Terima pertama",
        lines: [{ poLineId: itemLine.id, qty: "6", warehouseId: wh.body.id }],
      },
    });
    expect(gr1.status, JSON.stringify(gr1.body)).toBe(201);
    const gr2 = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: {
        poId: po.body.id,
        date: "2026-08-04",
        lines: [
          { poLineId: itemLine.id, qty: "2", warehouseId: wh.body.id },
          { poLineId: serviceLine.id, qty: "2", warehouseId: wh.body.id },
        ],
      },
    });
    expect(gr2.status, JSON.stringify(gr2.body)).toBe(201);

    const list = await call("/api/v1/reports/goods-receipts?from=2026-08-01&to=2026-08-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows).toHaveLength(2);
    expect(list.body.rows[0].number).toBe(gr1.body.number);
    expect(list.body.rows[0].poNumber).toBe(po.body.number);
    expect(list.body.rows[0].supplier).toBe("Pemasok GR");
    expect(list.body.rows[0].status).toBe("POSTED");
    expect(list.body.rows[0].memo).toBe("Terima pertama");
    expect(list.body.rows[0].lineCount).toBe(1);
    expect(list.body.rows[0].receivedQty).toBe("6.0000");
    expect(list.body.rows[0].total).toBe("600.0000");
    expect(list.body.rows[0].date).toBe("2026-08-03");
    expect(list.body.rows[0].dateDisplay).toBe("2026-08-03");
    expect(list.body.rows[1].number).toBe(gr2.body.number);
    expect(list.body.rows[1].lineCount).toBe(2);
    expect(list.body.rows[1].receivedQty).toBe("4.0000");
    expect(list.body.totals.receipts).toBe(2);
    expect(list.body.totals.lines).toBe(3);
    expect(list.body.totals.receivedQty).toBe("10.0000");
    expect(list.body.totals.total).toBe("900.0000");

    const detail = await call("/api/v1/reports/goods-receipts-detail?from=2026-08-01&to=2026-08-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.rows).toHaveLength(3);
    const first = detail.body.rows[0];
    expect(first.receiptNumber).toBe(gr1.body.number);
    expect(first.poNumber).toBe(po.body.number);
    expect(first.supplier).toBe("Pemasok GR");
    expect(first.itemCode).toBe("GR1");
    expect(first.itemName).toBe("Barang Terima");
    expect(first.qty).toBe("6.0000");
    expect(first.unitPrice).toBe("100.0000");
    expect(first.amount).toBe("600.0000");
    const service = (detail.body.rows as any[]).find((r) => r.description === "Jasa Pasang")!;
    expect(service.itemCode).toBe("");
    expect(service.itemName).toBe("Jasa Pasang");
    expect(service.qty).toBe("2.0000");
    expect(service.unitPrice).toBe("50.0000");
    expect(service.amount).toBe("100.0000");
    expect(detail.body.totals.receipts).toBe(2);
    expect(detail.body.totals.lines).toBe(3);
    expect(detail.body.totals.qty).toBe("10.0000");
    expect(detail.body.totals.amount).toBe("900.0000");

    const csv = await call("/api/v1/reports/export?report=goods-receipts&from=2026-08-01&to=2026-08-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csv.status, csv.text.slice(0, 200)).toBe(200);
    expect(csv.text).toContain("Nomor,Tanggal,No PO,Pemasok,Status,Jumlah Baris,Qty Terima,Total,Memo");
    expect(csv.text).toContain(gr1.body.number);

    const csvDetail = await call("/api/v1/reports/export?report=goods-receipts-detail&from=2026-08-01&to=2026-08-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csvDetail.status, csvDetail.text.slice(0, 200)).toBe(200);
    expect(csvDetail.text).toContain("Nomor Penerimaan,Tanggal,No PO,Pemasok,Status,Kode Item,Nama Item,Qty,Harga Satuan,Jumlah");
    expect(csvDetail.text).toContain("GR1");
  });

  it("memfilter daftar dan rincian berdasarkan periode", async () => {
    const s = await setup();
    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "GR2", name: "Barang Periode", unit: "PCS", sellingPrice: "200" },
    });
    const mkGr = async (poDate: string, grDate: string) => {
      const po = await call("/api/v1/purchase-orders", {
        token: s.token,
        companyId: s.companyId,
        body: { date: poDate, supplierName: "Pemasok Periode", lines: [{ description: "Barang Periode", qty: "5", unitPrice: "100", itemId: item.body.id }] },
      });
      expect(po.status).toBe(201);
      await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
      const detail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
      const lineId = (detail.body.lines as any[])[0].id as string;
      const gr = await call("/api/v1/goods-receipts", {
        token: s.token,
        companyId: s.companyId,
        body: { poId: po.body.id, date: grDate, lines: [{ poLineId: lineId, qty: "5", warehouseId: wh.body.id }] },
      });
      expect(gr.status, JSON.stringify(gr.body)).toBe(201);
      return gr.body.number as string;
    };
    const augNo = await mkGr("2026-08-01", "2026-08-10");
    const sepNo = await mkGr("2026-09-01", "2026-09-10");

    const all = await call("/api/v1/reports/goods-receipts", { token: s.token, companyId: s.companyId });
    expect(all.status).toBe(200);
    const allNumbers = (all.body.rows as any[]).map((r) => r.number);
    expect(allNumbers).toContain(augNo);
    expect(allNumbers).toContain(sepNo);

    const sep = await call("/api/v1/reports/goods-receipts?from=2026-09-01&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(sep.status).toBe(200);
    expect(sep.body.rows).toHaveLength(1);
    expect(sep.body.rows[0].number).toBe(sepNo);
    expect(sep.body.totals.receivedQty).toBe("5.0000");

    const sepDetail = await call("/api/v1/reports/goods-receipts-detail?from=2026-09-01&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(sepDetail.status).toBe(200);
    expect(sepDetail.body.rows).toHaveLength(1);
    expect(sepDetail.body.rows[0].receiptNumber).toBe(sepNo);
    expect(sepDetail.body.rows[0].itemCode).toBe("GR2");

    const bad = await call("/api/v1/reports/goods-receipts?from=2026-13-01", { token: s.token, companyId: s.companyId });
    expect(bad.status).toBe(400);
  });
});
