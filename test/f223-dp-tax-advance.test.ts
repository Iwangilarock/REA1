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
    body: { email: `f223-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F223 DP PPN" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const ser = await api("/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 100 });
  expect(ser.status, JSON.stringify(ser.body)).toBe(201);
  const banks = await api("/bank-accounts");
  const bankId = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  expect(bankId, JSON.stringify(banks.body)).toBeTruthy();
  return { api, token, companyId, bankId };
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

describe("F223: PPN uang muka dan faktur pajak uang muka/pelunasan", () => {
  it("DP penjualan bersifat DPP: kas terima bruto, PPN keluaran terpisah; faktur uang muka dan pelunasan", async () => {
    const s = await setup();
    await s.api("/module-preferences/tax", { dppFactor: "11/12" }, "PUT");
    const tax = await s.api("/taxes", { code: "PPN12-OUT", name: "PPN 12% Keluaran", kind: "PPN_OUT", rate: "12" });
    expect(tax.status, JSON.stringify(tax.body)).toBe(201);

    // DP DPP 1.000.000 → PPN 12% dengan DPP nilai lain 11/12 = 110.000; kas menerima 1.110.000
    const dp = await s.api("/sales-down-payments", {
      date: "2026-12-05", customerName: "PT Maju F223", amount: "1000000", bankAccountId: s.bankId, taxId: tax.body.id,
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    expect(dp.body.taxAmount).toBe("110000.0000");
    expect(dp.body.total).toBe("1110000.0000");
    expect(dp.body.remaining).toBe("1110000.0000");
    expect(await balanceOf(s.api, "2130")).toBe(-1000000);
    expect(await balanceOf(s.api, "1110")).toBe(1110000);

    // DP non-CASH dengan pajak ditolak
    const bad = await s.api("/sales-down-payments", {
      date: "2026-12-05", customerName: "PT Maju F223", amount: "1000000", opening: true, taxId: tax.body.id,
    });
    expect(bad.status).toBe(400);

    // Faktur pajak uang muka otomatis pakai DPP & PPN dari DP
    const ti = await s.api("/tax-invoices", {
      date: "2026-12-05", direction: "OUT", partnerName: "PT Maju F223", transactionCode: "04", downPaymentId: dp.body.id,
    });
    expect(ti.status, JSON.stringify(ti.body)).toBe(201);
    expect(ti.body.dpp).toBe("1000000.0000");
    expect(ti.body.ppn).toBe("110000.0000");
    expect(ti.body.is_down_payment).toBe(true);
    expect(ti.body.down_payment_id).toBe(dp.body.id);

    // DP kedua untuk faktur pajak kedua ditolak
    const dup = await s.api("/tax-invoices", {
      date: "2026-12-05", direction: "OUT", partnerName: "PT Maju F223", transactionCode: "04", downPaymentId: dp.body.id,
    });
    expect(dup.status).toBe(409);

    // DP yang sudah punya faktur pajak tidak bisa di-void
    const vd = await s.api(`/sales-down-payments/${dp.body.id}/void`, {});
    expect(vd.status).toBe(400);

    // Faktur pelunasan merujuk faktur uang muka; DP uang muka tidak bisa di-void setelah ada pelunasan
    await s.api("/module-preferences/tax", { dppFactor: "1" }, "PUT");
    const settle = await s.api("/tax-invoices", {
      date: "2026-12-10", direction: "OUT", partnerName: "PT Maju F223", transactionCode: "04",
      dpp: "2000000", ppn: "240000", downPaymentTaxInvoiceId: ti.body.id,
    });
    expect(settle.status, JSON.stringify(settle.body)).toBe(201);
    expect(settle.body.down_payment_tax_invoice_id).toBe(ti.body.id);
    expect(settle.body.is_down_payment).toBe(false);

    // arah salah ditolak
    const wrongDir = await s.api("/tax-invoices", {
      date: "2026-12-10", direction: "IN", partnerName: "PT Maju F223", transactionCode: "04",
      dpp: "2000000", ppn: "240000", downPaymentTaxInvoiceId: ti.body.id,
    });
    expect(wrongDir.status).toBe(400);

    const voidTi = await s.api(`/tax-invoices/${ti.body.id}/void`, {});
    expect(voidTi.status).toBe(400);

    // e-Faktur CSV: faktur uang muka FG=1 dan nominal uang muka; pelunasan memuat referensi nomor faktur uang muka
    const csv = await s.api("/reports/efaktur.csv?direction=OUT&month=2026-12&format=ctas");
    expect(csv.status).toBe(200);
    const lines = String(csv.body).split(/\r?\n/);
    const fk = lines.filter((l) => l.startsWith("FK,"));
    expect(fk.length).toBeGreaterThanOrEqual(2);
    const dpRow = fk.find((l) => l.includes(",05/12/2026,"))!;
    expect(dpRow).toContain(",1,1000000.0000,110000.0000,0.0000,");
    const settleRow = fk.find((l) => l.includes(",10/12/2026,"))!;
    expect(settleRow).toContain(",1,1000000.0000,110000.0000,0.0000,");
    expect(settleRow.endsWith(",FP-2026-00000001")).toBe(true);
  });

  it("DP pembelian dengan PPN: PPN masukan dicatat dan faktur pajak masukan uang muka", async () => {
    const s = await setup();
    const tax = await s.api("/taxes", { code: "PPN11-IN", name: "PPN 11% Masukan", kind: "PPN_IN", rate: "11" });
    expect(tax.status, JSON.stringify(tax.body)).toBe(201);
    const dp = await s.api("/purchase-down-payments", {
      date: "2026-12-05", supplierName: "PT Sumber F223", amount: "500000", bankAccountId: s.bankId, taxId: tax.body.id,
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    expect(dp.body.taxAmount).toBe("55000.0000");
    expect(dp.body.total).toBe("555000.0000");
    expect(await balanceOf(s.api, "1250")).toBe(500000);
    expect(await balanceOf(s.api, "1110")).toBe(-555000);

    const ti = await s.api("/tax-invoices", {
      date: "2026-12-05", direction: "IN", partnerName: "PT Sumber F223", partnerNpwp: "0123456789012345",
      transactionCode: "04", downPaymentId: dp.body.id,
    });
    expect(ti.status, JSON.stringify(ti.body)).toBe(201);
    expect(ti.body.dpp).toBe("500000.0000");
    expect(ti.body.ppn).toBe("55000.0000");
    expect(ti.body.is_down_payment).toBe(true);
  });
});
