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
    body: { email: `ef${randomUUID()}@example.com`, password: "secret123", companyName: "e-Faktur Co" },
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

async function rawApi(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return { status: res.status, text: await res.text(), type: res.headers.get("content-type") ?? "" };
}

// ---- Fake SMTP server ----
interface ReceivedMail {
  from: string;
  to: string;
  data: string;
}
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

async function createSalesTaxInvoice(s: Ctx) {
  const inv = await api(s, "/sales-invoices", {
    date: "2026-01-10", customerName: "PT Pembeli", taxAmount: "220000",
    lines: [
      { description: "Barang A", qty: "2", unitPrice: "500000" },
      { description: "Barang B", qty: "1", unitPrice: "1000000" },
    ],
  });
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  const ti = await api(s, "/tax-invoices", {
    date: "2026-01-10", direction: "OUT", partnerName: "PT Pembeli", partnerNpwp: "012345678901234",
    salesInvoiceId: inv.body.id, transactionCode: "01", description: "Penjualan barang",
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

describe("F51 e-Faktur Legacy/CTAS dan email faktur pajak", () => {
  it("CSV e-Faktur format legacy (FK/LT/OF) dan ctas (FK/OF)", async () => {
    const s = await setup();
    const ti = await createSalesTaxInvoice(s);

    const summary = await rawApi(s, "/reports/efaktur.csv");
    expect(summary.status).toBe(200);
    expect(summary.text.split(/\r?\n/)[0]).toBe(
      "FK,KD_JENIS_TRANSAKSI,FG_PENGGANTI,NOMOR_FAKTUR,MASA_PAJAK,TAHUN_PAJAK,TANGGAL_FAKTUR,NPWP,NAMA,KODE_JENIS,DPP,PPN,JUMLAH,KETERANGAN",
    );

    const legacy = await rawApi(s, "/reports/efaktur.csv?format=legacy&direction=OUT&month=2026-01");
    expect(legacy.status, legacy.text).toBe(200);
    const legacyLines = legacy.text.split(/\r?\n/).filter(Boolean);
    expect(legacyLines[0]).toContain("ALAMAT_LENGKAP,JUMLAH_DPP");
    expect(legacyLines[1].startsWith("FK,01,0,00000001,01,2026,10/01/2026,012345678901234,PT Pembeli,")).toBe(true);
    expect(legacyLines[2].startsWith("LT,012345678901234,PT Pembeli,")).toBe(true);
    const legacyOf = legacyLines.filter((l) => l.startsWith("OF,"));
    expect(legacyOf.length).toBe(2);
    expect(legacyOf[0]).toContain("Barang A");
    expect(legacyOf[1]).toContain("Barang B");
    // Jumlah DPP baris OF sama dengan DPP faktur (2.000.000)
    const ofDpp = legacyOf.reduce((acc, l) => acc + Number(l.split(",")[7].replace(/,/g, "")), 0);
    expect(ofDpp).toBe(2000000);

    const ctas = await rawApi(s, "/reports/efaktur.csv?format=ctas&direction=OUT&month=2026-01");
    expect(ctas.status, ctas.text).toBe(200);
    const ctasLines = ctas.text.split(/\r?\n/).filter(Boolean);
    expect(ctasLines[0]).toContain("ALAMAT_PEMBELI,JUMLAH_DPP");
    expect(ctasLines[0]).not.toContain("ALAMAT_LENGKAP");
    expect(ctasLines.some((l) => l.startsWith("LT,"))).toBe(false);
    expect(ctasLines.filter((l) => l.startsWith("OF,")).length).toBe(2);
    expect(ctasLines[1]).toContain(ti.tax_invoice_no.split("-").pop() as string);

    const bad = await rawApi(s, "/reports/efaktur.csv?format=xml");
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.text).message).toBe("format must be summary, legacy or ctas");
  });

  it("pengaturan SMTP tersimpan dan password tidak pernah dikembalikan", async () => {
    const s = await setup();
    const put = await api(s, "/settings", {
      smtpHost: "127.0.0.1", smtpPort: smtpPort, smtpSecure: false,
      smtpUser: "user@example.com", smtpPass: "rahasia", smtpFrom: "noreply@example.com",
    }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.smtpHost).toBe("127.0.0.1");
    expect(put.body.smtpPort).toBe(smtpPort);
    expect(put.body.smtpPasswordSet).toBe(true);
    expect(put.body.smtpPass).toBeUndefined();
    expect(put.body.smtpFrom).toBe("noreply@example.com");

    const get = await api(s, "/settings");
    expect(get.body.smtpPasswordSet).toBe(true);
    expect(get.body.smtpPass).toBeUndefined();

    const badPort = await api(s, "/settings", { smtpPort: 70000 }, "PUT");
    expect(badPort.status).toBe(400);
    expect(badPort.body.message).toBe("Invalid SMTP port");

    const badFrom = await api(s, "/settings", { smtpFrom: "bukan-email" }, "PUT");
    expect(badFrom.status).toBe(400);
    expect(badFrom.body.message).toBe("Invalid SMTP from address");
  });

  it("POST /tax-invoices/:id/email mengirim email via SMTP dan mencatat status", async () => {
    const s = await setup();
    const ti = await createSalesTaxInvoice(s);
    received.length = 0;

    // Belum ada SMTP
    const noSmtp = await api(s, `/tax-invoices/${ti.id}/email`, { to: "pembeli@example.com" });
    expect(noSmtp.status).toBe(400);
    expect(noSmtp.body.message).toBe("SMTP not configured");

    const cfg = await api(s, "/settings", {
      smtpHost: "127.0.0.1", smtpPort: smtpPort, smtpSecure: false,
      smtpUser: "", smtpFrom: "noreply@example.com",
    }, "PUT");
    expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);

    const noTo = await api(s, `/tax-invoices/${ti.id}/email`, {});
    expect(noTo.status).toBe(400);
    expect(noTo.body.message).toBe("Recipient email required");

    const badTo = await api(s, `/tax-invoices/${ti.id}/email`, { to: "bukan-email" });
    expect(badTo.status).toBe(400);
    expect(badTo.body.message).toBe("Invalid recipient email");

    const sent = await api(s, `/tax-invoices/${ti.id}/email`, { to: "pembeli@example.com" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.taxInvoiceNo).toBe(ti.tax_invoice_no);
    expect(sent.body.to).toBe("pembeli@example.com");
    expect(sent.body.subject).toBe(`Faktur Pajak ${ti.tax_invoice_no}`);
    expect(sent.body.emailedAt).toBeTruthy();

    expect(received.length).toBe(1);
    expect(received[0].from).toBe("<noreply@example.com>");
    expect(received[0].to).toBe("<pembeli@example.com>");
    expect(received[0].data).toContain(`Subject: Faktur Pajak ${ti.tax_invoice_no}`);
    expect(received[0].data).toContain("<td>2000000.0000</td>");
    expect(received[0].data).toContain("<td>220000.0000</td>");

    const list = await api(s, "/tax-invoices");
    const row = (list.body.data as any[]).find((x) => x.id === ti.id)!;
    expect(row.emailed_to).toBe("pembeli@example.com");
    expect(row.emailed_at).toBeTruthy();

    await api(s, `/tax-invoices/${ti.id}/void`, {});
    const voided = await api(s, `/tax-invoices/${ti.id}/email`, { to: "pembeli@example.com" });
    expect(voided.status).toBe(400);
    expect(voided.body.message).toBe("Tax invoice already void");
  });
});
