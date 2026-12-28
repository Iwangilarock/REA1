import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { hashToken, type AuthContext, type Role } from "../auth/auth.service.js";
import { audit, dec, LedgerError } from "../ledger.js";
import { isValidEmail, MailerError, sendMail } from "../mailer.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

export const PERMISSIONS = [
  "journals",
  "sales",
  "purchasing",
  "cash",
  "inventory",
  "manufacturing",
  "fixed-assets",
  "tax",
  "payroll",
  "settings",
  "masters",
  "reports",
  "budgets",
  "period-closing",
  "recurring",
  "numbering",
  "month-end",
  "fx",
] as const;

export type PermissionKey = (typeof PERMISSIONS)[number];
export const ROLES: Role[] = ["OWNER", "ADMIN", "OPERATOR", "VIEWER"];

export function requireAdmin(ctx: AuthContext): void {
  if (ctx.role !== "OWNER" && ctx.role !== "ADMIN") {
    throw new LedgerError("Forbidden: admin access required", 403);
  }
}

function assertCompanyPath(ctx: AuthContext, companyId: string | undefined): void {
  if (companyId && companyId !== ctx.companyId) {
    throw new LedgerError("Forbidden: company mismatch", 403);
  }
}

// ------------------------------------------------------------ Access groups

interface GroupRow {
  id: string;
  company_id: string;
  name: string;
  allow_over_budget: boolean;
  is_active: boolean;
  access_hours_enabled: boolean | null;
  access_hours_start: string | null;
  access_hours_end: string | null;
  created_at: string | Date;
}

function groupJson(r: GroupRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    name: r.name,
    allowOverBudget: Boolean(r.allow_over_budget),
    isActive: Boolean(r.is_active),
    accessHoursEnabled: r.access_hours_enabled,
    accessHoursStart: r.access_hours_start,
    accessHoursEnd: r.access_hours_end,
    createdAt: r.created_at,
  };
}

const ACCESS_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function groupHours(
  cur: { enabled: boolean | null; start: string | null; end: string | null },
  body: { accessHoursEnabled?: boolean | null; accessHoursStart?: string | null; accessHoursEnd?: string | null },
) {
  const enabled =
    body?.accessHoursEnabled === undefined
      ? cur.enabled
      : body.accessHoursEnabled === null
        ? null
        : Boolean(body.accessHoursEnabled);
  const start =
    body?.accessHoursStart === undefined
      ? cur.start
      : body.accessHoursStart === null || body.accessHoursStart === ""
        ? null
        : String(body.accessHoursStart).trim();
  const end =
    body?.accessHoursEnd === undefined
      ? cur.end
      : body.accessHoursEnd === null || body.accessHoursEnd === ""
        ? null
        : String(body.accessHoursEnd).trim();
  if (start !== null && !ACCESS_TIME_RE.test(start)) throw new LedgerError("Invalid accessHoursStart", 400);
  if (end !== null && !ACCESS_TIME_RE.test(end)) throw new LedgerError("Invalid accessHoursEnd", 400);
  return { enabled, start, end };
}

const GROUP_SELECT = `SELECT id, company_id, name, allow_over_budget, is_active, access_hours_enabled, access_hours_start, access_hours_end, created_at FROM access_groups`;

async function getGroupRow(db: Queryable, companyId: string, id: string): Promise<GroupRow> {
  const r = await db.query<GroupRow>(`${GROUP_SELECT} WHERE id = $1 AND company_id = $2`, [
    id,
    companyId,
  ]);
  if (!r.rows.length) throw new LedgerError("Access group not found", 404);
  return r.rows[0];
}

export async function listAccessGroups(db: Queryable, companyId: string) {
  const r = await db.query<GroupRow>(`${GROUP_SELECT} WHERE company_id = $1 ORDER BY name`, [
    companyId,
  ]);
  return { data: r.rows.map(groupJson) };
}

