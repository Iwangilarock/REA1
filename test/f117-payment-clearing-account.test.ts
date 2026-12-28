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

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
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
  bank: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f117${randomUUID()}@example.com`, password: "secret123", companyName: "F117 Penampungan" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body,
      method: method ?? (body !== undefined ? "POST" : "GET"),
    });
  const banks = await api("/bank-accounts");
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, bank, api };
}

async function makeInvoice(s: Ctx, amount = "1000"): Promise<Record<string, any>> {
  const r = await s.api("/purchase-invoices", {
    date: "2026-04-01",
    supplierName: "PT Supplier F117",
    lines: [{ description: "Bahan baku", qty: 10, unitPrice: String(Number(amount) / 10) }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function journal(s: Ctx, id: string) {
  const r = await s.api(`/journals/${id}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { lines: { code: string; debit: string; credit: string }[] };
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await s.api("/reports/trial-balance");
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
  if (app) await app.close();
});

describe("F117: akun kas penampungan pembayaran sementara", () => {
  it("mengekspos field preferensi default 1100 dan memvalidasi akun", async () => {
    const s = await setup();
    const pref = await s.api("/module-preferences/purchase");
    expect(pref.status, JSON.stringify(pref.body)).toBe(200);
    expect(pref.body.values.paymentClearingAccount).toBe("1100");
    const field = (pref.body.fields as { key: string; label: string }[]).find(
      (f) => f.key === "paymentClearingAccount",
    );
    expect(field?.label).toBe("Akun Kas Penampungan Pembayaran Sementara");

    const bad = await s.api("/module-preferences/purchase", { paymentClearingAccount: "9999" }, "PUT");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Account code not found: 9999");
  });

  it("approve perintah pembayaran menjurnal Dr Utang Usaha / Cr akun penampungan, transfer melunasi penampungan", async () => {
    const s = await setup();
    const acc = await s.api("/accounts", { code: "1105", name: "Kas Penampungan", type: "ASSET" });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    const put = await s.api("/module-preferences/purchase", { paymentClearingAccount: "1105" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const inv = await makeInvoice(s, "1000");
    const pyo = await s.api("/payment-orders", {
      date: "2026-04-02",
      supplierName: "PT Supplier F117",
      lines: [{ purchaseInvoiceId: inv.id, amount: 400 }],
    });
    expect(pyo.status, JSON.stringify(pyo.body)).toBe(201);
    expect(pyo.body.journalId).toBeNull();

    const approved = await s.api(`/payment-orders/${pyo.body.id}/approve`, {}, "POST");
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect(approved.body.status).toBe("APPROVED");
    expect(approved.body.journalId).toBeTruthy();

    const j1 = await journal(s, approved.body.journalId);
    expect(j1.lines.find((l) => l.code === "2100")!.debit).toBe("400.0000");
    expect(j1.lines.find((l) => l.code === "1105")!.credit).toBe("400.0000");

    expect(await balanceOf(s, "2100")).toBeCloseTo(-600, 2);
    expect(await balanceOf(s, "1105")).toBeCloseTo(-400, 2);

    const tf = await s.api("/supplier-transfers", {
      date: "2026-04-03",
      paymentOrderId: pyo.body.id,
      bankAccountId: s.bank,
    });
    expect(tf.status, JSON.stringify(tf.body)).toBe(201);
    expect(tf.body.paymentOrderStatus).toBe("PAID");

    const payments = await s.api("/purchase-payments");
    const pp = (payments.body.data as any[])[0];
    const j2 = await journal(s, pp.journal_id);
    expect(j2.lines.find((l) => l.code === "1105")!.debit).toBe("400.0000");
    expect(j2.lines.find((l) => l.code === "1110")!.credit).toBe("400.0000");

    expect(await balanceOf(s, "1105")).toBeCloseTo(0, 2);
    expect(await balanceOf(s, "2100")).toBeCloseTo(-600, 2);
    expect(await balanceOf(s, "1110")).toBeCloseTo(-400, 2);
  });

  it("void perintah pembayaran APPROVED membalik jurnal penampungan", async () => {
    const s = await setup();
    const acc = await s.api("/accounts", { code: "1105", name: "Kas Penampungan", type: "ASSET" });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    await s.api("/module-preferences/purchase", { paymentClearingAccount: "1105" }, "PUT");

    const inv = await makeInvoice(s, "1000");
    const pyo = await s.api("/payment-orders", {
      date: "2026-04-02",
      supplierName: "PT Supplier F117",
      lines: [{ purchaseInvoiceId: inv.id, amount: 250 }],
    });
    expect(pyo.status).toBe(201);
    const approved = await s.api(`/payment-orders/${pyo.body.id}/approve`, {}, "POST");
    expect(approved.status).toBe(201);
    expect(await balanceOf(s, "1105")).toBeCloseTo(-250, 2);

    const voided = await s.api(`/payment-orders/${pyo.body.id}/void`, {}, "POST");
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(voided.body.status).toBe("VOID");

    expect(await balanceOf(s, "1105")).toBeCloseTo(0, 2);
    expect(await balanceOf(s, "2100")).toBeCloseTo(-1000, 2);
  });
});
