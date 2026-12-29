import { randomUUID, scrypt as scryptCb, createHash, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Queryable } from "../db.js";
import { LedgerError, audit, seedDefaultBankAccounts, seedDefaultCoa } from "../ledger.js";
import { seedDefaultAddons } from "../ledger/addons.js";
import { seedDefaultFobTerms } from "../ledger/shipping.service.js";
import { generateTotpSecret, otpauthUri, verifyTotp } from "./totp.js";
import { isValidEmail } from "../mailer.js";

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

export type Role = "OWNER" | "ADMIN" | "VIEWER" | "OPERATOR";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomUUID().replace(/-/g, "");
  const derived = await scrypt(password, Buffer.from(salt), 64);
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hex] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hex) return false;
  const derived = await scrypt(password, Buffer.from(salt), 64);
  const expected = Buffer.from(hex, "hex");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export interface AuthResult {
  token: string;
  user: { id: string; email: string };
  company: { id: string; name: string };
  role: Role;
}

export async function register(
  db: Queryable,
  input: { email: string; password: string; companyName: string },
): Promise<AuthResult> {
  const email = input.email.trim().toLowerCase();
  if (!email || !input.password) throw new LedgerError("Email and password required", 400);
  const exists = await db.query(`SELECT 1 FROM users WHERE email = $1`, [email]);
  if (exists.rows.length) throw new LedgerError("Email already registered", 409);

  const userId = randomUUID();
  const companyId = randomUUID();
  await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [
    userId,
    email,
    await hashPassword(input.password),
  ]);
  await db.query(`INSERT INTO companies (id, name) VALUES ($1,$2)`, [
    companyId,
    input.companyName || "Company",
  ]);
  await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'OWNER')`, [
    companyId,
    userId,
  ]);
  await seedDefaultCoa(db, companyId);
  await seedDefaultBankAccounts(db, companyId);
  await seedDefaultAddons(db, companyId);
  await seedDefaultFobTerms(db, companyId);

  const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [
    randomUUID(),
    userId,
    hashToken(token),
  ]);

  return { token, user: { id: userId, email }, company: { id: companyId, name: input.companyName }, role: "OWNER" };
}

export async function login(
  db: Queryable,
  input: { email: string; password: string; companyId?: string; code?: string; totp?: string },
): Promise<AuthResult> {
  const email = input.email.trim().toLowerCase();
  const rows = await db.query<{ id: string; email: string; password_hash: string }>(
    `SELECT id, email, password_hash FROM users WHERE email = $1`,
    [email],
  );
  const user = rows.rows[0];
  if (!user || !(await verifyPassword(input.password, user.password_hash))) {
    throw new LedgerError("Invalid credentials", 401);
  }

  const twofa = await db.query<{ secret: string; enabled: boolean }>(
    `SELECT secret, enabled FROM user_2fa WHERE user_id = $1`,
    [user.id],
  );
  const tf = twofa.rows[0];
  if (tf && tf.enabled) {
    const code = input.code ?? input.totp;
    if (!code) throw new LedgerError("2FA code required", 401);
    if (!verifyTotp(tf.secret, String(code))) throw new LedgerError("Invalid 2FA code", 401);
  }

  const m = await db.query<{ company_id: string; name: string; role: Role }>(
    `SELECT m.company_id, c.name, m.role
       FROM memberships m JOIN companies c ON c.id = m.company_id
      WHERE m.user_id = $1
      ORDER BY m.created_at`,
    [user.id],
  );
  const membership = input.companyId
    ? m.rows.find((r) => r.company_id === input.companyId)
    : m.rows[0];
  if (!membership) throw new LedgerError("No company membership", 403);

  const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [
    randomUUID(),
    user.id,
    hashToken(token),
  ]);

  return {
    token,
    user: { id: user.id, email: user.email },
    company: { id: membership.company_id, name: membership.name },
    role: membership.role,
  };
}

export async function acceptInvitation(
  db: Queryable,
  input: { token?: string; password?: string; email?: string },
): Promise<AuthResult> {
  const token = typeof input?.token === "string" ? input.token.trim() : "";
  if (!token) throw new LedgerError("token required", 400);
  const inv = await db.query<{
    id: string;
    company_id: string;
    email: string | null;
    phone: string;
    role: Role;
    group_id: string | null;
    branch_ids: string[] | null;
    status: string;
    expires_at: string | Date;
  }>(
    `SELECT id, company_id, email, phone, role, group_id, branch_ids, status, expires_at
       FROM user_invitations WHERE token_hash = $1`,
    [hashToken(token)],
  );
  const row = inv.rows[0];
  if (!row) throw new LedgerError("Invitation not found", 404);
  if (row.status !== "PENDING") throw new LedgerError("Invitation is no longer valid", 409);
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw new LedgerError("Invitation expired", 410);
  }

  // Invitations via phone have no email yet: the invitee supplies one when accepting.
  let inviteEmail = (row.email ?? "").trim().toLowerCase();
  if (!inviteEmail) {
    const supplied = typeof input?.email === "string" ? input.email.trim().toLowerCase() : "";
    if (!supplied) throw new LedgerError("Email required", 400);
    if (!isValidEmail(supplied)) throw new LedgerError("Invalid email", 400);
    inviteEmail = supplied;
  }

  const u = await db.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [inviteEmail]);
  let userId: string;
  if (u.rows.length) {
    userId = u.rows[0].id;
  } else {
    const password = typeof input?.password === "string" ? input.password : "";
    if (!password) throw new LedgerError("Password required", 400);
    userId = randomUUID();
    await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [
      userId,
      inviteEmail,
      await hashPassword(password),
    ]);
  }

  const existing = await db.query(`SELECT 1 FROM memberships WHERE company_id = $1 AND user_id = $2`, [
    row.company_id,
    userId,
  ]);
  if (existing.rows.length) throw new LedgerError("User is already a member", 409);

  const branchIds = Array.isArray(row.branch_ids) ? row.branch_ids : [];
  await db.query(
    `INSERT INTO memberships (company_id, user_id, role, group_id) VALUES ($1,$2,$3,$4)`,
    [row.company_id, userId, row.role, row.group_id ?? null],
  );
  if (row.group_id) {
    await db.query(
      `INSERT INTO user_groups (company_id, user_id, group_id) VALUES ($1,$2,$3)
       ON CONFLICT (company_id, user_id, group_id) DO NOTHING`,
      [row.company_id, userId, row.group_id],
    );
  }
  for (const branchId of branchIds) {
    await db.query(`INSERT INTO user_branches (company_id, user_id, branch_id) VALUES ($1,$2,$3)`, [
      row.company_id,
      userId,
      branchId,
    ]);
  }
  await db.query(
    `UPDATE user_invitations SET status = 'ACCEPTED', accepted_at = now(), email = $2 WHERE id = $1`,
    [row.id, inviteEmail],
  );
  await audit(db, {
    companyId: row.company_id,
    userId,
    action: "ACCEPT",
    entity: "user_invitation",
    entityId: row.id,
    detail: { email: inviteEmail, phone: row.phone ?? "", role: row.role },
  });

  const sessionToken = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [
    randomUUID(),
    userId,
    hashToken(sessionToken),
  ]);

  const c = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM companies WHERE id = $1`,
    [row.company_id],
  );
  return {
    token: sessionToken,
    user: { id: userId, email: inviteEmail },
    company: { id: row.company_id, name: c.rows[0]?.name ?? "" },
    role: row.role,
  };
}

