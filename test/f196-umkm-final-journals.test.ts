// F196: jurnal akrual & setor PPh Final UMKM 0,5% per masa pajak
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
    body: { email: `f196-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F196 UMKM" },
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

describe("F196 akrual & setor PPh Final UMKM 0,5%", () => {
  it("akrual bulan, setor via bank, jurnal & validasi", async () => {
    const s = await setup();
    const inv = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-02-10", customerName: "PT Omzet", lines: [{ description: "Barang", qty: "1", unitPrice: "600000000" }] },
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    // periode tanpa PPh terutang (Jan: omzet 0; Feb... Feb kena; Mar kembali 0)
    const none = await call("/api/v1/umkm-final-tax/accrual", { token: s.token, companyId: s.companyId, body: { period: "2026-01" } });
    expect(none.status).toBe(400);
    const badPeriod = await call("/api/v1/umkm-final-tax/accrual", { token: s.token, companyId: s.companyId, body: { period: "2026-13" } });
    expect(badPeriod.status).toBe(400);
    const noAccrual = await call("/api/v1/umkm-final-tax/payment", { token: s.token, companyId: s.companyId, body: { period: "2026-02", bankAccountId: s.bank } });
    expect(noAccrual.status).toBe(404);

    const acc = await call("/api/v1/umkm-final-tax/accrual", {
      token: s.token, companyId: s.companyId, body: { period: "2026-02", note: "Akrual Feb" },
    });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    expect(acc.body.type).toBe("ACCRUAL");
    expect(acc.body.amount).toBe("500000.0000");
    expect(acc.body.date).toBe("2026-02-28");
    expect(acc.body.journalNumber).toBeTruthy();
    expect(acc.body.expenseAccount).toContain("Beban");
    expect(acc.body.payableAccount).toContain("Utang");
    expect(await balanceOf(s, "6900")).toBe(500000);
    expect(await balanceOf(s, "2200")).toBe(-500000);

    const dupAcc = await call("/api/v1/umkm-final-tax/accrual", { token: s.token, companyId: s.companyId, body: { period: "2026-02" } });
    expect(dupAcc.status).toBe(409);

    const badBank = await call("/api/v1/umkm-final-tax/payment", {
      token: s.token, companyId: s.companyId, body: { period: "2026-02", bankAccountId: randomUUID() },
    });
    expect(badBank.status).toBe(400);

    const pay = await call("/api/v1/umkm-final-tax/payment", {
      token: s.token, companyId: s.companyId, body: { period: "2026-02", bankAccountId: s.bank, date: "2026-03-15" },
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.type).toBe("PAYMENT");
    expect(pay.body.amount).toBe("500000.0000");
    expect(pay.body.date).toBe("2026-03-15");
    expect(pay.body.bankAccount).toBe("Bank");
    expect(await balanceOf(s, "2200")).toBe(0);
    expect(await balanceOf(s, "1110")).toBe(-500000);

    const dupPay = await call("/api/v1/umkm-final-tax/payment", {
      token: s.token, companyId: s.companyId, body: { period: "2026-02", bankAccountId: s.bank },
    });
    expect(dupPay.status).toBe(409);

    const list = await call("/api/v1/umkm-final-tax/entries?year=2026", { token: s.token, companyId: s.companyId });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.entries).toHaveLength(2);
    expect(list.body.totals.accrued).toBe("500000.0000");
    expect(list.body.totals.paid).toBe("500000.0000");
    expect(list.body.totals.outstanding).toBe("0.0000");

    // isolasi perusahaan lain
    const other = await setup();
    const listOther = await call("/api/v1/umkm-final-tax/entries?year=2026", { token: other.token, companyId: other.companyId });
    expect(listOther.body.entries).toHaveLength(0);
  });

  it("tolak akun beban yang bukan EXPENSE", async () => {
    const s = await setup();
    const inv = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-02-10", customerName: "PT Omzet", lines: [{ description: "Barang", qty: "1", unitPrice: "600000000" }] },
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const accounts = await call("/api/v1/accounts", { token: s.token, companyId: s.companyId });
    const asset = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "1300")!.id;
    const r = await call("/api/v1/umkm-final-tax/accrual", {
      token: s.token, companyId: s.companyId, body: { period: "2026-02", expenseAccountId: asset },
    });
    expect(r.status).toBe(400);
  });
});
