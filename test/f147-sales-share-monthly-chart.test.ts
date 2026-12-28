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
    body: { email: `f146-${randomUUID()}@example.com`, password: "secret123", companyName: "F146 Co" },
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

describe("F147 porsi penjualan & grafik penjualan bulanan", () => {
  it("porsi per pelanggan/barang dengan peringkat & kumulatif, grafik 12 bulan, CSV", async () => {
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

    const mk = (date: string, customerName: string, lines: any[]) =>
      call("/api/v1/sales-invoices", { token: s.token, companyId: s.companyId, body: { date, customerName, lines } });
    const i1 = await mk("2026-09-01", "Pelanggan A", [
      { description: "Barang A", qty: "2", unitPrice: "100", itemId: itemA.body.id },
      { description: "Barang B", qty: "1", unitPrice: "50", itemId: itemB.body.id },
    ]);
    expect(i1.status, JSON.stringify(i1.body)).toBe(201);
    const i2 = await mk("2026-09-15", "Pelanggan B", [
      { description: "Barang A", qty: "3", unitPrice: "100", itemId: itemA.body.id },
    ]);
    expect(i2.status, JSON.stringify(i2.body)).toBe(201);
    const i3 = await mk("2026-10-05", "Pelanggan A", [
      { description: "Barang B", qty: "10", unitPrice: "50", itemId: itemB.body.id },
    ]);
    expect(i3.status, JSON.stringify(i3.body)).toBe(201);

    // porsi per pelanggan (Sept-Okt) total 1050
    const sc = await call("/api/v1/reports/sales-share?from=2026-09-01&to=2026-10-31&groupBy=customer", {
      token: s.token, companyId: s.companyId,
    });
    expect(sc.status, JSON.stringify(sc.body)).toBe(200);
    expect(sc.body.groupBy).toBe("customer");
    expect(sc.body.totals).toMatchObject({ groups: 2, invoices: 3, qty: "16.0000", amount: "1050.0000" });
    expect(sc.body.rows[0]).toMatchObject({ rank: 1, name: "Pelanggan A", invoices: 2, qty: "13.0000", amount: "750.0000", percent: "71.42", cumulative: "71.42" });
    expect(sc.body.rows[1]).toMatchObject({ rank: 2, name: "Pelanggan B", invoices: 1, qty: "3.0000", amount: "300.0000", percent: "28.57", cumulative: "100.00" });

    // porsi per barang
    const si = await call("/api/v1/reports/sales-share?from=2026-09-01&to=2026-10-31&groupBy=item", {
      token: s.token, companyId: s.companyId,
    });
    expect(si.status, JSON.stringify(si.body)).toBe(200);
    expect(si.body.groupBy).toBe("item");
    expect(si.body.rows[0]).toMatchObject({ rank: 1, itemCode: "B1", name: "Barang B", amount: "550.0000", percent: "52.38", cumulative: "52.38" });
    expect(si.body.rows[1]).toMatchObject({ rank: 2, itemCode: "A1", name: "Barang A", amount: "500.0000", percent: "47.61", cumulative: "100.00" });

    // validasi groupBy
    const badGb = await call("/api/v1/reports/sales-share?groupBy=supplier", { token: s.token, companyId: s.companyId });
    expect(badGb.status).toBe(400);

    // grafik penjualan bulanan 2026
    const ch = await call("/api/v1/reports/sales-chart?year=2026", { token: s.token, companyId: s.companyId });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect(ch.body.year).toBe("2026");
    expect(ch.body.months.length).toBe(12);
    expect(ch.body.months[0]).toMatchObject({ month: "2026-01", label: "Jan 2026", invoices: 0, amount: "0.0000" });
    expect(ch.body.months[8]).toMatchObject({ month: "2026-09", label: "Sep 2026", invoices: 2, qty: "6.0000", amount: "550.0000", percent: "52.38" });
    expect(ch.body.months[9]).toMatchObject({ month: "2026-10", label: "Oct 2026", invoices: 1, qty: "10.0000", amount: "500.0000", percent: "47.61" });
    expect(ch.body.totals).toMatchObject({ invoices: 3, qty: "16.0000", amount: "1050.0000" });

    // tahun tanpa data
    const ch0 = await call("/api/v1/reports/sales-chart?year=2025", { token: s.token, companyId: s.companyId });
    expect(ch0.status).toBe(200);
    expect(ch0.body.totals.amount).toBe("0.0000");
    const badYear = await call("/api/v1/reports/sales-chart?year=26", { token: s.token, companyId: s.companyId });
    expect(badYear.status).toBe(400);

    // CSV
    const csvS = await call("/api/v1/reports/export?report=sales-share&from=2026-09-01&to=2026-10-31&groupBy=item", {
      token: s.token, companyId: s.companyId,
    });
    expect(csvS.status, csvS.text).toBe(200);
    expect(csvS.text).toContain("Peringkat,Kode,Nama,Faktur,Qty,Nilai,Persen,Kumulatif");
    expect(csvS.text).toContain("1,B1,Barang B,2,11.0000,550.0000,52.38,52.38");

    const csvC = await call("/api/v1/reports/export?report=sales-chart&year=2026", {
      token: s.token, companyId: s.companyId,
    });
    expect(csvC.status, csvC.text).toBe(200);
    expect(csvC.text).toContain("Bulan,Faktur,Qty,Nilai,Persen");
    expect(csvC.text).toContain("Sep 2026,2,6.0000,550.0000,52.38");
  });
});
