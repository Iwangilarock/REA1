import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; }
async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `b${randomUUID()}@example.com`, password: "secret123", companyName: "Budget Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}
async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}
async function codeId(s: Ctx, code: string): Promise<string> {
  const r = await api(s, "/accounts");
  const a = (r.body.data as { id: string; code: string }[]).find((x) => x.code === code);
  if (!a) throw new Error(`account ${code} missing`);
  return a.id;
}

describe("F44 budget transfers", () => {
  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalFilters(new DomainErrorFilter());
    await app.listen(0, "127.0.0.1");
    const addr = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;
  });
  afterAll(async () => { await app.close(); });

  it("moves budget between accounts and validates errors", async () => {
    const s = await setup();
    const sewa = await codeId(s, "6200");
    const lain = await codeId(s, "6900");
    const ekuitas = await codeId(s, "3100");

    const b1 = await api(s, "/budgets", { accountId: sewa, period: "2026-05", amount: "1000000", memo: "sewa" });
    expect(b1.status, JSON.stringify(b1.body)).toBe(201);
    const b2 = await api(s, "/budgets", { accountId: lain, period: "2026-05", amount: "200000", memo: "lain" });
    expect(b2.status, JSON.stringify(b2.body)).toBe(201);

    const t = await api(s, "/budget-transfers", {
      period: "2026-05", fromAccountId: sewa, toAccountId: lain, amount: "300000", memo: "re-alokasi",
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.number).toBe("BT-000001");
    expect(t.body.period).toBe("2026-05");
    expect(t.body.fromAccountCode).toBe("6200");
    expect(t.body.toAccountCode).toBe("6900");
    expect(t.body.amount).toBe("300000.0000");
    expect(t.body.fromBalance).toBe("700000.0000");
    expect(t.body.toBalance).toBe("500000.0000");

    const list = await api(s, "/budgets?period=2026-05");
    const budgets = list.body.data as { accountId: string; amount: string }[];
    expect(budgets.find((b) => b.accountId === sewa)!.amount).toBe("700000.0000");
    expect(budgets.find((b) => b.accountId === lain)!.amount).toBe("500000.0000");

    const varR = await api(s, "/reports/budget-variance?period=2026-05");
    expect(varR.status, JSON.stringify(varR.body)).toBe(200);
    const rows = varR.body.rows as { accountCode: string; budget: string }[];
    expect(rows.find((r) => r.accountCode === "6200")!.budget).toBe("700000.0000");
    expect(rows.find((r) => r.accountCode === "6900")!.budget).toBe("500000.0000");

    const tl = await api(s, "/budget-transfers?period=2026-05");
    expect(tl.status).toBe(200);
    expect(tl.body.data.length).toBe(1);
    expect(tl.body.data[0].number).toBe("BT-000001");
    expect(tl.body.data[0].fromAccountCode).toBe("6200");
    expect(tl.body.data[0].toAccountCode).toBe("6900");

    // Validasi
    const same = await api(s, "/budget-transfers", {
      period: "2026-05", fromAccountId: sewa, toAccountId: sewa, amount: "1000",
    });
    expect(same.status).toBe(400);
    const over = await api(s, "/budget-transfers", {
      period: "2026-05", fromAccountId: sewa, toAccountId: lain, amount: "9999999",
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toBe("Insufficient source budget");
    const zero = await api(s, "/budget-transfers", {
      period: "2026-05", fromAccountId: sewa, toAccountId: lain, amount: "0",
    });
    expect(zero.status).toBe(400);
    const noPeriod = await api(s, "/budget-transfers", {
      fromAccountId: sewa, toAccountId: lain, amount: "1000",
    });
    expect(noPeriod.status).toBe(400);
    const noSrc = await api(s, "/budget-transfers", {
      period: "2026-05", fromAccountId: ekuitas, toAccountId: lain, amount: "1000",
    });
    expect(noSrc.status).toBe(400);
    const missingDest = await api(s, "/budget-transfers", {
      period: "2026-06", fromAccountId: sewa, toAccountId: lain, amount: "1000",
    });
    expect(missingDest.status).toBe(404);
    expect(missingDest.body.message).toBe("Source budget not found");
  });
});
