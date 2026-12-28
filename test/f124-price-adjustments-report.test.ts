import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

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

interface Ctx {
  token: string;
  companyId: string;
  itemA: string;
  itemB: string;
  catGrosir: string;
  catRetail: string;
  pa1Id: string;
  pa1Number: string;
  pa2Id: string;
  pa2Number: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f124${randomUUID()}@example.com`, password: "secret123", companyName: "Penyesuaian Harga Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const mkItem = async (code: string, price: string) => {
    const r = await call("/api/v1/items", {
      token,
      companyId,
      body: { code, name: `Barang ${code}`, unit: "PCS", sellingPrice: price },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const mkCat = async (code: string) => {
    const r = await call("/api/v1/sales-categories", {
      token,
      companyId,
      body: { code, name: `Kategori ${code}` },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const itemA = await mkItem("BRG-A", "100000");
  const itemB = await mkItem("BRG-B", "50000");
  const catGrosir = await mkCat("GROSIR");
  const catRetail = await mkCat("RETAIL");
  const pa1 = await call("/api/v1/price-adjustments", {
    token,
    companyId,
    body: {
      date: "2026-04-01",
      salesCategoryId: catGrosir,
      memo: "Harga grosir April",
      lines: [
        { itemId: itemA, newPrice: "90000", discountPercent: "10" },
        { itemId: itemB, discountPercent: "5" },
      ],
    },
  });
  expect(pa1.status, JSON.stringify(pa1.body)).toBe(201);
  const pa2 = await call("/api/v1/price-adjustments", {
    token,
    companyId,
    body: {
      date: "2026-05-01",
      salesCategoryId: catRetail,
      memo: "Diskon retail Mei",
      lines: [{ itemId: itemA, discountPercent: "20" }],
    },
  });
  expect(pa2.status, JSON.stringify(pa2.body)).toBe(201);
  return {
    token,
    companyId,
    itemA,
    itemB,
    catGrosir,
    catRetail,
    pa1Id: pa1.body.id,
    pa1Number: pa1.body.number,
    pa2Id: pa2.body.id,
    pa2Number: pa2.body.number,
  };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F124: laporan Penyesuaian Harga Jual", () => {
  it("menghitung harga efektif, selisih, ringkasan per barang & kategori, total", async () => {
    const s = await setup();
    const r = await call(`/api/v1/reports/price-adjustments?from=2026-04-01&to=2026-05-31`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.from).toBe("2026-04-01");
    expect(r.body.to).toBe("2026-05-31");
    expect(r.body.dateFormat).toBe("YYYY-MM-DD");
    expect(r.body.rows).toHaveLength(3);
    // urutan: tanggal terbaru dulu, lalu nomor, lalu kode barang
    expect(r.body.rows[0].number).toBe(s.pa2Number);
    expect(r.body.rows[0].itemCode).toBe("BRG-A");

    const pa1A = r.body.rows.find((x: any) => x.number === s.pa1Number && x.itemCode === "BRG-A");
    expect(pa1A).toMatchObject({
      date: "2026-04-01",
      memo: "Harga grosir April",
      salesCategoryCode: "GROSIR",
      salesCategoryName: "Kategori GROSIR",
      itemName: "Barang BRG-A",
      basePrice: "100000.0000",
      newPrice: "90000.0000",
      discountPercent: "10.0000",
      effectivePrice: "81000.0000",
      priceChange: "-10000.0000",
      priceChangePct: "-10.00",
    });
    const pa1B = r.body.rows.find((x: any) => x.number === s.pa1Number && x.itemCode === "BRG-B");
    expect(pa1B).toMatchObject({
      basePrice: "50000.0000",
      newPrice: null,
      discountPercent: "5.0000",
      effectivePrice: "47500.0000",
      priceChange: "0.0000",
      priceChangePct: null,
    });
    const pa2A = r.body.rows.find((x: any) => x.number === s.pa2Number && x.itemCode === "BRG-A");
    expect(pa2A).toMatchObject({
      basePrice: "100000.0000",
      newPrice: null,
      discountPercent: "20.0000",
      effectivePrice: "80000.0000",
      priceChange: "0.0000",
      priceChangePct: null,
    });

    expect(r.body.byItem.map((x: any) => x.itemCode)).toEqual(["BRG-A", "BRG-B"]);
    const itemA = r.body.byItem.find((x: any) => x.itemCode === "BRG-A");
    expect(itemA).toMatchObject({
      basePrice: "100000.0000",
      adjustmentCount: 2,
      latestNumber: s.pa2Number,
      latestNewPrice: null,
      latestDiscountPercent: "20.0000",
      latestEffectivePrice: "80000.0000",
      minEffectivePrice: "80000.0000",
      maxEffectivePrice: "81000.0000",
    });
    const itemB = r.body.byItem.find((x: any) => x.itemCode === "BRG-B");
    expect(itemB).toMatchObject({ adjustmentCount: 1, latestEffectivePrice: "47500.0000", minEffectivePrice: "47500.0000", maxEffectivePrice: "47500.0000" });

    expect(r.body.byCategory).toHaveLength(2);
    const grosir = r.body.byCategory.find((x: any) => x.salesCategoryCode === "GROSIR");
    expect(grosir).toMatchObject({
      salesCategoryName: "Kategori GROSIR",
      adjustmentCount: 1,
      itemCount: 2,
      lineCount: 2,
      avgDiscountPercent: "7.50",
    });
    const retail = r.body.byCategory.find((x: any) => x.salesCategoryCode === "RETAIL");
    expect(retail).toMatchObject({ adjustmentCount: 1, itemCount: 1, lineCount: 1, avgDiscountPercent: "20.00" });

    expect(r.body.totals).toEqual({
      lineCount: 3,
      adjustmentCount: 2,
      itemCount: 2,
      categoryCount: 2,
      avgDiscountPercent: "11.66",
    });
  });

  it("filter kategori/barang, rentang kosong, dan validasi parameter", async () => {
    const s = await setup();
    const baseQ = "from=2026-04-01&to=2026-05-31";
    const ctx = { token: s.token, companyId: s.companyId };

    const noFrom = await call(`/api/v1/reports/price-adjustments?to=2026-05-31`, ctx);
    expect(noFrom.status).toBe(400);
    const noTo = await call(`/api/v1/reports/price-adjustments?from=2026-04-01`, ctx);
    expect(noTo.status).toBe(400);
    const reversed = await call(`/api/v1/reports/price-adjustments?from=2026-05-31&to=2026-04-01`, ctx);
    expect(reversed.status).toBe(400);
    const badItem = await call(`/api/v1/reports/price-adjustments?${baseQ}&itemId=abc`, ctx);
    expect(badItem.status).toBe(400);
    expect(badItem.body.message).toBe("Invalid itemId");
    const badCat = await call(`/api/v1/reports/price-adjustments?${baseQ}&salesCategoryId=abc`, ctx);
    expect(badCat.status).toBe(400);
    expect(badCat.body.message).toBe("Invalid salesCategoryId");

    const byCat = await call(`/api/v1/reports/price-adjustments?${baseQ}&salesCategoryId=${s.catRetail}`, ctx);
    expect(byCat.status).toBe(200);
    expect(byCat.body.rows).toHaveLength(1);
    expect(byCat.body.rows[0].salesCategoryCode).toBe("RETAIL");
    expect(byCat.body.totals.lineCount).toBe(1);

    const byItem = await call(`/api/v1/reports/price-adjustments?${baseQ}&itemId=${s.itemB}`, ctx);
    expect(byItem.status).toBe(200);
    expect(byItem.body.rows).toHaveLength(1);
    expect(byItem.body.rows[0].itemCode).toBe("BRG-B");

    const none = await call(`/api/v1/reports/price-adjustments?${baseQ}&salesCategoryId=${s.catRetail}&itemId=${s.itemB}`, ctx);
    expect(none.status).toBe(200);
    expect(none.body.rows).toHaveLength(0);
    expect(none.body.byItem).toHaveLength(0);
    expect(none.body.byCategory).toHaveLength(0);
    expect(none.body.totals).toEqual({ lineCount: 0, adjustmentCount: 0, itemCount: 0, categoryCount: 0, avgDiscountPercent: null });

    const outside = await call(`/api/v1/reports/price-adjustments?from=2026-01-01&to=2026-01-31`, ctx);
    expect(outside.status).toBe(200);
    expect(outside.body.rows).toHaveLength(0);
  });

  it("ekspor CSV dan format laporan tersimpan mendukung price-adjustments", async () => {
    const s = await setup();
    const ctx = { token: s.token, companyId: s.companyId };
    const csv = await call(`/api/v1/reports/export?report=price-adjustments&from=2026-04-01&to=2026-05-31&salesCategoryId=${s.catGrosir}`, ctx);
    expect(csv.status, csv.text).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe(
      "Nomor,Tanggal,Kategori Penjualan,Kode Item,Nama Item,Harga Dasar,Harga Baru,Diskon (%),Harga Efektif,Selisih Harga,Selisih (%)",
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(`${s.pa1Number},2026-04-01,Kategori GROSIR,BRG-A,Barang BRG-A,100000.0000,90000.0000,10.0000,81000.0000,-10000.0000,-10.00`);
    expect(lines[2]).toBe(`${s.pa1Number},2026-04-01,Kategori GROSIR,BRG-B,Barang BRG-B,50000.0000,,5.0000,47500.0000,0.0000,`);

    const badReport = await call(`/api/v1/reports/export?report=price-adjustments`, ctx);
    expect(badReport.status).toBe(400);

    const avail = await call(`/api/v1/report-formats`, ctx);
    expect(avail.status).toBe(200);
    expect(avail.body.available).toContain("price-adjustments");

    const mk = await call(`/api/v1/report-formats`, {
      ...ctx,
      body: {
        name: "Penyesuaian Grosir April",
        report: "price-adjustments",
        config: {
          from: "2026-04-01",
          to: "2026-05-31",
          salesCategoryId: s.catGrosir,
          itemId: s.itemA,
          ignored: "x",
        },
      },
    });
    expect(mk.status, JSON.stringify(mk.body)).toBe(201);
    expect(mk.body.report).toBe("price-adjustments");
    expect(mk.body.config).toEqual({
      from: "2026-04-01",
      to: "2026-05-31",
      salesCategoryId: s.catGrosir,
      itemId: s.itemA,
    });
  });
});
