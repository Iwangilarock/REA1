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
    body: { email: `f130${randomUUID()}@example.com`, password: "secret123", companyName: "Pembelian per Pemasok Co" },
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

describe("F130: laporan Rincian Pembelian per Pemasok, per Barang, per Biaya", () => {
  it("menampilkan rincian per pemasok, per barang, per biaya beserta total dan CSV", async () => {
    const s = await setup();
    const item = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "PX1", name: "Barang PX", unit: "PCS", sellingPrice: "300" },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const acc = await call("/api/v1/accounts", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "6910", name: "Beban Angkut", type: "EXPENSE" },
    });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);

    const inv1 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-02",
        supplierName: "Pemasok PX",
        lines: [
          { description: "Barang PX", qty: "4", unitPrice: "100", itemId: item.body.id },
          { description: "Jasa Angkut", qty: "1", unitPrice: "100", accountId: acc.body.id },
        ],
      },
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    const inv2 = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-09-15",
        supplierName: "Pemasok PX Dua",
        lines: [{ description: "Barang PX", qty: "2", unitPrice: "50", itemId: item.body.id }],
      },
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);

    const sup = await call("/api/v1/reports/purchases-by-supplier-detail", { token: s.token, companyId: s.companyId });
    expect(sup.status, JSON.stringify(sup.body)).toBe(200);
    expect(sup.body.totals.suppliers).toBe(2);
    expect(sup.body.totals.invoices).toBe(2);
    expect(sup.body.totals.lines).toBe(3);
    expect(sup.body.totals.qty).toBe("7.0000");
    expect(sup.body.totals.amount).toBe("600.0000");
    const first = (sup.body.rows as any[]).find((r) => r.invoiceNumber === inv1.body.number && r.itemCode === "PX1")!;
    expect(first.supplier).toBe("Pemasok PX");
    expect(first.dateDisplay).toBe("2026-09-02");
    expect(first.amount).toBe("400.0000");
    const expLine = (sup.body.rows as any[]).find((r) => r.description === "Jasa Angkut")!;
    expect(expLine.accountCode).toBe("6910");
    expect(expLine.accountName).toBe("Beban Angkut");

    const filtered = await call("/api/v1/reports/purchases-by-supplier-detail?from=2026-09-10&to=2026-09-20&supplier=Dua", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.rows).toHaveLength(1);
    expect(filtered.body.rows[0].invoiceNumber).toBe(inv2.body.number);

    const byItem = await call("/api/v1/reports/purchases-by-item", { token: s.token, companyId: s.companyId });
    expect(byItem.status, JSON.stringify(byItem.body)).toBe(200);
    expect(byItem.body.totals.items).toBe(2);
    expect(byItem.body.totals.qty).toBe("7.0000");
    expect(byItem.body.totals.amount).toBe("600.0000");
    const row = (byItem.body.rows as any[]).find((r) => r.itemCode === "PX1")!;
    expect(row.itemName).toBe("Barang PX");
    expect(row.invoices).toBe(2);
    expect(row.lines).toBe(2);
    expect(row.qty).toBe("6.0000");
    expect(row.unitPrice).toBe("83.3333");
    expect(row.amount).toBe("500.0000");
    const noItem = (byItem.body.rows as any[]).find((r) => r.itemName === "Jasa Angkut")!;
    expect(noItem.itemId).toBeNull();
    expect(noItem.qty).toBe("1.0000");

    const onlyItem = await call(`/api/v1/reports/purchases-by-item?itemId=${item.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(onlyItem.status, JSON.stringify(onlyItem.body)).toBe(200);
    expect(onlyItem.body.rows).toHaveLength(1);
    expect(onlyItem.body.totals.amount).toBe("500.0000");

    const byExpense = await call("/api/v1/reports/purchases-by-expense", { token: s.token, companyId: s.companyId });
    expect(byExpense.status, JSON.stringify(byExpense.body)).toBe(200);
    expect(byExpense.body.totals.accounts).toBe(1);
    expect(byExpense.body.totals.lines).toBe(1);
    expect(byExpense.body.totals.amount).toBe("100.0000");
    expect(byExpense.body.rows[0].accountCode).toBe("6910");

    const csvSup = await call("/api/v1/reports/export?report=purchases-by-supplier-detail", { token: s.token, companyId: s.companyId });
    expect(csvSup.status, String(csvSup.text).slice(0, 200)).toBe(200);
    expect(String(csvSup.text).split("\n")[0]).toContain("Pemasok,Nomor Faktur,Tanggal");
    const csvItem = await call("/api/v1/reports/export?report=purchases-by-item", { token: s.token, companyId: s.companyId });
    expect(csvItem.status, String(csvItem.text).slice(0, 200)).toBe(200);
    expect(String(csvItem.text).split("\n")[0]).toContain("Kode Item,Nama Item");
    const csvExp = await call("/api/v1/reports/export?report=purchases-by-expense", { token: s.token, companyId: s.companyId });
    expect(csvExp.status, String(csvExp.text).slice(0, 200)).toBe(200);
    expect(String(csvExp.text).split("\n")[0]).toContain("Kode Akun,Nama Akun");
  });
});
