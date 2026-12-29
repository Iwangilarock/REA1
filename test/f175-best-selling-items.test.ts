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
let base = "";

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f175-${randomUUID()}@example.com`, password: "secret123", companyName: "F175 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app?.close(); });

describe("F175 laporan barang paling laku", () => {
  it("peringkat qty/nilai, filter, limit, validasi, dan CSV", async () => {
    const s = await setup();
    const cat = await api(s, "/categories", { kind: "ITEM", name: "Semen" });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    const a1 = await api(s, "/items", { code: "A1", name: "Semen A", type: "INVENTORY", unit: "SAK", unitPrice: "100", purchasePrice: "60000", isActive: true, categoryId: cat.body.id });
    expect(a1.status, JSON.stringify(a1.body)).toBe(201);
    const b1 = await api(s, "/items", { code: "B1", name: "Pasir B", type: "INVENTORY", unit: "M3", unitPrice: "50", purchasePrice: "25000", isActive: true });
    expect(b1.status, JSON.stringify(b1.body)).toBe(201);
    const c1 = await api(s, "/items", { code: "C1", name: "Batu C", type: "INVENTORY", unit: "M3", unitPrice: "500", purchasePrice: "100000", isActive: true });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);

    // Faktur 1 (Mar): A1 qty 10 @100 = 1000; B1 qty 30 @50 = 1500
    const inv1 = await api(s, "/sales-invoices", {
      date: "2026-03-05", customerName: "Pelanggan X",
      lines: [
        { itemId: a1.body.id, description: "Semen A", qty: "10", unitPrice: "100" },
        { itemId: b1.body.id, description: "Pasir B", qty: "30", unitPrice: "50" },
      ],
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    // Faktur 2 (Apr): A1 qty 5 @100 = 500; C1 qty 1 @500 = 500
    const inv2 = await api(s, "/sales-invoices", {
      date: "2026-04-07", customerName: "Pelanggan Y",
      lines: [
        { itemId: a1.body.id, description: "Semen A", qty: "5", unitPrice: "100" },
        { itemId: c1.body.id, description: "Batu C", qty: "1", unitPrice: "500" },
      ],
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    // Faktur 3 (Apr) di-void: tidak dihitung
    const inv3 = await api(s, "/sales-invoices", {
      date: "2026-04-08", customerName: "Pelanggan Z",
      lines: [{ itemId: c1.body.id, description: "Batu C", qty: "100", unitPrice: "500" }],
    });
    expect(inv3.status, JSON.stringify(inv3.body)).toBe(201);
    const vd = await api(s, `/sales-invoices/${inv3.body.id}/void`, {});
    expect(vd.status, JSON.stringify(vd.body)).toBe(201);

    // Default: urut qty desc
    const all = await api(s, "/reports/best-selling-items");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.rows.length).toBe(3);
    expect(all.body.rows[0]).toMatchObject({ rank: 1, itemCode: "B1", itemName: "Pasir B", qtySold: "30.0000", revenue: "1500.0000", invoices: 1 });
    expect(all.body.rows[1]).toMatchObject({ rank: 2, itemCode: "A1", itemName: "Semen A", category: "Semen", unit: "SAK", qtySold: "15.0000", revenue: "1500.0000", invoices: 2 });
    expect(all.body.rows[2]).toMatchObject({ rank: 3, itemCode: "C1", itemName: "Batu C", qtySold: "1.0000", revenue: "500.0000", invoices: 1 });
    expect(all.body.totals).toMatchObject({ items: 3, qtySold: "46.0000", revenue: "3500.0000" });
    expect(all.body.rows[0].sharePct).toBe("65.21");

    // Sort nilai
    const byRev = await api(s, "/reports/best-selling-items?sort=revenue");
    expect(byRev.status).toBe(200);
    expect(byRev.body.sort).toBe("revenue");
    expect(byRev.body.rows[0]).toMatchObject({ itemCode: "A1", revenue: "1500.0000" });
    expect(byRev.body.rows[1]).toMatchObject({ itemCode: "B1", revenue: "1500.0000" });
    expect(byRev.body.rows[2]).toMatchObject({ itemCode: "C1", revenue: "500.0000" });

    // Limit
    const lim = await api(s, "/reports/best-selling-items?limit=2");
    expect(lim.status).toBe(200);
    expect(lim.body.rows.length).toBe(2);
    expect(lim.body.totals.items).toBe(3);

    // Rentang tanggal
    const apr = await api(s, "/reports/best-selling-items?from=2026-04-01&to=2026-04-30");
    expect(apr.status).toBe(200);
    expect(apr.body.rows.map((x: any) => x.itemCode)).toEqual(["A1", "C1"]);
    expect(apr.body.totals).toMatchObject({ qtySold: "6.0000", revenue: "1000.0000" });

    // Filter kategori & barang (kode, UUID, tak ada)
    const byCat = await api(s, "/reports/best-selling-items?category=semen");
    expect(byCat.status).toBe(200);
    expect(byCat.body.rows.length).toBe(1);
    expect(byCat.body.rows[0].itemCode).toBe("A1");
    const byCode = await api(s, "/reports/best-selling-items?item=B1");
    expect(byCode.status).toBe(200);
    expect(byCode.body.rows.length).toBe(1);
    const byId = await api(s, `/reports/best-selling-items?item=${a1.body.id}`);
    expect(byId.body.rows.length).toBe(1);
    expect(byId.body.rows[0].itemCode).toBe("A1");
    const byNone = await api(s, "/reports/best-selling-items?item=ZZZZ");
    expect(byNone.status).toBe(200);
    expect(byNone.body.rows.length).toBe(0);

    // Validasi tanggal
    const bad = await api(s, "/reports/best-selling-items?from=2026-13-01");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
    const rev = await api(s, "/reports/best-selling-items?from=2026-05-01&to=2026-04-01");
    expect(rev.status).toBe(400);
    expect(rev.body.message).toBe("from must be before or equal to to");

    // CSV
    const csv = await call("/api/v1/reports/export?report=best-selling-items", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("Peringkat,Kode Barang,Nama Barang,Kategori,Satuan,Qty Terjual,Nilai Penjualan,Jumlah Faktur,Porsi (%)");
    expect(csv.text).toContain("1,B1,Pasir B,,M3,30.0000,1500.0000,1,65.21");
    expect(csv.text).toContain("2,A1,Semen A,Semen,SAK,15.0000,1500.0000,2,32.60");
    const csvApr = await call("/api/v1/reports/export?report=best-selling-items&from=2026-04-01&to=2026-04-30&category=semen", { token: s.token, companyId: s.companyId });
    expect(csvApr.status, csvApr.text).toBe(200);
    expect(csvApr.text).toContain("1,A1,Semen A,Semen,SAK,5.0000,500.0000,1,100.00");
    expect(csvApr.text).not.toContain("Pasir B");
  });
});
