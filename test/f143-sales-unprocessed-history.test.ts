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
    body: { email: `f143-${randomUUID()}@example.com`, password: "secret123", companyName: "F143 Co" },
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

describe("F143 laporan penawaran & pesanan penjualan belum proses", () => {
  it("dokumen, per pelanggan, per barang, histori, CSV", async () => {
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

    // QT1 -> ACCEPTED -> CONVERTED menjadi SO1
    const q1 = await call("/api/v1/quotations", {
      token: s.token, companyId: s.companyId,
      body: {
        date: "2026-03-01", customerName: "PT Satu", memo: "penawaran satu",
        lines: [
          { description: "Jasa Pasang", qty: "1", unitPrice: "1000" },
        ],
      },
    });
    expect(q1.status, JSON.stringify(q1.body)).toBe(201);
    expect((await call(`/api/v1/quotations/${q1.body.id}/accept`, { token: s.token, companyId: s.companyId, method: "POST" })).status).toBeLessThan(300);
    const conv = await call(`/api/v1/quotations/${q1.body.id}/convert`, { token: s.token, companyId: s.companyId, method: "POST" });
    expect(conv.status, JSON.stringify(conv.body)).toBeLessThan(300);
    const so1Id = conv.body.salesOrderId;
    expect(so1Id).toBeTruthy();

    // SO2 DRAFT langsung (belum difakturkan)
    const so2 = await call("/api/v1/sales-orders", {
      token: s.token, companyId: s.companyId,
      body: {
        date: "2026-03-05", customerName: "PT Dua", memo: "pesanan dua",
        lines: [{ description: "Barang A", qty: "5", unitPrice: "100", itemId: itemA.body.id }],
      },
    });
    expect(so2.status, JSON.stringify(so2.body)).toBe(201);

    // QT2 masih DRAFT
    const q2 = await call("/api/v1/quotations", {
      token: s.token, companyId: s.companyId,
      body: {
        date: "2026-03-06", customerName: "PT Tiga",
        lines: [{ description: "Barang B", qty: "7", unitPrice: "50", itemId: itemB.body.id }],
      },
    });
    expect(q2.status, JSON.stringify(q2.body)).toBe(201);

    // pengiriman + faktur untuk SO1 -> SO1 keluar dari daftar belum proses
    const conf1 = await call(`/api/v1/sales-orders/${so1Id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    expect(conf1.status, JSON.stringify(conf1.body)).toBeLessThan(300);
    const so1Detail = await call(`/api/v1/sales-orders/${so1Id}`, { token: s.token, companyId: s.companyId });
    expect(so1Detail.status, JSON.stringify(so1Detail.body)).toBe(200);
    const so1Line = so1Detail.body.lines[0];
    const doRes = await call("/api/v1/deliveries", {
      token: s.token, companyId: s.companyId,
      body: { soId: so1Id, date: "2026-03-03", lines: [{ soLineId: so1Line.id, qty: "1" }] },
    });
    expect(doRes.status, JSON.stringify(doRes.body)).toBe(201);
    const si = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: {
        date: "2026-03-04", customerName: "PT Satu", soId: so1Id,
        lines: [{ description: "Jasa Pasang", qty: "1", unitPrice: "1000" }],
      },
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);

    // dokumen belum proses: SO2 + QT2 saja
    const docs = await call("/api/v1/reports/sales-unprocessed-documents", { token: s.token, companyId: s.companyId });
    expect(docs.status, JSON.stringify(docs.body)).toBe(200);
    const nums = docs.body.rows.map((x: any) => x.docType + ":" + x.number).sort();
    expect(nums.length).toBe(2);
    expect(nums.some((n: string) => n.startsWith("SALES_ORDER:"))).toBe(true);
    expect(nums.some((n: string) => n.startsWith("QUOTATION:"))).toBe(true);
    expect(docs.body.totals.documents).toBe(2);
    expect(docs.body.totals.total).toBe("850.0000");

    // filter customer
    const docsTiga = await call("/api/v1/reports/sales-unprocessed-documents?customer=PT%20Tiga", { token: s.token, companyId: s.companyId });
    expect(docsTiga.body.rows.length).toBe(1);
    expect(docsTiga.body.rows[0].docType).toBe("QUOTATION");

    // per pelanggan
    const byCust = await call("/api/v1/reports/sales-unprocessed-by-customer", { token: s.token, companyId: s.companyId });
    expect(byCust.status, JSON.stringify(byCust.body)).toBe(200);
    const dua = byCust.body.rows.find((x: any) => x.customer === "PT Dua");
    const tiga = byCust.body.rows.find((x: any) => x.customer === "PT Tiga");
    expect(dua.orderCount).toBe(1);
    expect(dua.orderTotal).toBe("500.0000");
    expect(tiga.quotationCount).toBe(1);
    expect(tiga.quotationTotal).toBe("350.0000");

    // per barang: Barang A qty 5 (SO2), Barang B qty 7 (QT2)
    const byItem = await call("/api/v1/reports/sales-unprocessed-by-item", { token: s.token, companyId: s.companyId });
    expect(byItem.status, JSON.stringify(byItem.body)).toBe(200);
    const a = byItem.body.rows.find((x: any) => x.itemCode === "A1");
    const b = byItem.body.rows.find((x: any) => x.itemCode === "B1");
    expect(a.orderQty).toBe("5.0000");
    expect(a.quotationQty).toBe("0.0000");
    expect(a.totalAmount).toBe("500.0000");
    expect(b.quotationQty).toBe("7.0000");
    expect(b.totalAmount).toBe("350.0000");

    // histori proses: SO1 DIFAKTURKAN (ada penawaran), SO2 PESANAN, QT2 PENAWARAN
    const hist = await call("/api/v1/reports/sales-process-history", { token: s.token, companyId: s.companyId });
    expect(hist.status, JSON.stringify(hist.body)).toBe(200);
    const hSo1 = hist.body.rows.find((x: any) => x.docType === "SALES_ORDER" && x.id === so1Id);
    expect(hSo1.stage).toBe("DIFAKTURKAN");
    expect(hSo1.quotationNumber).toBe(q1.body.number);
    expect(hSo1.invoiceCount).toBe(1);
    expect(hSo1.deliveryCount).toBe(1);
    const hSo2 = hist.body.rows.find((x: any) => x.docType === "SALES_ORDER" && x.number === so2.body.number);
    expect(hSo2.stage).toBe("PESANAN");
    const hQ2 = hist.body.rows.find((x: any) => x.docType === "QUOTATION" && x.number === q2.body.number);
    expect(hQ2.stage).toBe("PENAWARAN");
    expect(hist.body.rows.some((x: any) => x.number === q1.body.number && x.docType === "QUOTATION")).toBe(false);

    // CSV
    for (const rep of ["sales-unprocessed-documents", "sales-unprocessed-by-customer", "sales-unprocessed-by-item", "sales-process-history"]) {
      const csv = await call(`/api/v1/reports/export?report=${rep}&from=2026-03-01&to=2026-03-31`, { token: s.token, companyId: s.companyId });
      expect(csv.status, rep + " " + csv.text.slice(0, 200)).toBe(200);
      expect(csv.headers.get("content-type") || "").toContain("csv");
    }
  });
});
