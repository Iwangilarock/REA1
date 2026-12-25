// F42: SmartLink E-Commerce OAuth connectors (Shopee, Tokopedia, Lazada).
// language: TypeScript, file: src/ledger/ecommerce-oauth.service.ts
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";

interface Ctx {
  companyId: string;
  userId: string;
}

export const ECOM_CHANNELS = ["SHOPEE", "TOKOPEDIA", "LAZADA"];

// Default base URL per channel; can be overridden with apiBase (sandbox/region/partner gateway).
const DEFAULT_API_BASE: Record<string, string> = {
  SHOPEE: "https://partner.shopeemobile.com",
  TOKOPEDIA: "https://accounts.tokopedia.com",
  LAZADA: "https://auth.lazada.com",
};

const STATE_TTL_MINUTES = 15;

interface ConnectorRow {
  id: string;
  company_id: string;
  channel: string;
  shop_name: string;
  shop_id: string;
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  api_base: string;
  access_token: string;
  refresh_token: string;
  token_expires_at: string | Date | null;
  status: string;
  enabled: boolean;
  last_sync_at: string | Date | null;
  last_status: string;
  last_error: string;
  created_at: string | Date;
  updated_at: string | Date;
}

const SELECT_COLS = `id, company_id, channel, shop_name, shop_id, client_id, client_secret, redirect_uri,
  api_base, access_token, refresh_token, token_expires_at, status, enabled,
  last_sync_at, last_status, last_error, created_at, updated_at`;

function requireChannel(v: unknown): string {
  const ch = String(v ?? "").trim().toUpperCase();
  if (!ECOM_CHANNELS.includes(ch)) {
    throw new LedgerError("channel must be SHOPEE, TOKOPEDIA or LAZADA", 400);
  }
  return ch;
}

