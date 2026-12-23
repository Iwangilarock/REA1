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

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Ledger Report Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const byCode = (code: string) => (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === code)!.id;
  return { token, companyId, cash: byCode("1100"), revenue: byCode("4100") };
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

describe("journal list/detail", () => {
  it("filters journals by date range", async () => {
    const { token, companyId, cash, revenue } = await setup();
    for (const date of ["2026-01-05", "2026-02-10", "2026-03-15"]) {
      await call("/api/v1/journals", {
        token,
        companyId,
        body: {
          date,
          lines: [
            { accountId: cash, debit: "100" },
            { accountId: revenue, credit: "100" },
          ],
        },
      });
    }
    const res = await call("/api/v1/journals?from=2026-02-01&to=2026-02-28", { token, companyId });
    expect(res.status).toBe(200);
    const dates = (res.body.data as { date: string }[]).map((j) => String(j.date).slice(0, 10));
    expect(dates).toEqual(["2026-02-10"]);
    expect(res.body.total).toBe(1);
  });

  it("returns journal detail with account code/name and totals", async () => {
    const { token, companyId, cash, revenue } = await setup();
    const post = await call("/api/v1/journals", {
      token,
      companyId,
      body: {
        date: "2026-01-02",
        memo: "Jual",
        lines: [
          { accountId: cash, debit: "250" },
          { accountId: revenue, credit: "250" },
        ],
      },
    });
    const detail = await call(`/api/v1/journals/${post.body.id}`, { token, companyId });
    expect(detail.status).toBe(200);
    expect(detail.body.lines.length).toBe(2);
    expect(detail.body.lines[0].code).toBeTruthy();
    expect(detail.body.lines[0].name).toBeTruthy();
    expect(Number(detail.body.totalDebit)).toBe(250);
    expect(Number(detail.body.totalCredit)).toBe(250);
  });

  it("rejects a second reverse with 400", async () => {
    const { token, companyId, cash, revenue } = await setup();
    const post = await call("/api/v1/journals", {
      token,
      companyId,
      body: {
        date: "2026-01-03",
        lines: [
          { accountId: cash, debit: "50" },
          { accountId: revenue, credit: "50" },
        ],
      },
    });
    const first = await call(`/api/v1/journals/${post.body.id}/reverse`, { token, companyId, method: "POST" });
    expect(first.status).toBe(201);
    const second = await call(`/api/v1/journals/${post.body.id}/reverse`, { token, companyId, method: "POST" });
    expect(second.status).toBe(400);
  });
});

describe("ledger report", () => {
  it("computes opening balance and running balance", async () => {
    const { token, companyId, cash, revenue } = await setup();
    await call("/api/v1/journals", {
      token,
      companyId,
      body: { date: "2026-01-01", lines: [{ accountId: cash, debit: "100" }, { accountId: revenue, credit: "100" }] },
    });
    await call("/api/v1/journals", {
      token,
      companyId,
      body: { date: "2026-02-01", lines: [{ accountId: cash, debit: "50" }, { accountId: revenue, credit: "50" }] },
    });
    await call("/api/v1/journals", {
      token,
      companyId,
      body: { date: "2026-02-15", lines: [{ accountId: revenue, debit: "30" }, { accountId: cash, credit: "30" }] },
    });

    const rep = await call(`/api/v1/reports/ledger?accountId=${cash}&from=2026-02-01&to=2026-02-28`, { token, companyId });
    expect(rep.status).toBe(200);
    expect(Number(rep.body.openingBalance)).toBe(100);
    expect(rep.body.lines.length).toBe(2);
    expect(Number(rep.body.lines[0].balance)).toBe(150);
    expect(Number(rep.body.lines[1].balance)).toBe(120);
    expect(Number(rep.body.closingBalance)).toBe(120);
  });

  it("returns opening balance for account without movement in range", async () => {
    const { token, companyId, cash, revenue } = await setup();
    await call("/api/v1/journals", {
      token,
      companyId,
      body: { date: "2026-01-01", lines: [{ accountId: cash, debit: "100" }, { accountId: revenue, credit: "100" }] },
    });
    const rep = await call(`/api/v1/reports/ledger?accountId=${cash}&from=2026-03-01&to=2026-03-31`, { token, companyId });
    expect(rep.status).toBe(200);
    expect(rep.body.lines.length).toBe(0);
    expect(Number(rep.body.openingBalance)).toBe(100);
    expect(Number(rep.body.closingBalance)).toBe(100);
  });
});
