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
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
  bank: string;
  itemId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f37${randomUUID()}@example.com`, password: "secret123", companyName: "F37 Sales Remaining" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  const item = await call("/api/v1/items", {
    token, companyId,
    body: { code: "BRG-37", name: "Barang F37", unit: "PCS", sellingPrice: "100000" },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  return { token, companyId, bank, itemId: item.body.id as string };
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

async function makeInvoice(s: Ctx, amount = "1000000") {
  const r = await api(s, "/sales-invoices", {
    date: "2026-03-01",
    customerName: "PT Pelanggan F37",
    lines: [{ itemId: s.itemId, description: "Barang F37", qty: 1, unitPrice: amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; journalId: string };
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

describe("F37 sisa modul penjualan", () => {
  it("kategori penjualan: CRUD, dipakai faktur, laporan per kategori", async () => {
    const s = await setup();
    const cat = await api(s, "/sales-categories", { code: "MK-01", name: "Makanan", description: "Produk makanan" });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    expect(cat.body.code).toBe("MK-01");

    const dup = await api(s, "/sales-categories", { code: "MK-01", name: "Duplikat" });
    expect(dup.status).toBe(409);

    const upd = await api(s, `/sales-categories/${cat.body.id}`, { name: "Makanan & Minuman" }, "PUT");
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Makanan & Minuman");

    const inv = await api(s, "/sales-invoices", {
      date: "2026-03-01",
      customerName: "PT Pelanggan F37",
      salesCategoryId: cat.body.id,
      lines: [{ itemId: s.itemId, description: "Barang F37", qty: 1, unitPrice: "500000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.salesCategoryId).toBe(cat.body.id);

    const blocked = await api(s, `/sales-categories/${cat.body.id}`, undefined, "DELETE");
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toContain("in use");

    const report = await api(s, "/reports/sales-by-category");
    expect(report.status).toBe(200);
    const row = (report.body.data as any[]).find((r) => r.categoryId === cat.body.id);
    expect(row.total).toBe("500000.0000");
    expect(row.invoiceCount).toBe(1);
    expect(row.code).toBe("MK-01");

    const detail = await api(s, "/sales-invoices/" + inv.body.id);
    expect(detail.body.sales_category_code).toBe("MK-01");
    expect(detail.body.sales_category_name).toBe("Makanan & Minuman");

    const unused = await api(s, "/sales-categories", { code: "MK-02", name: "Minuman" });
    const del = await api(s, `/sales-categories/${unused.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
  });

  it("gift voucher: validasi, kurangi total, jurnal 4210, status USED, laporan", async () => {
    const s = await setup();
    const v = await api(s, "/gift-vouchers", {
      code: "GV-100", name: "Voucher 100rb", amount: "100000", issuedDate: "2026-03-01", expiryDate: "2026-12-31",
    });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe("ACTIVE");
    const dup = await api(s, "/gift-vouchers", { code: "GV-100", name: "Dup", amount: "50000" });
    expect(dup.status).toBe(409);

    const expired = await api(s, "/gift-vouchers", {
      code: "GV-OLD", name: "Kedaluwarsa", amount: "50000", issuedDate: "2026-01-01", expiryDate: "2026-02-01",
    });
    expect(expired.status).toBe(201);
    const inv0 = await makeInvoice(s, "500000");
    const exp = await api(s, "/sales-receipts", {
      invoiceId: inv0.id, bankAccountId: s.bank, date: "2026-03-02", amount: "500000",
    });
    expect(exp.status).toBe(201);
    // voucher expired dipakai di tanggal setelah expiry
    const expiredInv = await api(s, "/sales-invoices", {
      date: "2026-03-02",
      customerName: "PT Pelanggan F37",
      giftVoucherCodes: ["GV-OLD"],
      lines: [{ itemId: s.itemId, description: "Barang F37", qty: 1, unitPrice: "200000" }],
    });
    expect(expiredInv.status).toBe(400);
    expect(expiredInv.body.message).toContain("expired");

    const inv = await api(s, "/sales-invoices", {
      date: "2026-03-02",
      customerName: "PT Pelanggan F37",
      giftVoucherCodes: ["GV-100"],
      lines: [{ itemId: s.itemId, description: "Barang F37", qty: 1, unitPrice: "500000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.giftVoucherAmount).toBe("100000.0000");
    expect(inv.body.total).toBe("400000.0000");
    expect(inv.body.giftVoucherCodes).toEqual(["GV-100"]);

    // Jurnal: Dr AR 400000 + Dr 4210 100000 = Cr revenue 500000
    expect(await balanceOf(s, "4210")).toBe(100000);
    expect(await balanceOf(s, "1200")).toBe(400000);

    const used = await api(s, `/gift-vouchers/${v.body.id}`);
    expect(used.body.status).toBe("USED");
    expect(used.body.invoiceId).toBe(inv.body.id);

    const reuse = await api(s, "/sales-invoices", {
      date: "2026-03-03",
      customerName: "PT Pelanggan F37",
      giftVoucherCode: "GV-100",
      lines: [{ itemId: s.itemId, description: "Barang F37", qty: 1, unitPrice: "500000" }],
    });
    expect(reuse.status).toBe(400);

    const voidUsed = await api(s, `/gift-vouchers/${v.body.id}/void`, {}, "POST");
    expect(voidUsed.status).toBe(400);

    const overVoucher = await api(s, "/gift-vouchers", { code: "GV-BIG", name: "Besar", amount: "900000" });
    expect(overVoucher.status).toBe(201);
    const tooBig = await api(s, "/sales-invoices", {
      date: "2026-03-03",
      customerName: "PT Pelanggan F37",
      giftVoucherCodes: ["GV-BIG"],
      lines: [{ itemId: s.itemId, description: "Barang F37", qty: 1, unitPrice: "100000" }],
    });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.message).toContain("exceeds");

    const activeV = await api(s, "/gift-vouchers", { code: "GV-VOID", name: "Void", amount: "10000" });
    const voided = await api(s, `/gift-vouchers/${activeV.body.id}/void`, {}, "POST");
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");

    const list = await api(s, "/gift-vouchers");
    expect((list.body.data as any[]).length).toBeGreaterThanOrEqual(4);
  });

  it("target penjualan: CRUD + laporan capaian", async () => {
    const s = await setup();
    const sp = await api(s, "/salespersons", { code: "SP-1", name: "Sales Satu" });
    expect(sp.status, JSON.stringify(sp.body)).toBe(201);

    const t = await api(s, "/sales-targets", {
      periodFrom: "2026-03-01", periodTo: "2026-03-31", salespersonId: sp.body.id, amount: "2000000", memo: "Target Maret",
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.amount).toBe("2000000.0000");
    expect(t.body.salespersonName).toBe("Sales Satu");

    const inv = await api(s, "/sales-invoices", {
      date: "2026-03-10",
      customerName: "PT Pelanggan F37",
      salespersonId: sp.body.id,
      lines: [{ itemId: s.itemId, description: "Barang F37", qty: 1, unitPrice: "500000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    const report = await api(s, "/reports/sales-targets");
    expect(report.status).toBe(200);
    const row = (report.body.data as any[]).find((r) => r.id === t.body.id);
    expect(row.actual).toBe("500000.0000");
    expect(row.achievementPercent).toBe("25.00");
    expect(row.remaining).toBe("1500000.0000");

    const upd = await api(s, `/sales-targets/${t.body.id}`, { amount: "1000000" }, "PUT");
    expect(upd.status).toBe(200);
    expect(upd.body.amount).toBe("1000000.0000");

    const badRange = await api(s, "/sales-targets", {
      periodFrom: "2026-04-01", periodTo: "2026-03-01", amount: "100",
    });
    expect(badRange.status).toBe(400);

    const del = await api(s, `/sales-targets/${t.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect((await api(s, "/sales-targets")).body.data).toEqual([]);
  });

  it("DP <-> Sales Order: simpan relasi, list by-so, order di list DP", async () => {
    const s = await setup();
    const so = await api(s, "/sales-orders", {
      date: "2026-03-01",
      customerName: "PT Pelanggan F37",
      lines: [{ itemId: s.itemId, description: "Barang F37", qty: 2, unitPrice: "100000" }],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);

    const dp = await api(s, "/sales-down-payments", {
      date: "2026-03-02",
      customerName: "PT Pelanggan F37",
      amount: "150000",
      bankAccountId: s.bank,
      soId: so.body.id,
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    expect(dp.body.orderId).toBe(so.body.id);

    const bad = await api(s, "/sales-down-payments", {
      date: "2026-03-02",
      customerName: "PT Pelanggan F37",
      amount: "150000",
      bankAccountId: s.bank,
      soId: randomUUID(),
    });
    expect(bad.status).toBe(404);

    const bySo = await api(s, `/sales-down-payments/by-so/${so.body.id}`);
    expect(bySo.status).toBe(200);
    expect(bySo.body.data.length).toBe(1);
    expect(bySo.body.data[0].number).toBe(dp.body.number);
    expect(bySo.body.data[0].orderNumber).toBe(so.body.number);
    expect(bySo.body.data[0].remaining).toBe("150000.0000");

    const list = await api(s, "/sales-down-payments");
    const listed = (list.body.data as any[]).find((d) => d.id === dp.body.id);
    expect(listed.orderId).toBe(so.body.id);
    expect(listed.orderNumber).toBe(so.body.number);

    const po = await api(s, "/purchase-orders", {
      date: "2026-03-01",
      supplierName: "PT Pemasok F37",
      lines: [{ itemId: s.itemId, description: "Barang F37", qty: 2, unitPrice: "100000" }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const pdp = await api(s, "/purchase-down-payments", {
      date: "2026-03-02",
      supplierName: "PT Pemasok F37",
      amount: "100000",
      bankAccountId: s.bank,
      poId: po.body.id,
    });
    expect(pdp.status, JSON.stringify(pdp.body)).toBe(201);
    const byPo = await api(s, `/purchase-down-payments/by-po/${po.body.id}`);
    expect(byPo.body.data.length).toBe(1);
    expect(byPo.body.data[0].orderNumber).toBe(po.body.number);
  });

  it("penerimaan: overpay masuk uang muka, bukti potong PPh, multi mata uang", async () => {
    const s = await setup();
    const inv = await makeInvoice(s, "1000000");
    // invoice 1.000.000; bayar 1.200.000 -> overpay 200.000 ke 2130
    const r1 = await api(s, "/sales-receipts", {
      invoiceId: inv.id,
      bankAccountId: s.bank,
      date: "2026-03-02",
      amount: "1200000",
    });
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r1.body.overpayment).toBe("200000.0000");
    expect(r1.body.invoiceStatus).toBe("PAID");
    // Dr bank 1.200.000, Cr AR 1.000.000, Cr 2130 200.000
    expect(await balanceOf(s, "1110")).toBe(1200000);
    expect(await balanceOf(s, "1200")).toBe(0);
    expect(await balanceOf(s, "2130")).toBe(-200000);

    const paidList = await api(s, "/sales-receipts");
    const rec = (paidList.body.data as any[]).find((r) => r.id === r1.body.id);
    expect(rec.overpayment).toBe("200000.0000");
    expect(rec.base_amount).toBe("1200000.0000");
    expect(rec.currency_code).toBe("IDR");

    // invoice 2: 1.000.000; bukti potong 100.000 + bank 900.000
    const inv2 = await makeInvoice(s, "1000000");
    const noNumber = await api(s, "/sales-receipts", {
      invoiceId: inv2.id,
      bankAccountId: s.bank,
      date: "2026-03-03",
      amount: "900000",
      withholdingAmount: "100000",
    });
    expect(noNumber.status).toBe(400);

    const r2 = await api(s, "/sales-receipts", {
      invoiceId: inv2.id,
      bankAccountId: s.bank,
      date: "2026-03-03",
      amount: "900000",
      withholdingAmount: "100000",
      withholdingNumber: "BPN-001",
    });
    expect(r2.status, JSON.stringify(r2.body)).toBe(201);
    expect(r2.body.withholdingAmount).toBe("100000.0000");
    expect(r2.body.withholdingNumber).toBe("BPN-001");
    expect(r2.body.overpayment).toBe("0.0000");
    expect(r2.body.invoiceStatus).toBe("PAID");
    expect(await balanceOf(s, "1160")).toBe(100000);

    // invoice 3: multi mata uang USD 10 x 16000 = 160.000
    const inv3 = await makeInvoice(s, "160000");
    const missingRate = await api(s, "/sales-receipts", {
      invoiceId: inv3.id,
      bankAccountId: s.bank,
      date: "2026-03-04",
      amount: "10",
      currencyCode: "USD",
    });
    expect(missingRate.status).toBe(400);

    const r3 = await api(s, "/sales-receipts", {
      invoiceId: inv3.id,
      bankAccountId: s.bank,
      date: "2026-03-04",
      amount: "10",
      currencyCode: "USD",
      exchangeRate: "16000",
    });
    expect(r3.status, JSON.stringify(r3.body)).toBe(201);
    expect(r3.body.amount).toBe("10.0000");
    expect(r3.body.baseAmount).toBe("160000.0000");
    expect(r3.body.currencyCode).toBe("USD");
    expect(r3.body.exchangeRate).toBe("16000.0000");
    expect(r3.body.invoiceStatus).toBe("PAID");

    // void receipt overpay mengembalikan saldo
    const del = await api(s, `/sales-receipts/${r1.body.id}/void`, {}, "POST");
    expect(del.status).toBe(201);
    expect(del.body.invoiceStatus).toBe("POSTED");
    expect(await balanceOf(s, "1200")).toBe(1000000);
    expect(await balanceOf(s, "2130")).toBe(0);
  });

  it("uang muka penjualan terpotong oleh penerimaan valas setelah kurs", async () => {
    const s = await setup();
    const inv = await makeInvoice(s, "1000000");
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-03-01", customerName: "PT Pelanggan F37", amount: "400000", bankAccountId: s.bank,
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    const apply = await api(s, `/sales-down-payments/${dp.body.id}/apply`, {
      invoiceId: inv.id, date: "2026-03-02", amount: "400000",
    });
    expect(apply.status, JSON.stringify(apply.body)).toBe(201);

    // sisa 600.000; bayar USD 37.5 x 16000 = 600.000
    const r = await api(s, "/sales-receipts", {
      invoiceId: inv.id,
      bankAccountId: s.bank,
      date: "2026-03-03",
      amount: "37.5",
      currencyCode: "USD",
      exchangeRate: "16000",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.baseAmount).toBe("600000.0000");
    expect(r.body.overpayment).toBe("0.0000");
    expect(r.body.invoiceStatus).toBe("PAID");
  });
});