// F189: public API rate limit (API tokens & OAuth) — 8 requests/second per token.
const API_RATE_LIMIT = Math.max(1, Number(process.env.API_RATE_LIMIT_PER_SEC ?? 8) || 8);
const apiHits = new Map<string, number[]>();

export function checkApiRateLimit(key: string, limit = API_RATE_LIMIT, now = Date.now()): void {
  const cutoff = now - 1000;
  const hits = (apiHits.get(key) ?? []).filter((t) => t > cutoff);
  if (hits.length >= limit) throw new LedgerError(`Rate limit exceeded: max ${limit} requests per second`, 429);
  hits.push(now);
  apiHits.set(key, hits);
}

export function clearApiRateLimits(): void {
  apiHits.clear();
}

export interface AuthContext {
  userId: string;
  email: string;
  companyId: string;
  role: Role;
  groupId: string | null;
}

export async function authenticate(db: Queryable, bearer: string | undefined, companyId?: string): Promise<AuthContext> {
  if (!bearer) throw new LedgerError("Missing bearer token", 401);
  const token = bearer.replace(/^Bearer\s+/i, "").trim();
  const rows = await db.query<{ user_id: string; email: string }>(
    `SELECT s.user_id, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1`,
    [hashToken(token)],
  );
  const session = rows.rows[0];
  if (!session) {
    const apiRows = await db.query<{
      id: string;
      name: string;
      company_id: string;
      created_by: string | null;
    }>(
      `SELECT id, name, company_id, created_by FROM api_tokens
        WHERE token_hash = $1 AND is_active = true`,
      [hashToken(token)],
    );
    const apiToken = apiRows.rows[0];
    if (!apiToken) {
      const oauthRows = await db.query<{ id: string; scopes: string; company_id: string; client_name: string; created_by: string | null }>(
        `SELECT t.id, t.scopes, t.company_id, c.name AS client_name, c.created_by
           FROM oauth_access_tokens t
           JOIN oauth_clients c ON c.id = t.oauth_client_id
          WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND c.is_active = true`,
        [hashToken(token)],
      );
      const oauthToken = oauthRows.rows[0];
      if (!oauthToken) throw new LedgerError("Invalid token", 401);
      if (!companyId) throw new LedgerError("Missing X-Company-Id header", 400);
      if (oauthToken.company_id !== companyId) throw new LedgerError("Token not valid for company", 403);
      checkApiRateLimit(`oauth:${oauthToken.id}`);
      await db.query(`UPDATE oauth_access_tokens SET last_used_at = now() WHERE id = $1`, [oauthToken.id]);
      const scopes = oauthToken.scopes.split(/\s+/);
      const role: Role = scopes.includes("write") || scopes.includes("*") ? "ADMIN" : "VIEWER";
      return {
        userId: (oauthToken.created_by ?? (null as unknown as string)),
        email: `oauth:${oauthToken.client_name}`,
        companyId,
        role,
        groupId: null,
      };
    }
    if (!companyId) throw new LedgerError("Missing X-Company-Id header", 400);
    if (apiToken.company_id !== companyId) throw new LedgerError("Token not valid for company", 403);
    checkApiRateLimit(`api:${apiToken.id}`);
    await db.query(`UPDATE api_tokens SET last_used_at = now() WHERE id = $1`, [apiToken.id]);
    return {
      userId: apiToken.created_by ?? "",
      email: `api:${apiToken.name}`,
      companyId,
      role: "OWNER",
      groupId: null,
    };
  }

  if (!companyId) throw new LedgerError("Missing X-Company-Id header", 400);
  const m = await db.query<{ role: Role; group_id: string | null }>(
    `SELECT role, group_id FROM memberships WHERE company_id = $1 AND user_id = $2`,
    [companyId, session.user_id],
  );
  const membership = m.rows[0];
  if (!membership) throw new LedgerError("No access to company", 403);

  if (membership.role === "OPERATOR") {
    await assertAccessHours(db, companyId, session.user_id, membership.group_id ?? null);
  }

  return {
    userId: session.user_id,
    email: session.email,
    companyId,
    role: membership.role,
    groupId: membership.group_id ?? null,
  };
}

