import { randomBytes, randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";
import { hashToken } from "../auth/auth.service.js";

export interface OAuthCtx {
  companyId: string;
  userId: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPE_TOKENS = new Set(["read", "write", "*"]);
const TOKEN_TTL_SECONDS = 3600;

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function normalizeScopes(input: unknown): string {
  if (input === undefined || input === null || input === "") return "read";
  if (typeof input !== "string") throw new LedgerError("Invalid scopes", 400);
  const parts = input.split(/\s+/).filter(Boolean);
  if (!parts.length) throw new LedgerError("Invalid scopes", 400);
  for (const p of parts) if (!SCOPE_TOKENS.has(p)) throw new LedgerError(`Invalid scope: ${p}`, 400);
  return Array.from(new Set(parts)).join(" ");
}

export function roleForScopes(scopes: string): "ADMIN" | "VIEWER" {
  const parts = scopes.split(/\s+/);
  return parts.includes("write") || parts.includes("*") ? "ADMIN" : "VIEWER";
}

interface ClientRow {
  id: string;
  name: string;
  client_id: string;
  scopes: string;
  is_active: boolean;
  created_at: string | Date;
}

function clientJson(r: ClientRow) {
  return {
    id: r.id,
    name: r.name,
    clientId: r.client_id,
    scopes: r.scopes,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

export async function createOAuthClient(
  db: Queryable,
  ctx: OAuthCtx,
  body: { name?: string; scopes?: string },
) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("name required", 400);
  if (name.length > 120) throw new LedgerError("Field too long (max 120)", 400);
  const scopes = normalizeScopes(body?.scopes);
  const id = randomUUID();
  const clientId = `oc_${randomBytes(12).toString("hex")}`;
  const clientSecret = `ocs_${randomBytes(24).toString("hex")}`;
  await db.query(
    `INSERT INTO oauth_clients (id, company_id, name, client_id, client_secret_hash, scopes, is_active, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7)`,
    [id, ctx.companyId, name, clientId, hashToken(clientSecret), scopes, ctx.userId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "oauth_client",
    entityId: id,
    detail: { name, clientId, scopes },
  });
  const r = await db.query<ClientRow>(
    `SELECT id, name, client_id, scopes, is_active, created_at
       FROM oauth_clients WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return { ...clientJson(r.rows[0]), clientSecret };
}

export async function listOAuthClients(db: Queryable, companyId: string) {
  const r = await db.query<ClientRow>(
    `SELECT id, name, client_id, scopes, is_active, created_at
       FROM oauth_clients WHERE company_id = $1 ORDER BY created_at DESC`,
    [companyId],
  );
  return { data: r.rows.map(clientJson) };
}

export async function revokeOAuthClient(db: Queryable, ctx: OAuthCtx, id: string) {
  if (!isUuid(id)) throw new LedgerError("OAuth client not found", 404);
  const r = await db.query<{ id: string }>(
    `SELECT id FROM oauth_clients WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("OAuth client not found", 404);
  await db.query(`UPDATE oauth_clients SET is_active = false WHERE id = $1 AND company_id = $2`, [
    id,
    ctx.companyId,
  ]);
  await db.query(
    `UPDATE oauth_access_tokens SET revoked_at = now()
      WHERE oauth_client_id = $1 AND company_id = $2 AND revoked_at IS NULL`,
    [id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "REVOKE",
    entity: "oauth_client",
    entityId: id,
    detail: {},
  });
  return { revoked: true };
}

export async function issueOAuthToken(
  db: Queryable,
  body: { grant_type?: string; grantType?: string; client_id?: string; clientId?: string; client_secret?: string; clientSecret?: string },
) {
  const grantType = body?.grant_type ?? body?.grantType;
  if (grantType !== "client_credentials") throw new LedgerError("unsupported_grant_type", 400);
  const clientId = body?.client_id ?? body?.clientId;
  const clientSecret = body?.client_secret ?? body?.clientSecret;
  if (!clientId || !clientSecret) throw new LedgerError("invalid_client", 401);
  const c = await db.query<{ id: string; company_id: string; scopes: string; is_active: boolean; client_secret_hash: string }>(
    `SELECT id, company_id, scopes, is_active, client_secret_hash FROM oauth_clients WHERE client_id = $1`,
    [String(clientId)],
  );
  const client = c.rows[0];
  if (!client || !client.is_active || client.client_secret_hash !== hashToken(String(clientSecret))) {
    throw new LedgerError("invalid_client", 401);
  }
  const token = `acr_oa_${randomBytes(24).toString("hex")}`;
  const id = randomUUID();
  await db.query(
    `INSERT INTO oauth_access_tokens (id, company_id, oauth_client_id, token_hash, scopes, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' seconds')::interval)`,
    [id, client.company_id, client.id, hashToken(token), client.scopes, String(TOKEN_TTL_SECONDS)],
  );
  return {
    access_token: token,
    token_type: "Bearer",
    expires_in: TOKEN_TTL_SECONDS,
    scope: client.scopes,
  };
}

export async function revokeOAuthToken(db: Queryable, body: { token?: string }) {
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (!token) throw new LedgerError("token required", 400);
  await db.query(
    `UPDATE oauth_access_tokens SET revoked_at = now()
      WHERE token_hash = $1 AND revoked_at IS NULL`,
    [hashToken(token)],
  );
  return { revoked: true };
}
