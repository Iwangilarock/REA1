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
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `emb${randomUUID()}@example.com`, password: "secret123", companyName: "Email Massal Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const ser = await call("/api/v1/tax-invoice-serials", {
    token, companyId, body: { prefix: "FP", year: 2026, startNo: 1, endNo: 100 },
  });
  expect(ser.status, JSON.stringify(ser.body)).toBe(201);
  return { token, companyId };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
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
    smtpHost: "127.0.0.1", smtpPort: smtpPort, smtpSecure: false,
    smtpUser: "", smtpFrom: "noreply@example.com",
  }, "PUT");
  expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
}

async function createOutInvoice(s: Ctx, date: string, partnerName: string, partnerNpwp: string, dpp = "1000000") {
  const ti = await api(s, "/tax-invoices", {
    date, direction: "OUT", partnerName, partnerNpwp, transactionCode: "01", dpp, ppn: String(Number(dpp) * 0.11),
  });
  expect(ti.status, JSON.stringify(ti.body)).toBe(201);
  return ti.body as { id: string; tax_invoice_no: string };
}

beforeAll(async () => {
  await startSmtp();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => smtpServer?.close(() => resolve()));
});

describe("F188 email faktur pajak keluaran massal", () => {
  it("validasi parameter dan SMTP sebelum antrean", async () => {
    const s = await setup();
    const noArg = await api(s, "/tax-invoices/email-batch", {});
    expect(noArg.status).toBe(400);
    expect(noArg.body.message).toBe("month or ids required");

    const badId = await api(s, "/tax-invoices/email-batch", { ids: ["bukan-uuid"] });
    expect(badId.status).toBe(400);
    expect(badId.body.message).toBe("Invalid tax invoice id");

    const badMonth = await api(s, "/tax-invoices/email-batch", { month: "2026-1" });
    expect(badMonth.status).toBe(400);

    const noSmtp = await api(s, "/tax-invoices/email-batch", { month: "2026-01" });
    expect(noSmtp.status).toBe(400);
    expect(noSmtp.body.message).toBe("SMTP not configured");

    const qBad = await api(s, "/tax-invoices/email-queue?month=2026-1");
    expect(qBad.status).toBe(400);
  });

  it("antrean cocokkan email pelanggan (nama & NPWP), kirim massal, lewati tanpa email, faktur void tidak masuk", async () => {
    const s = await setup();
    await configureSmtp(s);
    const cName = await api(s, "/contacts", { type: "CUSTOMER", code: "C-1", name: "PT Pembeli", email: "pembeli@example.com" });
    expect(cName.status, JSON.stringify(cName.body)).toBe(201);
    const cNpwp = await api(s, "/contacts", { type: "CUSTOMER", code: "C-2", name: "PT Lain", npwp: "099888777666555", email: "npwp@example.com" });
    expect(cNpwp.status, JSON.stringify(cNpwp.body)).toBe(201);

    const t1 = await createOutInvoice(s, "2026-01-10", "PT Pembeli", "012345678901234");
    const t2 = await createOutInvoice(s, "2026-01-12", "PT Tanpa Nama", "099888777666555");
    const t3 = await createOutInvoice(s, "2026-01-15", "PT Tanpa Kontak", "111222333444555");
    const t4 = await createOutInvoice(s, "2026-02-02", "PT Pembeli", "012345678901234");
    const t5 = await createOutInvoice(s, "2026-01-20", "PT Pembeli", "012345678901234");
    const voided = await api(s, `/tax-invoices/${t5.id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBeLessThan(300);
    const inInv = await api(s, "/tax-invoices", {
      date: "2026-01-10", direction: "IN", partnerName: "PT Pembeli", partnerNpwp: "012345678901234",
      transactionCode: "01", dpp: "500000", ppn: "55000",
    });
    expect(inInv.status, JSON.stringify(inInv.body)).toBe(201);

    const q = await api(s, "/tax-invoices/email-queue?month=2026-01");
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.month).toBe("2026-01");
    expect(q.body.total).toBe(3);
    expect(q.body.ready).toBe(2);
    expect(q.body.missingEmail).toBe(1);
    const qIds = (q.body.data as any[]).map((x) => x.id).sort();
    expect(qIds).toEqual([t1.id, t2.id, t3.id].sort());
    const row2 = (q.body.data as any[]).find((x) => x.id === t2.id)!;
    expect(row2.email).toBe("npwp@example.com");
    expect(row2.ready).toBe(true);
    const row3 = (q.body.data as any[]).find((x) => x.id === t3.id)!;
    expect(row3.email).toBe("");
    expect(row3.ready).toBe(false);

    const all = await api(s, "/tax-invoices/email-queue");
    expect(all.body.total).toBe(4);

    received.length = 0;
    const res = await api(s, "/tax-invoices/email-batch", { month: "2026-01" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.total).toBe(3);
    expect(res.body.sentCount).toBe(2);
    expect(res.body.skippedCount).toBe(1);
    const sentTo = (res.body.sent as any[]).map((x) => x.to).sort();
    expect(sentTo).toEqual(["npwp@example.com", "pembeli@example.com"]);
    expect((res.body.skipped as any[])[0].id).toBe(t3.id);
    expect((res.body.skipped as any[])[0].reason).toBe("Recipient email required");
    expect(received.length).toBe(2);

    const q2 = await api(s, "/tax-invoices/email-queue?month=2026-01");
    expect(q2.body.total).toBe(1);
    expect(q2.body.data[0].id).toBe(t3.id);

    const list = await api(s, "/tax-invoices");
    const r1 = (list.body.data as any[]).find((x) => x.id === t1.id)!;
    expect(r1.emailed_to).toBe("pembeli@example.com");
    expect(r1.emailed_at).toBeTruthy();

    // ids eksplisit: hanya faktur belum terkirim yang diproses
    const byIds = await api(s, "/tax-invoices/email-batch", { ids: [t1.id, t4.id] });
    expect(byIds.status, JSON.stringify(byIds.body)).toBe(201);
    expect(byIds.body.total).toBe(1);
    expect(byIds.body.sentCount).toBe(1);
    expect((byIds.body.sent as any[])[0].id).toBe(t4.id);
  });
});