export async function createAccessGroup(
  db: Queryable,
  ctx: AuthContext,
  body: {
    name?: string;
    allowOverBudget?: boolean;
    isActive?: boolean;
    accessHoursEnabled?: boolean | null;
    accessHoursStart?: string | null;
    accessHoursEnd?: string | null;
  },
) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("Access group name required", 400);
  const dup = await db.query(`SELECT 1 FROM access_groups WHERE company_id = $1 AND name = $2`, [
    ctx.companyId,
    name,
  ]);
  if (dup.rows.length) throw new LedgerError("Access group already exists", 409);
  const id = randomUUID();
  const hours = groupHours({ enabled: null, start: null, end: null }, body || {});
  await db.query(
    `INSERT INTO access_groups (id, company_id, name, allow_over_budget, is_active, access_hours_enabled, access_hours_start, access_hours_end)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      ctx.companyId,
      name,
      body?.allowOverBudget === true,
      body?.isActive === false ? false : true,
      hours.enabled,
      hours.start,
      hours.end,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "access_group",
    entityId: id,
    detail: { name },
  });
  return groupJson(await getGroupRow(db, ctx.companyId, id));
}

export async function updateAccessGroup(
  db: Queryable,
  ctx: AuthContext,
  id: string,
  body: {
    name?: string;
    allowOverBudget?: boolean;
    isActive?: boolean;
    accessHoursEnabled?: boolean | null;
    accessHoursStart?: string | null;
    accessHoursEnd?: string | null;
  },
) {
  const cur = await getGroupRow(db, ctx.companyId, id);
  let name = cur.name;
  if (body?.name !== undefined) {
    name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new LedgerError("Access group name required", 400);
    if (name !== cur.name) {
      const dup = await db.query(
        `SELECT 1 FROM access_groups WHERE company_id = $1 AND name = $2 AND id <> $3`,
        [ctx.companyId, name, id],
      );
      if (dup.rows.length) throw new LedgerError("Access group already exists", 409);
    }
  }
  const allowOverBudget =
    body?.allowOverBudget === undefined
      ? Boolean(cur.allow_over_budget)
      : Boolean(body.allowOverBudget);
  const isActive = body?.isActive === undefined ? Boolean(cur.is_active) : Boolean(body.isActive);
  const hours = groupHours(
    {
      enabled: cur.access_hours_enabled ?? null,
      start: cur.access_hours_start ?? null,
      end: cur.access_hours_end ?? null,
    },
    body || {},
  );
  await db.query(
    `UPDATE access_groups SET name = $1, allow_over_budget = $2, is_active = $3,
            access_hours_enabled = $4, access_hours_start = $5, access_hours_end = $6
      WHERE id = $7 AND company_id = $8`,
    [name, allowOverBudget, isActive, hours.enabled, hours.start, hours.end, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "access_group",
    entityId: id,
    detail: { name, allowOverBudget, isActive },
  });
  return groupJson(await getGroupRow(db, ctx.companyId, id));
}

export async function deleteAccessGroup(db: Queryable, ctx: AuthContext, id: string) {
  await getGroupRow(db, ctx.companyId, id);
  const members = await db.query(
    `SELECT 1 FROM memberships WHERE company_id = $1 AND group_id = $2
     UNION ALL
     SELECT 1 FROM user_groups WHERE company_id = $1 AND group_id = $2
     LIMIT 1`,
    [ctx.companyId, id],
  );
  if (members.rows.length) throw new LedgerError("Access group has members", 409);
  await db.query(`DELETE FROM group_permissions WHERE company_id = $1 AND group_id = $2`, [
    ctx.companyId,
    id,
  ]);
  await db.query(`DELETE FROM access_groups WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "access_group",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

export async function getGroupPermissions(db: Queryable, companyId: string, id: string) {
  await getGroupRow(db, companyId, id);
  const r = await db.query<{ permission: string; allowed: boolean }>(
    `SELECT permission, allowed FROM group_permissions WHERE company_id = $1 AND group_id = $2`,
    [companyId, id],
  );
  const map = new Map(r.rows.map((x) => [x.permission, Boolean(x.allowed)]));
  const permissions: Record<string, boolean> = {};
  for (const key of PERMISSIONS) permissions[key] = map.get(key) ?? false;
  return { groupId: id, permissions };
}

export async function setGroupPermissions(
  db: Queryable,
  ctx: AuthContext,
  id: string,
  body: { permissions?: Record<string, boolean> },
) {
  await getGroupRow(db, ctx.companyId, id);
  const input = body?.permissions;
  if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new LedgerError("permissions object required", 400);
  }
  for (const key of Object.keys(input)) {
    if (!(PERMISSIONS as readonly string[]).includes(key)) {
      throw new LedgerError(`Invalid permission: ${key}`, 400);
    }
  }
  for (const key of PERMISSIONS) {
    const allowed = Boolean(input[key]);
    await db.query(
      `INSERT INTO group_permissions (id, company_id, group_id, permission, allowed)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (company_id, group_id, permission)
       DO UPDATE SET allowed = EXCLUDED.allowed`,
      [randomUUID(), ctx.companyId, id, key, allowed],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "group_permissions",
    entityId: id,
    detail: { permissions: input },
  });
  return getGroupPermissions(db, ctx.companyId, id);
}

