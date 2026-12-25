// F38: SmartLink Tax (e-Faktur / e-Bupot / SPT) dan SmartLink e-Banking real-time.
// language: TypeScript, file: src/ledger/smartlink-live.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";
import { toCsv } from "./report-csv.js";
import { efakturXml, vatReturnCsv } from "./tax.service.js";
import { pph21SptCsv, pph23BupotCsv } from "./pph23.service.js";
import { importBankStatement } from "./integrations.service.js";

export interface Ctx {
  companyId: string;
  userId: string;
}

const CONNECTOR_KINDS = ["TAX_EFAKTUR", "TAX_BUPOT", "TAX_SPT", "EBANKING"] as const;
const JOB_KINDS = ["EFAKTUR", "BUPOT", "SPT_PPN", "SPT_PPH21"] as const;

function requireKind(v: unknown, label: string, allowed: readonly string[]): string {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "";
  if (!allowed.includes(s)) throw new LedgerError(`${label} must be one of ${allowed.join("/")}`, 400);
  return s;
}

function requireText(v: unknown, label: string): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw new LedgerError(`${label} required`, 400);
  return s;
}

function connectorOut(r: Record<string, unknown>) {
  return {
    id: r.id,
    kind: r.kind,
    provider: r.provider,
    endpoint: r.endpoint,
    hasApiKey: Boolean(r.api_key),
    bankAccountId: r.bank_account_id ?? null,
    enabled: Boolean(r.enabled),
    lastSyncAt: r.last_sync_at ?? null,
    lastStatus: r.last_status,
    lastError: r.last_error,
    createdAt: r.created_at,
  };
}

function jobOut(r: Record<string, unknown>) {
  return {
    id: r.id,
    connectorId: r.connector_id ?? null,
    kind: r.kind,
    period: r.period,
    status: r.status,
    attempts: Number(r.attempts ?? 0),
    lastError: r.last_error,
    hasResponse: Boolean(r.response),
    createdAt: r.created_at,
    sentAt: r.sent_at ?? null,
  };
}

