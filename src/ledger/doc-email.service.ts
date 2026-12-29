// F184: Email transaksi (penawaran, pesanan penjualan, pesanan pembelian) dengan
// template subjek/isi + nama pengirim dari preferensi modul `email`.
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";
import { isValidEmail, MailerError, sendMail } from "../mailer.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

export type TransactionEmailKind = "quotation" | "sales-order" | "purchase-order";

interface KindSpec {
  entity: string;
  label: string;
  subjectKey: string;
  table: string;
  linesTable: string;
  lineFk: string;
  partnerCol: string;
  partnerNameCol: string;
}

const KINDS: Record<TransactionEmailKind, KindSpec> = {
  quotation: {
    entity: "quotation", label: "Penawaran Penjualan", subjectKey: "quoteSubject",
    table: "quotations", linesTable: "quotation_lines", lineFk: "quotation_id",
    partnerCol: "customer_id", partnerNameCol: "customer_name",
  },
  "sales-order": {
    entity: "sales_order", label: "Pesanan Penjualan", subjectKey: "salesOrderSubject",
    table: "sales_orders", linesTable: "sales_order_lines", lineFk: "so_id",
    partnerCol: "contact_id", partnerNameCol: "customer_name",
  },
  "purchase-order": {
    entity: "purchase_order", label: "Pesanan Pembelian", subjectKey: "purchaseOrderSubject",
    table: "purchase_orders", linesTable: "purchase_order_lines", lineFk: "po_id",
    partnerCol: "contact_id", partnerNameCol: "supplier_name",
  },
};

function dateIso(v: string | Date | null): string {
  if (!v) return "";
  if (typeof v === "string") return v.slice(0, 10);
  return v.toISOString().slice(0, 10);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderEmailTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : m,
  );
}

interface TxDoc {
  id: string; number: string; date: string | Date; total: string; memo: string;
  status: string; partner_id: string | null; partner_name: string;
}

interface TxLine { description: string; qty: string; unit_price: string; amount: string }

export async function sendTransactionEmail(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: TransactionEmailKind,
  id: string,
  body: { to?: string } = {},
) {
  const spec = KINDS[kind];
  if (!spec) throw new LedgerError("Unknown document type", 400);

  const docRes = await db.query<TxDoc>(
    `SELECT id, number, date, total, memo, status, ${spec.partnerCol} AS partner_id, ${spec.partnerNameCol} AS partner_name
       FROM ${spec.table} WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const doc = docRes.rows[0];
  if (!doc) throw new LedgerError(`${spec.label} not found`, 404);
  if (doc.status === "VOID") throw new LedgerError(`${spec.label} is void`, 400);

  let to = String(body?.to ?? "").trim();
  if (!to && doc.partner_id) {
    const c = await db.query<{ email: string }>(
      "SELECT email FROM contacts WHERE id = $1 AND company_id = $2",
      [doc.partner_id, ctx.companyId],
    );
    to = String(c.rows[0]?.email ?? "").trim();
  }
  if (!to) throw new LedgerError("Recipient email required", 400);
  if (!isValidEmail(to)) throw new LedgerError("Invalid recipient email", 400);

  const st = await db.query<{
    company_name: string; smtp_host: string; smtp_port: number; smtp_secure: boolean;
    smtp_user: string; smtp_pass: string; smtp_from: string;
  }>(
    `SELECT c.name AS company_name, s.smtp_host, s.smtp_port, s.smtp_secure, s.smtp_user, s.smtp_pass, s.smtp_from
       FROM companies c LEFT JOIN company_settings s ON s.company_id = c.id
      WHERE c.id = $1`,
    [ctx.companyId],
  );
  const cfgRow = st.rows[0];
  if (!cfgRow?.smtp_host) throw new LedgerError("SMTP not configured", 400);

  const emailPrefs = await getModulePreferenceValues(db, ctx.companyId, "email");
  const from = String(emailPrefs.smtpFrom || cfgRow.smtp_from || "").trim();
  if (!from) throw new LedgerError("SMTP from address not configured", 400);
  const fromName = String(emailPrefs.senderName ?? "").replace(/[\r\n]+/g, " ").trim();

  const linesRes = await db.query<TxLine>(
    `SELECT description, qty, unit_price, amount FROM ${spec.linesTable}
      WHERE ${spec.lineFk} = $1 AND company_id = $2 ORDER BY id`,
    [id, ctx.companyId],
  );
  const lines = linesRes.rows;
  const companyName = cfgRow.company_name ?? "";
  const subjectBase = String(emailPrefs[spec.subjectKey] ?? "").trim() || spec.label;
  const subject = `${subjectBase} ${doc.number}`;

  const defaultText = [
    `${spec.label}: ${doc.number}`,
    `Perusahaan: ${companyName}`,
    `Tanggal: ${dateIso(doc.date)}`,
    `Pihak: ${doc.partner_name}`,
    ...lines.map((l) => `- ${l.description}: ${fmt(dec(l.qty))} x ${fmt(dec(l.unit_price))} = ${fmt(dec(l.amount))}`),
    `Total: ${fmt(dec(doc.total))}`,
    doc.memo ? `Memo: ${doc.memo}` : "",
  ].filter(Boolean).join("\n");

  const template = String(emailPrefs.bodyTemplate ?? "").trim();
  let text: string;
  let html: string;
  if (template) {
    const vars: Record<string, string> = {
      number: doc.number,
      company: companyName,
      partner: doc.partner_name ?? "",
      date: dateIso(doc.date),
      total: fmt(dec(doc.total)),
      memo: doc.memo ?? "",
    };
    text = renderEmailTemplate(template, vars);
    html = `<p>${escapeHtml(text).replace(/\r?\n/g, "<br/>")}</p>`;
  } else {
    text = defaultText;
    const lineRows = lines.map((l) =>
      `<tr><td>${escapeHtml(l.description)}</td><td align="right">${fmt(dec(l.qty))}</td><td align="right">${fmt(dec(l.unit_price))}</td><td align="right">${fmt(dec(l.amount))}</td></tr>`,
    ).join("");
    html = `<h3>${escapeHtml(spec.label)} ${escapeHtml(doc.number)}</h3>
<p><b>Perusahaan:</b> ${escapeHtml(companyName)}<br/>
<b>Tanggal:</b> ${escapeHtml(dateIso(doc.date))}<br/>
<b>Pihak:</b> ${escapeHtml(doc.partner_name)}</p>
<table border="1" cellpadding="4" cellspacing="0">
<tr><th>Deskripsi</th><th>Qty</th><th>Harga</th><th>Jumlah</th></tr>
${lineRows}
<tr><th colspan="3" align="left">Total</th><td align="right">${fmt(dec(doc.total))}</td></tr>
</table>
${doc.memo ? `<p><b>Memo:</b> ${escapeHtml(doc.memo)}</p>` : ""}`;
  }

  try {
    await sendMail(
      {
        host: cfgRow.smtp_host,
        port: Number(cfgRow.smtp_port ?? 587),
        secure: Boolean(cfgRow.smtp_secure),
        user: cfgRow.smtp_user ?? "",
        pass: cfgRow.smtp_pass ?? "",
        from,
        fromName,
      },
      { to, subject, text, html },
    );
  } catch (e) {
    if (e instanceof MailerError) throw new LedgerError(`Failed to send email: ${e.message}`, 400);
    throw e;
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "EMAIL",
    entity: spec.entity,
    entityId: id,
    detail: { to, number: doc.number, subject },
  });
  return { id, number: doc.number, to, subject, emailedAt: new Date().toISOString() };
}