function apiBaseOf(channel: string, apiBase?: string | null): string {
  const base = String(apiBase ?? "").trim() || DEFAULT_API_BASE[channel];
  if (!/^https?:\/\//i.test(base)) throw new LedgerError("apiBase must be an http(s) URL", 400);
  return base.replace(/\/+$/, "");
}

function safeUrl(base: string, path: string, params: Record<string, string>): string {
  const url = new URL(`${base}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

function hmacSha256(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function mapConnector(r: ConnectorRow) {
  const expired = Boolean(r.token_expires_at && new Date(r.token_expires_at).getTime() <= Date.now());
  return {
    id: r.id,
    channel: r.channel,
    shopName: r.shop_name,
    shopId: r.shop_id,
    clientId: r.client_id,
    hasClientSecret: Boolean(r.client_secret),
    redirectUri: r.redirect_uri,
    apiBase: r.api_base,
    hasAccessToken: Boolean(r.access_token),
    hasRefreshToken: Boolean(r.refresh_token),
    tokenExpiresAt: r.token_expires_at,
    tokenExpired: expired,
    status: r.status,
    enabled: Boolean(r.enabled),
    lastSyncAt: r.last_sync_at,
    lastStatus: r.last_status,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function fetchConnector(db: Queryable, companyId: string, id: string): Promise<ConnectorRow> {
  const r = await db.query<ConnectorRow>(
    `SELECT ${SELECT_COLS} FROM ecommerce_connectors WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Connector not found", 404);
  return r.rows[0];
}

function buildAuthorizeUrl(conn: ConnectorRow, state: string): string {
  const base = conn.api_base;
  const ts = String(Math.floor(Date.now() / 1000));
  if (conn.channel === "SHOPEE") {
    const path = "/api/v2/shop/auth_partner";
    const sign = hmacSha256(conn.client_secret, `${conn.client_id}${path}${ts}`);
    return safeUrl(base, path, {
      partner_id: conn.client_id,
      redirect: conn.redirect_uri,
      timestamp: ts,
      sign,
    });
  }
  if (conn.channel === "LAZADA") {
    return safeUrl(base, "/oauth/authorize", {
      response_type: "code",
      force_auth: "true",
      redirect_uri: conn.redirect_uri,
      client_id: conn.client_id,
      state,
    });
  }
  return safeUrl(base, "/oauth/authorize", {
    response_type: "code",
    client_id: conn.client_id,
    redirect_uri: conn.redirect_uri,
    state,
  });
}

interface TokenResult {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  shopId: string;
}

function numOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function parseTokenJson(json: Record<string, unknown>, fallbackRefresh: string, fallbackShopId: string): TokenResult {
  const accessToken = String(json.access_token ?? "").trim();
  if (!accessToken) {
    const msg = String(json.message ?? json.error_description ?? json.error ?? json.msg ?? "no access_token");
    throw new Error(msg);
  }
  const refreshToken = String(json.refresh_token ?? "").trim() || fallbackRefresh;
  const expiresIn = numOr(json.expires_in ?? json.expire_in, 0);
  const shopId = String(json.shop_id ?? json.shop_id_list ?? "").trim() || fallbackShopId;
  return { accessToken, refreshToken, expiresIn, shopId };
}

async function requestToken(
  conn: ConnectorRow,
  params: { code?: string; refreshToken?: string },
): Promise<TokenResult> {
  const base = conn.api_base;
  const ts = String(Math.floor(Date.now() / 1000));

  if (conn.channel === "SHOPEE") {
    const path = params.refreshToken
      ? "/api/v2/auth/refresh_access_token/get"
      : "/api/v2/auth/access_token/get";
    const sign = hmacSha256(conn.client_secret, `${conn.client_id}${path}${ts}`);
    const url = safeUrl(base, path, { partner_id: conn.client_id, timestamp: ts, sign });
    const body = params.refreshToken
      ? { refresh_token: params.refreshToken, shop_id: Number(conn.shop_id || 0), partner_id: Number(conn.client_id) }
      : { code: params.code, shop_id: Number(conn.shop_id || 0), partner_id: Number(conn.client_id) };
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`HTTP ${res.status}: invalid JSON`);
    }
    if (!res.ok || json.error) {
      throw new Error(String(json.message ?? json.error ?? `HTTP ${res.status}`));
    }
    return parseTokenJson(json, conn.refresh_token, conn.shop_id);
  }

  if (conn.channel === "LAZADA") {
    const path = params.refreshToken ? "/auth/token/refresh" : "/auth/token/create";
    const map: Record<string, string> = {
      app_key: conn.client_id,
      sign_method: "sha256",
      timestamp: String(Date.now()),
    };
    if (params.refreshToken) map.refresh_token = params.refreshToken;
    else map.code = params.code ?? "";
    const sorted = Object.keys(map)
      .sort()
      .map((k) => k + map[k])
      .join("");
    const sign = hmacSha256(conn.client_secret, `${path}${sorted}`);
    const url = safeUrl(base, path, { ...map, sign });
    const res = await fetch(url, { method: "GET" });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`HTTP ${res.status}: invalid JSON`);
    }
    if (!res.ok || json.error_code || json.error) {
      throw new Error(String(json.message ?? json.error ?? `HTTP ${res.status}`));
    }
    return parseTokenJson(json, conn.refresh_token, conn.shop_id);
  }

  // TOKOPEDIA — standard OAuth 2.0 form-encoded token request
  const form = new URLSearchParams();
  if (params.refreshToken) {
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", params.refreshToken);
  } else {
    form.set("grant_type", "authorization_code");
    form.set("code", params.code ?? "");
    if (conn.redirect_uri) form.set("redirect_uri", conn.redirect_uri);
  }
  form.set("client_id", conn.client_id);
  form.set("client_secret", conn.client_secret);
  const res = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`HTTP ${res.status}: invalid JSON`);
  }
  if (!res.ok || json.error) {
    throw new Error(String(json.error_description ?? json.error ?? `HTTP ${res.status}`));
  }
  return parseTokenJson(json, conn.refresh_token, conn.shop_id);
}

function expiresAtOf(expiresIn: number): string | null {
  if (!expiresIn || expiresIn <= 0) return null;
  return new Date(Date.now() + expiresIn * 1000).toISOString();
}

export async function createConnector(
  db: Queryable,
  ctx: Ctx,
  body: {
    channel?: string;
    shopName?: string;
    shopId?: string;
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
    apiBase?: string;
    enabled?: boolean;
  },
) {
  const channel = requireChannel(body?.channel);
  const clientId = String(body?.clientId ?? "").trim();
  const clientSecret = String(body?.clientSecret ?? "").trim();
  if (!clientId || !clientSecret) throw new LedgerError("clientId and clientSecret required", 400);
  const apiBase = apiBaseOf(channel, body?.apiBase);
  const id = randomUUID();
  await db.query(
    `INSERT INTO ecommerce_connectors
       (id, company_id, channel, shop_name, shop_id, client_id, client_secret,
        redirect_uri, api_base, status, enabled, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'DRAFT',$10,$11)`,
    [
      id,
      ctx.companyId,
      channel,
      String(body?.shopName ?? ""),
      String(body?.shopId ?? ""),
      clientId,
      clientSecret,
      String(body?.redirectUri ?? ""),
      apiBase,
      body?.enabled === undefined ? true : Boolean(body.enabled),
      ctx.userId || null,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "ecommerce_connector",
    entityId: id,
    detail: { channel, shopName: String(body?.shopName ?? "") },
  });
  return mapConnector(await fetchConnector(db, ctx.companyId, id));
}

