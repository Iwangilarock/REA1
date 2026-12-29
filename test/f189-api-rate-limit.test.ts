import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { AppModule } from "../src/app.module.js";
import { getDb } from "../src/db.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { checkApiRateLimit, clearApiRateLimits } from "../src/auth/auth.service.js";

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
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f189${randomUUID()}@example.com`, password: "secret123", companyName: "F189 Rate Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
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
  await app.close();
});

describe("F189 rate limit API publik (8 request/detik per token)", () => {
  it("checkApiRateLimit: 8 lolos, ke-9 ditolak 429, jendela 1 detik pulih", () => {
    clearApiRateLimits();
    for (let i = 0; i < 8; i++) checkApiRateLimit("unit:key", 8, 1_000 + i);
    let err: any;
    try {
      checkApiRateLimit("unit:key", 8, 1_010);
    } catch (e) {
      err = e;
    }
    expect(err?.status).toBe(429);
    expect(String(err?.message)).toContain("Rate limit exceeded");
    // different key independent
    expect(() => checkApiRateLimit("unit:other", 8, 1_010)).not.toThrow();
    // after 1s window passes, allowed again
    expect(() => checkApiRateLimit("unit:key", 8, 2_500)).not.toThrow();
    clearApiRateLimits();
  });

  it("API token: request ke-9 dalam 1 detik dapat 429, token sesi tidak terkena", async () => {
    clearApiRateLimits();
    const { token, companyId } = await setup();
    const created = await call("/api/v1/api-tokens", { token, companyId, body: { name: "F189", scopes: "read" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const apiToken = created.body.token as string;

    let limited: { status: number; body: any } | null = null;
    for (let i = 0; i < 20 && !limited; i++) {
      const r = await call("/api/v1/accounts", { token: apiToken, companyId });
      if (r.status === 429) limited = r;
    }
    expect(limited, "expected a 429 within 20 rapid calls").not.toBeNull();
    expect(JSON.stringify(limited!.body)).toContain("Rate limit exceeded");

    // session token is not rate limited by this limiter
    for (let i = 0; i < 12; i++) {
      const r = await call("/api/v1/accounts", { token, companyId });
      expect(r.status).toBe(200);
    }

    // clearing resets the bucket
    clearApiRateLimits();
    const after = await call("/api/v1/accounts", { token: apiToken, companyId });
    expect(after.status, JSON.stringify(after.body)).toBe(200);
  });

  it("OAuth access token juga dibatasi", async () => {
    clearApiRateLimits();
    const { token, companyId } = await setup();
    const c = await call("/api/v1/oauth-clients", { token, companyId, body: { name: "F189 OAuth", scopes: "read" } });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const tok = await call("/api/v1/oauth/token", {
      body: { grant_type: "client_credentials", client_id: c.body.clientId, client_secret: c.body.clientSecret },
    });
    expect(tok.status, JSON.stringify(tok.body)).toBe(200);
    const access = tok.body.access_token as string;

    let limited: { status: number; body: any } | null = null;
    for (let i = 0; i < 20 && !limited; i++) {
      const r = await call("/api/v1/accounts", { token: access, companyId });
      if (r.status === 429) limited = r;
    }
    expect(limited, "expected OAuth 429 within 20 rapid calls").not.toBeNull();
    expect(JSON.stringify(limited!.body)).toContain("Rate limit exceeded");
    clearApiRateLimits();
  });
});
