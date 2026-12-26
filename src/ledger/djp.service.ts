// F65: upload otomatis e-Faktur / e-Bupot ke DJP (Coretax gateway).
// language: TypeScript, file: src/ledger/djp.service.ts
import { createHash, randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";
import { efakturXml } from "./tax.service.js";
import { buildCoretaxXml, CORETAX_KINDS } from "./coretax.service.js";

export interface Ctx {
  companyId: string;
  userId: string;
}

export const DJP_DOC_TYPES = ["EFAKTUR", "EBUPOT"] as const;
export type DjpDocType = (typeof DJP_DOC_TYPES)[number];

const DJP_CONNECTOR_KIND: Record<DjpDocType, string> = {
  EFAKTUR: "TAX_EFAKTUR",
  EBUPOT: "TAX_BUPOT",
};

// DJP/Coretax belum menerbitkan satu spesifikasi respons publik yang seragam;
// kode/status yang dianggap sukses mencakup konvensi umum JSON/XML DJP.
const SUCCESS_CODES = new Set([
  "", "0", "00", "000", "200", "201", "202",
  "OK", "SUCCESS", "SUCCESSFUL", "ACCEPTED", "APPROVED", "PROCESSED", "VALID", "BERHASIL", "TERKIRIM",
]);
const FAILURE_WORDS = /REJECT|FAIL|ERROR|INVALID|DENIED|GAGAL|DITOLAK|TIDAK\s*VALID/i;

const SELECT_COLS = `id, connector_id, doc_type, kind, period, filename, payload_hash, status,
  attempts, djp_reference, djp_message, last_error, response, created_at, sent_at, resolved_at`;

function uploadOut(r: Record<string, unknown>, withPayload = false) {
  const out: Record<string, unknown> = {
    id: r.id,
    connectorId: r.connector_id ?? null,
    docType: r.doc_type,
    kind: r.kind,
    period: r.period,
    filename: r.filename,
    payloadHash: r.payload_hash,
    status: r.status,
    attempts: Number(r.attempts ?? 0),
    djpReference: r.djp_reference,
    djpMessage: r.djp_message,
    lastError: r.last_error,
    hasResponse: Boolean(r.response),
    createdAt: r.created_at,
    sentAt: r.sent_at ?? null,
    resolvedAt: r.resolved_at ?? null,
  };
  if (withPayload) {
    out.payload = r.payload;
    out.response = r.response;
  }
  return out;
}

interface BuiltPayload {
  filename: string;
  payload: string;
  kind: string;
}

async function buildDjpPayload(
  db: Queryable,
  companyId: string,
  docType: DjpDocType,
  kindRaw: unknown,
  month: string,
): Promise<BuiltPayload> {
  if (docType === "EFAKTUR") {
    const k = typeof kindRaw === "string" ? kindRaw.trim().toUpperCase() : "";
    if (k && k !== "ALL" && k !== "OUT" && k !== "IN") {
      throw new LedgerError("kind for EFAKTUR must be OUT/IN/ALL", 400);
    }
    const out = await efakturXml(db, companyId, k === "OUT" || k === "IN" ? k : undefined, month);
    const count = (out.xml.match(/<Faktur>/g) ?? []).length;
    if (count === 0) throw new LedgerError(`No posted e-Faktur in ${month}`, 400);
    return { filename: out.filename, payload: out.xml, kind: k || "ALL" };
  }
  const k = typeof kindRaw === "string" ? kindRaw.trim().toUpperCase() : "";
  if (!(CORETAX_KINDS as readonly string[]).includes(k)) {
    throw new LedgerError("kind for EBUPOT must be BP21/BP26/BPPU/BPNR", 400);
  }
  const { xml, count } = await buildCoretaxXml(db, companyId, k as (typeof CORETAX_KINDS)[number], month);
  if (count === 0) throw new LedgerError(`No posted records for ${k} in ${month}`, 400);
  return { filename: `${k}_${month.replace("-", "")}.xml`, payload: xml, kind: k };
}

async function companyNpwp(db: Queryable, companyId: string): Promise<string> {
  const r = await db.query<{ npwp: string | null }>(
    `SELECT npwp FROM company_settings WHERE company_id = $1`,
    [companyId],
  );
  return (r.rows[0]?.npwp ?? "").replace(/\D/g, "");
}

interface DjpResult {
  code: string;
  status: string;
  message: string;
  reference: string;
}

function pick(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

function parseDjpResponse(text: string): DjpResult {
  const out: DjpResult = { code: "", status: "", message: "", reference: "" };
  const t = text.trim();
  if (!t) return out;

  let json: unknown = null;
  try {
    json = JSON.parse(t);
  } catch {
    json = null;
  }

  if (json !== null) {
    const layers: Record<string, unknown>[] = [];
    const visit = (v: unknown, depth: number) => {
      if (!v || typeof v !== "object" || depth > 3) return;
      if (Array.isArray(v)) {
        for (const x of v) visit(x, depth + 1);
        return;
      }
      const o = v as Record<string, unknown>;
      layers.push(o);
      for (const key of ["data", "result", "response", "header", "error"]) visit(o[key], depth + 1);
    };
    visit(json, 0);
    const get = (keys: string[]) => {
      for (const l of layers) {
        const v = pick(l, keys);
        if (v) return v;
      }
      return "";
    };
    out.code = get(["code", "statusCode", "responseCode", "errorCode", "kode"]);
    out.status = get(["status", "statusMessage", "statusDescription"]);
    out.message = get(["message", "messages", "errorMessage", "error", "description", "keterangan", "info", "detail"]);
    out.reference = get([
      "referenceNumber", "nomorReferensi", "receiptNumber", "nomorTandaTerima",
      "transactionId", "invoiceNumber", "id",
    ]);
    return out;
  }

  if (t.startsWith("<")) {
    const tag = (names: string[]) => {
      for (const n of names) {
        const m = t.match(new RegExp(`<${n}>([\\s\\S]*?)</${n}>`, "i"));
        if (m && m[1].trim()) return m[1].trim();
      }
      return "";
    };
    out.code = tag(["StatusCode", "Code", "ResponseCode", "ErrorCode"]);
    out.status = tag(["Status", "StatusMessage"]);
    out.message = tag(["Message", "ErrorMessage", "Description", "Keterangan", "Detail"]);
    out.reference = tag(["ReferenceNumber", "NomorReferensi", "ReceiptNumber", "NomorTandaTerima", "TransactionId", "ID"]);
    return out;
  }

  out.message = t.slice(0, 500);
  return out;
}

function classifyDjpResult(
  httpStatus: number,
  bodyText: string,
): { status: string; lastError: string; result: DjpResult } {
  const result = parseDjpResponse(bodyText);
  if (httpStatus < 200 || httpStatus >= 300) {
    const detail = result.message || result.status || bodyText.trim().slice(0, 200);
    return { status: "FAILED", lastError: `HTTP ${httpStatus}${detail ? `: ${detail}` : ""}`, result };
  }
  const code = result.code.toUpperCase();
  const status = result.status.toUpperCase();
  const rejected =
    FAILURE_WORDS.test(status) ||
    (code !== "" && !SUCCESS_CODES.has(code)) ||
    (status === "" && FAILURE_WORDS.test(result.message));
  if (rejected) {
    return {
      status: "REJECTED",
      lastError: result.message || `DJP ${result.code || result.status || "rejected"}`,
      result,
    };
  }
  return { status: "ACCEPTED", lastError: "", result };
}

interface ConnectorRow {
  id: string;
  kind: string;
  endpoint: string;
  api_key: string;
  enabled: boolean;
}

async function resolveConnector(
  db: Queryable,
  companyId: string,
  docType: DjpDocType,
  connectorId?: string,
): Promise<ConnectorRow> {
  const expected = DJP_CONNECTOR_KIND[docType];
  const args: unknown[] = [companyId];
  let sql = `SELECT id, kind, endpoint, api_key, enabled FROM smartlink_connectors WHERE company_id = $1`;
  if (connectorId) {
    args.push(connectorId);
    sql += ` AND id = $${args.length}`;
  } else {
    args.push(expected);
    sql += ` AND kind = $${args.length} AND enabled = TRUE ORDER BY created_at LIMIT 1`;
  }
  const r = await db.query(sql, args);
  if (!r.rows.length) {
    if (connectorId) throw new LedgerError("Connector not found", 404);
    throw new LedgerError("No DJP connector configured", 400);
  }
  const c = r.rows[0] as unknown as ConnectorRow;
  if (!c.enabled) throw new LedgerError("Connector is disabled", 400);
  if (c.kind !== expected) throw new LedgerError(`Connector kind must be ${expected}`, 400);
  if (!c.endpoint) throw new LedgerError("Connector endpoint required", 400);
  return c;
}

async function getUpload(db: Queryable, companyId: string, id: string) {
  const r = await db.query(
    `SELECT ${SELECT_COLS}, payload FROM djp_uploads WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("DJP upload not found", 404);
  return uploadOut(r.rows[0] as Record<string, unknown>, true);
}

interface SendTarget {
  id: string;
  connectorId?: string;
  docType: DjpDocType;
  kind: string;
  period: string;
  filename: string;
  payload: string;
}

async function sendUpload(db: Queryable, ctx: Ctx, target: SendTarget) {
  const conn = await resolveConnector(db, ctx.companyId, target.docType, target.connectorId);
  const npwp = await companyNpwp(db, ctx.companyId);
  const headers: Record<string, string> = {
    "Content-Type": "application/xml",
    Accept: "application/json, application/xml, text/plain",
    "X-NPWP": npwp,
    "X-Masa-Pajak": target.period.replace("-", ""),
    "X-Tax-Type": target.docType,
    "X-Filename": target.filename,
  };
  if (target.docType === "EBUPOT") headers["X-Bupot-Kind"] = target.kind;
  if (conn.api_key) headers.Authorization = `Bearer ${conn.api_key}`;

  let httpStatus = 0;
  let response = "";
  let networkError = "";
  try {
    const res = await fetch(conn.endpoint, { method: "POST", headers, body: target.payload });
    httpStatus = res.status;
    response = (await res.text()).slice(0, 4000);
  } catch (e) {
    networkError = e instanceof Error ? e.message : String(e);
  }

  if (networkError) {
    await db.query(
      `UPDATE djp_uploads
          SET status = 'FAILED', attempts = attempts + 1, last_error = $1, sent_at = now(), connector_id = $2
        WHERE id = $3 AND company_id = $4`,
      [networkError, conn.id, target.id, ctx.companyId],
    );
    await db.query(
      `UPDATE smartlink_connectors SET last_sync_at = now(), last_status = 'FAILED', last_error = $1
        WHERE id = $2 AND company_id = $3`,
      [networkError, conn.id, ctx.companyId],
    );
  } else {
    const cls = classifyDjpResult(httpStatus, response);
    await db.query(
      `UPDATE djp_uploads
          SET status = $1, attempts = attempts + 1, last_error = $2, response = $3,
              djp_reference = $4, djp_message = $5, sent_at = now(), connector_id = $6,
              resolved_at = CASE WHEN $1 IN ('ACCEPTED', 'REJECTED') THEN now() ELSE resolved_at END
        WHERE id = $7 AND company_id = $8`,
      [
        cls.status,
        cls.lastError,
        response,
        cls.result.reference,
        cls.result.message || cls.result.status,
        conn.id,
        target.id,
        ctx.companyId,
      ],
    );
    await db.query(
      `UPDATE smartlink_connectors SET last_sync_at = now(), last_status = $1, last_error = $2
        WHERE id = $3 AND company_id = $4`,
      [cls.status, cls.lastError, conn.id, ctx.companyId],
    );
  }
  return getUpload(db, ctx.companyId, target.id);
}

export async function submitDjpUpload(
  db: Queryable,
  ctx: Ctx,
  body: { docType?: string; kind?: string; month?: string; dryRun?: boolean; connectorId?: string },
) {
  const docType = typeof body?.docType === "string" ? body.docType.trim().toUpperCase() : "";
  if (!(DJP_DOC_TYPES as readonly string[]).includes(docType)) {
    throw new LedgerError("docType must be EFAKTUR/EBUPOT", 400);
  }
  const dt = docType as DjpDocType;
  const month = body?.month ? String(body.month).trim() : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);

  const built = await buildDjpPayload(db, ctx.companyId, dt, body?.kind, month);
  const payloadHash = createHash("sha256").update(built.payload).digest("hex");
  const dryRun = Boolean(body?.dryRun);

  if (!dryRun) {
    const dup = await db.query(
      `SELECT ${SELECT_COLS} FROM djp_uploads
        WHERE company_id = $1 AND doc_type = $2 AND kind = $3 AND period = $4
          AND payload_hash = $5 AND status = 'ACCEPTED'
        ORDER BY created_at DESC LIMIT 1`,
      [ctx.companyId, dt, built.kind, month, payloadHash],
    );
    if (dup.rows.length) {
      return { ...uploadOut(dup.rows[0] as Record<string, unknown>), duplicate: true };
    }
  }

  const conn = dryRun ? null : await resolveConnector(db, ctx.companyId, dt, body?.connectorId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO djp_uploads (id, company_id, connector_id, doc_type, kind, period, filename, payload, payload_hash, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'DRAFT')`,
    [id, ctx.companyId, conn?.id ?? null, dt, built.kind, month, built.filename, built.payload, payloadHash],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "djp_upload",
    entityId: id,
    detail: { docType: dt, kind: built.kind, period: month, dryRun },
  });

  if (dryRun) return getUpload(db, ctx.companyId, id);
  return sendUpload(db, ctx, {
    id,
    connectorId: conn?.id,
    docType: dt,
    kind: built.kind,
    period: month,
    filename: built.filename,
    payload: built.payload,
  });
}

export async function retryDjpUpload(db: Queryable, ctx: Ctx, id: string) {
  const r = await db.query(
    `SELECT id, connector_id, doc_type, kind, period, filename, payload, status
       FROM djp_uploads WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("DJP upload not found", 404);
  const row = r.rows[0] as {
    id: string;
    connector_id: string | null;
    doc_type: string;
    kind: string;
    period: string;
    filename: string;
    payload: string;
    status: string;
  };
  if (row.status === "ACCEPTED") throw new LedgerError("DJP upload already accepted", 400);

  const conn = await resolveConnector(db, ctx.companyId, row.doc_type as DjpDocType, row.connector_id ?? undefined);
  const out = await sendUpload(db, ctx, {
    id: row.id,
    connectorId: conn.id,
    docType: row.doc_type as DjpDocType,
    kind: row.kind,
    period: row.period,
    filename: row.filename,
    payload: row.payload,
  });
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "SEND",
    entity: "djp_upload",
    entityId: id,
    detail: { retry: true, status: out.status },
  });
  return out;
}

export async function listDjpUploads(
  db: Queryable,
  companyId: string,
  filter: { docType?: string; period?: string; status?: string } = {},
) {
  const args: unknown[] = [companyId];
  const where = ["company_id = $1"];
  if (filter.docType) {
    args.push(filter.docType.trim().toUpperCase());
    where.push(`doc_type = $${args.length}`);
  }
  if (filter.period) {
    args.push(filter.period.trim());
    where.push(`period = $${args.length}`);
  }
  if (filter.status) {
    args.push(filter.status.trim().toUpperCase());
    where.push(`status = $${args.length}`);
  }
  const r = await db.query(
    `SELECT ${SELECT_COLS} FROM djp_uploads WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT 200`,
    args,
  );
  return { data: r.rows.map((x) => uploadOut(x as Record<string, unknown>)) };
}

export async function getDjpUpload(db: Queryable, companyId: string, id: string) {
  return getUpload(db, companyId, id);
}
