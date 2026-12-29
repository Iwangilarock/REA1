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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f190${randomUUID()}@example.com`, password: "secret123", companyName: "F190 Rekening Koran Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string; kind: string }[]).find((b) => b.kind === "BANK")!.id;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const expense = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "6100")!.id;
  return { token, companyId, bank, expense };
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

describe("F190: impor rekening koran + pencocokan otomatis", () => {
  it("impor CSV, cocok otomatis penerimaan & pembayaran, baris tanpa pasangan tetap UNMATCHED, duplikat dilewati", async () => {
    const s = await setup();
    const rc = await call("/api/v1/cash-receipts", {
      token: s.token, companyId: s.companyId,
      body: { bankAccountId: s.bank, date: "2026-01-10", amount: "150", contraAccountCode: "4100", memo: "TRF pelanggan A" },
    });
    expect(rc.status, JSON.stringify(rc.body)).toBe(201);
    const pay = await call("/api/v1/cash-payments", {
      token: s.token, companyId: s.companyId,
      body: { bankAccountId: s.bank, date: "2026-01-11", amount: "75", contraAccountId: s.expense, memo: "Gaji" },
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);

    const csv = [
      "tanggal;keterangan;mutasi;saldo",
      "10/01/2026;TRF pelanggan A;150;1.150,00",
      "11/01/2026;Gaji;-75,00;1.075,00",
      "12/01/2026;Biaya bank;-5,00;1.070,00",
    ].join("\n");
    const imp = await call("/api/v1/bank-statements/import", {
      token: s.token, companyId: s.companyId, body: { bankAccountId: s.bank, csv },
    });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body.imported).toBe(3);
    expect(imp.body.duplicates).toBe(0);
    expect(imp.body.matched).toBe(2);
    expect(imp.body.unmatched).toBe(1);
    const rows = imp.body.data as { status: string; amount: string; matched_journal_number: string | null }[];
    expect(rows.length).toBe(3);
    const matched = rows.filter((r) => r.status === "MATCHED");
    expect(matched.length).toBe(2);
    expect(matched.every((r) => !!r.matched_journal_number)).toBe(true);
    const unmatched = rows.find((r) => r.status === "UNMATCHED")!;
    expect(Number(unmatched.amount)).toBe(-5);

    const tx = await call(`/api/v1/cash-transactions?bankAccountId=${s.bank}`, { token: s.token, companyId: s.companyId });
    const reconciled = (tx.body.data as { reconciled_at: string | null }[]).filter((t) => t.reconciled_at);
    expect(reconciled.length).toBe(2);

    const again = await call("/api/v1/bank-statements/import", {
      token: s.token, companyId: s.companyId, body: { bankAccountId: s.bank, csv },
    });
    expect(again.status).toBe(201);
    expect(again.body.imported).toBe(0);
    expect(again.body.duplicates).toBe(3);
    expect(again.body.matched).toBe(0);
  });

  it("cocok manual, batal cocok, validasi jumlah & status", async () => {
    const s = await setup();
    const rc = await call("/api/v1/cash-receipts", {
      token: s.token, companyId: s.companyId,
      body: { bankAccountId: s.bank, date: "2026-02-05", amount: "400", contraAccountCode: "4100", memo: "Setoran" },
    });
    expect(rc.status).toBe(201);
    const csv = "tanggal,keterangan,mutasi\n2026-02-05,Setoran,400";
    const imp = await call("/api/v1/bank-statements/import", {
      token: s.token, companyId: s.companyId, body: { bankAccountId: s.bank, csv, autoMatch: false },
    });
    expect(imp.status).toBe(201);
    expect(imp.body.imported).toBe(1);
    expect(imp.body.matched).toBe(0);
    const stmtId = imp.body.data[0].id as string;

    const tx = await call(`/api/v1/cash-transactions?bankAccountId=${s.bank}`, { token: s.token, companyId: s.companyId });
    const txId = (tx.body.data as { id: string; reconciled_at: string | null }[]).find((t) => !t.reconciled_at)!.id;

    const auto = await call("/api/v1/bank-statements/auto-match", { token: s.token, companyId: s.companyId, body: { bankAccountId: s.bank } });
    expect(auto.status).toBe(201);
    expect(auto.body.matched).toBe(1);

    const list = await call(`/api/v1/bank-statements?bankAccountId=${s.bank}&status=MATCHED`, { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].matched_transaction_id).toBe(txId);

    const unmatch = await call(`/api/v1/bank-statements/${stmtId}/unmatch`, { token: s.token, companyId: s.companyId, body: {} });
    expect(unmatch.status).toBe(201);
    expect(unmatch.body.status).toBe("UNMATCHED");
    const txAfter = await call(`/api/v1/cash-transactions?bankAccountId=${s.bank}`, { token: s.token, companyId: s.companyId });
    expect((txAfter.body.data as { reconciled_at: string | null }[]).every((t) => !t.reconciled_at)).toBe(true);

    const wrong = await call(`/api/v1/bank-statements/${stmtId}/match`, {
      token: s.token, companyId: s.companyId, body: { transactionId: randomUUID() },
    });
    expect(wrong.status).toBe(404);
    const match = await call(`/api/v1/bank-statements/${stmtId}/match`, {
      token: s.token, companyId: s.companyId, body: { transactionId: txId },
    });
    expect(match.status, JSON.stringify(match.body)).toBe(201);
    expect(match.body.status).toBe("MATCHED");
    const twice = await call(`/api/v1/bank-statements/${stmtId}/match`, {
      token: s.token, companyId: s.companyId, body: { transactionId: txId },
    });
    expect(twice.status).toBe(400);
  });

  it("validasi CSV/baris: header tanpa tanggal, tanggal salah, nominal nol, tanpa bankAccountId", async () => {
    const s = await setup();
    const noBank = await call("/api/v1/bank-statements/import", { token: s.token, companyId: s.companyId, body: { csv: "a,b\n1,2" } });
    expect(noBank.status).toBe(400);
    const noDate = await call("/api/v1/bank-statements/import", {
      token: s.token, companyId: s.companyId, body: { bankAccountId: s.bank, csv: "keterangan,mutasi\nA,10" },
    });
    expect(noDate.status).toBe(400);
    const badRow = await call("/api/v1/bank-statements/import", {
      token: s.token, companyId: s.companyId, body: { bankAccountId: s.bank, csv: "tanggal,keterangan,mutasi\n2026-13-40,A,10" },
    });
    expect(badRow.status).toBe(400);
    const zero = await call("/api/v1/bank-statements/import", {
      token: s.token, companyId: s.companyId, body: { bankAccountId: s.bank, csv: "tanggal,keterangan,mutasi\n2026-03-01,A,0" },
    });
    expect(zero.status).toBe(400);
    const rowsForm = await call("/api/v1/bank-statements/import", {
      token: s.token, companyId: s.companyId,
      body: { bankAccountId: s.bank, rows: [{ date: "2026-03-02", description: "Lain", debit: "20", credit: "" }], autoMatch: false },
    });
    expect(rowsForm.status, JSON.stringify(rowsForm.body)).toBe(201);
    expect(rowsForm.body.imported).toBe(1);
    expect(Number(rowsForm.body.data[0].amount)).toBe(-20);
  });
});