export async function listConnectors(db: Queryable, companyId: string, channel?: string) {
  const args: unknown[] = [companyId];
  let sql = `SELECT ${SELECT_COLS} FROM ecommerce_connectors WHERE company_id = $1`;
  if (channel) {
    args.push(channel.toUpperCase());
    sql += ` AND channel = $${args.length}`;
  }
  sql += ` ORDER BY created_at DESC`;
  const r = await db.query<ConnectorRow>(sql, args);
  return { data: r.rows.map(mapConnector) };
}

export async function getConnector(db: Queryable, companyId: string, id: string) {
  return mapConnector(await fetchConnector(db, companyId, id));
}

export async function patchConnector(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: {
    shopName?: string;
    shopId?: string;
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
    apiBase?: string;
    enabled?: boolean;
  },
) {
  const cur = await fetchConnector(db, ctx.companyId, id);
  const sets: string[] = [];
  const args: unknown[] = [];
  const add = (col: string, val: unknown) => {
    args.push(val);
    sets.push(`${col} = $${args.length}`);
  };
  let resetAuth = false;
  if (body?.shopName !== undefined) add("shop_name", String(body.shopName));
  if (body?.shopId !== undefined) add("shop_id", String(body.shopId));
  if (body?.clientId !== undefined && String(body.clientId).trim() !== cur.client_id) {
    const v = String(body.clientId).trim();
    if (!v) throw new LedgerError("clientId required", 400);
    add("client_id", v);
    resetAuth = true;
  }
  if (body?.clientSecret !== undefined && String(body.clientSecret).trim() !== cur.client_secret) {
    const v = String(body.clientSecret).trim();
    if (!v) throw new LedgerError("clientSecret required", 400);
    add("client_secret", v);
    resetAuth = true;
  }
  if (body?.redirectUri !== undefined) add("redirect_uri", String(body.redirectUri));
  if (body?.apiBase !== undefined) {
    const v = apiBaseOf(cur.channel, body.apiBase);
    if (v !== cur.api_base) {
      add("api_base", v);
      resetAuth = true;
    }
  }
  if (body?.enabled !== undefined) add("enabled", Boolean(body.enabled));
  if (resetAuth) {
    sets.push("access_token = ''", "refresh_token = ''", "token_expires_at = NULL", "status = 'DRAFT'");
  }
  if (sets.length) {
    sets.push("updated_at = now()");
    args.push(id, ctx.companyId);
    await db.query(
      `UPDATE ecommerce_connectors SET ${sets.join(", ")}
        WHERE id = $${args.length - 1} AND company_id = $${args.length}`,
      args,
    );
    await audit(db, {
      companyId: ctx.companyId,
      userId: ctx.userId,
      action: "UPDATE",
      entity: "ecommerce_connector",
      entityId: id,
      detail: { resetAuth },
    });
  }
  return mapConnector(await fetchConnector(db, ctx.companyId, id));
}

export async function deleteConnector(db: Queryable, ctx: Ctx, id: string) {
  const r = await db.query(
    `DELETE FROM ecommerce_connectors WHERE id = $1 AND company_id = $2 RETURNING id`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("Connector not found", 404);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "ecommerce_connector",
    entityId: id,
  });
  return { deleted: true };
}

export async function createAuthorizeUrl(db: Queryable, ctx: Ctx, id: string) {
  const conn = await fetchConnector(db, ctx.companyId, id);
  if (!conn.enabled) throw new LedgerError("Connector is disabled", 400);
  const state = randomBytes(24).toString("hex");
  await db.query(
    `INSERT INTO ecommerce_oauth_states (state, company_id, connector_id) VALUES ($1,$2,$3)`,
    [state, ctx.companyId, id],
  );
  return { connectorId: id, channel: conn.channel, state, authorizeUrl: buildAuthorizeUrl(conn, state) };
}

