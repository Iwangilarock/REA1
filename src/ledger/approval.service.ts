import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import type { AuthContext } from "../auth/auth.service.js";
import { audit, LedgerError, postJournal, type JournalLineInput } from "../ledger.js";
import { assertWithinBudget, requireAdmin } from "./access.service.js";
import { createSalesInvoice, createSalesOrder, createDelivery, createSalesReceipt } from "./sales.service.js";
import { createPurchaseInvoice, createPurchaseOrder, createGoodsReceipt, createPurchasePayment } from "./purchasing.service.js";
import { createSalesReturn, createPurchaseReturn } from "./down-payments.service.js";
import { createItemAdjustment, createItemTransfer, postStockOpname } from "./inventory.service.js";
import { createReceipt, createPayment, createTransfer } from "./cash.service.js";
import { createFixedAsset } from "./fixed-assets.service.js";
import { createQuotation } from "./misc.service.js";
import { createPriceAdjustment } from "./price-adjustment.service.js";
import { createPurchaseRequisition } from "./purchase-requisition.service.js";
import { createWorkOrder, createMaterialIssue, createFinishedGoodsReceipt } from "./manufacturing.service.js";

export const APPROVAL_STATUSES = ["PENDING", "APPROVED", "REJECTED"];

export const APPROVAL_ENTITY_TYPES = [
  "journal",
  "sales_order",
  "sales_delivery",
  "sales_invoice",
  "sales_receipt",
  "sales_return",
  "purchase_order",
  "purchase_receipt",
  "purchase_invoice",
  "purchase_payment",
  "purchase_return",
  "stock_adjustment",
  "stock_transfer",
  "stock_opname",
  "cash_bank",
  "fixed_asset",
  "sales_quote",
  "price_adjustment",
  "purchase_requisition",
  "work_order",
  "material_issue",
  "finished_goods_receipt",
] as const;
export type ApprovalEntityType = (typeof APPROVAL_ENTITY_TYPES)[number];

const DEFAULT_ENTITY_TYPES: ApprovalEntityType[] = ["journal"];

function parseEntityTypes(value: unknown): ApprovalEntityType[] {
  let arr: unknown = value;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      arr = null;
    }
  }
  if (!Array.isArray(arr)) return [...DEFAULT_ENTITY_TYPES];
  const out = arr
    .map(String)
    .filter((t): t is ApprovalEntityType => (APPROVAL_ENTITY_TYPES as readonly string[]).includes(t));
  return [...new Set(out)];
}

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
  const r = await db.query<{
    company_id: string;
    enabled: boolean;
    entity_types: unknown;
    updated_at: string | Date;
  }>(
    `SELECT company_id, enabled, entity_types, updated_at FROM approval_settings WHERE company_id = $1`,
    [companyId],
  );
  const row = r.rows[0];
  return {
    companyId,
    enabled: row ? Boolean(row.enabled) : false,
    entityTypes: row ? parseEntityTypes(row.entity_types) : [...DEFAULT_ENTITY_TYPES],
    availableEntityTypes: [...APPROVAL_ENTITY_TYPES],
    updatedAt: row?.updated_at ?? null,
  };
}

export async function updateApprovalSetting(
  db: Queryable,
  ctx: AuthContext,
  body: { enabled?: boolean; entityTypes?: unknown },
) {
  requireAdmin(ctx);
  if (typeof body?.enabled !== "boolean") throw new LedgerError("enabled boolean required", 400);
  const current = await getApprovalSetting(db, ctx.companyId);
  let entityTypes = current.entityTypes;
  if (body.entityTypes !== undefined) {
    if (!Array.isArray(body.entityTypes)) throw new LedgerError("entityTypes array required", 400);
    for (const raw of body.entityTypes) {
      if (!(APPROVAL_ENTITY_TYPES as readonly string[]).includes(String(raw))) {
        throw new LedgerError(`Unknown entityType: ${String(raw)}`, 400);
      }
    }
    entityTypes = [...new Set(body.entityTypes.map(String))] as ApprovalEntityType[];
  }
  await db.query(
    `INSERT INTO approval_settings (company_id, enabled, entity_types, updated_at)
     VALUES ($1,$2,$3::jsonb,now())
     ON CONFLICT (company_id)
     DO UPDATE SET enabled = EXCLUDED.enabled, entity_types = EXCLUDED.entity_types, updated_at = now()`,
    [ctx.companyId, body.enabled, JSON.stringify(entityTypes)],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "approval_setting",
    entityId: ctx.companyId,
    detail: { enabled: body.enabled, entityTypes },
  });
  return getApprovalSetting(db, ctx.companyId);
}

export async function needsApproval(
  db: Queryable,
  ctx: AuthContext,
  entityType: ApprovalEntityType = "journal",
): Promise<boolean> {
  if (ctx.role !== "OPERATOR") return false;
  const setting = await getApprovalSetting(db, ctx.companyId);
  return setting.enabled && setting.entityTypes.includes(entityType);
}

