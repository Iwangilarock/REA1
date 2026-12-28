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
    body: { email: `f106-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F106 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

// ---- Fake SMTP server ----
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

async function createCustomer(s: Ctx, email: string) {
  const code = `C-${randomUUID().slice(0, 6)}`;
  const c = await api(s, "/contacts", { type: "CUSTOMER", code, name: "PT Pelanggan F106", email });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  return c.body as { id: string };
}

async function createInvoice(s: Ctx, contactId?: string) {
  const r = await api(s, "/sales-invoices", {
    date: "2026-02-10",
    customerName: contactId ? undefined : "PT Umum F106",
    contactId,
    lines: [{ description: "Barang F106", qty: "2", unitPrice: "150000" }],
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

describe("F106 email faktur penjualan dengan preferensi Email", () => {
  it("mengirim email faktur memakai preferensi smtpFrom dan invoiceSubject serta mencatat status terkirim", async () => {
    const s = await setup();
    await configureSmtp(s);
    const cust = await createCustomer(s, "pembeli.f106@example.com");
    const inv = await createInvoice(s, cust.id);

    const pref = await api(s, "/module-preferences/email", {
      smtpFrom: "billing@example.com", invoiceSubject: "Invoice Penjualan",
    }, "PUT");
    expect(pref.status, JSON.stringify(pref.body)).toBe(200);
    received.length = 0;

    const sent = await api(s, `/sales-invoices/${inv.id}/email`, {});
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.to).toBe("pembeli.f106@example.com");
    expect(sent.body.subject).toBe(`Invoice Penjualan ${inv.number}`);
    expect(sent.body.emailedAt).toBeTruthy();
    expect(received.length).toBe(1);
    expect(received[0].from).toContain("billing@example.com");
    expect(received[0].to).toContain("pembeli.f106@example.com");
    expect(received[0].data).toContain(`Subject: Invoice Penjualan ${inv.number}`);
    expect(received[0].data).toContain("Barang F106");

    const detail = await api(s, `/sales-invoices/${inv.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.emailed_to).toBe("pembeli.f106@example.com");
    expect(detail.body.emailed_at).toBeTruthy();
  });

  it("menolak faktur VOID, email kosong, dan SMTP belum dikonfigurasi", async () => {
    const s = await setup();
    const inv = await createInvoice(s);

    const noSmtp = await api(s, `/sales-invoices/${inv.id}/email`, { to: "a@example.com" });
    expect(noSmtp.status).toBe(400);
    expect(noSmtp.body.message).toBe("SMTP not configured");

    await configureSmtp(s);
    const noTo = await api(s, `/sales-invoices/${inv.id}/email`, {});
    expect(noTo.status).toBe(400);
    expect(noTo.body.message).toBe("Recipient email required");

    const badTo = await api(s, `/sales-invoices/${inv.id}/email`, { to: "bukan-email" });
    expect(badTo.status).toBe(400);
    expect(badTo.body.message).toBe("Invalid recipient email");

    const voided = await api(s, `/sales-invoices/${inv.id}/void`, {});
    expect(voided.status).toBe(201);
    const afterVoid = await api(s, `/sales-invoices/${inv.id}/email`, { to: "a@example.com" });
    expect(afterVoid.status).toBe(400);
    expect(afterVoid.body.message).toBe("Sales invoice is void");
  });

  it("mengirim otomatis saat sendInvoiceEmail aktif dan pelanggan punya email", async () => {
    const s = await setup();
    await configureSmtp(s);
    const pref = await api(s, "/module-preferences/email", { sendInvoiceEmail: true }, "PUT");
    expect(pref.status, JSON.stringify(pref.body)).toBe(200);
    expect(pref.body.values.sendInvoiceEmail).toBe(true);

    const cust = await createCustomer(s, "otomatis.f106@example.com");
    received.length = 0;
    const inv = await createInvoice(s, cust.id);
    expect((inv as any).emailedTo).toBe("otomatis.f106@example.com");
    expect((inv as any).emailedAt).toBeTruthy();
    expect(received.length).toBe(1);
    expect(received[0].to).toContain("otomatis.f106@example.com");

    const noEmailCust = await createCustomer(s, "");
    received.length = 0;
    const inv2 = await createInvoice(s, noEmailCust.id);
    expect((inv2 as any).emailedAt).toBeNull();
    expect(received.length).toBe(0);
  });
});
