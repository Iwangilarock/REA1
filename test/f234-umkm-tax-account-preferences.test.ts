// F234: preferensi akun Beban & Utang PPh Final UMKM dipakai jurnal akrual/setor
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
let base = "";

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
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f234-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F234 UMKM" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; kind: string }[]).find((b) => b.kind === "BANK")!.id;
  return { token, companyId, bank };
}

async function balanceOf(s: { token: string; companyId: string }, code: string): Promise<number> {
  const tb = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
  const row = ((tb.body.lines ?? []) as any[]).find((r) => r.code === code);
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
  if (app) await app.close();
});

describe("F234 akun Beban/Utang PPh Final UMKM dari preferensi", () => {
  it("memakai preferensi umkmExpenseAccount & umkmPayableAccount untuk akrual dan setor", async () => {
    const s = await setup();
    const inv = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-02-10", customerName: "PT Omzet", lines: [{ description: "Barang", qty: "1", unitPrice: "600000000" }] },
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    // preferensi default tetap 6900 / 2200
    const prefDef = await call("/api/v1/module-preferences/tax", { token: s.token, companyId: s.companyId });
    expect(prefDef.status).toBe(200);
    expect(prefDef.body.values.umkmExpenseAccount).toBe("6900");
    expect(prefDef.body.values.umkmPayableAccount).toBe("2200");

    // set preferensi terpisah
    const setPref = await call("/api/v1/module-preferences/tax", {
      token: s.token, companyId: s.companyId, method: "PUT",
      body: { umkmExpenseAccount: "6200", umkmPayableAccount: "2160" },
    });
    expect(setPref.status, JSON.stringify(setPref.body)).toBe(200);
    const pref = await call("/api/v1/module-preferences/tax", { token: s.token, companyId: s.companyId });
    expect(pref.body.values.umkmExpenseAccount).toBe("6200");
    expect(pref.body.values.umkmPayableAccount).toBe("2160");

    const acc = await call("/api/v1/umkm-final-tax/accrual", {
      token: s.token, companyId: s.companyId, body: { period: "2026-02" },
    });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    expect(acc.body.amount).toBe("500000.0000");
    expect(await balanceOf(s, "6200")).toBe(500000);
    expect(await balanceOf(s, "2160")).toBe(-500000);
    expect(await balanceOf(s, "6900")).toBe(0);
    expect(await balanceOf(s, "2200")).toBe(0);

    const pay = await call("/api/v1/umkm-final-tax/payment", {
      token: s.token, companyId: s.companyId, body: { period: "2026-02", bankAccountId: s.bank },
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(await balanceOf(s, "2160")).toBe(0);
    expect(await balanceOf(s, "2200")).toBe(0);
  });

  it("validasi: kode akun tak dikenal ditolak; tipe salah ditolak saat akrual", async () => {
    const s = await setup();
    const badCode = await call("/api/v1/module-preferences/tax", {
      token: s.token, companyId: s.companyId, method: "PUT", body: { umkmExpenseAccount: "9999" },
    });
    expect(badCode.status).toBe(400);
    const wrongType = await call("/api/v1/module-preferences/tax", {
      token: s.token, companyId: s.companyId, method: "PUT", body: { umkmExpenseAccount: "2200" },
    });
    expect(wrongType.status).toBe(200);
    const inv = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-02-10", customerName: "PT Omzet", lines: [{ description: "Barang", qty: "1", unitPrice: "600000000" }] },
    });
    expect(inv.status).toBe(201);
    const acc = await call("/api/v1/umkm-final-tax/accrual", {
      token: s.token, companyId: s.companyId, body: { period: "2026-02" },
    });
    expect(acc.status).toBe(400);
  });

  it("payload eksplisit expenseAccountId/payableAccountId tetap menang atas preferensi", async () => {
    const s = await setup();
    const inv = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-02-10", customerName: "PT Omzet", lines: [{ description: "Barang", qty: "1", unitPrice: "600000000" }] },
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const setPref = await call("/api/v1/module-preferences/tax", {
      token: s.token, companyId: s.companyId, method: "PUT",
      body: { umkmExpenseAccount: "6200", umkmPayableAccount: "2160" },
    });
    expect(setPref.status).toBe(200);
    const accounts = await call("/api/v1/accounts", { token: s.token, companyId: s.companyId });
    const byCode = (code: string) => (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === code)!.id;
    const acc = await call("/api/v1/umkm-final-tax/accrual", {
      token: s.token, companyId: s.companyId,
      body: { period: "2026-02", expenseAccountId: byCode("6900"), payableAccountId: byCode("2200") },
    });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    expect(await balanceOf(s, "6900")).toBe(500000);
    expect(await balanceOf(s, "2200")).toBe(-500000);
    expect(await balanceOf(s, "6200")).toBe(0);
    expect(await balanceOf(s, "2160")).toBe(0);
  });
});
