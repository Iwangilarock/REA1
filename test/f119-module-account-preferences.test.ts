// F119: Akun transaksi lanjutan dari Preferensi Akun (uang muka, potongan/voucher, klaim, PPh dimuka, ekuitas saldo awal)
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
    /* non-json */
  }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  itemId: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f119-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F119 Akun Preferensi" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "PUT" : "GET") });
  const item = await api("/items", { code: "BRG-119", name: "Barang F119", unit: "PCS", sellingPrice: "500000" }, "POST");
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  return { token, companyId, itemId: item.body.id as string, api };
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await s.api("/reports/trial-balance", undefined, "GET");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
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

describe("F119 akun transaksi lanjutan dari preferensi", () => {
  it("uang muka penjualan/pembelian + ekuitas saldo awal mengikuti preferensi", async () => {
    const s = await setup();
    const sp = await s.api("/module-preferences/sales", { salesDownPaymentAccount: "2200", salesDiscountAccount: "4200", customerClaimAccount: "4200" });
    expect(sp.status, JSON.stringify(sp.body)).toBe(200);
    const pp = await s.api("/module-preferences/purchase", { purchaseDownPaymentAccount: "1150" });
    expect(pp.status, JSON.stringify(pp.body)).toBe(200);
    const ap = await s.api("/module-preferences/accounting", { openingBalanceEquityAccount: "3100" });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);

    const salesDp = await s.api(
      "/sales-down-payments",
      { date: "2026-01-05", customerName: "PT F119", amount: "3000000", opening: true },
      "POST",
    );
    expect(salesDp.status, JSON.stringify(salesDp.body)).toBe(201);
    expect(await balanceOf(s, "2200")).toBe(-3000000);
    expect(await balanceOf(s, "3100")).toBe(3000000);
    expect(await balanceOf(s, "2130")).toBe(0);
    expect(await balanceOf(s, "3200")).toBe(0);

    const purchaseDp = await s.api(
      "/purchase-down-payments",
      { date: "2026-01-06", supplierName: "CV F119", amount: "1500000", opening: true },
      "POST",
    );
    expect(purchaseDp.status, JSON.stringify(purchaseDp.body)).toBe(201);
    expect(await balanceOf(s, "1150")).toBe(1500000);
    expect(await balanceOf(s, "3100")).toBe(1500000);
    expect(await balanceOf(s, "1250")).toBe(0);

    const bad = await s.api("/module-preferences/sales", { salesDownPaymentAccount: "9999" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Account code not found: 9999");
  });

  it("voucher penjualan memakai akun potongan kustom, PPh 23 memakai PPh dibayar dimuka kustom", async () => {
    const s = await setup();
    expect((await s.api("/module-preferences/sales", { salesDiscountAccount: "4200" })).status).toBe(200);
    expect((await s.api("/module-preferences/tax", { pphPrepaidAccount: "1170" })).status).toBe(200);
    const v = await s.api(
      "/gift-vouchers",
      { code: "GV-119", name: "Voucher F119", amount: "100000", issuedDate: "2026-03-01", expiryDate: "2026-12-31" },
      "POST",
    );
    expect(v.status, JSON.stringify(v.body)).toBe(201);

    const inv = await s.api(
      "/sales-invoices",
      {
        date: "2026-03-02",
        customerName: "PT F119 Voucher",
        giftVoucherCodes: ["GV-119"],
        withholdingAmount: "3420",
        withholdingNumber: "BUPOT-119",
        lines: [{ itemId: s.itemId, description: "Barang F119", qty: 1, unitPrice: "500000" }],
      },
      "POST",
    );
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(await balanceOf(s, "4200")).toBe(100000);
    expect(await balanceOf(s, "1170")).toBe(3420);
    expect(await balanceOf(s, "4210")).toBe(0);
    expect(await balanceOf(s, "1160")).toBe(0);
  });

  it("kelebihan pembayaran faktur (excess) masuk akun uang muka penjualan kustom", async () => {
    const s = await setup();
    expect((await s.api("/module-preferences/sales", { salesDownPaymentAccount: "2200" })).status).toBe(200);
    const inv = await s.api(
      "/sales-invoices",
      {
        date: "2026-03-01",
        customerName: "PT F119 Excess",
        lines: [{ itemId: s.itemId, description: "Barang F119", qty: 1, unitPrice: "200000" }],
      },
      "POST",
    );
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const bank = await s.api("/bank-accounts", undefined, "GET");
    const bankId = ((bank.body.data ?? []) as any[])[0]?.id as string;
    expect(bankId, JSON.stringify(bank.body)).toBeTruthy();
    const receipt = await s.api(
      "/sales-receipts",
      { invoiceId: inv.body.id, bankAccountId: bankId, date: "2026-03-03", amount: "250000" },
      "POST",
    );
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(201);
    expect(await balanceOf(s, "2200")).toBe(-50000);
    expect(await balanceOf(s, "2130")).toBe(0);
  });
});