export async function createApprovalRequest(
  db: Queryable,
  ctx: AuthContext,
  payload: unknown,
  entityType: ApprovalEntityType = "journal",
) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO approval_requests
       (id, company_id, entity_type, entity_id, payload, status, requested_by, requested_by_email)
     VALUES ($1,$2,$3,NULL,$4,'PENDING',$5,$6)`,
    [id, ctx.companyId, entityType, JSON.stringify(payload), ctx.userId, ctx.email],
  );
  const p = (payload ?? {}) as { date?: string };
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "REQUEST",
    entity: "approval_request",
    entityId: id,
    detail: { entityType, date: p.date },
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
  const payload = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as Record<
    string,
    unknown
  >;
  if (!payload || typeof payload !== "object") {
    throw new LedgerError("Invalid approval payload", 400);
  }
  const actor = { companyId: row.company_id, userId: row.requested_by ?? ctx.userId };
  let entityId: string;
  let journalId: string | null = null;
  switch (row.entity_type) {
    case "journal": {
      if (!payload.date || !Array.isArray(payload.lines)) {
        throw new LedgerError("Invalid approval payload", 400);
      }
      await assertWithinBudget(db, { companyId: row.company_id, userId: row.requested_by ?? ctx.userId, role: ctx.role } as AuthContext, String(payload.date), payload.lines as JournalLineInput[]);
      const journal = await postJournal(db, {
        companyId: row.company_id,
        date: String(payload.date),
        memo: payload.memo as string | undefined,
        source: (payload.source as string | undefined) ?? "JV",
        userId: row.requested_by,
        lines: payload.lines as JournalLineInput[],
      });
      entityId = journal.id;
      journalId = journal.id;
      break;
    }
    case "sales_order": {
      const doc = await createSalesOrder(db, actor, payload as never);
      entityId = doc.id;
      break;
    }
    case "sales_invoice": {
      const doc = await createSalesInvoice(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "purchase_order": {
      const doc = await createPurchaseOrder(db, actor, payload as never);
      entityId = doc.id;
      break;
    }
    case "purchase_invoice": {
      const doc = await createPurchaseInvoice(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "sales_delivery": {
      const doc = await createDelivery(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "sales_receipt": {
      const doc = await createSalesReceipt(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "sales_return": {
      const doc = await createSalesReturn(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "purchase_receipt": {
      const doc = await createGoodsReceipt(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "purchase_payment": {
      const doc = await createPurchasePayment(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "purchase_return": {
      const doc = await createPurchaseReturn(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "stock_adjustment": {
      const doc = await createItemAdjustment(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "stock_transfer": {
      const doc = await createItemTransfer(db, actor, payload as never);
      entityId = doc.id;
      break;
    }
    case "stock_opname": {
      const opnameId = String(payload.stockOpnameId ?? "");
      if (!opnameId) throw new LedgerError("Invalid approval payload", 400);
      const doc = await postStockOpname(db, actor, opnameId);
      entityId = doc.id;
      journalId = doc.journals[0]?.id ?? null;
      break;
    }
    case "cash_bank": {
      const action = String(payload.action ?? "");
      const body = Object.fromEntries(Object.entries(payload).filter(([k]) => k !== "action"));
      const doc =
        action === "receipt"
          ? await createReceipt(db, actor, body as never)
          : action === "payment"
            ? await createPayment(db, actor, body as never)
            : action === "transfer"
              ? await createTransfer(db, actor, body as never)
              : null;
      if (!doc) throw new LedgerError("Invalid approval payload", 400);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    case "fixed_asset": {
      const doc = await createFixedAsset(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journal_id;
      break;
    }
    case "sales_quote": {
      const doc = await createQuotation(db, actor, payload as never);
      entityId = doc.id;
      break;
    }
    case "price_adjustment": {
      const doc = await createPriceAdjustment(db, actor, payload as never);
      entityId = doc.id;
      break;
    }
    case "purchase_requisition": {
      const doc = await createPurchaseRequisition(db, actor, payload as never);
      entityId = doc.id;
      break;
    }
    case "work_order": {
      const doc = await createWorkOrder(db, actor, payload as never);
      entityId = doc.id;
      break;
    }
    case "material_issue": {
      const doc = await createMaterialIssue(db, actor, payload as never);
      entityId = doc.id;
      journalId = (doc as { journalId?: string | null }).journalId ?? null;
      break;
    }
    case "finished_goods_receipt": {
      const doc = await createFinishedGoodsReceipt(db, actor, payload as never);
      entityId = doc.id;
      journalId = doc.journalId;
      break;
    }
    default:
      throw new LedgerError(`Unsupported approval entity type: ${row.entity_type}`, 400);
  }
  await db.query(
    `UPDATE approval_requests
        SET status = 'APPROVED', entity_id = $1, journal_id = $2, decided_by = $3, decided_by_email = $4,
            decided_at = now(), decision_note = $5
      WHERE id = $6 AND company_id = $7`,
    [entityId, journalId, ctx.userId, ctx.email, note, row.id, row.company_id],
  );
  await audit(db, {
    companyId: row.company_id,
    userId: ctx.userId,
    action: "APPROVE",
    entity: "approval_request",
    entityId: row.id,
    detail: { entityType: row.entity_type, entityId, journalId },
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
