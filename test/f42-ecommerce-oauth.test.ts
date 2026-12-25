import "reflect-metadata";
import { createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";

let app: INestApplication;
let base: string;
let provider: Server;
let providerBase: string;

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  body: string;
}
const seen: Seen[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f42${randomUUID()}@example.com`, password: "secret123", companyName: "F42 Ecommerce OAuth" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  provider = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await readBody(req);
    seen.push({
      method: req.method ?? "",
      path: u.pathname,
      query: Object.fromEntries(u.searchParams.entries()),
      body,
    });
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    };
    if (u.pathname === "/api/v2/auth/access_token/get") {
      const j = JSON.parse(body || "{}") as { code?: string };
      if (j.code === "bad") return send(200, { error: "error_auth", message: "Code expired" });
      return send(200, { access_token: "shopee-access", refresh_token: "shopee-refresh", expire_in: 3600, shop_id: 555 });
    }
    if (u.pathname === "/api/v2/auth/refresh_access_token/get") {
      return send(200, { access_token: "shopee-access-2", refresh_token: "shopee-refresh-2", expire_in: 7200, shop_id: 555 });
    }
    if (u.pathname === "/auth/token/create") {
      if (u.searchParams.get("code") === "bad") return send(400, { error: "InvalidCode", message: "Code invalid" });
      return send(200, { access_token: "lazada-access", refresh_token: "lazada-refresh", expires_in: 3600, country: "ID" });
    }
    if (u.pathname === "/auth/token/refresh") {
      return send(200, { access_token: "lazada-access-2", refresh_token: "lazada-refresh-2", expires_in: 3600 });
    }
    if (u.pathname === "/oauth/token") {
      const form = new URLSearchParams(body);
      if (form.get("code") === "bad") return send(400, { error: "invalid_grant", error_description: "Code expired" });
      if (form.get("grant_type") === "refresh_token") {
        return send(200, { access_token: "tokopedia-access-2", refresh_token: "tokopedia-refresh-2", expires_in: 1800 });
      }
      return send(200, { access_token: "tokopedia-access", refresh_token: "tokopedia-refresh", expires_in: 1800, token_type: "Bearer" });
    }
    return send(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  providerBase = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;

  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app.close();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
});

function hmac(secret: string, payload: string) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

describe("F42 SmartLink E-Commerce OAuth connectors", () => {
  it("Shopee: create, authorize-url, callback, refresh, disconnect, delete", async () => {
    const s = await setup();

    const badChannel = await api(s, "/smartlink/ecommerce/connectors", { channel: "BUKALAPAK", clientId: "1001", clientSecret: "x" });
    expect(badChannel.status).toBe(400);
    expect(badChannel.body.message).toContain("channel must be SHOPEE, TOKOPEDIA or LAZADA");

    const noCred = await api(s, "/smartlink/ecommerce/connectors", { channel: "SHOPEE", clientId: "1001" });
    expect(noCred.status).toBe(400);
    expect(noCred.body.message).toBe("clientId and clientSecret required");

    const created = await api(s, "/smartlink/ecommerce/connectors", {
      channel: "SHOPEE",
      shopName: "Toko Shopee Utama",
      shopId: "555",
      clientId: "1001",
      clientSecret: "shopee-secret",
      redirectUri: "https://app.example.com/oauth/cb",
      apiBase: providerBase,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.status).toBe("DRAFT");
    expect(created.body.channel).toBe("SHOPEE");
    expect(created.body.hasClientSecret).toBe(true);
    expect(created.body.hasAccessToken).toBe(false);
    expect(created.body.clientSecret).toBeUndefined();
    expect(created.body.access_token).toBeUndefined();
    const connId = created.body.id as string;

    const auth = await api(s, `/smartlink/ecommerce/connectors/${connId}/authorize-url`, {});
    expect(auth.status, JSON.stringify(auth.body)).toBe(201);
    const authUrl = new URL(auth.body.authorizeUrl as string);
    expect(authUrl.origin + authUrl.pathname).toBe(`${providerBase}/api/v2/shop/auth_partner`);
    expect(authUrl.searchParams.get("partner_id")).toBe("1001");
    expect(authUrl.searchParams.get("redirect")).toBe("https://app.example.com/oauth/cb");
    const ts = authUrl.searchParams.get("timestamp") as string;
    expect(authUrl.searchParams.get("sign")).toBe(hmac("shopee-secret", `1001/api/v2/shop/auth_partner${ts}`));
    const state = auth.body.state as string;
    expect(state).toMatch(/^[0-9a-f]{48}$/);

    const noParams = await call("/api/v1/smartlink/ecommerce/oauth/callback");
    expect(noParams.status).toBe(400);
    expect(noParams.body.message).toBe("state and code required");

    const badState = await call(`/api/v1/smartlink/ecommerce/oauth/callback?state=${"0".repeat(48)}&code=good`);
    expect(badState.status).toBe(400);
    expect(badState.body.message).toBe("Invalid OAuth state");

    const cb = await call(`/api/v1/smartlink/ecommerce/oauth/callback?state=${state}&code=good&shop_id=555`);
    expect(cb.status, JSON.stringify(cb.body)).toBe(200);
    expect(cb.body.status).toBe("AUTHORIZED");
    expect(cb.body.hasAccessToken).toBe(true);
    expect(cb.body.hasRefreshToken).toBe(true);
    expect(cb.body.tokenExpired).toBe(false);
    expect(cb.body.tokenExpiresAt).toBeTruthy();
    expect(cb.body.accessToken).toBeUndefined();

    const tokReq = seen.filter((x) => x.path === "/api/v2/auth/access_token/get").pop()!;
    expect(tokReq.method).toBe("POST");
    expect(JSON.parse(tokReq.body)).toEqual({ code: "good", shop_id: 555, partner_id: 1001 });
    expect(tokReq.query.sign).toBe(hmac("shopee-secret", `1001/api/v2/auth/access_token/get${tokReq.query.timestamp}`));

    const reused = await call(`/api/v1/smartlink/ecommerce/oauth/callback?state=${state}&code=good`);
    expect(reused.status).toBe(400);
    expect(reused.body.message).toBe("OAuth state already used");

    const ref = await api(s, `/smartlink/ecommerce/connectors/${connId}/refresh`, {});
    expect(ref.status, JSON.stringify(ref.body)).toBe(201);
    expect(ref.body.status).toBe("AUTHORIZED");
    const refReq = seen.filter((x) => x.path === "/api/v2/auth/refresh_access_token/get").pop()!;
    expect(JSON.parse(refReq.body)).toEqual({ refresh_token: "shopee-refresh", shop_id: 555, partner_id: 1001 });

    const disc = await api(s, `/smartlink/ecommerce/connectors/${connId}/disconnect`, {});
    expect(disc.status, JSON.stringify(disc.body)).toBe(201);
    expect(disc.body.status).toBe("DRAFT");
    expect(disc.body.hasAccessToken).toBe(false);
    expect(disc.body.hasRefreshToken).toBe(false);
    expect(disc.body.lastStatus).toBe("DISCONNECTED");

    const refNoToken = await api(s, `/smartlink/ecommerce/connectors/${connId}/refresh`, {});
    expect(refNoToken.status).toBe(400);
    expect(refNoToken.body.message).toBe("Connector has no refresh token");

    const del = await api(s, `/smartlink/ecommerce/connectors/${connId}`, undefined, "DELETE");
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect(del.body.deleted).toBe(true);
    const gone = await api(s, `/smartlink/ecommerce/connectors/${connId}`);
    expect(gone.status).toBe(404);
    expect(gone.body.message).toBe("Connector not found");
  });

  it("Lazada & Tokopedia: tukar token, refresh, dan kegagalan tukar token", async () => {
    const s = await setup();

    // Lazada
    const laz = await api(s, "/smartlink/ecommerce/connectors", {
      channel: "LAZADA",
      shopName: "Toko Lazada",
      clientId: "laz-key",
      clientSecret: "laz-secret",
      redirectUri: "https://app.example.com/oauth/cb",
      apiBase: providerBase,
    });
    expect(laz.status, JSON.stringify(laz.body)).toBe(201);
    const lazAuth = await api(s, `/smartlink/ecommerce/connectors/${laz.body.id}/authorize-url`, {});
    expect(lazAuth.status, JSON.stringify(lazAuth.body)).toBe(201);
    const lazUrl = new URL(lazAuth.body.authorizeUrl as string);
    expect(lazUrl.origin + lazUrl.pathname).toBe(`${providerBase}/oauth/authorize`);
    expect(lazUrl.searchParams.get("client_id")).toBe("laz-key");
    expect(lazUrl.searchParams.get("response_type")).toBe("code");
    expect(lazUrl.searchParams.get("state")).toBe(lazAuth.body.state);

    const lazCb = await call(`/api/v1/smartlink/ecommerce/oauth/callback?state=${lazAuth.body.state}&code=good`);
    expect(lazCb.status, JSON.stringify(lazCb.body)).toBe(200);
    expect(lazCb.body.status).toBe("AUTHORIZED");
    const lazReq = seen.filter((x) => x.path === "/auth/token/create").pop()!;
    expect(lazReq.query.app_key).toBe("laz-key");
    expect(lazReq.query.sign_method).toBe("sha256");
    expect(lazReq.query.code).toBe("good");
    const lazCanon = Object.keys(lazReq.query)
      .filter((k) => k !== "sign")
      .sort()
      .map((k) => k + lazReq.query[k])
      .join("");
    expect(lazReq.query.sign).toBe(hmac("laz-secret", `/auth/token/create${lazCanon}`));

    const lazRef = await api(s, `/smartlink/ecommerce/connectors/${laz.body.id}/refresh`, {});
    expect(lazRef.status, JSON.stringify(lazRef.body)).toBe(201);
    expect(seen.filter((x) => x.path === "/auth/token/refresh").length).toBe(1);

    // Tokopedia
    const tok = await api(s, "/smartlink/ecommerce/connectors", {
      channel: "TOKOPEDIA",
      shopName: "Toko Tokopedia",
      clientId: "tok-client",
      clientSecret: "tok-secret",
      redirectUri: "https://app.example.com/oauth/cb",
      apiBase: providerBase,
    });
    expect(tok.status, JSON.stringify(tok.body)).toBe(201);
    const tokAuth = await api(s, `/smartlink/ecommerce/connectors/${tok.body.id}/authorize-url`, {});
    const tokUrl = new URL(tokAuth.body.authorizeUrl as string);
    expect(tokUrl.origin + tokUrl.pathname).toBe(`${providerBase}/oauth/authorize`);
    const tokCb = await call(`/api/v1/smartlink/ecommerce/oauth/callback?state=${tokAuth.body.state}&code=good`);
    expect(tokCb.status, JSON.stringify(tokCb.body)).toBe(200);
    expect(tokCb.body.status).toBe("AUTHORIZED");
    const tokReq = seen.filter((x) => x.path === "/oauth/token").pop()!;
    const form = new URLSearchParams(tokReq.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("client_id")).toBe("tok-client");
    expect(form.get("client_secret")).toBe("tok-secret");
    expect(form.get("redirect_uri")).toBe("https://app.example.com/oauth/cb");

    const tokRef = await api(s, `/smartlink/ecommerce/connectors/${tok.body.id}/refresh`, {});
    expect(tokRef.status, JSON.stringify(tokRef.body)).toBe(201);
    const tokRefReq = seen.filter((x) => x.path === "/oauth/token").pop()!;
    expect(new URLSearchParams(tokRefReq.body).get("grant_type")).toBe("refresh_token");

    // Tukar token gagal
    const bad = await api(s, "/smartlink/ecommerce/connectors", {
      channel: "SHOPEE",
      clientId: "1001",
      clientSecret: "shopee-secret",
      apiBase: providerBase,
    });
    expect(bad.status, JSON.stringify(bad.body)).toBe(201);
    const badAuth = await api(s, `/smartlink/ecommerce/connectors/${bad.body.id}/authorize-url`, {});
    const badCb = await call(`/api/v1/smartlink/ecommerce/oauth/callback?state=${badAuth.body.state}&code=bad`);
    expect(badCb.status).toBe(502);
    expect(badCb.body.message).toBe("Token exchange failed: Code expired");
    const badAfter = await api(s, `/smartlink/ecommerce/connectors/${bad.body.id}`);
    expect(badAfter.body.status).toBe("DRAFT");
    expect(badAfter.body.lastStatus).toBe("FAILED");
    expect(badAfter.body.lastError).toBe("Code expired");
    expect(badAfter.body.hasAccessToken).toBe(false);
  });

  it("Patch, filter list, state kedaluwarsa, dan proteksi konfirmasi", async () => {
    const s = await setup();
    const c = await api(s, "/smartlink/ecommerce/connectors", {
      channel: "SHOPEE",
      shopName: "Toko Lama",
      clientId: "1001",
      clientSecret: "shopee-secret",
      apiBase: providerBase,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    const id = c.body.id as string;

    const auth = await api(s, `/smartlink/ecommerce/connectors/${id}/authorize-url`, {});
    const db = await getDb();
    await db.query(
      `UPDATE ecommerce_oauth_states SET created_at = now() - interval '2 hours' WHERE state = $1`,
      [auth.body.state],
    );
    const expired = await call(`/api/v1/smartlink/ecommerce/oauth/callback?state=${auth.body.state}&code=good`);
    expect(expired.status).toBe(400);
    expect(expired.body.message).toBe("OAuth state expired");

    const patched = await api(s, `/smartlink/ecommerce/connectors/${id}`, { shopName: "Toko Baru", enabled: false }, "PATCH");
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.shopName).toBe("Toko Baru");
    expect(patched.body.enabled).toBe(false);

    const disabledAuth = await api(s, `/smartlink/ecommerce/connectors/${id}/authorize-url`, {});
    expect(disabledAuth.status).toBe(400);
    expect(disabledAuth.body.message).toBe("Connector is disabled");

    const list = await api(s, "/smartlink/ecommerce/connectors?channel=SHOPEE");
    expect(list.status).toBe(200);
    expect(list.body.data.some((x: { id: string }) => x.id === id)).toBe(true);
    const listLaz = await api(s, "/smartlink/ecommerce/connectors?channel=LAZADA");
    expect(listLaz.body.data.some((x: { id: string }) => x.id === id)).toBe(false);
  });
});
