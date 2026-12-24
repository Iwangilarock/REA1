import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { hashToken } from "../src/auth/auth.service.js";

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
  bankId: string;
  employeeId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `loan${randomUUID()}@example.com`, password: "secret123", companyName: "Loan Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  const emp = await call("/api/v1/employees", {
    token,
    companyId,
    body: { name: "Budi", baseSalary: "5000000" },
  });
  expect(emp.status, JSON.stringify(emp.body)).toBe(201);
  return { token, companyId, bankId: bank.id, employeeId: emp.body.id as string };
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

describe("F25.2 employee loans", () => {
  it("create loan, post disbursement journal, record installments and report", async () => {
    const s = await setup();
    const created = await api(s, "/employee-loans", {
      employeeId: s.employeeId,
      date: "2026-03-01",
      amount: "1000000",
      interestRate: "10",
      installments: 4,
      bankAccountId: s.bankId,
      memo: "Pinjaman renovasi",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.number).toBe("EL-000001");
    expect(created.body.employeeName).toBe("Budi");
    expect(Number(created.body.principal)).toBe(1000000);
    expect(Number(created.body.interestAmount)).toBe(100000);
    expect(Number(created.body.totalAmount)).toBe(1100000);
    expect(created.body.installments).toBe(4);
    expect(Number(created.body.installmentAmount)).toBe(275000);
    expect(created.body.status).toBe("ACTIVE");
    expect(Number(created.body.remaining)).toBe(1100000);
    expect(await balanceOf(s, "1170")).toBe(1000000);
    expect(await balanceOf(s, "1110")).toBe(-1000000);

    const bank = await api(s, "/bank-accounts");
    const bankRow = (bank.body.data as any[]).find((b) => b.id === s.bankId);
    expect(Number(bankRow.balance)).toBe(-1000000);

    const pay1 = await api(s, `/employee-loans/${created.body.id}/payments`, {
      date: "2026-04-01",
      amount: "275000",
      bankAccountId: s.bankId,
    });
    expect(pay1.status, JSON.stringify(pay1.body)).toBe(201);
    expect(Number(pay1.body.paidPrincipal)).toBe(275000);
    expect(Number(pay1.body.paidInterest)).toBe(0);
    expect(Number(pay1.body.remaining)).toBe(825000);
    expect(pay1.body.payments).toHaveLength(1);
    expect(pay1.body.payments[0].number).toBe("ELP-000001");
    expect(Number(pay1.body.payments[0].principalPortion)).toBe(275000);
    expect(await balanceOf(s, "1170")).toBe(725000);

    // Pay remaining principal + interest in one go (next 3 installments worth)
    const pay2 = await api(s, `/employee-loans/${created.body.id}/payments`, {
      date: "2026-05-01",
      amount: "825000",
      bankAccountId: s.bankId,
    });
    expect(pay2.status).toBe(201);
    expect(Number(pay2.body.paidPrincipal)).toBe(1000000);
    expect(Number(pay2.body.paidInterest)).toBe(100000);
    expect(Number(pay2.body.remaining)).toBe(0);
    expect(pay2.body.status).toBe("PAID");
    expect(await balanceOf(s, "1170")).toBe(0);
    expect(await balanceOf(s, "4200")).toBe(-100000);
    expect(await balanceOf(s, "1110")).toBe(100000);

    const over = await api(s, `/employee-loans/${created.body.id}/payments`, {
      date: "2026-05-02",
      amount: "1",
      bankAccountId: s.bankId,
    });
    expect(over.status).toBe(400);

    const list = await api(s, "/employee-loans?status=PAID");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].number).toBe("EL-000001");

    const rep = await api(s, "/reports/employee-loans?from=2026-03-01&to=2026-03-31");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.data).toHaveLength(1);
    expect(Number(rep.body.totals.principal)).toBe(1000000);
    expect(Number(rep.body.totals.interest)).toBe(100000);
    expect(Number(rep.body.totals.paid)).toBe(1100000);
    expect(Number(rep.body.totals.remaining)).toBe(0);
    expect(rep.body.summary).toHaveLength(1);
    expect(rep.body.summary[0].employeeName).toBe("Budi");
    expect(rep.body.summary[0].loans).toBe(1);
  });

  it("void without payments reverses journal; void rejected when payments exist; validations", async () => {
    const s = await setup();
    const badEmp = await api(s, "/employee-loans", {
      employeeId: randomUUID(),
      date: "2026-03-01",
      amount: "100",
    });
    expect(badEmp.status).toBe(404);
    const badAmt = await api(s, "/employee-loans", {
      employeeId: s.employeeId,
      date: "2026-03-01",
      amount: "0",
    });
    expect(badAmt.status).toBe(400);
    const badDate = await api(s, "/employee-loans", {
      employeeId: s.employeeId,
      date: "2026-02-30",
      amount: "100",
    });
    expect(badDate.status).toBe(400);
    const badInst = await api(s, "/employee-loans", {
      employeeId: s.employeeId,
      date: "2026-03-01",
      amount: "100",
      installments: 0,
    });
    expect(badInst.status).toBe(400);

    const loan = await api(s, "/employee-loans", {
      employeeId: s.employeeId,
      date: "2026-03-01",
      amount: "500000",
      bankAccountId: s.bankId,
    });
    expect(loan.status).toBe(201);
    expect(Number(loan.body.interestAmount)).toBe(0);
    expect(Number(loan.body.installmentAmount)).toBe(500000);

    const voided = await api(s, `/employee-loans/${loan.body.id}/void`, {}, "POST");
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");
    expect(voided.body.payments).toHaveLength(0);
    const voidTwice = await api(s, `/employee-loans/${loan.body.id}/void`, {}, "POST");
    expect(voidTwice.status).toBe(400);

    const loan2 = await api(s, "/employee-loans", {
      employeeId: s.employeeId,
      date: "2026-03-02",
      amount: "200000",
      bankAccountId: s.bankId,
    });
    const pay = await api(s, `/employee-loans/${loan2.body.id}/payments`, {
      date: "2026-03-03",
      amount: "100000",
      bankAccountId: s.bankId,
    });
    expect(pay.status).toBe(201);
    const voidWithPay = await api(s, `/employee-loans/${loan2.body.id}/void`, {}, "POST");
    expect(voidWithPay.status).toBe(400);

    const missing = await api(s, `/employee-loans/${randomUUID()}`);
    expect(missing.status).toBe(404);

    // Viewer blocked
    const db = await getDb();
    const email = `viewer${randomUUID()}@example.com`;
    const userId = randomUUID();
    await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
    await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [s.companyId, userId]);
    const token = "viewer-" + randomUUID();
    await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [randomUUID(), userId, hashToken(token)]);
    const forbidden = await call("/api/v1/employee-loans", {
      token,
      companyId: s.companyId,
      body: { employeeId: s.employeeId, date: "2026-03-01", amount: "100" },
    });
    expect(forbidden.status).toBe(403);
  });
});