export async function listConnectors(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT id, kind, provider, endpoint, api_key, bank_account_id, enabled,
            last_sync_at, last_status, last_error, created_at
       FROM smartlink_connectors WHERE company_id = $1 ORDER BY kind, created_at`,
    [companyId],
  );
  return { data: r.rows.map((x) => connectorOut(x as Record<string, unknown>)) };
}

export async function createConnector(
  db: Queryable,
  ctx: Ctx,
  body: {
    kind?: string;
    provider?: string;
    endpoint?: string;
    apiKey?: string;
    bankAccountId?: string;
    enabled?: boolean;
  },
) {
  const kind = requireKind(body?.kind, "kind", CONNECTOR_KINDS);
  const endpoint = requireText(body?.endpoint, "endpoint");
  let bankAccountId: string | null = null;
  if (body?.bankAccountId) {
    const b = await db.query<{ id: string }>(
      `SELECT id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
      [body.bankAccountId, ctx.companyId],
    );
    if (!b.rows.length) throw new LedgerError("Bank account not found", 404);
    bankAccountId = body.bankAccountId;
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO smartlink_connectors
       (id, company_id, kind, provider, endpoint, api_key, bank_account_id, enabled)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      ctx.companyId,
      kind,
      String(body?.provider ?? ""),
      endpoint,
      String(body?.apiKey ?? ""),
      bankAccountId,
      body?.enabled !== false,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "smartlink_connector",
    entityId: id,
    detail: { kind, endpoint },
  });
  const r = await db.query(
    `SELECT id, kind, provider, endpoint, api_key, bank_account_id, enabled,
            last_sync_at, last_status, last_error, created_at
       FROM smartlink_connectors WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return connectorOut(r.rows[0] as Record<string, unknown>);
}

export async function patchConnector(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: { endpoint?: string; apiKey?: string; enabled?: boolean; bankAccountId?: string },
) {
  const cur = await db.query(
    `SELECT id FROM smartlink_connectors WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!cur.rows.length) throw new LedgerError("Connector not found", 404);
  const sets: string[] = [];
  const args: unknown[] = [];
  const add = (col: string, val: unknown) => {
    args.push(val);
    sets.push(`${col} = $${args.length}`);
  };
  if (body?.endpoint !== undefined) add("endpoint", String(body.endpoint).trim());
  if (body?.apiKey !== undefined) add("api_key", String(body.apiKey));
  if (body?.enabled !== undefined) add("enabled", Boolean(body.enabled));
  if (body?.bankAccountId !== undefined) add("bank_account_id", body.bankAccountId || null);
  if (!sets.length) throw new LedgerError("No fields to update", 400);
  args.push(id, ctx.companyId);
  await db.query(
    `UPDATE smartlink_connectors SET ${sets.join(", ")}
      WHERE id = $${args.length - 1} AND company_id = $${args.length}`,
    args,
  );
  const r = await db.query(
    `SELECT id, kind, provider, endpoint, api_key, bank_account_id, enabled,
            last_sync_at, last_status, last_error, created_at
       FROM smartlink_connectors WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return connectorOut(r.rows[0] as Record<string, unknown>);
}

export async function deleteConnector(db: Queryable, ctx: Ctx, id: string) {
  const r = await db.query(
    `DELETE FROM smartlink_connectors WHERE id = $1 AND company_id = $2 RETURNING id`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("Connector not found", 404);
  return { deleted: true };
}

async function buildPayload(
  db: Queryable,
  companyId: string,
  kind: string,
  body: { month?: string; direction?: string; priorCredit?: string | number },
): Promise<{ period: string; payload: string }> {
  const month = body?.month ? String(body.month) : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
  if (kind === "EFAKTUR") {
    const out = await efakturXml(db, companyId, body?.direction, month);
    return { period: month, payload: out.xml };
  }
  if (kind === "BUPOT") {
    const t = await pph23BupotCsv(db, companyId, month);
    return { period: month, payload: toCsv(t.header, t.rows) };
  }
  if (kind === "SPT_PPN") {
    const t = await vatReturnCsv(db, companyId, month, body?.priorCredit);
    return { period: month, payload: toCsv(t.header, t.rows) };
  }
  const t = await pph21SptCsv(db, companyId, month);
  return { period: month, payload: toCsv(t.header, t.rows) };
}

function connectorKindForJob(kind: string): string {
  if (kind === "EFAKTUR") return "TAX_EFAKTUR";
  if (kind === "BUPOT") return "TAX_BUPOT";
  return "TAX_SPT";
}

export async function submitTax(
  db: Queryable,
  ctx: Ctx,
  body: { kind?: string; month?: string; direction?: string; priorCredit?: string | number },
) {
  const kind = requireKind(body?.kind, "kind", JOB_KINDS);
  const { period, payload } = await buildPayload(db, ctx.companyId, kind, body ?? {});
  const conn = await db.query<{ id: string }>(
    `SELECT id FROM smartlink_connectors
      WHERE company_id = $1 AND kind = $2 AND enabled = TRUE ORDER BY created_at LIMIT 1`,
    [ctx.companyId, connectorKindForJob(kind)],
  );
  const connectorId = conn.rows.length ? conn.rows[0].id : null;
  const id = randomUUID();
  await db.query(
    `INSERT INTO smartlink_jobs (id, company_id, connector_id, kind, period, payload, status)
     VALUES ($1,$2,$3,$4,$5,$6,'DRAFT')`,
    [id, ctx.companyId, connectorId, kind, period, payload],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "smartlink_job",
    entityId: id,
    detail: { kind, period },
  });
  if (connectorId) await sendJob(db, ctx, id);
  const r = await db.query(
    `SELECT id, connector_id, kind, period, status, attempts, last_error, response, created_at, sent_at
       FROM smartlink_jobs WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return jobOut(r.rows[0] as Record<string, unknown>);
}

export async function listJobs(db: Queryable, companyId: string, kind?: string) {
  const args: unknown[] = [companyId];
  let sql = `SELECT id, connector_id, kind, period, status, attempts, last_error, response, created_at, sent_at
               FROM smartlink_jobs WHERE company_id = $1`;
  if (kind) {
    args.push(kind.toUpperCase());
    sql += ` AND kind = $${args.length}`;
  }
  sql += ` ORDER BY created_at DESC`;
  const r = await db.query(sql, args);
  return { data: r.rows.map((x) => jobOut(x as Record<string, unknown>)) };
}

