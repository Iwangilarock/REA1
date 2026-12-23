import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { NORMAL } from "../src/ledger.js";

let app: INestApplication;
let base: string;

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, {
    method: opts.body ? "POST" : "GET",
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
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

describe("auth e2e", () => {
  it("registers, logs in and reports me", async () => {
    const email = `u${randomUUID()}@example.com`;
    const reg = await call("/api/v1/auth/register", {
      body: { email, password: "secret123", companyName: "E2E Co" },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.token).toBeTruthy();
    const companyId = reg.body.company.id;

    const login = await call("/api/v1/auth/login", { body: { email, password: "secret123" } });
    expect(login.status).toBe(201);

    const me = await call("/api/v1/auth/me", { token: login.body.token, companyId });
    expect(me.status).toBe(200);
    expect(me.body.role).toBe("OWNER");
  });

  it("rejects bad login", async () => {
    const res = await call("/api/v1/auth/login", { body: { email: "nobody@example.com", password: "x" } });
    expect(res.status).toBe(401);
  });
});

describe("ledger e2e", () => {
  let token: string;
  let companyId: string;
  let cash: string;
  let revenue: string;

  async function account(code: string, name: string, type: keyof typeof NORMAL) {
    const res = await call("/api/v1/accounts", { token, companyId, body: { code, name, type } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  beforeAll(async () => {
    const email = `owner${randomUUID()}@example.com`;
    const reg = await call("/api/v1/auth/register", { body: { email, password: "secret123", companyName: "Ledger Co" } });
    token = reg.body.token;
    companyId = reg.body.company.id;
    cash = await account("9100", "Kas Uji", "ASSET");
    revenue = await account("9200", "Pendapatan Uji", "REVENUE");
  });

  it("rejects unbalanced journal with 400", async () => {
    const res = await call("/api/v1/journals", {
      token,
      companyId,
      body: {
        date: "2026-01-01",
        lines: [
          { accountId: cash, debit: "100" },
          { accountId: revenue, credit: "90" },
        ],
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("LedgerError");
  });

  it("posts balanced journal and trial balance balances", async () => {
    const res = await call("/api/v1/journals", {
      token,
      companyId,
      body: {
        date: "2026-01-02",
        memo: "Penjualan",
        lines: [
          { accountId: cash, debit: "250" },
          { accountId: revenue, credit: "250" },
        ],
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.number).toMatch(/^JV-/);

    const tb = await call("/api/v1/reports/trial-balance", { token, companyId });
    expect(tb.status).toBe(200);
    expect(tb.body.balanced).toBe(true);
    expect(tb.body.totalDebit).toBe(tb.body.totalCredit);

    const bs = await call("/api/v1/reports/balance-sheet", { token, companyId });
    expect(bs.status).toBe(200);
    expect(bs.body.balanced).toBe(true);

    const is = await call("/api/v1/reports/income-statement", { token, companyId });
    expect(is.status).toBe(200);
  });

  it("viewer is forbidden from writing (403)", async () => {
    const db = await getDb();
    const email = `viewer${randomUUID()}@example.com`;
    const userId = randomUUID();
    await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
    await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [companyId, userId]);
    const token_hash = (await import("../src/auth/auth.service.js")).hashToken("viewer-token");
    await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [randomUUID(), userId, token_hash]);

    const res = await call("/api/v1/accounts", {
      token: "viewer-token",
      companyId,
      body: { code: "9999", name: "Nope", type: "ASSET" },
    });
    expect(res.status).toBe(403);

    const read = await call("/api/v1/accounts", { token: "viewer-token", companyId });
    expect(read.status).toBe(200);
  });
});
