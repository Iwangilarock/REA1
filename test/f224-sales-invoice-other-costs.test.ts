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
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f224-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F224 Biaya Lainnya" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { api };
}

async function balanceOf(api: (p: string, b?: unknown, m?: string) => Promise<{ status: number; body: any }>, code: string) {
  const tb = await api("/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => { if (app) await app.close(); });

describe("F224: Biaya Lainnya pada faktur penjualan + alokasi ke PPN", () => {
  it("alokasi ke PPN mengurangi PPN dijurnal; non-alokasi menambah piutang dan dikreditkan ke akun biaya", async () => {
    const s = await setup();
    const accs = (await s.api("/accounts")).body.data as { id: string; code: string }[];
    const vatAcc = accs.find((a) => a.code === "2110")!;
    const revAcc = accs.find((a) => a.code === "4100")!;

    const res = await s.api("/sales-invoices", {
      date: "2026-04-10",
      customerName: "PT Biaya Lainnya",
      taxAmount: "110000",
      lines: [{ description: "Barang", qty: 1, unitPrice: "1000000" }],
      otherCosts: [
        { accountId: vatAcc.id, description: "Koreksi PPN", amount: "10000", allocateToTax: true },
        { accountId: revAcc.id, description: "Ongkos kirim", amount: "50000", allocateToTax: false },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.taxAmount).toBe("110000.0000");
    expect(res.body.total).toBe("1000000.0000");
    expect(res.body.otherCostAmount).toBe("50000.0000");
    expect(res.body.otherCostTaxAllocated).toBe("10000.0000");
    expect(res.body.totalReceivable).toBe("1160000.0000");
    expect(res.body.otherCosts).toHaveLength(2);

    // Jurnal: AR D 1.160.000; Pendapatan K 1.000.000 + biaya lain non-alokasi K 50.000 = 1.050.000;
    // PPN Keluaran K 100.000 (110.000 - alokasi 10.000) + alokasi K 10.000 ke akun 2110 = 110.000.
    expect(await balanceOf(s.api, "1200")).toBe(1160000);
    expect(await balanceOf(s.api, "4100")).toBe(-1050000);
    expect(await balanceOf(s.api, "2110")).toBe(-110000);

    const detail = await s.api(`/sales-invoices/${res.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.otherCosts).toHaveLength(2);
    expect(detail.body.total_receivable).toBe("1160000.0000");

    const list = await s.api("/sales-invoices");
    const row = (list.body.data as any[]).find((r) => r.id === res.body.id);
    expect(row.remaining).toBe("1160000.0000");

    const unpaid = await s.api("/reports/unpaid-invoices?kind=RECEIVABLE&asOf=2026-04-30");
    const urow = ((unpaid.body.groups ?? []) as any[]).flatMap((g) => g.invoices ?? []).find((r: any) => r.number === res.body.number);
    expect(Number(urow?.outstanding ?? 0)).toBe(1160000);
  });

  it("menolak alokasi melebihi PPN, akun tak dikenal, dan nilai nol", async () => {
    const s = await setup();
    const accs = (await s.api("/accounts")).body.data as { id: string; code: string }[];
    const vatAcc = accs.find((a) => a.code === "2110")!;

    const over = await s.api("/sales-invoices", {
      date: "2026-04-11",
      customerName: "PT Invalid",
      taxAmount: "110000",
      lines: [{ description: "Barang", qty: 1, unitPrice: "1000000" }],
      otherCosts: [{ accountId: vatAcc.id, amount: "120000", allocateToTax: true }],
    });
    expect(over.status).toBe(400);

    const zero = await s.api("/sales-invoices", {
      date: "2026-04-11",
      customerName: "PT Invalid",
      lines: [{ description: "Barang", qty: 1, unitPrice: "1000000" }],
      otherCosts: [{ accountId: vatAcc.id, amount: "0" }],
    });
    expect(zero.status).toBe(400);

    const unknown = await s.api("/sales-invoices", {
      date: "2026-04-11",
      customerName: "PT Invalid",
      lines: [{ description: "Barang", qty: 1, unitPrice: "1000000" }],
      otherCosts: [{ accountId: randomUUID(), amount: "1000" }],
    });
    expect(unknown.status).toBe(404);
  });
});
