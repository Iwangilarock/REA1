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
    body: { email: `tpl${randomUUID()}@example.com`, password: "secret123", companyName: "Template Co" },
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

describe("F208 template email faktur pajak", () => {
  it("menyimpan & memuat template di pengaturan, menolak subjek kepanjangan", async () => {
    const s = await setup();
    const def = await api(s, "/settings");
    expect(def.status).toBe(200);
    expect(def.body.taxEmailSubject).toBe("");
    expect(def.body.taxEmailBody).toBe("");

    const put = await api(s, "/settings", {
      taxEmailSubject: "FP {{taxInvoiceNo}} - {{companyName}}",
      taxEmailBody: "Halo {{partnerName}}\nDPP {{dpp}}",
    }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.taxEmailSubject).toBe("FP {{taxInvoiceNo}} - {{companyName}}");
    expect(put.body.taxEmailBody).toBe("Halo {{partnerName}}\nDPP {{dpp}}");

    const reload = await api(s, "/settings");
    expect(reload.body.taxEmailSubject).toBe("FP {{taxInvoiceNo}} - {{companyName}}");
    expect(reload.body.taxEmailBody).toBe("Halo {{partnerName}}\nDPP {{dpp}}");

    const tooLong = await api(s, "/settings", { taxEmailSubject: "x".repeat(501) }, "PUT");
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.message).toBe("taxEmailSubject too long");

    const tooLongBody = await api(s, "/settings", { taxEmailBody: "y".repeat(20001) }, "PUT");
    expect(tooLongBody.status).toBe(400);
    expect(tooLongBody.body.message).toBe("taxEmailBody too long");
  });

  it("mengirim email dengan subjek & isi dari template + placeholder, fallback bawaan saat kosong, dipakai juga di email massal", async () => {
    const s = await setup();
    await configureSmtp(s);
    await api(s, "/settings", {
      taxEmailSubject: "FP {{taxInvoiceNo}} - {{companyName}}",
      taxEmailBody: "Halo {{partnerName}}\nTanggal {{date}} DPP {{dpp}} PPN {{ppn}} {{unknownVar}}",
    }, "PUT");

    const inv = await createOutInvoice(s, "2026-03-05", "PT Pembeli", "012345678901234");
    received.length = 0;
    const single = await api(s, `/tax-invoices/${inv.id}/email`, { to: "pembeli@example.com" });
    expect(single.status, JSON.stringify(single.body)).toBe(201);
    expect(single.body.subject).toBe(`FP ${inv.tax_invoice_no} - Template Co`);
    expect(received.length).toBe(1);
    const wire = received[0].data;
    expect(wire).toContain(`Subject: FP ${inv.tax_invoice_no} - Template Co`);
    expect(wire).toContain("Halo PT Pembeli<br/>Tanggal 2026-03-05 DPP 1000000.0000 PPN 110000.0000 {{unknownVar}}");

    // email massal memakai template yang sama
    const c = await api(s, "/contacts", { type: "CUSTOMER", code: "C-1", name: "PT Massal", email: "massal@example.com" });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    const inv2 = await createOutInvoice(s, "2026-04-02", "PT Massal", "099888777666555");
    received.length = 0;
    const batch = await api(s, "/tax-invoices/email-batch", { month: "2026-04" });
    expect(batch.status, JSON.stringify(batch.body)).toBe(201);
    expect(batch.body.sentCount).toBe(1);
    expect(received.length).toBe(1);
    expect(received[0].data).toContain(`Subject: FP ${inv2.tax_invoice_no} - Template Co`);
    expect(received[0].data).toContain("Halo PT Massal<br/>Tanggal 2026-04-02 DPP 1000000.0000 PPN 110000.0000 {{unknownVar}}");

    // kosongkan template → kembali ke subjek & isi bawaan
    await api(s, "/settings", { taxEmailSubject: "", taxEmailBody: "" }, "PUT");
    const inv3 = await createOutInvoice(s, "2026-05-03", "PT Default", "111222333444555");
    received.length = 0;
    const fallback = await api(s, `/tax-invoices/${inv3.id}/email`, { to: "default@example.com" });
    expect(fallback.status, JSON.stringify(fallback.body)).toBe(201);
    expect(fallback.body.subject).toBe(`Faktur Pajak ${inv3.tax_invoice_no}`);
    expect(received[0].data).toContain(`Subject: Faktur Pajak ${inv3.tax_invoice_no}`);
    expect(received[0].data).toContain(`<h3>Faktur Pajak ${inv3.tax_invoice_no}</h3>`);
    expect(received[0].data).toContain('<th align="left">DPP</th><td>1000000.0000</td>');
  });
});
