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

async function register() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "COA Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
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

describe("COA", () => {
  it("seeds default COA on register", async () => {
    const { token, companyId } = await register();
    const res = await call("/api/v1/accounts", { token, companyId });
    expect(res.status).toBe(200);
    const codes = (res.body.data as { code: string }[]).map((a) => a.code);
    for (const c of ["1100", "1110", "1200", "1300", "1500", "1510", "2100", "2200", "3100", "3200", "4100", "4200", "5100", "6100", "6200", "6300", "6900"]) {
      expect(codes).toContain(c);
    }
    expect(res.body.groups.ASSET.length).toBeGreaterThan(0);
    expect(res.body.groups.ASSET[0].normalBalance).toBe("DEBIT");
    expect(res.body.groups.LIABILITY[0].normalBalance).toBe("CREDIT");
  });

  it("rejects duplicate account code with 400/409", async () => {
    const { token, companyId } = await register();
    const res = await call("/api/v1/accounts", {
      token,
      companyId,
      body: { code: "1100", name: "Dup", type: "ASSET" },
    });
    expect([400, 409]).toContain(res.status);
  });

  it("rejects changing type of an account with journals (400)", async () => {
    const { token, companyId } = await register();
    const accounts = await call("/api/v1/accounts", { token, companyId });
    const cash = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "1100")!;
    const rev = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "4100")!;
    const post = await call("/api/v1/journals", {
      token,
      companyId,
      body: {
        date: "2026-01-01",
        lines: [
          { accountId: cash.id, debit: "100" },
          { accountId: rev.id, credit: "100" },
        ],
      },
    });
    expect(post.status).toBe(201);
    const upd = await call(`/api/v1/accounts/${cash.id}`, {
      token,
      companyId,
      method: "PATCH",
      body: { type: "EXPENSE" },
    });
    expect(upd.status).toBe(400);
  });

  it("rejects deactivating an account with journals (400)", async () => {
    const { token, companyId } = await register();
    const accounts = await call("/api/v1/accounts", { token, companyId });
    const cash = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "1100")!;
    const rev = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "4100")!;
    await call("/api/v1/journals", {
      token,
      companyId,
      body: {
        date: "2026-01-01",
        lines: [
          { accountId: cash.id, debit: "100" },
          { accountId: rev.id, credit: "100" },
        ],
      },
    });
    const upd = await call(`/api/v1/accounts/${cash.id}`, {
      token,
      companyId,
      method: "PATCH",
      body: { isActive: false },
    });
    expect(upd.status).toBe(400);
  });

  it("updates name and deactivates unused account", async () => {
    const { token, companyId } = await register();
    const accounts = await call("/api/v1/accounts", { token, companyId });
    const bank = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "1110")!;
    const upd = await call(`/api/v1/accounts/${bank.id}`, {
      token,
      companyId,
      method: "PATCH",
      body: { name: "Bank BCA", isActive: false },
    });
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Bank BCA");
    expect(upd.body.isActive).toBe(false);
  });
});