export async function assertAccessHours(
  db: Queryable,
  companyId: string,
  userId: string,
  groupId: string | null,
  now: Date = new Date(),
): Promise<void> {
  const cs = await db.query<{ access_hours_enabled: boolean; access_hours_start: string; access_hours_end: string }>(
    `SELECT access_hours_enabled, access_hours_start, access_hours_end FROM company_settings WHERE company_id = $1`,
    [companyId],
  );
  const base = cs.rows[0];
  let enabled = Boolean(base?.access_hours_enabled);
  let start = base?.access_hours_start || "08:00";
  let end = base?.access_hours_end || "17:00";
  const gids: string[] = [];
  if (groupId) gids.push(groupId);
  const ug = await db.query<{ group_id: string }>(
    `SELECT group_id FROM user_groups WHERE company_id = $1 AND user_id = $2`,
    [companyId, userId],
  );
  for (const r of ug.rows) if (!gids.includes(r.group_id)) gids.push(r.group_id);
  if (gids.length) {
    const g = await db.query<{ access_hours_enabled: boolean | null; access_hours_start: string | null; access_hours_end: string | null }>(
      `SELECT access_hours_enabled, access_hours_start, access_hours_end FROM access_groups
        WHERE company_id = $1 AND id IN (${gids.map((_, i) => `$${i + 2}`).join(",")})
        ORDER BY (access_hours_enabled IS NOT NULL) DESC LIMIT 1`,
      [companyId, ...gids],
    );
    const row = g.rows[0];
    if (row && row.access_hours_enabled !== null) {
      enabled = Boolean(row.access_hours_enabled);
      start = row.access_hours_start || start;
      end = row.access_hours_end || end;
    }
  }
  if (!enabled) return;
  const minutesOf = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  };
  const nowWib = new Date(now.getTime() + 7 * 3600_000);
  const cur = nowWib.getUTCHours() * 60 + nowWib.getUTCMinutes();
  const s = minutesOf(start);
  const e = minutesOf(end);
  const inside = s <= e ? cur >= s && cur < e : cur >= s || cur < e;
  if (!inside) {
    throw new LedgerError(`Access denied: outside allowed access hours (${start}-${end} WIB)`, 403);
  }
}

