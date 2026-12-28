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
    body: { email: `f137${randomUUID()}@example.com`, password: "secret123", companyName: "Perubahan Harga Beli Co" },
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

describe("F137: laporan Perubahan Harga Beli per Barang", () => {
  it("menghitung selisih harga vs pembelian sebelumnya, filter periode/item, dan CSV", async () => {
    const s = await setup();
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "PH1", name: "Barang PH", unit: "PCS", sellingPrice: "200" },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const mk = async (date: string, unitPrice: string, supplierName: string) => {
      const inv = await call("/api/v1/purchase-invoices", {
        token: s.token,
        companyId: s.companyId,
        body: {
          date,
          supplierName,
          lines: [{ description: "Barang PH", qty: "1", unitPrice, itemId: item.body.id }],
        },
      });
      expect(inv.status, JSON.stringify(inv.body)).toBe(201);
      return inv.body;
    };
    await mk("2026-09-02", "100", "Pemasok A");
    const inv2 = await mk("2026-09-10", "120", "Pemasok B");
    const inv3 = await mk("2026-09-15", "90", "Pemasok C");

    const all = await call("/api/v1/reports/purchase-price-history", { token: s.token, companyId: s.companyId });
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.rows).toHaveLength(3);
    expect(all.body.rows[0].unitPrice).toBe("100.0000");
    expect(all.body.rows[0].previousPrice).toBeNull();
    expect(all.body.rows[0].isChanged).toBe(false);
    expect(all.body.rows[1].previousPrice).toBe("100.0000");
    expect(all.body.rows[1].priceChange).toBe("20.0000");
    expect(all.body.rows[1].changePercent).toBe("20.00");
    expect(all.body.rows[1].isChanged).toBe(true);
    expect(all.body.rows[1].invoiceNumber).toBe(inv2.number);
    expect(all.body.rows[2].priceChange).toBe("-30.0000");
    expect(all.body.rows[2].changePercent).toBe("-25.00");
    expect(all.body.totals).toEqual({ items: 1, lines: 3, changedLines: 2, increased: 1, decreased: 1 });

    const period = await call("/api/v1/reports/purchase-price-history?from=2026-09-10&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(period.status, JSON.stringify(period.body)).toBe(200);
    expect(period.body.rows).toHaveLength(2);
    // harga sebelumnya diambil dari pembelian sebelum periode
    expect(period.body.rows[0].previousPrice).toBe("100.0000");
    expect(period.body.rows[1].invoiceNumber).toBe(inv3.number);
    expect(period.body.totals.items).toBe(1);

    const other = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "PH2", name: "Barang Lain", unit: "PCS", sellingPrice: "50" },
    });
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    const inv4 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-09-20", supplierName: "Pemasok D", lines: [{ description: "Barang Lain", qty: "1", unitPrice: "50", itemId: other.body.id }] },
    });
    expect(inv4.status, JSON.stringify(inv4.body)).toBe(201);
    const filtered = await call(`/api/v1/reports/purchase-price-history?itemId=${other.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.rows).toHaveLength(1);
    expect(filtered.body.rows[0].itemCode).toBe("PH2");

    const csv = await call("/api/v1/reports/export?report=purchase-price-history&from=2026-09-10", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csv.status, String(csv.text).slice(0, 200)).toBe(200);
    const lines = String(csv.text).split("\n");
    expect(lines[0]).toContain("Kode Item,Nama Item,Tanggal,Nomor Faktur,Pemasok");
    expect(lines[0]).toContain("Perubahan (%)");
    expect(lines.join("\n")).toContain("BERUBAH");
    expect(lines.join("\n")).toContain("TETAP");
  });
});
