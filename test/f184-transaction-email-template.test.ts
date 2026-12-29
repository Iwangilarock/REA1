import "reflect-metadata";
import { randomUUID } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base = "";

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }
let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f184-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F184 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

interface ReceivedMail { from: string; to: string; data: string }
const received: ReceivedMail[] = [];
let smtpServer: net.Server;
let smtpPort = 0;

function startSmtp(): Promise<number> {
  return new Promise((resolve) => {
    smtpServer = net.createServer((socket) => {
      let buf = "";
      let dataMode = false;
      let msg = "";
      let from = "";
      let to = "";
      socket.write("220 localhost ESMTP test\r\n");
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (dataMode) {
            if (line === ".") {
              received.push({ from, to, data: msg });
              msg = "";
              dataMode = false;
              socket.write("250 OK queued\r\n");
            } else {
              msg += (msg ? "\r\n" : "") + line;
            }
            continue;
          }
          const up = line.toUpperCase();
          if (up.startsWith("EHLO") || up.startsWith("HELO")) socket.write("250 localhost\r\n250 OK\r\n");
          else if (up.startsWith("MAIL FROM:")) { from = line.slice(10).trim(); socket.write("250 OK\r\n"); }
          else if (up.startsWith("RCPT TO:")) { to = line.slice(8).trim(); socket.write("250 OK\r\n"); }
          else if (up === "DATA") { dataMode = true; socket.write("354 End data with <CR><LF>.<CR><LF>\r\n"); }
          else if (up === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
          else socket.write("250 OK\r\n");
        }
      });
    });
    smtpServer.listen(0, "127.0.0.1", () => {
      smtpPort = (smtpServer.address() as AddressInfo).port;
      resolve(smtpPort);
    });
  });
}

async function configureSmtp(s: Ctx) {
  const cfg = await api(s, "/settings", {
    smtpHost: "127.0.0.1", smtpPort, smtpSecure: false, smtpUser: "", smtpFrom: "noreply@example.com",
  }, "PUT");
  expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
}

async function createContact(s: Ctx, type: "CUSTOMER" | "SUPPLIER", email: string) {
  const code = `K-${randomUUID().slice(0, 6)}`;
  const c = await api(s, "/contacts", { type, code, name: `PT ${type} F184`, email });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  return c.body as { id: string };
}