export function requireWrite(ctx: AuthContext): void {
  if (ctx.role === "VIEWER") throw new LedgerError("Viewer cannot write", 403);
}

export async function requireModulePermission(
  db: Queryable,
  ctx: AuthContext,
  module: string,
): Promise<void> {
  if (ctx.role === "OWNER" || ctx.role === "ADMIN" || ctx.role === "VIEWER") return;
  const groupIds: string[] = [];
  if (ctx.groupId) groupIds.push(ctx.groupId);
  const ug = await db.query<{ group_id: string }>(
    `SELECT group_id FROM user_groups WHERE company_id = $1 AND user_id = $2`,
    [ctx.companyId, ctx.userId],
  );
  for (const r of ug.rows) {
    if (!groupIds.includes(r.group_id)) groupIds.push(r.group_id);
  }
  if (groupIds.length) {
    const placeholders = groupIds.map((_, i) => `$${i + 3}`).join(",");
    const allowed = await db.query(
      `SELECT 1 FROM group_permissions gp
         JOIN access_groups g ON g.id = gp.group_id
        WHERE gp.company_id = $1 AND gp.permission = $2 AND gp.allowed = true
          AND g.is_active = true AND gp.group_id IN (${placeholders})
        LIMIT 1`,
      [ctx.companyId, module, ...groupIds],
    );
    if (allowed.rows.length) return;
  }
  throw new LedgerError(`Forbidden: no ${module} permission for operator`, 403);
}

// ---------------------------------------------------------------- 2FA

export async function setup2fa(db: Queryable, userId: string, email: string) {
  const secret = generateTotpSecret();
  await db.query(
    `INSERT INTO user_2fa (user_id, secret, enabled, backup_codes, updated_at)
     VALUES ($1,$2,false,'[]'::jsonb,now())
     ON CONFLICT (user_id) DO UPDATE SET secret = EXCLUDED.secret, enabled = false,
       backup_codes = '[]'::jsonb, updated_at = now()`,
    [userId, secret],
  );
  return { secret, otpauthUri: otpauthUri({ secret, email }) };
}

export async function enable2fa(db: Queryable, userId: string, code: string | undefined) {
  const r = await db.query<{ secret: string }>(
    `SELECT secret FROM user_2fa WHERE user_id = $1`,
    [userId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("2FA not set up", 400);
  if (!verifyTotp(row.secret, code ?? "")) throw new LedgerError("Invalid 2FA code", 400);
  await db.query(`UPDATE user_2fa SET enabled = true, updated_at = now() WHERE user_id = $1`, [userId]);
  return { enabled: true };
}

export async function disable2fa(db: Queryable, userId: string, code: string | undefined) {
  const r = await db.query<{ secret: string; enabled: boolean }>(
    `SELECT secret, enabled FROM user_2fa WHERE user_id = $1`,
    [userId],
  );
  const row = r.rows[0];
  if (!row || !row.enabled) throw new LedgerError("2FA is not enabled", 400);
  if (!verifyTotp(row.secret, code ?? "")) throw new LedgerError("Invalid 2FA code", 400);
  await db.query(`UPDATE user_2fa SET enabled = false, updated_at = now() WHERE user_id = $1`, [userId]);
  return { enabled: false };
}

export async function get2faStatus(db: Queryable, userId: string) {
  const r = await db.query<{ enabled: boolean }>(
    `SELECT enabled FROM user_2fa WHERE user_id = $1`,
    [userId],
  );
  return { enabled: Boolean(r.rows[0]?.enabled) };
}
