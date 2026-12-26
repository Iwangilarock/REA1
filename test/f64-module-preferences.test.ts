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
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }
let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f64-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `Preferensi F64 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F64 preferensi 17 artikel", () => {
  it("menyediakan 17 modul dengan default dan memvalidasi kunci serta tipe nilai", async () => {
    const s = await setup();
    const list = await api(s, "/module-preferences");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data).toHaveLength(17);
    const mods = list.body.data.map((m: any) => m.module);
    expect(mods).toEqual([
      "general", "sales", "purchase", "inventory", "fixed-assets", "payroll", "tax",
      "bank", "accounting", "manufacturing", "projects", "shipping", "expense",
      "approval", "numbering", "email", "reports",
    ]);
    const byMod = Object.fromEntries(list.body.data.map((m: any) => [m.module, m]));
    expect(byMod.general.values.defaultUnit).toBe("PCS");
    expect(byMod.sales.values.defaultSalesAccount).toBe("4100");
    expect(byMod.tax.values.taxRate).toBe("0.0000");
    expect(byMod["fixed-assets"].values.defaultLifeMonths).toBe(60);
    expect(byMod["fixed-assets"].values.defaultMethod).toBe("SL");
    expect(byMod.inventory.values.negativeStockAllowed).toBe(true);
    expect(byMod.reports.values.rowsPerPage).toBe(50);

    const missing = await api(s, "/module-preferences/entah");
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe("Unknown preference module: entah");

    const unknownField = await api(s, "/module-preferences/sales", { tidakAda: 1 }, "PUT");
    expect(unknownField.status).toBe(400);
    expect(unknownField.body.message).toBe("Unknown preference field: tidakAda");

    const badAccount = await api(s, "/module-preferences/sales", { defaultSalesAccount: "9999" }, "PUT");
    expect(badAccount.status).toBe(400);
    expect(badAccount.body.message).toBe("Account code not found: 9999");

    const badInt = await api(s, "/module-preferences/inventory", { quantityDecimals: 9 }, "PUT");
    expect(badInt.status).toBe(400);

    const badRate = await api(s, "/module-preferences/tax", { taxRate: "150" }, "PUT");
    expect(badRate.status).toBe(400);

    const badEnum = await api(s, "/module-preferences/shipping", { defaultFobTerm: "ZZZ" }, "PUT");
    expect(badEnum.status).toBe(400);

    const ok = await api(s, "/module-preferences/shipping", { defaultFobTerm: "FOB", defaultShippingAccount: "6900" }, "PUT");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.values.defaultFobTerm).toBe("FOB");

    const after = await api(s, "/module-preferences/shipping");
    expect(after.body.values.defaultFobTerm).toBe("FOB");
  });

  it("menerapkan preferensi tersimpan ke penjualan, pembelian, persediaan, dan aset tetap", async () => {
    const s = await setup();

    const putSales = await api(s, "/module-preferences/sales", {
      defaultSalesAccount: "4200",
      salesInvoiceMemo: "Memo dari preferensi sales",
    }, "PUT");
    expect(putSales.status, JSON.stringify(putSales.body)).toBe(200);
    expect(putSales.body.values.defaultSalesAccount).toBe("4200");
    expect(putSales.body.values.defaultPaymentTermDays).toBe(30);

    const si = await api(s, "/sales-invoices", {
      date: "2026-03-01", customerName: "Pelanggan F64", taxAmount: "0",
      lines: [{ description: "Jasa", qty: "1", unitPrice: "500000" }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const sj = await api(s, `/journals/${si.body.journalId}`);
    expect(sj.body.memo).toBe("Memo dari preferensi sales");
    const slines = sj.body.lines as { code: string; credit: string }[];
    expect(slines.find((l) => l.code === "4200")!.credit).toBe("500000.0000");

    const putPurchase = await api(s, "/module-preferences/purchase", {
      defaultPurchaseAccount: "6200",
      purchaseInvoiceMemo: "Memo dari preferensi purchase",
    }, "PUT");
    expect(putPurchase.status, JSON.stringify(putPurchase.body)).toBe(200);

    const pi = await api(s, "/purchase-invoices", {
      date: "2026-03-02", supplierName: "Supplier F64", taxAmount: "0",
      lines: [{ description: "Sewa", qty: "1", unitPrice: "250000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    const pj = await api(s, `/journals/${pi.body.journalId}`);
    expect(pj.body.memo).toBe("Memo dari preferensi purchase");
    const plines = pj.body.lines as { code: string; debit: string }[];
    expect(plines.find((l) => l.code === "6200")!.debit).toBe("250000.0000");

    const putInv = await api(s, "/module-preferences/inventory", { defaultUnit: "KG", defaultBrand: "Yamaha" }, "PUT");
    expect(putInv.status, JSON.stringify(putInv.body)).toBe(200);
    const item = await api(s, "/items", { code: "F64-1", name: "Baut" });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    expect(item.body.unit).toBe("KG");
    expect(item.body.brand).toBe("Yamaha");

    const putFa = await api(s, "/module-preferences/fixed-assets", { defaultLifeMonths: 12, defaultMethod: "DDB" }, "PUT");
    expect(putFa.status, JSON.stringify(putFa.body)).toBe(200);
    const fa = await api(s, "/fixed-assets", {
      name: "Kompresor F64", acquisitionDate: "2026-03-03", cost: "1200000",
    });
    expect(fa.status, JSON.stringify(fa.body)).toBe(201);
    const faDetail = await api(s, `/fixed-assets/${fa.body.id}`);
    expect(faDetail.status, JSON.stringify(faDetail.body)).toBe(200);
    expect(faDetail.body.useful_life_months).toBe(12);
    expect(faDetail.body.method).toBe("DDB");
  });

  it("mempertahankan /settings sebagai fallback saat modul belum di-override", async () => {
    const s = await setup();
    const set = await api(s, "/settings", {
      defaultSalesAccount: "4200",
      salesInvoiceMemo: "Memo dari settings",
      defaultUnit: "LT",
    }, "PUT");
    expect(set.status, JSON.stringify(set.body)).toBe(200);

    const view = await api(s, "/module-preferences/sales");
    expect(view.body.values.defaultSalesAccount).toBe("4200");
    expect(view.body.values.salesInvoiceMemo).toBe("Memo dari settings");
    const inv = await api(s, "/module-preferences/inventory");
    expect(inv.body.values.defaultUnit).toBe("LT");

    const override = await api(s, "/module-preferences/sales", { salesInvoiceMemo: "Override modul" }, "PUT");
    expect(override.status, JSON.stringify(override.body)).toBe(200);
    expect(override.body.values.defaultSalesAccount).toBe("4200");
    expect(override.body.values.salesInvoiceMemo).toBe("Override modul");

    const si = await api(s, "/sales-invoices", {
      date: "2026-03-04", customerName: "Pelanggan F64", taxAmount: "0",
      lines: [{ description: "Jasa", qty: "1", unitPrice: "100000" }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const sj = await api(s, `/journals/${si.body.journalId}`);
    expect(sj.body.memo).toBe("Override modul");
    const lines = sj.body.lines as { code: string; credit: string }[];
    expect(lines.find((l) => l.code === "4200")!.credit).toBe("100000.0000");
  });
});
