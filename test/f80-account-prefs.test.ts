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

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f80acc-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F80 Akun" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const s: Ctx = { token: reg.body.token, companyId: reg.body.company.id, bankAccountId: "" };
  const banks = await api(s, "/bank-accounts");
  expect(banks.status, JSON.stringify(banks.body)).toBe(200);
  s.bankAccountId = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return s;
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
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

describe("F80 poin 2: preferensi akun payroll/pajak/beban", () => {
  it("menyediakan field akun default payroll, pajak, dan beban dibayar dimuka", async () => {
    const s = await setup();
    const list = await api(s, "/module-preferences");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const mod = (name: string) => list.body.data.find((m: any) => m.module === name);
    const payroll = mod("payroll").values;
    expect(payroll.salaryExpenseAccount).toBe("6100");
    expect(payroll.pph21PayableAccount).toBe("2200");
    expect(payroll.payrollPayableAccount).toBe("2211");
    expect(payroll.payrollDeductionAccount).toBe("2210");
    const tax = mod("tax").values;
    expect(tax.vatOutputAccount).toBe("2110");
    expect(tax.vatInputAccount).toBe("1150");
    expect(tax.pphPayableAccount).toBe("2200");
    expect(tax.pphPrepaidAccount).toBe("1160");
    const expense = mod("expense").values;
    expect(expense.prepaidRentAccount).toBe("1540");
    expect(expense.prepaidRenovationAccount).toBe("1550");
    expect(expense.rentExpenseAccount).toBe("6200");
    expect(expense.renovationExpenseAccount).toBe("6320");
  });

  it("jurnal gaji memakai akun beban gaji, utang PPh 21, dan utang gaji dari preferensi", async () => {
    const s = await setup();
    const put = await api(
      s,
      "/module-preferences/payroll",
      { salaryExpenseAccount: "6200", pph21PayableAccount: "2160", payrollPayableAccount: "2130" },
      "PUT",
    );
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const emp = await api(s, "/employees", { name: "Ani", baseSalary: "10000000", ptkpStatus: "TK/0" });
    expect(emp.status, JSON.stringify(emp.body)).toBe(201);
    const pay = await api(s, "/payrolls", {
      employeeId: emp.body.id,
      date: "2026-01-31",
      period: "2026-01",
      bankAccountId: s.bankAccountId,
      calculation: "RATE",
      pph21Rate: "5",
      paymentMethod: "PAYABLE",
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.payment_method).toBe("PAYABLE");
    expect(pay.body.pph21).toBe("500000.0000");
    const lines = await journalCodes(pay.body.journal_id);
    expect(lines["6200"].debit).toBe("10000000.0000");
    expect(lines["2160"].credit).toBe("500000.0000");
    expect(lines["2130"].credit).toBe("9500000.0000");
  });

  it("master pajak baru memakai akun PPN/PPh dari preferensi", async () => {
    const s = await setup();
    const put = await api(
      s,
      "/module-preferences/tax",
      { vatOutputAccount: "4200", pphPayableAccount: "2160" },
      "PUT",
    );
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const ppn = await api(s, "/taxes", { code: "VAT-X", name: "PPN Keluaran X", kind: "PPN_OUT", rate: 11 });
    expect(ppn.status, JSON.stringify(ppn.body)).toBe(201);
    expect(ppn.body.account_code).toBe("4200");

    const pph = await api(s, "/taxes", { code: "PPH23-X", name: "PPh 23 X", kind: "PPH23", rate: 2 });
    expect(pph.status, JSON.stringify(pph.body)).toBe(201);
    expect(pph.body.account_code).toBe("2160");
  });

  it("sewa dibayar dimuka memakai akun dibayar dimuka dan beban dari preferensi", async () => {
    const s = await setup();
    const put = await api(
      s,
      "/module-preferences/expense",
      { prepaidRentAccount: "1170", rentExpenseAccount: "6300" },
      "PUT",
    );
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const created = await api(s, "/prepaid-expenses", {
      kind: "RENT",
      name: "Sewa Gudang",
      startDate: "2026-01-05",
      months: 2,
      total: "2000000",
      bankAccountId: s.bankAccountId,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.prepaidAccountCode).toBe("1170");
    expect(created.body.expenseAccountCode).toBe("6300");

    const amort = await api(s, "/prepaid-expenses/amortize", { period: "2026-01" });
    expect(amort.status, JSON.stringify(amort.body)).toBe(200);
    const lines = await journalCodes(amort.body.rows[0].journalId);
    expect(lines["6300"].debit).toBe("1000000.0000");
    expect(lines["1170"].credit).toBe("1000000.0000");
  });

  it("preferensi payroll ditolak bila kode akun tidak ada", async () => {
    const s = await setup();
    const put = await api(s, "/module-preferences/payroll", { salaryExpenseAccount: "9999" }, "PUT");
    expect(put.status).toBe(400);
  });
});
