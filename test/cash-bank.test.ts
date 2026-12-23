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

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Cash Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const byCode = (code: string) => (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === code)!.id;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const kas = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Kas")!.id;
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, cash: byCode("1100"), bankGl: byCode("1110"), revenue: byCode("4100"), expense: byCode("6100"), kas, bank };
}

async function bankBalance(token: string, companyId: string, bankAccountId: string): Promise<number> {
  const res = await call("/api/v1/bank-accounts", { token, companyId });
  const row = (res.body.data as { id: string; balance: string }[]).find((b) => b.id === bankAccountId)!;
  return Number(row.balance);
}

async function trialBalanced(token: string, companyId: string): Promise<boolean> {
  const tb = await call("/api/v1/reports/trial-balance", { token, companyId });
  return tb.body.balanced === true && tb.body.totalDebit === tb.body.totalCredit;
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

describe("bank accounts seed", () => {
  it("seeds Kas and Bank default accounts", async () => {
    const { token, companyId } = await setup();
    const res = await call("/api/v1/bank-accounts", { token, companyId });
    expect(res.status).toBe(200);
    const names = (res.body.data as { name: string; kind: string }[]).map((b) => `${b.kind}:${b.name}`);
    expect(names).toContain("CASH:Kas");
    expect(names).toContain("BANK:Bank");
  });
});

describe("cash receipt/payment/transfer", () => {
  it("receipt creates balanced journal and increases bank balance", async () => {
    const { token, companyId, kas, revenue } = await setup();
    const res = await call("/api/v1/cash-receipts", {
      token,
      companyId,
      body: { bankAccountId: kas, date: "2026-01-10", amount: "150", contraAccountCode: "4100", memo: "Jual tunai" },
    });
    expect(res.status).toBe(201);
    expect(res.body.journalNumber).toBeTruthy();
    expect(await bankBalance(token, companyId, kas)).toBe(150);
    expect(await trialBalanced(token, companyId)).toBe(true);
    const j = await call(`/api/v1/journals/${res.body.journalId}`, { token, companyId });
    expect(j.body.lines.length).toBe(2);
    expect(j.body.totalDebit).toBe(j.body.totalCredit);
    void revenue;
  });

  it("payment creates balanced journal and decreases bank balance", async () => {
    const { token, companyId, bank, expense } = await setup();
    await call("/api/v1/cash-receipts", {
      token,
      companyId,
      body: { bankAccountId: bank, date: "2026-01-10", amount: "200", contraAccountCode: "4100" },
    });
    const pay = await call("/api/v1/cash-payments", {
      token,
      companyId,
      body: { bankAccountId: bank, date: "2026-01-11", amount: "75", contraAccountId: expense, memo: "Gaji" },
    });
    expect(pay.status).toBe(201);
    expect(await bankBalance(token, companyId, bank)).toBe(125);
    expect(await trialBalanced(token, companyId)).toBe(true);
  });

  it("transfer moves balance between accounts and balances", async () => {
    const { token, companyId, kas, bank } = await setup();
    await call("/api/v1/cash-receipts", {
      token,
      companyId,
      body: { bankAccountId: kas, date: "2026-01-10", amount: "500", contraAccountCode: "4100" },
    });
    const tr = await call("/api/v1/cash-transfers", {
      token,
      companyId,
      body: { fromBankAccountId: kas, toBankAccountId: bank, date: "2026-01-12", amount: "300", memo: "Setor" },
    });
    expect(tr.status).toBe(201);
    expect(await bankBalance(token, companyId, kas)).toBe(200);
    expect(await bankBalance(token, companyId, bank)).toBe(300);
    expect(await trialBalanced(token, companyId)).toBe(true);
  });

  it("rejects amount 0 and negative with 400", async () => {
    const { token, companyId, kas } = await setup();
    for (const amount of ["0", "-5"]) {
      const res = await call("/api/v1/cash-receipts", {
        token,
        companyId,
        body: { bankAccountId: kas, date: "2026-01-10", amount, contraAccountCode: "4100" },
      });
      expect(res.status).toBe(400);
    }
    const pay = await call("/api/v1/cash-payments", {
      token,
      companyId,
      body: { bankAccountId: kas, date: "2026-01-10", amount: "0", contraAccountCode: "4100" },
    });
    expect(pay.status).toBe(400);
  });

  it("rejects transfer to same account with 400", async () => {
    const { token, companyId, kas } = await setup();
    const res = await call("/api/v1/cash-transfers", {
      token,
      companyId,
      body: { fromBankAccountId: kas, toBankAccountId: kas, date: "2026-01-12", amount: "10" },
    });
    expect(res.status).toBe(400);
  });

  it("lists transactions with filters", async () => {
    const { token, companyId, kas, bank } = await setup();
    await call("/api/v1/cash-receipts", {
      token,
      companyId,
      body: { bankAccountId: kas, date: "2026-01-10", amount: "100", contraAccountCode: "4100" },
    });
    await call("/api/v1/cash-transfers", {
      token,
      companyId,
      body: { fromBankAccountId: kas, toBankAccountId: bank, date: "2026-02-01", amount: "40" },
    });
    const res = await call(`/api/v1/cash-transactions?bankAccountId=${kas}&type=RECEIPT&from=2026-01-01&to=2026-01-31`, { token, companyId });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.data[0].type).toBe("RECEIPT");
  });
});

