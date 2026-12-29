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
    /* CSV */
  }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f166${randomUUID()}@example.com`, password: "secret123", companyName: "Histori Pembelian Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const banks = await call("/api/v1/bank-accounts", { token: reg.body.token, companyId: reg.body.company.id });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token: reg.body.token as string, companyId: reg.body.company.id as string, bank };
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

describe("F166: laporan Histori Proses Pembelian", () => {
  it("menampilkan rantai permintaan → PO → terima → faktur → bayar", async () => {
    const s = await setup();
    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    expect(wh.status).toBe(201);
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "H1", name: "Barang H1", unit: "PCS", sellingPrice: "200" },
    });
    expect(item.status).toBe(201);

    const prDraft = await call("/api/v1/purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-08-01", requestor: "Gudang", lines: [{ description: "Baut", qty: "2", unitPrice: "50" }] },
    });
    expect(prDraft.status).toBe(201);

    const po = await call("/api/v1/purchase-orders", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-08-02", supplierName: "Pemasok A", lines: [{ description: "Barang H1", qty: "5", unitPrice: "100", itemId: item.body.id }] },
    });
    expect(po.status).toBe(201);
    const conf = await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    expect(conf.status).toBe(201);
    const detail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
    const lineId = (detail.body.lines as any[])[0].id as string;

    const gr = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: { poId: po.body.id, date: "2026-08-03", lines: [{ poLineId: lineId, qty: "5", warehouseId: wh.body.id }] },
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    const pi = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-08-04", supplierName: "Pemasok A", poId: po.body.id, lines: [{ description: "Barang H1", qty: "5", unitPrice: "100", itemId: item.body.id }] },
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);

    const pay = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-08-05", amount: "500" },
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);

    const rep = await call("/api/v1/reports/purchase-process-history", { token: s.token, companyId: s.companyId });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const rows = rep.body.rows as any[];
    expect(rows).toHaveLength(2);

    const reqRow = rows.find((r) => r.docType === "PURCHASE_REQUISITION")!;
    expect(reqRow.number).toBe(prDraft.body.number);
    expect(reqRow.stage).toBe("PERMINTAAN");
    expect(reqRow.date).toBe("2026-08-01");

    const poRow = rows.find((r) => r.docType === "PURCHASE_ORDER")!;
    expect(poRow.number).toBe(po.body.number);
    expect(poRow.supplier).toBe("Pemasok A");
    expect(poRow.stage).toBe("DIBAYAR");
    expect(poRow.receiptCount).toBe(1);
    expect(poRow.lastReceiptDate).toBe("2026-08-03");
    expect(poRow.invoiceCount).toBe(1);
    expect(poRow.invoiceNumber).toBe(pi.body.number);
    expect(poRow.invoiceDate).toBe("2026-08-04");
    expect(poRow.paymentCount).toBe(1);
    expect(poRow.lastPaymentDate).toBe("2026-08-05");
    expect(poRow.paidAmount).toBe("500.0000");
    expect(poRow.requisitionNumber).toBe("");

    expect(rep.body.totals).toEqual({
      documents: 2,
      requisitions: 1,
      orders: 1,
      received: 1,
      invoiced: 1,
      paid: 1,
    });

    const csv = await call("/api/v1/reports/export?report=purchase-process-history", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text.slice(0, 200)).toBe(200);
    expect(csv.text).toContain(po.body.number);
    expect(csv.text).toContain("PURCHASE_REQUISITION");
  });

  it("memfilter periode dan pemasok, tahap PESANAN/DITERIMA/DIFAKTURKAN", async () => {
    const s = await setup();
    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "H2", name: "Barang H2", unit: "PCS", sellingPrice: "200" },
    });
    const mkPo = async (date: string, supplier: string) => {
      const po = await call("/api/v1/purchase-orders", {
        token: s.token,
        companyId: s.companyId,
        body: { date, supplierName: supplier, lines: [{ description: "Barang H2", qty: "4", unitPrice: "100", itemId: item.body.id }] },
      });
      expect(po.status).toBe(201);
      await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
      const d = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
      return { id: po.body.id as string, number: po.body.number as string, lineId: (d.body.lines as any[])[0].id as string };
    };
    const poOrder = await mkPo("2026-09-01", "Pemasok X");
    const poRecv = await mkPo("2026-09-02", "Pemasok Y");
    const poInv = await mkPo("2026-09-03", "Pemasok Y");

    const gr = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: { poId: poRecv.id, date: "2026-09-04", lines: [{ poLineId: poRecv.lineId, qty: "4", warehouseId: wh.body.id }] },
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);
    const grInv = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: { poId: poInv.id, date: "2026-09-04", lines: [{ poLineId: poInv.lineId, qty: "4", warehouseId: wh.body.id }] },
    });
    expect(grInv.status, JSON.stringify(grInv.body)).toBe(201);
    const pi = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-09-05", supplierName: "Pemasok Y", poId: poInv.id, lines: [{ description: "Barang H2", qty: "4", unitPrice: "100", itemId: item.body.id }] },
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);

    const rep = await call("/api/v1/reports/purchase-process-history", { token: s.token, companyId: s.companyId });
    expect(rep.status).toBe(200);
    const byNum = new Map<string, any>((rep.body.rows as any[]).map((r) => [r.number, r]));
    expect(byNum.get(poOrder.number)!.stage).toBe("PESANAN");
    expect(byNum.get(poRecv.number)!.stage).toBe("DITERIMA");
    expect(byNum.get(poInv.number)!.stage).toBe("DIFAKTURKAN");

    const bySupplier = await call("/api/v1/reports/purchase-process-history?supplier=Pemasok%20X", { token: s.token, companyId: s.companyId });
    expect(bySupplier.status).toBe(200);
    expect(bySupplier.body.rows).toHaveLength(1);
    expect(bySupplier.body.rows[0].number).toBe(poOrder.number);

    const byDate = await call("/api/v1/reports/purchase-process-history?from=2026-09-03&to=2026-09-30", { token: s.token, companyId: s.companyId });
    expect(byDate.status).toBe(200);
    expect(byDate.body.rows).toHaveLength(1);
    expect(byDate.body.rows[0].number).toBe(poInv.number);

    const csv = await call("/api/v1/reports/export?report=purchase-process-history&supplier=Pemasok%20X", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text.slice(0, 200)).toBe(200);
    expect(csv.text).toContain(poOrder.number);
    expect(csv.text).not.toContain(poRecv.number);
  });
});
