// F212: Pihak Berwenang e-Faktur (Penandatangan & Pembuat Faktur) + pengajuan status Coretax.
// language: TypeScript, file: src/ledger/efaktur-authority.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";

export const EFAKTUR_ROLES = ["SIGNER", "CREATOR"] as const;
export type EfakturRole = (typeof EFAKTUR_ROLES)[number];

interface Ctx {
  companyId: string;
  userId: string;
}

function mapRow(r: Record<string, unknown>) {
  return {
    id: r.id,
    role: r.role,
    name: r.name,
    idType: r.id_type,
    idNumber: r.id_number,
    position: r.position,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

function digits(v: unknown): string {
  return String(v ?? "").replace(/\D/g, "");
}

function parseBody(body: Record<string, unknown>, partial = false) {
  const out: { role?: EfakturRole; name?: string; idType?: string; idNumber?: string; position?: string; isActive?: boolean } = {};
  if (body.role !== undefined || !partial) {
    const role = String(body.role ?? "").trim().toUpperCase();
    if (!(EFAKTUR_ROLES as readonly string[]).includes(role)) {
      throw new LedgerError("role must be SIGNER or CREATOR", 400);
    }
    out.role = role as EfakturRole;
  }
  if (body.name !== undefined || !partial) {
    const name = String(body.name ?? "").trim();
    if (!name) throw new LedgerError("name required", 400);
    out.name = name;
  }
  if (body.idType !== undefined || !partial) {
    const t = String(body.idType ?? "NPWP").trim().toUpperCase();
    if (t !== "NPWP" && t !== "NIK") throw new LedgerError("idType must be NPWP or NIK", 400);
    out.idType = t;
  }
  if (body.idNumber !== undefined || !partial) {
    const n = digits(body.idNumber);
    const idType = out.idType ?? "NPWP";
    if (idType === "NIK") {
      if (n.length !== 16) throw new LedgerError("NIK must be 16 digits", 400);
    } else if (n.length !== 15 && n.length !== 16) {
      throw new LedgerError("NPWP must be 15 or 16 digits", 400);
    }
    out.idNumber = n;
  }
  if (body.position !== undefined) out.position = String(body.position ?? "").trim();
  if (body.isActive !== undefined) out.isActive = Boolean(body.isActive);
  return out;
}

export async function listEfakturAuthorities(db: Queryable, companyId: string, role?: string) {
  const where = ["company_id = $1"];
  const params: unknown[] = [companyId];
  if (role) {
    const r = role.trim().toUpperCase();
    if (!(EFAKTUR_ROLES as readonly string[]).includes(r)) throw new LedgerError("role must be SIGNER or CREATOR", 400);
    params.push(r);
    where.push(`role = $${params.length}`);
  }
  const r = await db.query(
    `SELECT id, role, name, id_type, id_number, position, is_active, created_at
       FROM efaktur_authorities WHERE ${where.join(" AND ")} ORDER BY role, created_at`,
    params,
  );
  const data = r.rows.map(mapRow);
  return { data, total: data.length };
}

export async function createEfakturAuthority(db: Queryable, ctx: Ctx, body: Record<string, unknown>) {
  const p = parseBody(body ?? {});
  const id = randomUUID();
  await db.query(
    `INSERT INTO efaktur_authorities (id, company_id, role, name, id_type, id_number, position, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, ctx.companyId, p.role, p.name, p.idType, p.idNumber, p.position ?? "", p.isActive ?? true],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "efaktur_authority", entityId: id, detail: { role: p.role, name: p.name } });
  const r = await db.query(
    `SELECT id, role, name, id_type, id_number, position, is_active, created_at FROM efaktur_authorities WHERE id = $1`,
    [id],
  );
  return mapRow(r.rows[0]);
}

export async function updateEfakturAuthority(db: Queryable, ctx: Ctx, id: string, body: Record<string, unknown>) {
  const found = await db.query(`SELECT * FROM efaktur_authorities WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  if (!found.rows[0]) throw new LedgerError("Efaktur authority not found", 404);
  const cur = found.rows[0];
  const p = parseBody({ ...body, idType: body.idType ?? cur.id_type }, true);
  const next = {
    role: p.role ?? cur.role,
    name: p.name ?? cur.name,
    idType: p.idType ?? cur.id_type,
    idNumber: p.idNumber ?? cur.id_number,
    position: p.position ?? cur.position,
    isActive: p.isActive ?? cur.is_active,
  };
  await db.query(
    `UPDATE efaktur_authorities SET role=$1, name=$2, id_type=$3, id_number=$4, position=$5, is_active=$6
      WHERE id = $7 AND company_id = $8`,
    [next.role, next.name, next.idType, next.idNumber, next.position, next.isActive, id, ctx.companyId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "efaktur_authority", entityId: id, detail: { name: next.name } });
  const r = await db.query(
    `SELECT id, role, name, id_type, id_number, position, is_active, created_at FROM efaktur_authorities WHERE id = $1`,
    [id],
  );
  return mapRow(r.rows[0]);
}

export async function deleteEfakturAuthority(db: Queryable, ctx: Ctx, id: string) {
  const r = await db.query(`DELETE FROM efaktur_authorities WHERE id = $1 AND company_id = $2 RETURNING id`, [id, ctx.companyId]);
  if (!r.rows[0]) throw new LedgerError("Efaktur authority not found", 404);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "efaktur_authority", entityId: id, detail: {} });
  return { deleted: true, id };
}

export interface CoretaxSubmitBody {
  month?: string;
  ids?: string[];
  simulate?: string;
}

export async function submitTaxInvoicesCoretax(db: Queryable, ctx: Ctx, body: CoretaxSubmitBody) {
  const month = body.month ? String(body.month).trim() : "";
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
  const simulate = String(body.simulate ?? "").trim().toUpperCase();
  if (simulate && simulate !== "APPROVE" && simulate !== "REJECT") {
    throw new LedgerError("simulate must be APPROVE or REJECT", 400);
  }
  const auth = await db.query<{ role: string; c: string }>(
    `SELECT role, count(*)::text AS c FROM efaktur_authorities
      WHERE company_id = $1 AND is_active = true GROUP BY role`,
    [ctx.companyId],
  );
  const byRole: Record<string, number> = {};
  for (const r of auth.rows) byRole[r.role] = Number(r.c);
  const missing: string[] = [];
  if (!byRole.SIGNER) missing.push("Penandatangan");
  if (!byRole.CREATOR) missing.push("Pembuat");
  if (missing.length) {
    throw new LedgerError(`Minimal satu ${missing.join(" dan ")} Faktur e-Faktur harus diisi`, 400);
  }

  const where = [
    "company_id = $1",
    "direction = 'OUT'",
    "status = 'POSTED'",
    "coretax_status IN ('DRAFT','REJECTED')",
  ];
  const params: unknown[] = [ctx.companyId];
  if (month) {
    params.push(month);
    where.push(`to_char(date,'YYYY-MM') = $${params.length}`);
  }
  if (Array.isArray(body.ids) && body.ids.length) {
    params.push(body.ids);
    where.push(`id = ANY($${params.length}::uuid[])`);
  }
  const targets = await db.query<{ id: string; number: string; tax_invoice_no: string }>(
    `SELECT id, number, tax_invoice_no FROM tax_invoices WHERE ${where.join(" AND ")} ORDER BY date, number`,
    params,
  );
  if (!targets.rows.length) throw new LedgerError("No tax invoices to submit", 400);

  const status = simulate === "REJECT" ? "REJECTED" : simulate === "APPROVE" ? "APPROVED" : "SUBMITTED";
  const message = simulate === "REJECT"
    ? "Ditolak Coretax (simulasi)"
    : simulate === "APPROVE" ? "Disetujui Coretax (simulasi)" : "Diajukan ke Coretax";
  const items: { id: string; number: string; taxInvoiceNo: string; reference: string; status: string }[] = [];
  for (const t of targets.rows) {
    const ref = `CT-${randomUUID().slice(0, 8).toUpperCase()}`;
    await db.query(
      `UPDATE tax_invoices SET coretax_status = $1, coretax_reference = $2, coretax_message = $3, coretax_submitted_at = now()
        WHERE id = $4 AND company_id = $5`,
      [status, ref, message, t.id, ctx.companyId],
    );
    items.push({ id: t.id, number: t.number, taxInvoiceNo: t.tax_invoice_no, reference: ref, status });
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "tax_invoice_coretax",
    entityId: targets.rows[0].id,
    detail: { count: items.length, status, month },
  });
  return { count: items.length, status, items };
}