export async function sendJob(db: Queryable, ctx: Ctx, id: string) {
  const r = await db.query(
    `SELECT id, connector_id, kind, period, payload, status, attempts
       FROM smartlink_jobs WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("Smartlink job not found", 404);
  const job = r.rows[0] as {
    id: string;
    connector_id: string | null;
    kind: string;
    period: string;
    payload: string;
    status: string;
    attempts: number;
  };
  if (!job.connector_id) throw new LedgerError("No connector configured for this job", 400);
  const c = await db.query(
    `SELECT id, endpoint, api_key, enabled FROM smartlink_connectors
      WHERE id = $1 AND company_id = $2`,
    [job.connector_id, ctx.companyId],
  );
  if (!c.rows.length) throw new LedgerError("Connector not found", 404);
  const conn = c.rows[0] as { id: string; endpoint: string; api_key: string; enabled: boolean };
  if (!conn.enabled) throw new LedgerError("Connector is disabled", 400);

  let status = "SENT";
  let lastError = "";
  let response = "";
  try {
    const res = await fetch(conn.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(conn.api_key ? { Authorization: `Bearer ${conn.api_key}` } : {}),
      },
      body: JSON.stringify({ kind: job.kind, period: job.period, payload: job.payload }),
    });
    response = (await res.text()).slice(0, 4000);
    if (!res.ok) {
      status = "FAILED";
      lastError = `HTTP ${res.status}`;
    }
  } catch (e) {
    status = "FAILED";
    lastError = e instanceof Error ? e.message : String(e);
  }
  await db.query(
    `UPDATE smartlink_jobs
        SET status = $1, attempts = attempts + 1, last_error = $2, response = $3,
            sent_at = CASE WHEN $1 = 'SENT' THEN now() ELSE sent_at END
      WHERE id = $4 AND company_id = $5`,
    [status, lastError, response, job.id, ctx.companyId],
  );
  await db.query(
    `UPDATE smartlink_connectors
        SET last_sync_at = now(), last_status = $1, last_error = $2
      WHERE id = $3 AND company_id = $4`,
    [status, lastError, conn.id, ctx.companyId],
  );
  const out = await db.query(
    `SELECT id, connector_id, kind, period, status, attempts, last_error, response, created_at, sent_at
       FROM smartlink_jobs WHERE id = $1 AND company_id = $2`,
    [job.id, ctx.companyId],
  );
  return jobOut(out.rows[0] as Record<string, unknown>);
}

export async function syncEbanking(
  db: Queryable,
  ctx: Ctx,
  body: { connectorId?: string; bankAccountId?: string },
) {
  const args: unknown[] = [ctx.companyId];
  let sql = `SELECT id, endpoint, api_key, bank_account_id, enabled FROM smartlink_connectors
              WHERE company_id = $1 AND kind = 'EBANKING'`;
  if (body?.connectorId) {
    args.push(body.connectorId);
    sql += ` AND id = $${args.length}`;
  } else {
    sql += ` AND enabled = TRUE`;
  }
  sql += ` ORDER BY created_at LIMIT 1`;
  const c = await db.query(sql, args);
  if (!c.rows.length) throw new LedgerError("e-Banking connector not found", 404);
  const conn = c.rows[0] as {
    id: string;
    endpoint: string;
    api_key: string;
    bank_account_id: string | null;
    enabled: boolean;
  };
  if (!conn.enabled) throw new LedgerError("Connector is disabled", 400);
  const bankAccountId = body?.bankAccountId || conn.bank_account_id || "";
  if (!bankAccountId) throw new LedgerError("bankAccountId required", 400);

  let lines: { date?: string; description?: string; reference?: string; amount?: string | number }[] = [];
  let failed = "";
  try {
    const res = await fetch(conn.endpoint, {
      method: "GET",
      headers: conn.api_key ? { Authorization: `Bearer ${conn.api_key}` } : {},
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) lines = parsed as typeof lines;
    else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { lines?: unknown }).lines)) {
      lines = (parsed as { lines: typeof lines }).lines;
    } else throw new Error("Response has no lines array");
  } catch (e) {
    failed = e instanceof Error ? e.message : String(e);
  }
  if (failed) {
    await db.query(
      `UPDATE smartlink_connectors SET last_sync_at = now(), last_status = 'FAILED', last_error = $1
        WHERE id = $2 AND company_id = $3`,
      [failed, conn.id, ctx.companyId],
    );
    throw new LedgerError(`e-Banking sync failed: ${failed}`, 502);
  }
  const result = await importBankStatement(db, ctx, { bankAccountId, lines });
  await db.query(
    `UPDATE smartlink_connectors SET last_sync_at = now(), last_status = 'SENT', last_error = ''
      WHERE id = $1 AND company_id = $2`,
    [conn.id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "SYNC",
    entity: "smartlink_ebanking",
    entityId: conn.id,
    detail: result,
  });
  return { connectorId: conn.id, bankAccountId, ...result };
}
