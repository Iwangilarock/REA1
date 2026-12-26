import "reflect-metadata";
import { randomUUID } from "node:crypto";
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
  accounts: { id: string; code: string; name: string; type: string }[];
  bank: string;
  bankAccountId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "F62 Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const acc = await call("/api/v1/accounts", { token, companyId });
  const accounts = acc.body.data as { id: string; code: string; name: string; type: string }[];
  const bank = (await call("/api/v1/bank-accounts", { token, companyId })).body.data[0] as {
    id: string;
    account_id: string;
  };
  return { token, companyId, accounts, bank: bank.account_id, bankAccountId: bank.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

function accId(s: Ctx, code: string): string {
  const a = s.accounts.find((x) => x.code === code);
  if (!a) throw new Error(`account ${code} not found`);
  return a.id;
}

async function journalLines(s: Ctx, journalId: string) {
  const j = await api(s, `/journals/${journalId}`);
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  const lines = j.body.lines as { code: string; debit: string; credit: string }[];
  const totalDebit = lines.reduce((a, l) => a + Number(l.debit), 0);
  const totalCredit = lines.reduce((a, l) => a + Number(l.credit), 0);
  return {
    lines,
    totalDebit: j.body.totalDebit ?? totalDebit.toFixed(4),
    totalCredit: j.body.totalCredit ?? totalCredit.toFixed(4),
    balanced: j.body.balanced ?? totalDebit === totalCredit,
  };
}

async function tbBalance(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const line = (tb.body.lines as { code: string; balance: string }[]).find((l) => l.code === code);
  return line ? Number(line.balance) : 0;
}

async function expectBalanced(s: Ctx) {
  const bs = await api(s, "/reports/balance-sheet");
  expect(bs.status, JSON.stringify(bs.body)).toBe(200);
  expect(bs.body.balanced).toBe(true);
  const tb = await api(s, "/reports/trial-balance");
  expect(tb.body.balanced).toBe(true);
  expect(tb.body.totalDebit).toBe(tb.body.totalCredit);
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => {
  await app.close();
});

describe("F62 retur pembelian biaya/jasa", () => {
  it("faktur biaya/jasa: baris ke akun EXPENSE, jurnal benar, validasi akun", async () => {
    const s = await setup();
    const r = await api(s, "/purchase-invoices", {
      date: "2026-02-01",
      supplierName: "Konsultan Pajak",
      taxAmount: "110000",
      lines: [
        { description: "Jasa konsultasi", qty: "1", unitPrice: "1000000", accountId: accId(s, "6200") },
      ],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.kind).toBe("EXPENSE");

    const j = await journalLines(s, r.body.journalId);
    expect(j.balanced).toBe(true);
    expect(j.lines.find((l) => l.code === "6200")).toMatchObject({ debit: "1000000.0000", credit: "0.0000" });
    expect(j.lines.find((l) => l.code === "1150")).toMatchObject({ debit: "110000.0000", credit: "0.0000" });
    expect(j.lines.find((l) => l.code === "2100")).toMatchObject({ debit: "0.0000", credit: "1110000.0000" });
    expect(j.lines.find((l) => l.code === "1300")).toBeUndefined();

    const detail = await api(s, `/purchase-invoices/${r.body.id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.kind).toBe("EXPENSE");
    expect(detail.body.lines[0]).toMatchObject({ account_id: accId(s, "6200"), account_code: "6200" });

    // akun bukan EXPENSE ditolak
    const badType = await api(s, "/purchase-invoices", {
      date: "2026-02-01",
      supplierName: "X",
      lines: [{ description: "Salah", qty: "1", unitPrice: "100", accountId: accId(s, "1100") }],
    });
    expect(badType.status).toBe(400);
    expect(badType.body.message).toMatch(/EXPENSE/);

    // akun tidak ada ditolak
    const missing = await api(s, "/purchase-invoices", {
      date: "2026-02-01",
      supplierName: "X",
      lines: [{ description: "Salah", qty: "1", unitPrice: "100", accountId: randomUUID() }],
    });
    expect(missing.status).toBe(404);
    await expectBalanced(s);
  });

  it("faktur campuran (barang + biaya) memisahkan debit 1300 dan akun beban", async () => {
    const s = await setup();
    const r = await api(s, "/purchase-invoices", {
      date: "2026-02-02",
      supplierName: "Supplier Campur",
      lines: [
        { description: "Barang", qty: "2", unitPrice: "500000" },
        { description: "Ongkos kirim", qty: "1", unitPrice: "200000", accountId: accId(s, "6900") },
      ],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.kind).toBe("MIXED");
    const j = await journalLines(s, r.body.journalId);
    expect(j.lines.find((l) => l.code === "1300")).toMatchObject({ debit: "1000000.0000", credit: "0.0000" });
    expect(j.lines.find((l) => l.code === "6900")).toMatchObject({ debit: "200000.0000", credit: "0.0000" });
    expect(j.lines.find((l) => l.code === "2100")).toMatchObject({ debit: "0.0000", credit: "1200000.0000" });

    // biaya tidak boleh dengan PO
    const withPo = await api(s, "/purchase-invoices", {
      date: "2026-02-02",
      supplierName: "X",
      poId: randomUUID(),
      lines: [{ description: "Jasa", qty: "1", unitPrice: "100", accountId: accId(s, "6200") }],
    });
    expect(withPo.status).toBe(400);
    expect(withPo.body.message).toMatch(/purchase order/i);
    await expectBalanced(s);
  });

  it("retur pembelian biaya/jasa: kredit akun beban, PPN, refund bank, retur barang tetap 1300", async () => {
    const s = await setup();
    const inv = await api(s, "/purchase-invoices", {
      date: "2026-02-03",
      supplierName: "Jasa A",
      taxAmount: "110000",
      lines: [{ description: "Jasa", qty: "1", unitPrice: "1000000", accountId: accId(s, "6200") }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    // akunId yang bukan akun beban faktur ditolak
    const badAcct = await api(s, "/purchase-returns", {
      invoiceId: inv.body.id,
      date: "2026-02-05",
      lines: [{ description: "Jasa", qty: "1", unitPrice: "500000", accountId: accId(s, "6900") }],
    });
    expect(badAcct.status).toBe(400);
    expect(badAcct.body.message).toMatch(/expense account/i);

    const ret = await api(s, "/purchase-returns", {
      invoiceId: inv.body.id,
      date: "2026-02-05",
      taxAmount: "55000",
      refundBankAccountId: s.bankAccountId,
      lines: [{ description: "Jasa batal", qty: "1", unitPrice: "500000", accountId: accId(s, "6200") }],
    });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    expect(ret.body.returnType).toBe("EXPENSE");
    expect(ret.body.lines[0].account_id).toBe(accId(s, "6200"));

    const j = await journalLines(s, ret.body.journalId);
    expect(j.balanced).toBe(true);
    expect(j.lines.find((l) => l.code === "6200")).toMatchObject({ debit: "0.0000", credit: "500000.0000" });
    expect(j.lines.find((l) => l.code === "1150")).toMatchObject({ debit: "0.0000", credit: "55000.0000" });
    expect(j.lines.find((l) => l.code === "1300")).toBeUndefined();
    expect(j.lines.find((l) => l.code === "1110")).toMatchObject({ debit: "555000.0000", credit: "0.0000" });

    const list = await api(s, "/purchase-returns");
    const row = (list.body.data as { id: string; return_type: string }[]).find((x) => x.id === ret.body.id);
    expect(row?.return_type).toBe("EXPENSE");
    const detail = await api(s, `/purchase-returns/${ret.body.id}`);
    expect(detail.body.returnType).toBe("EXPENSE");
    expect(detail.body.lines[0].account_code).toBe("6200");

    // retur barang tetap mengkredit 1300
    const inv2 = await api(s, "/purchase-invoices", {
      date: "2026-02-03",
      supplierName: "Supplier B",
      lines: [{ description: "Barang", qty: "1", unitPrice: "400000" }],
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    const ret2 = await api(s, "/purchase-returns", {
      invoiceId: inv2.body.id,
      date: "2026-02-06",
      lines: [{ description: "Barang retur", qty: "1", unitPrice: "400000" }],
    });
    expect(ret2.status, JSON.stringify(ret2.body)).toBe(201);
    expect(ret2.body.returnType).toBe("GOODS");
    const j2 = await journalLines(s, ret2.body.journalId);
    expect(j2.lines.find((l) => l.code === "1300")).toMatchObject({ debit: "0.0000", credit: "400000.0000" });
    expect(j2.lines.find((l) => l.code === "2100")).toMatchObject({ debit: "400000.0000", credit: "0.0000" });

    // retur penjualan tidak menerima accountId
    const si = await api(s, "/sales-invoices", {
      date: "2026-02-03",
      customerName: "Pelanggan A",
      lines: [{ description: "Barang", qty: "1", unitPrice: "100000" }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const badSales = await api(s, "/sales-returns", {
      invoiceId: si.body.id,
      date: "2026-02-06",
      lines: [{ description: "Barang", qty: "1", unitPrice: "100000", accountId: accId(s, "6200") }],
    });
    expect(badSales.status).toBe(400);
    expect(badSales.body.message).toMatch(/purchase returns/i);

    expect(await tbBalance(s, "6200")).toBe(500000);
    await expectBalanced(s);
  });

  it("retur tukar (exchange) biaya/jasa: debit akun beban baru, kredit akun beban retur, selisih ke utang usaha", async () => {
    const s = await setup();
    const inv = await api(s, "/purchase-invoices", {
      date: "2026-02-04",
      supplierName: "Jasa B",
      lines: [{ description: "Jasa", qty: "1", unitPrice: "1000000", accountId: accId(s, "6200") }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const ret = await api(s, "/purchase-returns", {
      invoiceId: inv.body.id,
      date: "2026-02-07",
      lines: [{ description: "Jasa retur", qty: "1", unitPrice: "1000000", accountId: accId(s, "6200") }],
      exchangeLines: [{ description: "Jasa pengganti", qty: "1", unitPrice: "800000", accountId: accId(s, "6900") }],
    });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    expect(ret.body.returnType).toBe("EXPENSE");
    const j = await journalLines(s, ret.body.journalId);
    expect(j.balanced).toBe(true);
    expect(j.lines.find((l) => l.code === "6900")).toMatchObject({ debit: "800000.0000", credit: "0.0000" });
    expect(j.lines.find((l) => l.code === "6200")).toMatchObject({ debit: "0.0000", credit: "1000000.0000" });
    expect(j.lines.find((l) => l.code === "2100")).toMatchObject({ debit: "200000.0000", credit: "0.0000" });
    expect(j.lines.find((l) => l.code === "1300")).toBeUndefined();
    expect(await tbBalance(s, "6200")).toBe(0);
    expect(await tbBalance(s, "6900")).toBe(800000);

    // void retur mengembalikan saldo
    const v = await api(s, `/purchase-returns/${ret.body.id}/void`, {}, "POST");
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(await tbBalance(s, "6200")).toBe(1000000);
    expect(await tbBalance(s, "6900")).toBe(0);
    await expectBalanced(s);
  });
});