export async function coretaxSubmissionStatus(db: Queryable, companyId: string, month?: string) {
  const where = ["company_id = $1", "direction = 'OUT'", "status = 'POSTED'"];
  const params: unknown[] = [companyId];
  if (month) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
    params.push(month);
    where.push(`to_char(date,'YYYY-MM') = $${params.length}`);
  }
  const r = await db.query(
    `SELECT id, number, tax_invoice_no, date, partner_name, coretax_status, coretax_reference, coretax_message, coretax_submitted_at
       FROM tax_invoices WHERE ${where.join(" AND ")} ORDER BY date DESC, number DESC`,
    params,
  );
  const summary: Record<string, number> = { DRAFT: 0, SUBMITTED: 0, APPROVED: 0, REJECTED: 0 };
  const data = r.rows.map((row) => {
    const st = String(row.coretax_status ?? "DRAFT");
    summary[st] = (summary[st] ?? 0) + 1;
    return {
      id: row.id,
      number: row.number,
      taxInvoiceNo: row.tax_invoice_no,
      date: row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10),
      partnerName: row.partner_name,
      coretaxStatus: st,
      coretaxReference: row.coretax_reference,
      coretaxMessage: row.coretax_message,
      coretaxSubmittedAt: row.coretax_submitted_at ?? null,
    };
  });
  return { data, summary, total: data.length };
}
