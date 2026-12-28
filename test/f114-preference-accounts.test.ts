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
  bankAccountId: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f114${randomUUID()}@example.com`, password: "secret123", companyName: "Preferensi Piutang Co" },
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
  expect(banks.status, JSON.stringify(banks.body)).toBe(200);
  const bankAccountId = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, bankAccountId, api };
}

async function account(s: Ctx, code: string, name: string, type: string) {
  const r = await s.api("/accounts", { code, name, type });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as any;
}

async function journal(s: Ctx, id: string) {
  const r = await s.api(`/journals/${id}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as any;
}

async function customAccounts(s: Ctx) {
  await account(s, "1299", "Piutang Lain", "ASSET");
  await account(s, "2199", "Utang Lain", "LIABILITY");
  await account(s, "1199", "Barang Terkirim Lain", "ASSET");
  const acc = await s.api(
    "/module-preferences/accounting",
    { receivableAccount: "1299", payableAccount: "2199" },
    "PUT",
  );
  expect(acc.status, JSON.stringify(acc.body)).toBe(200);
  const sales = await s.api("/module-preferences/sales", { accruedDeliveryAccount: "1199" }, "PUT");
  expect(sales.status, JSON.stringify(sales.body)).toBe(200);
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

describe("F114: preferensi akun piutang, utang & barang terkirim dipakai di jurnal", () => {
  it("mengekspos receivableAccount (1200), payableAccount (2100), accruedDeliveryAccount (1190)", async () => {
    const s = await setup();
    const acc = await s.api("/module-preferences/accounting");
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    expect(acc.body.values.receivableAccount).toBe("1200");
    expect(acc.body.values.payableAccount).toBe("2100");
    expect(acc.body.fields.some((f: { key: string }) => f.key === "receivableAccount")).toBe(true);

    const sales = await s.api("/module-preferences/sales");
    expect(sales.body.values.accruedDeliveryAccount).toBe("1190");

    const bad = await s.api("/module-preferences/accounting", { receivableAccount: "9999" }, "PUT");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Account code not found: 9999");
  });

  it("jurnal pengiriman memakai Akun Barang Terkirim dari preferensi", async () => {
    const s = await setup();
    await customAccounts(s);

    const so = await s.api("/sales-orders", {
      date: "2026-03-03",
      customerName: "Pelanggan A",
      lines: [{ description: "Barang A", qty: "2", unitPrice: "10000" }],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    await s.api(`/sales-orders/${so.body.id}/confirm`, {}, "POST");
    const detail = await s.api(`/sales-orders/${so.body.id}`);
    const lineId = (detail.body.lines as { id: string }[])[0].id;
    const d = await s.api("/deliveries", {
      soId: so.body.id,
      date: "2026-03-04",
      lines: [{ soLineId: lineId, qty: "2" }],
    });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const j = await journal(s, d.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1199")!.debit).toBe("20000.0000");
    expect(lines.find((l) => l.code === "4100")!.credit).toBe("20000.0000");
    expect(lines.some((l) => l.code === "1190")).toBe(false);
  });

  it("jurnal faktur penjualan memakai Akun Piutang Usaha dari preferensi", async () => {
    const s = await setup();
    await customAccounts(s);
    const si = await s.api("/sales-invoices", {
      date: "2026-03-05",
      customerName: "Pelanggan A",
      lines: [{ description: "Barang A", qty: "1", unitPrice: "15000" }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const j = await journal(s, si.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1299")!.debit).toBe("15000.0000");
    expect(lines.some((l) => l.code === "1200")).toBe(false);
  });

  it("jurnal faktur pembelian memakai Akun Utang Usaha dari preferensi", async () => {
    const s = await setup();
    await customAccounts(s);
    const pi = await s.api("/purchase-invoices", {
      date: "2026-03-06",
      supplierName: "Supplier A",
      lines: [{ description: "Barang A", qty: "3", unitPrice: "2000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    const j = await journal(s, pi.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "2199")!.credit).toBe("6000.0000");
    expect(lines.some((l) => l.code === "2100")).toBe(false);
  });

  it("penerimaan pembayaran penjualan mengkredit Akun Piutang Usaha dari preferensi", async () => {
    const s = await setup();
    await customAccounts(s);
    const si = await s.api("/sales-invoices", {
      date: "2026-03-07",
      customerName: "Pelanggan A",
      lines: [{ description: "Barang A", qty: "1", unitPrice: "5000" }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const rec = await s.api("/sales-receipts", {
      invoiceId: si.body.id,
      bankAccountId: s.bankAccountId,
      date: "2026-03-08",
      amount: "5000",
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    const j = await journal(s, rec.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1299")!.credit).toBe("5000.0000");
    expect(lines.some((l) => l.code === "1200")).toBe(false);
  });
});
