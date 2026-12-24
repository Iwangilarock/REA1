import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import type { AuthContext } from "../auth/auth.service.js";
import { audit, LedgerError, postJournal, type JournalLineInput } from "../ledger.js";
import { requireAdmin } from "./access.service.js";

export const APPROVAL_STATUSES = ["PENDING", "APPROVED", "REJECTED"];

export interface ApprovalJournalPayload {
  date: string;
  memo?: string;
  source?: string;
  lines: JournalLineInput[];
}

interface ApprovalRow {
  id: string;
  company_id: string;
  entity_type: string;
  entity_id: string | null;
  payload: unknown;
  status: string;
  requested_by: string | null;
  requested_by_email: string;
  decided_by: string | null;
  decided_by_email: string | null;
  decided_at: string | Date | null;
  decision_note: string;
  journal_id: string | null;
  created_at: string | Date;
}

function approvalJson(r: ApprovalRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    entityType: r.entity_type,
    entityId: r.entity_id,
    payload: typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload,
    status: r.status,
    requestedBy: r.requested_by,
    requestedByEmail: r.requested_by_email,
    decidedBy: r.decided_by,
    decidedByEmail: r.decided_by_email,
    decidedAt: r.decided_at,
    decisionNote: r.decision_note,
    journalId: r.journal_id,
    createdAt: r.created_at,
  };
}

const APPROVAL_SELECT = `SELECT id, company_id, entity_type, entity_id, payload, status,
       requested_by, requested_by_email, decided_by, decided_by_email,
       decided_at, decision_note, journal_id, created_at
  FROM approval_requests`;

async function getApprovalRow(db: Queryable, companyId: string, id: string): Promise<ApprovalRow> {
  const r = await db.query<ApprovalRow>(
    `${APPROVAL_SELECT} WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Approval request not found", 404);
  return r.rows[0];
}

export async function getApprovalSetting(db: Queryable, companyId: string) {
  const r = await db.query<{ company_id: string; enabled: boolean; updated_at: string | Date }>(
    `SELECT company_id, enabled, updated_at FROM approval_settings WHERE company_id = $1`,
    [companyId],
  );
  const row = r.rows[0];
  return {
    companyId,
    enabled: row ? Boolean(row.enabled) : false,
    updatedAt: row?.updated_at ?? null,
  };
}

export async function updateApprovalSetting(
  db: Queryable,
  ctx: AuthContext,
  body: { enabled?: boolean },
) {
  requireAdmin(ctx);
  if (typeof body?.enabled !== "boolean") throw new LedgerError("enabled boolean required", 400);
  await db.query(
    `INSERT INTO approval_settings (company_id, enabled, updated_at)
     VALUES ($1,$2,now())
     ON CONFLICT (company_id)
     DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
    [ctx.companyId, body.enabled],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "approval_setting",
    entityId: ctx.companyId,
    detail: { enabled: body.enabled },
  });
  return getApprovalSetting(db, ctx.companyId);
}

// ponytail: only journal creation (POST /journals) is gated by approvals in F22.
export async function needsApproval(db: Queryable, ctx: AuthContext): Promise<boolean> {
  if (ctx.role !== "OPERATOR") return false;
  const setting = await getApprovalSetting(db, ctx.companyId);
  return setting.enabled;
}