// GET /smartlink/ecommerce/oauth/callback?state=&code=&shop_id= (public, company berasal dari state)
export async function oauthCallback(
  db: Queryable,
  query: { state?: string; code?: string; shop_id?: string; error?: string },
) {
  const state = String(query?.state ?? "").trim();
  const code = String(query?.code ?? "").trim();
  if (!state || !code) throw new LedgerError("state and code required", 400);

  const st = await db.query<{ state: string; company_id: string; connector_id: string; created_at: string | Date; used_at: string | Date | null }>(
    `SELECT state, company_id, connector_id, created_at, used_at FROM ecommerce_oauth_states WHERE state = $1`,
    [state],
  );
  if (!st.rows.length) throw new LedgerError("Invalid OAuth state", 400);
  const stRow = st.rows[0];
  if (stRow.used_at) throw new LedgerError("OAuth state already used", 400);
  const ageMs = Date.now() - new Date(stRow.created_at).getTime();
  if (ageMs > STATE_TTL_MINUTES * 60 * 1000) throw new LedgerError("OAuth state expired", 400);
  await db.query(`UPDATE ecommerce_oauth_states SET used_at = now() WHERE state = $1`, [state]);

  const conn = await fetchConnector(db, stRow.company_id, stRow.connector_id);
  if (!conn.enabled) throw new LedgerError("Connector is disabled", 400);

  let tok: TokenResult;
  try {
    tok = await requestToken(conn, { code });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db.query(
      `UPDATE ecommerce_connectors
          SET last_status = 'FAILED', last_error = $1, last_sync_at = now(), updated_at = now()
        WHERE id = $2 AND company_id = $3`,
      [msg, conn.id, conn.company_id],
    );
    throw new LedgerError(`Token exchange failed: ${msg}`, 502);
  }

  const shopId = tok.shopId || String(query?.shop_id ?? "").trim() || conn.shop_id;
  await db.query(
    `UPDATE ecommerce_connectors
        SET access_token = $1, refresh_token = $2, token_expires_at = $3, shop_id = $4,
            status = 'AUTHORIZED', last_status = 'AUTHORIZED', last_error = '',
            last_sync_at = now(), updated_at = now()
      WHERE id = $5 AND company_id = $6`,
    [tok.accessToken, tok.refreshToken, expiresAtOf(tok.expiresIn), shopId, conn.id, conn.company_id],
  );
  await audit(db, {
    companyId: conn.company_id,
    userId: null,
    action: "AUTHORIZE",
    entity: "ecommerce_connector",
    entityId: conn.id,
    detail: { channel: conn.channel, shopId },
  });
  return mapConnector(await fetchConnector(db, conn.company_id, conn.id));
}

export async function refreshConnector(db: Queryable, ctx: Ctx, id: string) {
  const conn = await fetchConnector(db, ctx.companyId, id);
  if (!conn.enabled) throw new LedgerError("Connector is disabled", 400);
  if (!conn.refresh_token) throw new LedgerError("Connector has no refresh token", 400);
  let tok: TokenResult;
  try {
    tok = await requestToken(conn, { refreshToken: conn.refresh_token });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db.query(
      `UPDATE ecommerce_connectors
          SET last_status = 'FAILED', last_error = $1, last_sync_at = now(), updated_at = now()
        WHERE id = $2 AND company_id = $3`,
      [msg, conn.id, ctx.companyId],
    );
    throw new LedgerError(`Token refresh failed: ${msg}`, 502);
  }
  await db.query(
    `UPDATE ecommerce_connectors
        SET access_token = $1, refresh_token = $2, token_expires_at = $3,
            status = 'AUTHORIZED', last_status = 'AUTHORIZED', last_error = '',
            last_sync_at = now(), updated_at = now()
      WHERE id = $4 AND company_id = $5`,
    [tok.accessToken, tok.refreshToken, expiresAtOf(tok.expiresIn), conn.id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "REFRESH",
    entity: "ecommerce_connector",
    entityId: conn.id,
    detail: { channel: conn.channel },
  });
  return mapConnector(await fetchConnector(db, ctx.companyId, conn.id));
}

export async function disconnectConnector(db: Queryable, ctx: Ctx, id: string) {
  const conn = await fetchConnector(db, ctx.companyId, id);
  await db.query(
    `UPDATE ecommerce_connectors
        SET access_token = '', refresh_token = '', token_expires_at = NULL,
            status = 'DRAFT', last_status = 'DISCONNECTED', last_error = '', updated_at = now()
      WHERE id = $1 AND company_id = $2`,
    [conn.id, ctx.companyId],
  );
  await db.query(`UPDATE ecommerce_oauth_states SET used_at = now() WHERE connector_id = $1 AND used_at IS NULL`, [
    conn.id,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DISCONNECT",
    entity: "ecommerce_connector",
    entityId: conn.id,
    detail: { channel: conn.channel },
  });
  return mapConnector(await fetchConnector(db, ctx.companyId, id));
}
