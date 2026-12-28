import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { AppModule } from "../src/app.module.js";
import { getDb } from "../src/db.js";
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
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f134${randomUUID()}@example.com`, password: "secret123", companyName: "F134 OAuth Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function expectOAuthError(res: { status: number; body: any }, status: number, msg: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  const text = JSON.stringify(res.body);
  expect(text).toContain(msg);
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

describe("F134 OAuth 2.0 API publik", () => {
  it("client_credentials: terbit token, read scope hanya bisa baca, write scope bisa menulis", async () => {
    const { token, companyId } = await setup();

    // register client (read)
    const c1 = await call("/api/v1/oauth-clients", {
      token,
      companyId,
      body: { name: "Integrasi Baca", scopes: "read" },
    });
    expect(c1.status, JSON.stringify(c1.body)).toBe(200);
    expect(c1.body.clientId).toMatch(/^oc_/);
    expect(c1.body.clientSecret).toMatch(/^ocs_/);
    expect(c1.body.scopes).toBe("read");

    // list tidak membocorkan secret
    const list = await call("/api/v1/oauth-clients", { token, companyId });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].clientSecret).toBeUndefined();

    // secret salah -> 401
    expectOAuthError(
      await call("/api/v1/oauth/token", {
        body: { grant_type: "client_credentials", client_id: c1.body.clientId, client_secret: "salah" },
      }),
      401,
      "invalid_client",
    );

    // grant salah -> 400
    expectOAuthError(
      await call("/api/v1/oauth/token", {
        body: { grant_type: "password", client_id: c1.body.clientId, client_secret: c1.body.clientSecret },
      }),
      400,
      "unsupported_grant_type",
    );

    // terbit token
    const tok = await call("/api/v1/oauth/token", {
      body: { grant_type: "client_credentials", client_id: c1.body.clientId, client_secret: c1.body.clientSecret },
    });
    expect(tok.status, JSON.stringify(tok.body)).toBe(200);
    expect(tok.body.token_type).toBe("Bearer");
    expect(tok.body.expires_in).toBe(3600);
    expect(tok.body.access_token).toMatch(/^acr_oa_/);

    // baca akun dengan token OAuth
    const accounts = await call("/api/v1/accounts", {
      token: tok.body.access_token,
      companyId,
    });
    expect(accounts.status, JSON.stringify(accounts.body)).toBe(200);

    // tanpa X-Company-Id -> 400
    expectOAuthError(await call("/api/v1/accounts", { token: tok.body.access_token }), 400, "Missing X-Company-Id");

    // company lain -> 403
    expectOAuthError(
      await call("/api/v1/accounts", { token: tok.body.access_token, companyId: randomUUID() }),
      403,
      "Token not valid for company",
    );

    // scope read tidak bisa menulis
    expectOAuthError(
      await call("/api/v1/contacts", {
        token: tok.body.access_token,
        companyId,
        body: { type: "CUSTOMER", code: "C001", name: "PT OAuth Baca" },
      }),
      403,
      "Viewer cannot write",
    );

    // revoke token -> 401
    const rev = await call("/api/v1/oauth/revoke", { body: { token: tok.body.access_token } });
    expect(rev.status).toBe(200);
    expectOAuthError(
      await call("/api/v1/accounts", { token: tok.body.access_token, companyId }),
      401,
      "Invalid token",
    );

    // client write bisa menulis
    const c2 = await call("/api/v1/oauth-clients", {
      token,
      companyId,
      body: { name: "Integrasi Tulis", scopes: "read write" },
    });
    expect(c2.status).toBe(200);
    const tok2 = await call("/api/v1/oauth/token", {
      body: { grant_type: "client_credentials", client_id: c2.body.clientId, client_secret: c2.body.clientSecret },
    });
    expect(tok2.status).toBe(200);
    const created = await call("/api/v1/contacts", {
      token: tok2.body.access_token,
      companyId,
      body: { type: "CUSTOMER", code: "C002", name: "PT OAuth Tulis" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    // revoke client -> token mati
    const rc = await call(`/api/v1/oauth-clients/${c2.body.id}`, { token, companyId, method: "DELETE" });
    expect(rc.status).toBe(200);
    expectOAuthError(
      await call("/api/v1/accounts", { token: tok2.body.access_token, companyId }),
      401,
      "Invalid token",
    );

    // scope tidak valid ditolak
    const bad = await call("/api/v1/oauth-clients", {
      token,
      companyId,
      body: { name: "Bad", scopes: "admin" },
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain("Invalid scope");
  });
});
