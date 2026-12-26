// language: TypeScript, file: test/f65-djp-uploads.test.ts
// F65: upload otomatis e-Faktur / e-Bupot ke DJP lewat connector SmartLink Tax.
import "reflect-metadata";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";

let app: INestApplication;
let base: string;

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f65${randomUUID()}@example.com`, password: "secret123", companyName: "F65 DJP Upload" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

const NPWP_RAW = "01.234.567.8-901.000";
const NPWP_DIGITS = NPWP_RAW.replace(/\D/g, "");

// Mock endpoint DJP.
let mock: Server;
let mockBase: string;
let lastHeaders: Record<string, unknown> = {};
let lastBody = "";
let hitCount = 0;

beforeAll(async () => {
  await getDb();
  mock = createServer((req, res) => {
    lastHeaders = req.headers as Record<string, unknown>;
    hitCount += 1;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      lastBody = Buffer.concat(chunks).toString();
      if (req.method === "POST" && req.url === "/djp-ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          code: "00",
          status: "SUCCESS",
          message: "Data berhasil diterima DJP",
          referenceNumber: "DJP-REF-1",
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/djp-reject") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "E01", status: "REJECTED", message: "NPWP tidak valid" }));
        return;
      }
      if (req.method === "POST" && req.url === "/djp-xml") {
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(
          "<Response><StatusCode>000</StatusCode><Status>BERHASIL</Status><Message>Diterima</Message><ReferenceNumber>XML-REF-9</ReferenceNumber></Response>",
        );
        return;
      }
      if (req.method === "POST" && req.url === "/djp-500") {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("server error");
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
  const addr = mock.address() as AddressInfo;
  mockBase = `http://127.0.0.1:${addr.port}`;

  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const a = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${a.port}`;
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((r) => mock.close(() => r()));
});

async function seedEfaktur(s: Ctx) {
  const st = await api(s, "/settings", { npwp: NPWP_RAW }, "PUT");
  expect(st.status, JSON.stringify(st.body)).toBe(200);
  const ser = await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 10 });
  expect(ser.status, JSON.stringify(ser.body)).toBe(201);
  const ti = await api(s, "/tax-invoices", {
    date: "2026-06-15",
    direction: "OUT",
    partnerName: "PT Pembeli",
    partnerNpwp: "05.555.555.5-555.000",
    dpp: "1000000",
    ppn: "110000",
  });
  expect(ti.status, JSON.stringify(ti.body)).toBe(201);
  return ti.body;
}

describe("F65 upload otomatis e-Faktur / e-Bupot ke DJP", () => {
  it("dryRun membentuk payload e-Faktur DRAFT dan validasi input menolak", async () => {
    const s = await setup();
    await seedEfaktur(s);

    const draft = await api(s, "/djp/upload", { docType: "EFAKTUR", month: "2026-06", dryRun: true });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect(draft.body).toMatchObject({
      docType: "EFAKTUR",
      kind: "ALL",
      period: "2026-06",
      filename: "efaktur-2026-06.xml",
      status: "DRAFT",
      attempts: 0,
      sentAt: null,
    });
    expect(draft.body.payload).toContain("<eFaktur>");
    expect(draft.body.payload).toContain("<Faktur>");
    expect(draft.body.payloadHash).toBe(createHash("sha256").update(draft.body.payload).digest("hex"));

    const badType = await api(s, "/djp/upload", { docType: "XX", month: "2026-06" });
    expect(badType.status).toBe(400);
    const badMonth = await api(s, "/djp/upload", { docType: "EFAKTUR", month: "2026/06" });
    expect(badMonth.status).toBe(400);
    const badKind = await api(s, "/djp/upload", { docType: "EFAKTUR", kind: "ZZ", month: "2026-06" });
    expect(badKind.status).toBe(400);
    const noData = await api(s, "/djp/upload", { docType: "EFAKTUR", month: "2026-05" });
    expect(noData.status).toBe(400);
    expect(noData.body.message).toContain("No posted e-Faktur");
    const badBupotKind = await api(s, "/djp/upload", { docType: "EBUPOT", kind: "", month: "2026-06" });
    expect(badBupotKind.status).toBe(400);
    expect(badBupotKind.body.message).toContain("BP21/BP26/BPPU/BPNR");

    const list = await api(s, "/djp/uploads?docType=EFAKTUR&period=2026-06");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].payload).toBeUndefined();
    expect(list.body.data[0].hasResponse).toBe(false);
  });

  it("upload ke DJP sukses -> ACCEPTED, header NPWP & masa-pajak, duplikat tidak dikirim ulang", async () => {
    const s = await setup();
    await seedEfaktur(s);
    const conn = await api(s, "/smartlink/connectors", {
      kind: "TAX_EFAKTUR",
      provider: "DJP",
      endpoint: mockBase + "/djp-ok",
      apiKey: "djp-key-1",
    });
    expect(conn.status, JSON.stringify(conn.body)).toBe(201);

    const hitsBefore = hitCount;
    const res = await api(s, "/djp/upload", { docType: "EFAKTUR", month: "2026-06" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      docType: "EFAKTUR",
      kind: "ALL",
      period: "2026-06",
      status: "ACCEPTED",
      attempts: 1,
      djpReference: "DJP-REF-1",
      djpMessage: "Data berhasil diterima DJP",
      lastError: "",
      connectorId: conn.body.id,
    });
    expect(res.body.sentAt).toBeTruthy();
    expect(res.body.resolvedAt).toBeTruthy();
    expect(hitCount).toBe(hitsBefore + 1);
    expect(lastHeaders.authorization).toBe("Bearer djp-key-1");
    expect(lastHeaders["x-npwp"]).toBe(NPWP_DIGITS);
    expect(lastHeaders["x-masa-pajak"]).toBe("202606");
    expect(lastHeaders["x-tax-type"]).toBe("EFAKTUR");
    expect(lastBody).toContain("<Faktur>");

    const dup = await api(s, "/djp/upload", { docType: "EFAKTUR", month: "2026-06" });
    expect(dup.status, JSON.stringify(dup.body)).toBe(201);
    expect(dup.body.duplicate).toBe(true);
    expect(dup.body.id).toBe(res.body.id);
    expect(hitCount).toBe(hitsBefore + 1);

    const detail = await api(s, `/djp/uploads/${res.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.payload).toContain("<eFaktur>");
    expect(detail.body.response).toContain("DJP-REF-1");

    const list = await api(s, "/djp/uploads?status=ACCEPTED");
    expect(list.body.data).toHaveLength(1);
    const missing = await api(s, "/djp/uploads/00000000-0000-0000-0000-000000000000");
    expect(missing.status).toBe(404);
  });

  it("respons DJP ditolak/gagal/500 -> REJECTED/FAILED lalu retry sukses; konektor wajib sesuai jenis", async () => {
    const s = await setup();
    await seedEfaktur(s);

    const noConn = await api(s, "/djp/upload", { docType: "EFAKTUR", month: "2026-06" });
    expect(noConn.status).toBe(400);
    expect(noConn.body.message).toContain("No DJP connector configured");

    const wrongKind = await api(s, "/smartlink/connectors", {
      kind: "TAX_BUPOT",
      endpoint: mockBase + "/djp-ok",
    });
    expect(wrongKind.status).toBe(201);
    const stillNoConn = await api(s, "/djp/upload", { docType: "EFAKTUR", month: "2026-06" });
    expect(stillNoConn.status).toBe(400);

    const rejConn = await api(s, "/smartlink/connectors", {
      kind: "TAX_EFAKTUR",
      endpoint: mockBase + "/djp-reject",
    });
    expect(rejConn.status).toBe(201);

    const rejected = await api(s, "/djp/upload", { docType: "EFAKTUR", month: "2026-06" });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(201);
    expect(rejected.body.status).toBe("REJECTED");
    expect(rejected.body.lastError).toBe("NPWP tidak valid");
    expect(rejected.body.attempts).toBe(1);

    const failConn = await api(s, `/smartlink/connectors/${rejConn.body.id}`, { endpoint: mockBase + "/djp-500" }, "PATCH");
    expect(failConn.status).toBe(200);
    const failed = await api(s, `/djp/uploads/${rejected.body.id}/retry`, {});
    expect(failed.status, JSON.stringify(failed.body)).toBe(201);
    expect(failed.body.status).toBe("FAILED");
    expect(failed.body.lastError).toContain("HTTP 500");
    expect(failed.body.attempts).toBe(2);

    const okConn = await api(s, `/smartlink/connectors/${rejConn.body.id}`, { endpoint: mockBase + "/djp-ok" }, "PATCH");
    expect(okConn.status).toBe(200);
    const retried = await api(s, `/djp/uploads/${rejected.body.id}/retry`, {});
    expect(retried.status, JSON.stringify(retried.body)).toBe(201);
    expect(retried.body.status).toBe("ACCEPTED");
    expect(retried.body.attempts).toBe(3);
    expect(retried.body.djpReference).toBe("DJP-REF-1");

    const retryAgain = await api(s, `/djp/uploads/${rejected.body.id}/retry`, {});
    expect(retryAgain.status).toBe(400);
    expect(retryAgain.body.message).toContain("already accepted");

    const connectors = await api(s, "/smartlink/connectors");
    const ef = connectors.body.data.find((c: Record<string, any>) => c.kind === "TAX_EFAKTUR");
    expect(ef.lastStatus).toBe("ACCEPTED");
    expect(ef.lastSyncAt).toBeTruthy();
  });

  it("EBUPOT BPPU dari PPh 23: payload Coretax BpuBulk + respons XML DJP diterima", async () => {
    const s = await setup();
    const st = await api(s, "/settings", { npwp: NPWP_RAW }, "PUT");
    expect(st.status).toBe(200);
    const bank = await api(s, "/bank-accounts");
    const bankId = bank.body.data[0].id as string;
    const contact = await api(s, "/contacts", {
      type: "BOTH",
      code: "C1",
      name: "PT Jasa Konsultan",
      npwp: "02.222.222.2-222.000",
    });
    expect(contact.status, JSON.stringify(contact.body)).toBe(201);
    const accounts = await api(s, "/accounts");
    const expense = (accounts.body.data as Record<string, any>[]).find((a) => a.code === "6900");
    expect(expense).toBeTruthy();
    const wh = await api(s, "/pph23-withholdings", {
      date: "2026-06-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa Konsultan",
      contactId: contact.body.id,
      taxObject: "23-100-01",
      baseAmount: "10000000",
      rate: "2",
      expenseAccountId: expense!.id,
      bankAccountId: bankId,
    });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);

    const conn = await api(s, "/smartlink/connectors", {
      kind: "TAX_BUPOT",
      endpoint: mockBase + "/djp-xml",
    });
    expect(conn.status).toBe(201);

    const res = await api(s, "/djp/upload", { docType: "EBUPOT", kind: "BPPU", month: "2026-06" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      docType: "EBUPOT",
      kind: "BPPU",
      period: "2026-06",
      filename: "BPPU_202606.xml",
      status: "ACCEPTED",
      djpReference: "XML-REF-9",
      djpMessage: "Diterima",
      attempts: 1,
    });
    expect(res.body.payload).toContain("<BpuBulk");
    expect(res.body.payload).toContain("<TIN>");
    expect(lastHeaders["x-bupot-kind"]).toBe("BPPU");
    expect(lastHeaders["x-masa-pajak"]).toBe("202606");
    expect(lastBody).toContain("<BpuBulk");
  });
});