describe("void", () => {
  it("void reverses journal, restores balance, second void 400", async () => {
    const { token, companyId, kas } = await setup();
    const rec = await call("/api/v1/cash-receipts", {
      token,
      companyId,
      body: { bankAccountId: kas, date: "2026-01-10", amount: "100", contraAccountCode: "4100" },
    });
    expect(await bankBalance(token, companyId, kas)).toBe(100);

    const v1 = await call(`/api/v1/cash-transactions/${rec.body.id}/void`, { token, companyId, method: "POST" });
    expect(v1.status).toBe(201);
    expect(v1.body.status).toBe("VOID");
    expect(await bankBalance(token, companyId, kas)).toBe(0);
    expect(await trialBalanced(token, companyId)).toBe(true);

    const v2 = await call(`/api/v1/cash-transactions/${rec.body.id}/void`, { token, companyId, method: "POST" });
    expect(v2.status).toBe(400);
  });
});

describe("reconciliation", () => {
  it("computes book balance and difference, marks reconciled", async () => {
    const { token, companyId, bank } = await setup();
    await call("/api/v1/cash-receipts", {
      token,
      companyId,
      body: { bankAccountId: bank, date: "2026-01-10", amount: "400", contraAccountCode: "4100" },
    });
    await call("/api/v1/cash-receipts", {
      token,
      companyId,
      body: { bankAccountId: bank, date: "2026-02-15", amount: "100", contraAccountCode: "4100" },
    });
    const rec = await call("/api/v1/bank-reconciliations", {
      token,
      companyId,
      body: { bankAccountId: bank, statementDate: "2026-01-31", statementBalance: "380" },
    });
    expect(rec.status).toBe(201);
    expect(Number(rec.body.bookBalance)).toBe(400);
    expect(Number(rec.body.difference)).toBe(-20);

    const list = await call(`/api/v1/bank-reconciliations?bankAccountId=${bank}`, { token, companyId });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(Number(list.body.data[0].difference)).toBe(-20);

    const txs = await call(`/api/v1/cash-transactions?bankAccountId=${bank}`, { token, companyId });
    const jan = (txs.body.data as { date: string; reconciled_at: string | null }[]).find((t) => String(t.date).slice(0, 10) === "2026-01-10")!;
    const feb = (txs.body.data as { date: string; reconciled_at: string | null }[]).find((t) => String(t.date).slice(0, 10) === "2026-02-15")!;
    expect(jan.reconciled_at).toBeTruthy();
    expect(feb.reconciled_at).toBeNull();
  });
});

describe("viewer permissions", () => {
  it("viewer gets 403 on POST cash endpoints", async () => {
    const { companyId, kas } = await setup();
    const db = await getDb();
    const email = `viewer${randomUUID()}@example.com`;
    const userId = randomUUID();
    await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
    await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [companyId, userId]);
    const token = "viewer-" + randomUUID();
    await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [randomUUID(), userId, hashToken(token)]);

    const rec = await call("/api/v1/cash-receipts", {
      token,
      companyId,
      body: { bankAccountId: kas, date: "2026-01-10", amount: "10", contraAccountCode: "4100" },
    });
    expect(rec.status).toBe(403);
    const tr = await call("/api/v1/cash-transfers", {
      token,
      companyId,
      body: { fromBankAccountId: kas, toBankAccountId: kas, date: "2026-01-10", amount: "10" },
    });
    expect(tr.status).toBe(403);
    const recon = await call("/api/v1/bank-reconciliations", {
      token,
      companyId,
      body: { bankAccountId: kas, statementDate: "2026-01-31", statementBalance: "0" },
    });
    expect(recon.status).toBe(403);
    const read = await call("/api/v1/bank-accounts", { token, companyId });
    expect(read.status).toBe(200);
  });
});
