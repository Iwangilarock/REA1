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
    body: { email: `f133${randomUUID()}@example.com`, password: "secret123", companyName: "F133 Retur Pembelian Co" },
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

describe("F133: laporan Daftar, Rincian, dan per Barang Retur Pembelian", () => {
  it("menampilkan daftar & rincian retur pembelian, per barang, total, filter periode, dan CSV", async () => {
    const s = await setup();
    const inv1 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-01",
        supplierName: "Pemasok F133",
        lines: [
          { description: "Barang F133", qty: "10", unitPrice: "100" },
          { description: "Jasa F133", qty: "2", unitPrice: "50" },
        ],
      },
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    const inv2 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-08",
        supplierName: "Pemasok F133 Dua",
        lines: [{ description: "Barang F133", qty: "5", unitPrice: "100" }],
      },
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);

    const r1 = await call("/api/v1/purchase-returns", {
      token: s.token,
      companyId: s.companyId,
      body: {
        invoiceId: inv1.body.id,
        date: "2026-09-05",
        memo: "Retur pertama",
        lines: [{ description: "Barang F133", qty: "4", unitPrice: "100" }],
      },
    });
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    const r2 = await call("/api/v1/purchase-returns", {
      token: s.token,
      companyId: s.companyId,
      body: {
        invoiceId: inv2.body.id,
        date: "2026-09-12",
        lines: [
          { description: "Barang F133", qty: "3", unitPrice: "100" },
          { description: "Jasa F133", qty: "1", unitPrice: "50" },
        ],
      },
    });
    expect(r2.status, JSON.stringify(r2.body)).toBe(201);

    const list = await call("/api/v1/reports/purchase-returns", { token: s.token, companyId: s.companyId });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.totals.returns).toBe(2);
    expect(list.body.totals.lines).toBe(3);
    expect(list.body.totals.total).toBe("750.0000");
    expect(list.body.totals.taxAmount).toBe("0.0000");
    const row1 = (list.body.rows as any[]).find((r) => r.number === r1.body.number)!;
    expect(row1.supplierName).toBe("Pemasok F133");
    expect(row1.dateDisplay).toBe("2026-09-05");
    expect(row1.status).toBe("POSTED");
    expect(row1.invoiceNumber).toBe(inv1.body.number);
    expect(row1.lineCount).toBe(1);
    expect(row1.total).toBe("400.0000");
    const row2 = (list.body.rows as any[]).find((r) => r.number === r2.body.number)!;
    expect(row2.lineCount).toBe(2);
    expect(row2.total).toBe("350.0000");

    const filtered = await call("/api/v1/reports/purchase-returns?from=2026-09-10&to=2026-09-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.rows).toHaveLength(1);
    expect(filtered.body.rows[0].number).toBe(r2.body.number);
    expect(filtered.body.totals.total).toBe("350.0000");

    const detail = await call("/api/v1/reports/purchase-returns-detail", { token: s.token, companyId: s.companyId });
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.totals.returns).toBe(2);
    expect(detail.body.totals.lines).toBe(3);
    expect(detail.body.totals.qty).toBe("8.0000");
    expect(detail.body.totals.amount).toBe("750.0000");
    const d1 = (detail.body.rows as any[]).find((r) => r.returnNumber === r1.body.number)!;
    expect(d1.description).toBe("Barang F133");
    expect(d1.qty).toBe("4.0000");
    expect(d1.amount).toBe("400.0000");

    const detailFiltered = await call("/api/v1/reports/purchase-returns-detail?from=2026-09-01&to=2026-09-06", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(detailFiltered.status, JSON.stringify(detailFiltered.body)).toBe(200);
    expect(detailFiltered.body.rows).toHaveLength(1);
    expect(detailFiltered.body.rows[0].returnNumber).toBe(r1.body.number);

    const byItem = await call("/api/v1/reports/purchase-returns-by-item", { token: s.token, companyId: s.companyId });
    expect(byItem.status, JSON.stringify(byItem.body)).toBe(200);
    expect(byItem.body.totals.items).toBe(2);
    expect(byItem.body.totals.qty).toBe("8.0000");
    expect(byItem.body.totals.amount).toBe("750.0000");
    const barang = (byItem.body.rows as any[]).find((r) => r.description === "Barang F133")!;
    expect(barang.returns).toBe(2);
    expect(barang.lines).toBe(2);
    expect(barang.qty).toBe("7.0000");
    expect(barang.amount).toBe("700.0000");
    const jasa = (byItem.body.rows as any[]).find((r) => r.description === "Jasa F133")!;
    expect(jasa.qty).toBe("1.0000");
    expect(jasa.amount).toBe("50.0000");

    const csvList = await call("/api/v1/reports/export?report=purchase-returns", { token: s.token, companyId: s.companyId });
    expect(csvList.status, String(csvList.text).slice(0, 200)).toBe(200);
    expect(String(csvList.text).split("\n")[0]).toContain("Nomor,Tanggal,No Faktur,Pemasok,Status");
    const csvDetail = await call("/api/v1/reports/export?report=purchase-returns-detail", { token: s.token, companyId: s.companyId });
    expect(csvDetail.status, String(csvDetail.text).slice(0, 200)).toBe(200);
    expect(String(csvDetail.text).split("\n")[0]).toContain("Nomor Retur,Tanggal,No Faktur,Pemasok,Status");
    const csvItem = await call("/api/v1/reports/export?report=purchase-returns-by-item", { token: s.token, companyId: s.companyId });
    expect(csvItem.status, String(csvItem.text).slice(0, 200)).toBe(200);
    expect(String(csvItem.text).split("\n")[0]).toContain("Deskripsi,Akun,Jumlah Retur,Jumlah Baris,Qty,Total");
  });
});
