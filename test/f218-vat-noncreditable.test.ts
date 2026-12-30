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
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* CSV */ }
  return { status: res.status, body, text, headers: res.headers };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f218${randomUUID()}@example.com`, password: "secret123", companyName: "F218 PPN Tidak Dikreditkan" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

async function balanced(s: Ctx): Promise<boolean> {
  const tb = await api(s, "/reports/trial-balance");
  const lines = (tb.body.lines ?? []) as any[];
  const d = lines.reduce((a, r) => a + Number(r.debit ?? 0), 0);
  const c = lines.reduce((a, r) => a + Number(r.credit ?? 0), 0);
  const tb2 = tb.body.totals;
  if (tb2 && tb2.debit !== undefined) return Number(tb2.debit) === Number(tb2.credit);
  return Math.abs(d - c) < 0.01;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const a = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${a.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F218 PPN Masukan Tidak Dapat Dikreditkan pada Faktur Pembelian", () => {
  it("default dikreditkan ke 1150; vatCreditable=false dikapitalisasi ke 1300; retur & laporan", async () => {
    const s = await setup();

    // Default (dapat dikreditkan): PPN Masukan ke 1150
    const b1150 = await balanceOf(s, "1150");
    const b1300 = await balanceOf(s, "1300");
    const b2100 = await balanceOf(s, "2100");
    const invA = await api(s, "/purchase-invoices", {
      date: "2026-06-01", supplierName: "PT Bisa Kredit",
      lines: [{ description: "Barang A", qty: 1, unitPrice: 100000 }],
      taxAmount: "11000",
    });
    expect(invA.status, JSON.stringify(invA.body)).toBe(201);
    expect(invA.body.vatCreditable).toBe(true);
    expect((await balanceOf(s, "1150")) - b1150).toBeCloseTo(11000, 2);
    expect((await balanceOf(s, "1300")) - b1300).toBeCloseTo(100000, 2);
    expect((await balanceOf(s, "2100")) - b2100).toBeCloseTo(-111000, 2);

    // Tidak dapat dikreditkan: PPN masuk ke persediaan 1300, bukan 1150
    const b1150b = await balanceOf(s, "1150");
    const b1300b = await balanceOf(s, "1300");
    const b2100b = await balanceOf(s, "2100");
    const invB = await api(s, "/purchase-invoices", {
      date: "2026-06-02", supplierName: "PT Tak Kredit",
      lines: [{ description: "Barang B", qty: 1, unitPrice: 200000 }],
      taxAmount: "22000", vatCreditable: false,
    });
    expect(invB.status, JSON.stringify(invB.body)).toBe(201);
    expect(invB.body.vatCreditable).toBe(false);
    expect((await balanceOf(s, "1150")) - b1150b).toBeCloseTo(0, 2);
    expect((await balanceOf(s, "1300")) - b1300b).toBeCloseTo(222000, 2);
    expect((await balanceOf(s, "2100")) - b2100b).toBeCloseTo(-222000, 2);

    const detail = await api(s, `/purchase-invoices/${invB.body.id}`);
    expect(detail.body.vat_creditable).toBe(false);
    const list = await api(s, "/purchase-invoices");
    const rowA = (list.body.data as any[]).find((x) => x.id === invA.body.id);
    const rowB = (list.body.data as any[]).find((x) => x.id === invB.body.id);
    expect(rowA.vat_creditable).toBe(true);
    expect(rowB.vat_creditable).toBe(false);

    // Nilai tidak sah ditolak
    const bad = await api(s, "/purchase-invoices", {
      date: "2026-06-02", supplierName: "PT Salah",
      lines: [{ description: "Barang", qty: 1, unitPrice: 1000 }], taxAmount: "110", vatCreditable: "mungkin",
    });
    expect(bad.status).toBe(400);

    // Retur atas faktur non-kredit: PPN dikredit ke 1300, bukan 1150
    const b1150r = await balanceOf(s, "1150");
    const b1300r = await balanceOf(s, "1300");
    const b2100r = await balanceOf(s, "2100");
    const ret = await api(s, "/purchase-returns", {
      invoiceId: invB.body.id, date: "2026-06-05", taxAmount: "5500",
      lines: [{ description: "Retur B", qty: 1, unitPrice: 50000 }],
    });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    expect((await balanceOf(s, "1150")) - b1150r).toBeCloseTo(0, 2);
    expect((await balanceOf(s, "1300")) - b1300r).toBeCloseTo(-55500, 2);
    expect((await balanceOf(s, "2100")) - b2100r).toBeCloseTo(55500, 2);

    // Laporan PPN Masukan tidak dapat dikreditkan
    const rep = await api(s, "/reports/vat-noncreditable");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.count).toBe(1);
    expect(rep.body.rows[0].number).toBe(invB.body.number);
    expect(rep.body.rows[0].taxAmount).toBe("22000.0000");
    expect(rep.body.rows[0].grandTotal).toBe("222000.0000");
    expect(rep.body.summary.taxAmount).toBe("22000.0000");

    // Filter tanggal
    const ranged = await api(s, "/reports/vat-noncreditable?from=2026-06-03&to=2026-06-30");
    expect(ranged.body.count).toBe(0);
    const rangedOk = await api(s, "/reports/vat-noncreditable?from=2026-06-01&to=2026-06-30");
    expect(rangedOk.body.count).toBe(1);
    const invRange = await api(s, "/reports/vat-noncreditable?from=2026-06-30&to=2026-06-01");
    expect(invRange.status).toBe(400);

    // CSV
    const csv = await api(s, "/reports/vat-noncreditable.csv?from=2026-06-01&to=2026-06-30");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.text).toContain("PPN Tidak Dikreditkan");
    expect(csv.text).toContain("TOTAL");
    expect(csv.text).toContain(invB.body.number);

    expect(await balanced(s)).toBe(true);
  });
});