// ------------------------------------------------------------ Users / memberships

interface UserMembershipRow {
  id: string;
  email: string;
  role: Role;
  group_id: string | null;
  branch_ids: string[] | null;
}

async function getCompanyUser(
  db: Queryable,
  companyId: string,
  userId: string,
): Promise<{
  id: string;
  email: string;
  role: Role;
  groupId: string | null;
  branchIds: string[];
}> {
  const r = await db.query<UserMembershipRow>(
    `SELECT u.id, u.email, m.role, m.group_id,
            COALESCE((SELECT array_agg(ub.branch_id::text ORDER BY ub.branch_id)
                        FROM user_branches ub
                       WHERE ub.company_id = m.company_id AND ub.user_id = m.user_id), ARRAY[]::text[]) AS branch_ids
       FROM memberships m
       JOIN users u ON u.id = m.user_id
      WHERE m.company_id = $1 AND m.user_id = $2`,
    [companyId, userId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Membership not found", 404);
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    groupId: row.group_id ?? null,
    branchIds: row.branch_ids ?? [],
  };
}

export async function listCompanyUsers(
  db: Queryable,
  ctx: AuthContext,
  companyId: string | undefined,
) {
  requireAdmin(ctx);
  assertCompanyPath(ctx, companyId);
  const r = await db.query<UserMembershipRow>(
    `SELECT u.id, u.email, m.role, m.group_id,
            COALESCE((SELECT array_agg(ub.branch_id::text ORDER BY ub.branch_id)
                        FROM user_branches ub
                       WHERE ub.company_id = m.company_id AND ub.user_id = m.user_id), ARRAY[]::text[]) AS branch_ids
       FROM memberships m
       JOIN users u ON u.id = m.user_id
      WHERE m.company_id = $1
      ORDER BY u.email`,
    [ctx.companyId],
  );
  return {
    data: r.rows.map((x) => ({
      id: x.id,
      email: x.email,
      role: x.role,
      groupId: x.group_id ?? null,
      branchIds: x.branch_ids ?? [],
    })),
  };
}

async function validateGroupId(
  db: Queryable,
  companyId: string,
  groupId: string | null | undefined,
): Promise<string | null> {
  if (groupId === undefined || groupId === null || groupId === "") return null;
  if (typeof groupId !== "string") throw new LedgerError("Access group not found", 400);
  const r = await db.query(`SELECT 1 FROM access_groups WHERE id = $1 AND company_id = $2`, [
    groupId,
    companyId,
  ]);
  if (!r.rows.length) throw new LedgerError("Access group not found", 400);
  return groupId;
}

async function validateBranchIds(
  db: Queryable,
  companyId: string,
  branchIds: string[] | undefined,
): Promise<string[]> {
  if (branchIds === undefined) return [];
  if (!Array.isArray(branchIds)) throw new LedgerError("Invalid branchIds", 400);
  const out: string[] = [];
  for (const raw of branchIds) {
    if (typeof raw !== "string" || !raw) throw new LedgerError("Invalid branchIds", 400);
    const r = await db.query(`SELECT 1 FROM branches WHERE id = $1 AND company_id = $2`, [
      raw,
      companyId,
    ]);
    if (!r.rows.length) throw new LedgerError("Branch not found", 400);
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

async function replaceUserGroups(
  db: Queryable,
  companyId: string,
  userId: string,
  groupId: string | null,
): Promise<void> {
  await db.query(`DELETE FROM user_groups WHERE company_id = $1 AND user_id = $2`, [
    companyId,
    userId,
  ]);
  if (groupId) {
    await db.query(
      `INSERT INTO user_groups (company_id, user_id, group_id) VALUES ($1,$2,$3)
       ON CONFLICT (company_id, user_id, group_id) DO NOTHING`,
      [companyId, userId, groupId],
    );
  }
}

async function replaceUserBranches(
  db: Queryable,
  companyId: string,
  userId: string,
  branchIds: string[],
): Promise<void> {
  await db.query(`DELETE FROM user_branches WHERE company_id = $1 AND user_id = $2`, [
    companyId,
    userId,
  ]);
  for (const branchId of branchIds) {
    await db.query(`INSERT INTO user_branches (company_id, user_id, branch_id) VALUES ($1,$2,$3)`, [
      companyId,
      userId,
      branchId,
    ]);
  }
}

async function ownerCount(db: Queryable, companyId: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM memberships WHERE company_id = $1 AND role = 'OWNER'`,
    [companyId],
  );
  return r.rows[0]?.n ?? 0;
}

export async function createCompanyUser(
  db: Queryable,
  ctx: AuthContext,
  companyId: string | undefined,
  body: { email?: string; role?: string; groupId?: string | null; branchIds?: string[] },
) {
  requireAdmin(ctx);
  assertCompanyPath(ctx, companyId);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email) throw new LedgerError("email required", 400);
  const role = body?.role;
  if (role !== "ADMIN" && role !== "OPERATOR" && role !== "VIEWER") {
    throw new LedgerError("Invalid role", 400);
  }
  const user = await db.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [email]);
  if (!user.rows.length) throw new LedgerError("User not registered", 404);
  const userId = user.rows[0].id;

  const existing = await db.query(`SELECT 1 FROM memberships WHERE company_id = $1 AND user_id = $2`, [
    ctx.companyId,
    userId,
  ]);
  if (existing.rows.length) throw new LedgerError("User is already a member", 409);

  const groupId = await validateGroupId(db, ctx.companyId, body?.groupId);
  const branchIds = await validateBranchIds(db, ctx.companyId, body?.branchIds);

  await db.query(
    `INSERT INTO memberships (company_id, user_id, role, group_id) VALUES ($1,$2,$3,$4)`,
    [ctx.companyId, userId, role, groupId],
  );
  await replaceUserGroups(db, ctx.companyId, userId, groupId);
  await replaceUserBranches(db, ctx.companyId, userId, branchIds);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "membership",
    entityId: userId,
    detail: { email, role, groupId, branchIds },
  });
  return getCompanyUser(db, ctx.companyId, userId);
}

export async function updateCompanyUser(
  db: Queryable,
  ctx: AuthContext,
  companyId: string | undefined,
  userId: string,
  body: { role?: string; groupId?: string | null; branchIds?: string[] },
) {
  requireAdmin(ctx);
  assertCompanyPath(ctx, companyId);
  const cur = await getCompanyUser(db, ctx.companyId, userId);

  let role: Role = cur.role;
  if (body?.role !== undefined) {
    if (!ROLES.includes(body.role as Role)) throw new LedgerError("Invalid role", 400);
    const nextRole = body.role as Role;
    if (userId === ctx.userId && nextRole !== cur.role) {
      throw new LedgerError("Cannot change own role", 400);
    }
    if (cur.role === "OWNER" && nextRole !== "OWNER" && (await ownerCount(db, ctx.companyId)) <= 1) {
      throw new LedgerError("Cannot demote the last owner", 409);
    }
    role = nextRole;
  }

  const groupId =
    body?.groupId === undefined
      ? cur.groupId
      : await validateGroupId(db, ctx.companyId, body.groupId);
  const branchIds =
    body?.branchIds === undefined
      ? cur.branchIds
      : await validateBranchIds(db, ctx.companyId, body.branchIds);

  await db.query(
    `UPDATE memberships SET role = $1, group_id = $2 WHERE company_id = $3 AND user_id = $4`,
    [role, groupId, ctx.companyId, userId],
  );
  if (body?.groupId !== undefined) {
    await replaceUserGroups(db, ctx.companyId, userId, groupId);
  }
  if (body?.branchIds !== undefined) {
    await replaceUserBranches(db, ctx.companyId, userId, branchIds);
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "membership",
    entityId: userId,
    detail: { role, groupId, branchIds },
  });
  return getCompanyUser(db, ctx.companyId, userId);
}

export async function deleteCompanyUser(
  db: Queryable,
  ctx: AuthContext,
  companyId: string | undefined,
  userId: string,
) {
  requireAdmin(ctx);
  assertCompanyPath(ctx, companyId);
  const cur = await getCompanyUser(db, ctx.companyId, userId);
  if (cur.role === "OWNER" && (await ownerCount(db, ctx.companyId)) <= 1) {
    throw new LedgerError("Cannot remove the last owner", 409);
  }
  await db.query(`DELETE FROM memberships WHERE company_id = $1 AND user_id = $2`, [
    ctx.companyId,
    userId,
  ]);
  await db.query(`DELETE FROM user_groups WHERE company_id = $1 AND user_id = $2`, [
    ctx.companyId,
    userId,
  ]);
  await db.query(`DELETE FROM user_branches WHERE company_id = $1 AND user_id = $2`, [
    ctx.companyId,
    userId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "membership",
    entityId: userId,
    detail: {},
  });
  return { deleted: true };
}

// ------------------------------------------------------------ User invitations

interface UserInvitationRow {
  id: string;
  email: string | null;
  phone: string;
  role: "ADMIN" | "OPERATOR" | "VIEWER";
  group_id: string | null;
  branch_ids: string[] | null;
  status: "PENDING" | "ACCEPTED" | "REVOKED";
  invited_by: string | null;
  expires_at: string | Date;
  accepted_at: string | Date | null;
  created_at: string | Date;
}

const INVITATION_COLS = "id, email, phone, role, group_id, branch_ids, status, invited_by, expires_at, accepted_at, created_at";

export function normalizeInvitePhone(raw: unknown): string {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "62" + digits.slice(1);
  else if (digits.startsWith("8")) digits = "62" + digits;
  return digits;
}

function isValidInvitePhone(phone: string): boolean {
  return /^62\d{8,13}$/.test(phone);
}

function invitationView(r: UserInvitationRow) {
  return {
    id: r.id,
    email: r.email ?? "",
    phone: r.phone ?? "",
    channel: r.phone && !r.email ? "WHATSAPP" : "EMAIL",
    role: r.role,
    groupId: r.group_id ?? null,
    branchIds: r.branch_ids ?? [],
    status: r.status,
    invitedBy: r.invited_by ?? null,
    expiresAt: r.expires_at,
    acceptedAt: r.accepted_at ?? null,
    createdAt: r.created_at,
  };
}

function escapeInviteHtml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function listUserInvitations(
  db: Queryable,
  ctx: AuthContext,
  companyId: string | undefined,
) {
  requireAdmin(ctx);
  assertCompanyPath(ctx, companyId);
  const r = await db.query<UserInvitationRow>(
    `SELECT ${INVITATION_COLS}
       FROM user_invitations
      WHERE company_id = $1
      ORDER BY created_at DESC`,
    [ctx.companyId],
  );
  return { data: r.rows.map(invitationView) };
}

export async function createUserInvitation(
  db: Queryable,
  ctx: AuthContext,
  companyId: string | undefined,
  body: { email?: string; phone?: string; role?: string; groupId?: string | null; branchIds?: string[] },
) {
  requireAdmin(ctx);
  assertCompanyPath(ctx, companyId);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const phone = normalizeInvitePhone(body?.phone);
  if (!email && !phone) throw new LedgerError("email required", 400);
  if (email && !isValidEmail(email)) throw new LedgerError("Invalid email", 400);
  if (phone && !isValidInvitePhone(phone)) throw new LedgerError("Invalid phone number", 400);
  const role = body?.role;
  if (role !== "ADMIN" && role !== "OPERATOR" && role !== "VIEWER") {
    throw new LedgerError("Invalid role", 400);
  }

  if (email) {
    const user = await db.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [email]);
    if (user.rows.length) {
      const existing = await db.query(`SELECT 1 FROM memberships WHERE company_id = $1 AND user_id = $2`, [
        ctx.companyId,
        user.rows[0].id,
      ]);
      if (existing.rows.length) throw new LedgerError("User is already a member", 409);
    }
  }

  const pending = email
    ? await db.query(
        `SELECT 1 FROM user_invitations
          WHERE company_id = $1 AND email = $2 AND status = 'PENDING' AND expires_at > now()`,
        [ctx.companyId, email],
      )
    : await db.query(
        `SELECT 1 FROM user_invitations
          WHERE company_id = $1 AND phone = $2 AND status = 'PENDING' AND expires_at > now()`,
        [ctx.companyId, phone],
      );
  if (pending.rows.length) throw new LedgerError("Invitation already pending", 409);

  const groupId = await validateGroupId(db, ctx.companyId, body?.groupId);
  const branchIds = await validateBranchIds(db, ctx.companyId, body?.branchIds);

  const st = await db.query<{
    company_name: string;
    smtp_host: string;
    smtp_port: number;
    smtp_secure: boolean;
    smtp_user: string;
    smtp_pass: string;
    smtp_from: string;
  }>(
    `SELECT c.name AS company_name, s.smtp_host, s.smtp_port, s.smtp_secure, s.smtp_user, s.smtp_pass, s.smtp_from
       FROM companies c LEFT JOIN company_settings s ON s.company_id = c.id
      WHERE c.id = $1`,
    [ctx.companyId],
  );
  const cfgRow = st.rows[0];
  let from = "";
  if (email) {
    if (!cfgRow?.smtp_host) throw new LedgerError("SMTP not configured", 400);
    const emailPrefs = await getModulePreferenceValues(db, ctx.companyId, "email");
    from = String(emailPrefs.smtpFrom || cfgRow.smtp_from || "").trim();
    if (!from) throw new LedgerError("SMTP from address not configured", 400);
  }

  const companyName = cfgRow?.company_name ?? "";
  const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  const id = randomUUID();
  const ins = await db.query<UserInvitationRow>(
    `INSERT INTO user_invitations
       (id, company_id, email, phone, role, group_id, branch_ids, token_hash, status, invited_by, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'PENDING',$9, now() + interval '7 days')
     RETURNING ${INVITATION_COLS}`,
    [id, ctx.companyId, email || null, phone, role, groupId, JSON.stringify(branchIds), hashToken(token), ctx.userId],
  );
  const row = ins.rows[0];

  const appUrl = (process.env.APP_BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
  const inviteUrl = `${appUrl}/?invite=${token}`;
  const subject = `Undangan Bergabung dengan ${companyName || "Perusahaan"}`;
  const text = [
    `Anda diundang bergabung dengan ${companyName || "Perusahaan"} sebagai ${role}.`,
    "Buka tautan berikut untuk menerima undangan (berlaku 7 hari):",
    inviteUrl,
  ].join("\n");
  const html = `<p>Anda diundang bergabung dengan <b>${escapeInviteHtml(companyName || "Perusahaan")}</b> sebagai <b>${escapeInviteHtml(role)}</b>.</p>
<p>Buka tautan berikut untuk menerima undangan (berlaku 7 hari):<br/><a href="${escapeInviteHtml(inviteUrl)}">${escapeInviteHtml(inviteUrl)}</a></p>`;

  if (email) {
    try {
      await sendMail(
        {
          host: cfgRow.smtp_host,
          port: Number(cfgRow.smtp_port ?? 587),
          secure: Boolean(cfgRow.smtp_secure),
          user: cfgRow.smtp_user ?? "",
          pass: cfgRow.smtp_pass ?? "",
          from,
        },
        { to: email, subject, text, html },
      );
    } catch (e) {
      await db.query(`DELETE FROM user_invitations WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
      if (e instanceof MailerError) throw new LedgerError(`Failed to send email: ${e.message}`, 400);
      throw e;
    }
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "INVITE",
    entity: "user_invitation",
    entityId: id,
    detail: { email, phone, role, groupId, branchIds },
  });

  const whatsappUrl = phone ? `https://wa.me/${phone}?text=${encodeURIComponent(text)}` : null;
  return { ...invitationView(row), token, inviteUrl, whatsappUrl };
}

