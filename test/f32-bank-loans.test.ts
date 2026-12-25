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
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `bloan${randomUUID()}@example.com`, password: "secret123", companyName: "Bank Loan Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  return { token, companyId, bankId: bank.id };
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

describe("F32 bank loans", () => {
  it("create loan, post journal, record installments, pay off and report", async () => {
    const s = await setup();
    const created = await api(s, "/bank-loans", {
      date: "2026-03-01",
      bankName: "Bank Mandiri",
      contractNo: "KTR-001",
      amount: "12000000",
      interestRate: "12",
      installments: 12,
      bankAccountId: s.bankId,
      memo: "Kredit modal kerja",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.number).toBe("BL-000001");
    expect(created.body.bankName).toBe("Bank Mandiri");
    expect(Number(created.body.principal)).toBe(12000000);
    expect(Number(created.body.interestAmount)).toBe(1440000);
    expect(Number(created.body.totalAmount)).toBe(13440000);
    expect(Number(created.body.installmentAmount)).toBe(1120000);
    expect(created.body.status).toBe("ACTIVE");
    expect(Number(created.body.remaining)).toBe(13440000);
    expect(await balanceOf(s, "2120")).toBe(-12000000);
    expect(await balanceOf(s, "1110")).toBe(12000000);

    const pay1 = await api(s, `/bank-loans/${created.body.id}/payments`, {
      date: "2026-04-01",
      amount: "1120000",
      bankAccountId: s.bankId,
    });
    expect(pay1.status, JSON.stringify(pay1.body)).toBe(201);
    expect(Number(pay1.body.paidPrincipal)).toBe(1120000);
    expect(Number(pay1.body.paidInterest)).toBe(0);
    expect(Number(pay1.body.remaining)).toBe(12320000);
    expect(pay1.body.payments).toHaveLength(1);
    expect(pay1.body.payments[0].number).toBe("BLP-000001");
    expect(await balanceOf(s, "2120")).toBe(-10880000);

    // Pay remaining principal 10880000 + interest 1440000 = 12320000
    const pay2 = await api(s, `/bank-loans/${created.body.id}/payments`, {
      date: "2026-05-01",
      amount: "12320000",
      bankAccountId: s.bankId,
    });
    expect(pay2.status, JSON.stringify(pay2.body)).toBe(201);
    expect(Number(pay2.body.paidPrincipal)).toBe(12000000);
    expect(Number(pay2.body.paidInterest)).toBe(1440000);
    expect(Number(pay2.body.remaining)).toBe(0);
    expect(pay2.body.status).toBe("PAID");
    expect(await balanceOf(s, "2120")).toBe(0);
    expect(await balanceOf(s, "6240")).toBe(1440000);

    const over = await api(s, `/bank-loans/${created.body.id}/payments`, {
      date: "2026-06-01",
      amount: "1000",
      bankAccountId: s.bankId,
    });
    expect(over.status).toBe(400);

    const detail = await api(s, `/bank-loans/${created.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.payments).toHaveLength(2);

    const report = await api(s, "/reports/bank-loans?bankName=mandiri");
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body.data).toHaveLength(1);
    expect(report.body.totals.principal).toBe("12000000.0000");
    expect(report.body.totals.paid).toBe("13440000.0000");
    expect(report.body.totals.remaining).toBe("0.0000");
    expect(report.body.summary[0].bankName).toBe("Bank Mandiri");
  });

  it("reject invalid input and void unpaid loan", async () => {
    const s = await setup();
    const bad = await api(s, "/bank-loans", {
      date: "2026-03-01",
      bankName: "Bank BCA",
      amount: "-5",
    });
    expect(bad.status).toBe(400);

    const noName = await api(s, "/bank-loans", { date: "2026-03-01", bankName: "", amount: "1000" });
    expect(noName.status).toBe(400);

    const badDate = await api(s, "/bank-loans", { date: "2026-13-40", bankName: "Bank BCA", amount: "1000" });
    expect(badDate.status).toBe(400);

    const badInst = await api(s, "/bank-loans", {
      date: "2026-03-01",
      bankName: "Bank BCA",
      amount: "1000",
      installments: 0,
    });
    expect(badInst.status).toBe(400);

    const loan = await api(s, "/bank-loans", {
      date: "2026-03-01",
      bankName: "Bank BCA",
      amount: "2000000",
      interestRate: "5",
      installments: 2,
      bankAccountId: s.bankId,
    });
    expect(loan.status, JSON.stringify(loan.body)).toBe(201);

    const voided = await api(s, `/bank-loans/${loan.body.id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(voided.body.status).toBe("VOID");
    expect(await balanceOf(s, "2120")).toBe(0);
    expect(await balanceOf(s, "1110")).toBe(0);
    expect(await balanceOf(s, "6240")).toBe(0);

    const again = await api(s, `/bank-loans/${loan.body.id}/void`, {});
    expect(again.status).toBe(400);

    const payVoid = await api(s, `/bank-loans/${loan.body.id}/payments`, {
      date: "2026-04-01",
      amount: "1000",
      bankAccountId: s.bankId,
    });
    expect(payVoid.status).toBe(400);

    // Loan with payment cannot be voided; list filter
    const loan2 = await api(s, "/bank-loans", {
      date: "2026-03-02",
      bankName: "Bank BTG Tbk",
      amount: "3000000",
      interestRate: "10",
      installments: 3,
      bankAccountId: s.bankId,
    });
    expect(loan2.status).toBe(201);
    const pay = await api(s, `/bank-loans/${loan2.body.id}/payments`, {
      date: "2026-04-02",
      amount: "1000000",
      bankAccountId: s.bankId,
    });
    expect(pay.status).toBe(201);
    const voidWithPay = await api(s, `/bank-loans/${loan2.body.id}/void`, {});
    expect(voidWithPay.status).toBe(400);

    const active = await api(s, "/bank-loans?status=ACTIVE");
    expect(active.status).toBe(200);
    expect((active.body.data as any[]).map((r) => r.bankName)).toEqual(["Bank BTG Tbk"]);
    const search = await api(s, "/bank-loans?bankName=btg");
    expect((search.body.data as any[]).length).toBe(1);
  });
});