export async function createApprovalRequest(
  db: Queryable,
  ctx: AuthContext,
  payload: ApprovalJournalPayload,
) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO approval_requests
       (id, company_id, entity_type, entity_id, payload, status, requested_by, requested_by_email)
     VALUES ($1,$2,'journal',NULL,$3,'PENDING',$4,$5)`,
    [id, ctx.companyId, JSON.stringify(payload), ctx.userId, ctx.email],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "REQUEST",
    entity: "approval_request",
    entityId: id,
    detail: { entityType: "journal", date: payload.date },
  });
  return { approvalId: id, status: "PENDING" as const };
}

export async function listApprovals(
  db: Queryable,
  ctx: AuthContext,
  status?: string,
) {
  const params: unknown[] = [ctx.companyId];
  const where = ["company_id = $1"];
  if (status !== undefined && status !== "") {
    if (!APPROVAL_STATUSES.includes(status)) throw new LedgerError("Invalid status", 400);
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  if (ctx.role !== "OWNER" && ctx.role !== "ADMIN") {
    params.push(ctx.userId);
    where.push(`requested_by = $${params.length}`);
  }
  const r = await db.query<ApprovalRow>(
    `${APPROVAL_SELECT} WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id`,
    params,
  );
  return { data: r.rows.map(approvalJson) };
}

export async function getApproval(db: Queryable, ctx: AuthContext, id: string) {
  const row = await getApprovalRow(db, ctx.companyId, id);
  if (ctx.role !== "OWNER" && ctx.role !== "ADMIN" && row.requested_by !== ctx.userId) {
    throw new LedgerError("Forbidden", 403);
  }
  return approvalJson(row);
}

async function approveRow(
  db: Queryable,
  ctx: AuthContext,
  row: ApprovalRow,
  note: string,
) {
  if (row.status !== "PENDING") {
    throw new LedgerError("Approval request is not pending", 409);
  }
  const payload = (
    typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload
  ) as ApprovalJournalPayload;
  if (!payload || !payload.date || !Array.isArray(payload.lines)) {
    throw new LedgerError("Invalid approval payload", 400);
  }
  const journal = await postJournal(db, {
    companyId: row.company_id,
    date: payload.date,
    memo: payload.memo,
    source: payload.source ?? "JV",
    userId: row.requested_by,
    lines: payload.lines,
  });
  await db.query(
    `UPDATE approval_requests
        SET status = 'APPROVED', journal_id = $1, decided_by = $2, decided_by_email = $3,
            decided_at = now(), decision_note = $4
      WHERE id = $5 AND company_id = $6`,
    [journal.id, ctx.userId, ctx.email, note, row.id, row.company_id],
  );
  await audit(db, {
    companyId: row.company_id,
    userId: ctx.userId,
    action: "APPROVE",
    entity: "approval_request",
    entityId: row.id,
    detail: { journalId: journal.id, number: journal.number },
  });
  return approvalJson(await getApprovalRow(db, row.company_id, row.id));
}

export async function approveRequest(
  db: Queryable,
  ctx: AuthContext,
  id: string,
  body: { note?: string } = {},
) {
  requireAdmin(ctx);
  const row = await getApprovalRow(db, ctx.companyId, id);
  return approveRow(db, ctx, row, typeof body?.note === "string" ? body.note : "");
}

export async function rejectRequest(
  db: Queryable,
  ctx: AuthContext,
  id: string,
  body: { note?: string } = {},
) {
  requireAdmin(ctx);
  const row = await getApprovalRow(db, ctx.companyId, id);
  if (row.status !== "PENDING") {
    throw new LedgerError("Approval request is not pending", 409);
  }
  const note = typeof body?.note === "string" ? body.note : "";
  await db.query(
    `UPDATE approval_requests
        SET status = 'REJECTED', decided_by = $1, decided_by_email = $2,
            decided_at = now(), decision_note = $3
      WHERE id = $4 AND company_id = $5`,
    [ctx.userId, ctx.email, note, row.id, row.company_id],
  );
  await audit(db, {
    companyId: row.company_id,
    userId: ctx.userId,
    action: "REJECT",
    entity: "approval_request",
    entityId: row.id,
    detail: { note },
  });
  return approvalJson(await getApprovalRow(db, row.company_id, row.id));
}

export async function batchApprove(
  db: Queryable,
  ctx: AuthContext,
  body: { ids?: unknown },
) {
  requireAdmin(ctx);
  if (!Array.isArray(body?.ids)) throw new LedgerError("ids array required", 400);
  let approved = 0;
  let skipped = 0;
  const failures: { id: string; message: string }[] = [];
  for (const rawId of body.ids) {
    const id = String(rawId);
    const r = await db.query<ApprovalRow>(
      `${APPROVAL_SELECT} WHERE id = $1 AND company_id = $2`,
      [id, ctx.companyId],
    );
    const row = r.rows[0];
    if (!row) {
      failures.push({ id, message: "Approval request not found" });
      continue;
    }
    if (row.status !== "PENDING") {
      skipped += 1;
      continue;
    }
    try {
      await approveRow(db, ctx, row, "");
      approved += 1;
    } catch (err) {
      failures.push({ id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { approved, skipped, failures };
}
