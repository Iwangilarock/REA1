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
    body: { email: `f122${randomUUID()}@example.com`, password: "secret123", companyName: "Merek Report Co" },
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

describe("F122: laporan Penjualan per Merek", () => {
  it("mengelompokkan qty, pendapatan, HPP, laba, porsi per merek", async () => {
    const s = await setup();
    const brand = await call("/api/v1/brands", { token: s.token, companyId: s.companyId, body: { name: "Danfoss" } });
    expect(brand.status, JSON.stringify(brand.body)).toBe(201);

    const mkItem = (code: string, sellingPrice: string, extra: Record<string, unknown> = {}) =>
      call("/api/v1/items", {
        token: s.token,
        companyId: s.companyId,
        body: { code, name: `Barang ${code}`, unit: "PCS", sellingPrice, ...extra },
      });
    const itemA = await mkItem("A1", "200", { brandId: brand.body.id });
    const itemB = await mkItem("B1", "150", { brand: "Merek Bebas" });
    const itemC = await mkItem("C1", "200");
    expect(itemA.status, JSON.stringify(itemA.body)).toBe(201);
    expect(itemB.status, JSON.stringify(itemB.body)).toBe(201);
    expect(itemC.status, JSON.stringify(itemC.body)).toBe(201);
    expect(itemB.body.brandId).toBeNull();
    expect(itemC.body.brandName).toBe("");

    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);

    const po = await call("/api/v1/purchase-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-04-01",
        supplierName: "Supplier A",
        lines: [
          { description: "A", qty: "10", unitPrice: "100", itemId: itemA.body.id },
          { description: "B", qty: "10", unitPrice: "150", itemId: itemB.body.id },
          { description: "C", qty: "10", unitPrice: "200", itemId: itemC.body.id },
        ],
      },
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    const poDetail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
    const poLines = poDetail.body.lines as { id: string }[];
    const gr = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: {
        poId: po.body.id,
        date: "2026-04-02",
        lines: poLines.map((l) => ({ poLineId: l.id, qty: "10", warehouseId: wh.body.id })),
      },
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    const so = await call("/api/v1/sales-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-04-05",
        customerName: "Pelanggan A",
        lines: [
          { description: "A", qty: "4", unitPrice: "200", itemId: itemA.body.id },
          { description: "B", qty: "2", unitPrice: "150", itemId: itemB.body.id },
          { description: "C", qty: "1", unitPrice: "200", itemId: itemC.body.id },
        ],
      },
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    await call(`/api/v1/sales-orders/${so.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    const soDetail = await call(`/api/v1/sales-orders/${so.body.id}`, { token: s.token, companyId: s.companyId });
    const lineFor = (itemId: string) =>
      (soDetail.body.lines as { id: string; itemId?: string; item_id?: string }[]).find(
        (l) => (l.itemId ?? l.item_id) === itemId,
      )!;
    const doRes = await call("/api/v1/deliveries", {
      token: s.token,
      companyId: s.companyId,
      body: {
        soId: so.body.id,
        date: "2026-04-06",
        lines: [
          { soLineId: lineFor(itemA.body.id).id, qty: "3", warehouseId: wh.body.id },
          { soLineId: lineFor(itemB.body.id).id, qty: "2", warehouseId: wh.body.id },
          { soLineId: lineFor(itemC.body.id).id, qty: "1", warehouseId: wh.body.id },
        ],
      },
    });
    expect(doRes.status, JSON.stringify(doRes.body)).toBe(201);

    const rep = await call("/api/v1/reports/sales-by-brand?from=2026-04-01&to=2026-04-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const rows = rep.body.rows as {
      brandName: string; qtySold: string; revenue: string; cogs: string;
      grossProfit: string; grossMarginPct: string; sharePct: string;
    }[];
    expect(rows.map((r) => r.brandName)).toEqual(["Danfoss", "Merek Bebas", "Tanpa Merek"]);

    const a = rows[0];
    expect(a.qtySold).toBe("3.0000");
    expect(a.revenue).toBe("600.0000");
    expect(a.cogs).toBe("300.0000");
    expect(a.grossProfit).toBe("300.0000");
    expect(a.grossMarginPct).toBe("50.00");
    expect(a.sharePct).toBe("54.54");

    const b = rows[1];
    expect(b.revenue).toBe("300.0000");
    expect(b.cogs).toBe("300.0000");
    expect(b.grossProfit).toBe("0.0000");

    const c = rows[2];
    expect(c.revenue).toBe("200.0000");
    expect(c.cogs).toBe("200.0000");

    expect(rep.body.totals.qtySold).toBe("6.0000");
    expect(rep.body.totals.revenue).toBe("1100.0000");
    expect(rep.body.totals.cogs).toBe("800.0000");
    expect(rep.body.totals.grossProfit).toBe("300.0000");
    expect(rep.body.totals.grossMarginPct).toBe("27.27");
    expect(rep.body.from).toBe("2026-04-01");
    expect(rep.body.to).toBe("2026-04-30");

    const csv = await call("/api/v1/reports/export?report=sales-by-brand&from=2026-04-01&to=2026-04-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("Merek,Qty Terjual,Pendapatan,HPP,Laba Kotor,Margin (%),Porsi (%)");
    expect(csv.text).toContain("Danfoss,3.0000,600.0000,300.0000,300.0000,50.00,54.54");
    expect(csv.text).toContain("Tanpa Merek,1.0000,200.0000,200.0000,0.0000,0.00,18.18");
  });

  it("validasi rentang tanggal", async () => {
    const s = await setup();
    const missing = await call("/api/v1/reports/sales-by-brand", { token: s.token, companyId: s.companyId });
    expect(missing.status).toBe(400);
    const reversed = await call("/api/v1/reports/sales-by-brand?from=2026-04-30&to=2026-04-01", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(reversed.status).toBe(400);
    const empty = await call("/api/v1/reports/sales-by-brand?from=2026-04-01&to=2026-04-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(empty.status).toBe(200);
    expect(empty.body.rows).toEqual([]);
    expect(empty.body.totals.revenue).toBe("0.0000");
    expect(empty.body.totals.grossMarginPct).toBeNull();
  });

  it("menerima format laporan tersimpan untuk sales-by-brand", async () => {
    const s = await setup();
    const saved = await call("/api/v1/report-formats", {
      token: s.token,
      companyId: s.companyId,
      body: { name: "Per Merek April", report: "sales-by-brand", config: { from: "2026-04-01", to: "2026-04-30" } },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body.report).toBe("sales-by-brand");
    const list = await call("/api/v1/report-formats?report=sales-by-brand", { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.available).toContain("sales-by-brand");
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].config.to).toBe("2026-04-30");
  });
});