async function createQuotation(s: Ctx, customerId?: string) {
  const r = await api(s, "/quotations", {
    date: "2026-04-01",
    customerId,
    customerName: "PT CUSTOMER F184",
    memo: "Penawaran F184",
    lines: [{ description: "Barang Penawaran F184", qty: "3", unitPrice: "100000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function createSo(s: Ctx, contactId?: string) {
  const r = await api(s, "/sales-orders", {
    date: "2026-04-02",
    contactId,
    customerName: contactId ? undefined : "PT Umum SO F184",
    memo: "Pesanan F184",
    lines: [{ description: "Barang SO F184", qty: "2", unitPrice: "75000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function createPo(s: Ctx, contactId?: string) {
  const r = await api(s, "/purchase-orders", {
    date: "2026-04-03",
    contactId,
    supplierName: contactId ? undefined : "CV Umum PO F184",
    memo: "Pembelian F184",
    lines: [{ description: "Barang PO F184", qty: "5", unitPrice: "40000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

beforeAll(async () => {
  await startSmtp();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => smtpServer?.close(() => resolve()));
});

describe("F184 email transaksi: nama pengirim, template subjek & isi", () => {
  it("mengirim email penawaran memakai senderName, quoteSubject dan bodyTemplate berplaceholder", async () => {
    const s = await setup();
    await configureSmtp(s);
    const cust = await createContact(s, "CUSTOMER", "pelanggan.f184@example.com");
    const q = await createQuotation(s, cust.id);

    const pref = await api(s, "/module-preferences/email", {
      smtpFrom: "sales@example.com",
      senderName: "Tim Penjualan F184",
      quoteSubject: "Penawaran Harga",
      bodyTemplate: "Halo {{partner}},\nDokumen {{number}} tgl {{date}} total {{total}} dari {{company}}.\nMemo: {{memo}}",
    }, "PUT");
    expect(pref.status, JSON.stringify(pref.body)).toBe(200);
    expect(pref.body.values.senderName).toBe("Tim Penjualan F184");
    expect(pref.body.values.bodyTemplate).toContain("{{partner}}");
    received.length = 0;

    const sent = await api(s, `/quotations/${q.id}/email`, {});
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.to).toBe("pelanggan.f184@example.com");
    expect(sent.body.subject).toBe(`Penawaran Harga ${q.number}`);
    expect(received.length).toBe(1);
    expect(received[0].from).toContain("sales@example.com");
    expect(received[0].data).toContain("From: Tim Penjualan F184 <sales@example.com>");
    expect(received[0].data).toContain(`Subject: Penawaran Harga ${q.number}`);
    expect(received[0].data).toContain("Halo PT CUSTOMER F184");
    expect(received[0].data).toContain(`Dokumen ${q.number} tgl 2026-04-01 total 300000.0000`);
    expect(received[0].data).toContain("Memo: Penawaran F184");
    expect(received[0].data).not.toContain("{{partner}}");
  });

  it("pesanan penjualan memakai subjek default tanpa template (tabel baris)", async () => {
    const s = await setup();
    await configureSmtp(s);
    const so = await createSo(s);
    received.length = 0;

    const sent = await api(s, `/sales-orders/${so.id}/email`, { to: "pembeli.so@example.com" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.subject).toBe(`Pesanan Penjualan ${so.number}`);
    expect(sent.body.to).toBe("pembeli.so@example.com");
    expect(received.length).toBe(1);
    expect(received[0].data).not.toContain("Tim Penjualan");
    expect(received[0].data).toContain(`Pesanan Penjualan ${so.number}`);
    expect(received[0].data).toContain("Barang SO F184");
    expect(received[0].data).toContain("150000.0000");
  });

  it("pesanan pembelian memakai purchaseOrderSubject dan email kontak pemasok", async () => {
    const s = await setup();
    await configureSmtp(s);
    const sup = await createContact(s, "SUPPLIER", "pemasok.f184@example.com");
    const po = await createPo(s, sup.id);
    const pref = await api(s, "/module-preferences/email", { purchaseOrderSubject: "Purchase Order" }, "PUT");
    expect(pref.status, JSON.stringify(pref.body)).toBe(200);
    received.length = 0;

    const sent = await api(s, `/purchase-orders/${po.id}/email`, {});
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.to).toBe("pemasok.f184@example.com");
    expect(sent.body.subject).toBe(`Purchase Order ${po.number}`);
    expect(received.length).toBe(1);
    expect(received[0].data).toContain("Barang PO F184");
    expect(received[0].data).toContain("200000.0000");

    const detail = await api(s, `/purchase-orders/${po.id}`);
    expect(detail.status).toBe(200);
  });

  it("faktur penjualan pakai senderName dan bodyTemplate", async () => {
    const s = await setup();
    await configureSmtp(s);
    const inv = await api(s, "/sales-invoices", {
      date: "2026-04-05",
      customerName: "PT Faktur F184",
      lines: [{ description: "Item Faktur F184", qty: "1", unitPrice: "120000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const pref = await api(s, "/module-preferences/email", {
      senderName: "Admin Faktur", smtpFrom: "billing@example.com",
      bodyTemplate: "Faktur {{number}} untuk {{partner}} total {{total}}",
    }, "PUT");
    expect(pref.status, JSON.stringify(pref.body)).toBe(200);
    received.length = 0;

    const sent = await api(s, `/sales-invoices/${inv.body.id}/email`, { to: "billing.f184@example.com" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(received.length).toBe(1);
    expect(received[0].data).toContain("From: Admin Faktur <billing@example.com>");
    expect(received[0].data).toContain(`Faktur ${inv.body.number} untuk PT Faktur F184 total 120000.0000`);
  });

  it("menolak dokumen VOID, penerima kosong/tidak valid, dan SMTP belum dikonfigurasi", async () => {
    const s = await setup();
    const q = await createQuotation(s);
    const noSmtp = await api(s, `/quotations/${q.id}/email`, { to: "a@example.com" });
    expect(noSmtp.status).toBe(400);
    expect(noSmtp.body.message).toBe("SMTP not configured");

    await configureSmtp(s);
    const noTo = await api(s, `/quotations/${q.id}/email`, {});
    expect(noTo.status).toBe(400);
    expect(noTo.body.message).toBe("Recipient email required");

    const badTo = await api(s, `/sales-orders/${(await createSo(s)).id}/email`, { to: "bukan-email" });
    expect(badTo.status).toBe(400);
    expect(badTo.body.message).toBe("Invalid recipient email");

    const po = await createPo(s);
    const voided = await api(s, `/purchase-orders/${po.id}/void`, {});
    expect(voided.status).toBe(201);
    const afterVoid = await api(s, `/purchase-orders/${po.id}/email`, { to: "a@example.com" });
    expect(afterVoid.status).toBe(400);
    expect(afterVoid.body.message).toBe("Pesanan Pembelian is void");

    const missing = await api(s, `/quotations/${randomUUID()}/email`, { to: "a@example.com" });
    expect(missing.status).toBe(404);
  });
});