export async function revokeUserInvitation(
  db: Queryable,
  ctx: AuthContext,
  companyId: string | undefined,
  invitationId: string,
) {
  requireAdmin(ctx);
  assertCompanyPath(ctx, companyId);
  const r = await db.query<UserInvitationRow>(
    `SELECT ${INVITATION_COLS}
       FROM user_invitations WHERE id = $1 AND company_id = $2`,
    [invitationId, ctx.companyId],
  );
  const cur = r.rows[0];
  if (!cur) throw new LedgerError("Invitation not found", 404);
  if (cur.status !== "PENDING") throw new LedgerError("Invitation is not pending", 409);
  const upd = await db.query<UserInvitationRow>(
    `UPDATE user_invitations SET status = 'REVOKED'
      WHERE id = $1 AND company_id = $2
      RETURNING ${INVITATION_COLS}`,
    [invitationId, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "REVOKE",
    entity: "user_invitation",
    entityId: invitationId,
    detail: { email: cur.email ?? "", phone: cur.phone ?? "" },
  });
  return invitationView(upd.rows[0]);
}

// ------------------------------------------------------------ Operator scoping

export async function assertBranchAllowed(
  db: Queryable,
  ctx: AuthContext,
  branchIds: (string | null | undefined)[],
): Promise<void> {
  if (ctx.role !== "OPERATOR") return;
  const ids = [
    ...new Set(
      (branchIds ?? []).filter((x): x is string => typeof x === "string" && x !== ""),
    ),
  ];
  if (!ids.length) return;
  const allowed = await db.query<{ branch_id: string }>(
    `SELECT branch_id FROM user_branches WHERE company_id = $1 AND user_id = $2`,
    [ctx.companyId, ctx.userId],
  );
  if (!allowed.rows.length) return;
  const set = new Set(allowed.rows.map((r) => r.branch_id));
  for (const id of ids) {
    if (!set.has(id)) throw new LedgerError("Forbidden: branch not assigned to operator", 403);
  }
}

