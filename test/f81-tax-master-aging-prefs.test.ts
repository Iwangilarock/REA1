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
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f81-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F81 Pajak" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function accountId(s: Ctx, code: string): Promise<string> {
  const r = await api(s, "/accounts");
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.data as { id: string; code: string }[]).find((a) => a.code === code)!.id;
}

async function journalCodes(journalId: string): Promise<Record<string, { debit: string; credit: string }>> {
  const db = await getDb();
  const r = await db.query<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, jl.debit, jl.credit
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.journal_id = $1`,
    [journalId],
  );
  return Object.fromEntries(r.rows.map((x) => [x.code, { debit: x.debit, credit: x.credit }]));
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

describe("F81: akun pajak per master dan preferensi umur", () => {
  it("master pajak menyimpan akun penjualan dan pembelian sendiri", async () => {
    const s = await setup();
    const salesAcc = await accountId(s, "4200");
    const purchaseAcc = await accountId(s, "1160");
    const ppn = await api(s, "/taxes", {
      code: "VAT-S",
      name: "PPN Keluaran Khusus",
      kind: "PPN_OUT",
      rate: 11,
      salesAccountId: salesAcc,
      purchaseAccountId: purchaseAcc,
    });
    expect(ppn.status, JSON.stringify(ppn.body)).toBe(201);
    expect(ppn.body.account_code).toBe("2110");
    expect(ppn.body.sales_account_code).toBe("4200");
    expect(ppn.body.purchase_account_code).toBe("1160");

    const upd = await api(s, `/taxes/${ppn.body.id}`, { salesAccountId: null }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.sales_account_id).toBeNull();
    expect(upd.body.purchase_account_code).toBe("1160");

    const bad = await api(s, "/taxes", {
      code: "VAT-BAD",
      name: "Bad",
      kind: "PPN_OUT",
      rate: 11,
      salesAccountId: randomUUID(),
    });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Account not found");
  });

  it("faktur penjualan memakai akun penjualan dari master pajak", async () => {
    const s = await setup();
    const salesAcc = await accountId(s, "4200");
    const ppn = await api(s, "/taxes", {
      code: "VAT-S",
      name: "PPN Keluaran Khusus",
      kind: "PPN_OUT",
      rate: 11,
      salesAccountId: salesAcc,
    });
    expect(ppn.status, JSON.stringify(ppn.body)).toBe(201);

    const inv = await api(s, "/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju",
      taxAmount: "110000",
      taxId: ppn.body.id,
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const detail = await api(s, `/sales-invoices/${inv.body.id}`);
    const lines = await journalCodes(detail.body.journal_id);
    expect(lines["4200"].credit).toBe("110000.0000");
    expect(lines["2110"]).toBeUndefined();
  });

  it("faktur pembelian memakai akun pembelian dari master pajak", async () => {
    const s = await setup();
    const purchaseAcc = await accountId(s, "1160");
    const ppn = await api(s, "/taxes", {
      code: "VAT-P",
      name: "PPN Masukan Khusus",
      kind: "PPN_IN",
      rate: 11,
      purchaseAccountId: purchaseAcc,
    });
    expect(ppn.status, JSON.stringify(ppn.body)).toBe(201);

    const pi = await api(s, "/purchase-invoices", {
      date: "2026-12-05",
      supplierName: "PT Sumber",
      taxAmount: "110000",
      taxId: ppn.body.id,
      lines: [{ description: "Pompa", qty: "1", unitPrice: "1000000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    const detail = await api(s, `/purchase-invoices/${pi.body.id}`);
    const lines = await journalCodes(detail.body.journal_id);
    expect(lines["1160"].debit).toBe("110000.0000");
    expect(lines["1150"]).toBeUndefined();
  });

  it("umur piutang mengikuti preferensi agingBase dan defaultReceivableAgingDays", async () => {
    const s = await setup();
    const inv = await api(s, "/sales-invoices", {
      date: "2026-02-10",
      customerName: "PT Maju",
      dueDate: "2026-02-15",
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    const byDefault = await api(s, "/reports/aging-receivable?asOf=2026-02-16");
    expect(byDefault.status, JSON.stringify(byDefault.body)).toBe(200);
    expect(byDefault.body.aging_base).toBe("DUE_DATE");
    expect(byDefault.body.rows[0].days).toBe(1);
    expect(byDefault.body.rows[0].bucket).toBe("1_30");

    const putBase = await api(s, "/module-preferences/general", { agingBase: "INVOICE_DATE" }, "PUT");
    expect(putBase.status, JSON.stringify(putBase.body)).toBe(200);
    const byInvoice = await api(s, "/reports/aging-receivable?asOf=2026-02-16");
    expect(byInvoice.status, JSON.stringify(byInvoice.body)).toBe(200);
    expect(byInvoice.body.aging_base).toBe("INVOICE_DATE");
    expect(byInvoice.body.rows[0].days).toBe(6);
    expect(byInvoice.body.rows[0].bucket).toBe("1_30");

    const putDays = await api(s, "/module-preferences/general", { defaultReceivableAgingDays: 10 }, "PUT");
    expect(putDays.status, JSON.stringify(putDays.body)).toBe(200);
    const byDays = await api(s, "/reports/aging-receivable?asOf=2026-02-16");
    expect(byDays.status, JSON.stringify(byDays.body)).toBe(200);
    expect(byDays.body.bucket_days).toBe(10);
    expect(byDays.body.rows[0].bucket).toBe("1_10");
    expect(byDays.body.totals.d1_10).toBe("1000000.0000");
    expect(byDays.body.totals.over_30).toBe("0.0000");
  });

  it("umur persediaan memakai defaultInventoryAgingDays", async () => {
    const s = await setup();
    const wh = await api(s, "/warehouses", { name: "Gudang F81" });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);
    const item = await api(s, "/items", { code: "BRG1", name: "Barang 1", unit: "PCS", sellingPrice: "0" });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const adj = await api(s, "/item-adjustments", {
      itemId: item.body.id,
      warehouseId: wh.body.id,
      date: "2026-01-05",
      qty: "10",
      unitCost: "10000",
      memo: "Stok awal",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const putDays = await api(s, "/module-preferences/general", { defaultInventoryAgingDays: 15 }, "PUT");
    expect(putDays.status, JSON.stringify(putDays.body)).toBe(200);
    const rep = await api(s, "/reports/inventory-aging?asOf=2026-01-25");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.bucketKeys).toEqual(["0-15", "16-30", "31-45", "46-90", ">90"]);
    // 20 hari → bucket 16-30
    expect(rep.body.rows[0].buckets["16-30"].qty).toBe("10.0000");
    expect(rep.body.rows[0].buckets["16-30"].value).toBe("100000.0000");
  });

  it("dasar komisi PAID hanya menghitung faktur lunas", async () => {
    const s = await setup();
    const banks = await api(s, "/bank-accounts");
    const bankAccountId = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
    const sp = await api(s, "/salespersons", { code: "S1", name: "Budi", commissionPercent: "10" });
    expect(sp.status, JSON.stringify(sp.body)).toBe(201);
    const paidInv = await api(s, "/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju",
      salespersonId: sp.body.id,
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000000" }],
    });
    expect(paidInv.status, JSON.stringify(paidInv.body)).toBe(201);
    const unpaidInv = await api(s, "/sales-invoices", {
      date: "2026-12-06",
      customerName: "PT Lain",
      salespersonId: sp.body.id,
      lines: [{ description: "Pump", qty: "1", unitPrice: "500000" }],
    });
    expect(unpaidInv.status, JSON.stringify(unpaidInv.body)).toBe(201);
    const pay = await api(s, "/sales-receipts", {
      date: "2026-12-07",
      bankAccountId,
      invoiceId: paidInv.body.id,
      amount: "1000000",
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);

    const all = await api(s, "/reports/sales-commission");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.data[0].sales_total).toBe("1500000.0000");

    const put = await api(s, "/module-preferences/general", { commissionBase: "PAID" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const paid = await api(s, "/reports/sales-commission");
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data[0].sales_total).toBe("1000000.0000");
    expect(paid.body.data[0].commission_amount).toBe("100000.0000");
  });
});