async function operatorGroupIds(db: Queryable, ctx: AuthContext): Promise<string[]> {
  const ids: string[] = [];
  if (ctx.groupId) ids.push(ctx.groupId);
  const ug = await db.query<{ group_id: string }>(
    `SELECT group_id FROM user_groups WHERE company_id = $1 AND user_id = $2`,
    [ctx.companyId, ctx.userId],
  );
  for (const r of ug.rows) {
    if (!ids.includes(r.group_id)) ids.push(r.group_id);
  }
  return ids;
}

// ponytail: budget check is controller-boundary only and compares
// SUM(debit - credit) for the journal's YYYY-MM against budgets.amount per account;
// no reservation/locking, and only manual journal posting is checked.
export async function assertWithinBudget(
  db: Queryable,
  ctx: AuthContext,
  date: string,
  lines: { accountId: string; debit?: string | number | bigint; credit?: string | number | bigint }[],
): Promise<void> {
  if (ctx.role !== "OPERATOR") return;
  const groupIds = await operatorGroupIds(db, ctx);
  if (groupIds.length) {
    const placeholders = groupIds.map((_, i) => `$${i + 2}`).join(",");
    const over = await db.query(
      `SELECT 1 FROM access_groups
        WHERE company_id = $1 AND id IN (${placeholders}) AND allow_over_budget = true
        LIMIT 1`,
      [ctx.companyId, ...groupIds],
    );
    if (over.rows.length) return;
  }

  const period = typeof date === "string" ? date.slice(0, 7) : "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return;
  const [y, m] = period.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const from = `${period}-01`;
  const to = `${period}-${String(lastDay).padStart(2, "0")}`;

  const deltas = new Map<string, bigint>();
  for (const l of lines) {
    if (!l || typeof l.accountId !== "string" || !l.accountId) continue;
    const delta = dec(l.debit ?? "0") - dec(l.credit ?? "0");
    deltas.set(l.accountId, (deltas.get(l.accountId) ?? 0n) + delta);
  }

  for (const [accountId, delta] of deltas) {
    if (delta <= 0n) continue;
    const budgetRow = await db.query<{ amount: string }>(
      `SELECT amount FROM budgets WHERE company_id = $1 AND account_id = $2 AND period = $3`,
      [ctx.companyId, accountId, period],
    );
    if (!budgetRow.rows.length) continue;
    const budget = dec(budgetRow.rows[0].amount);
    const actualRow = await db.query<{ amount: string }>(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS amount
         FROM journal_lines jl
         JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
        WHERE jl.company_id = $1 AND jl.account_id = $2
          AND j.date >= $3 AND j.date <= $4`,
      [ctx.companyId, accountId, from, to],
    );
    const actual = dec(actualRow.rows[0]?.amount ?? "0");
    if (actual + delta > budget) {
      const acc = await db.query<{ code: string; name: string }>(
        `SELECT code, name FROM accounts WHERE id = $1 AND company_id = $2`,
        [accountId, ctx.companyId],
      );
      const label = acc.rows.length ? `${acc.rows[0].code} ${acc.rows[0].name}` : accountId;
      throw new LedgerError(`Forbidden: budget exceeded for account ${label}`, 403);
    }
  }
}
