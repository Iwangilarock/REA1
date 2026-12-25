import "reflect-metadata";
import { randomUUID } from "node:crypto";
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

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f38${randomUUID()}@example.com`, password: "secret123", companyName: "F38 SmartLink Live" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

// Mock DJP / bank endpoint
let mock: Server;
let mockBase: string;
let lastAuth = "";
let lastBody = "";

beforeAll(async () => {
  await getDb();
  mock = createServer((req, res) => {
    lastAuth = String(req.headers.authorization || "");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      lastBody = Buffer.concat(chunks).toString();
      if (req.method === "GET" && req.url === "/bank") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          lines: [
            { date: "2026-06-01", description: "Setoran", reference: "TRX-1", amount: "100000" },
            { date: "2026-06-02", description: "Biaya admin", reference: "TRX-2", amount: "-5000" },
          ],
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/tax") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, receipt: "DJP-RCPT-1" }));
        return;
      }
      if (req.method === "POST" && req.url === "/tax-fail") {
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

describe("F38 SmartLink Tax & e-Banking real-time", () => {
  it("membuat dan mengelola konektor (list, patch, delete)", async () => {
    const s = await setup();
    const bad = await api(s, "/smartlink/connectors", { kind: "X", endpoint: mockBase + "/tax" });
    expect(bad.status).toBe(400);
    const noEp = await api(s, "/smartlink/connectors", { kind: "TAX_EFAKTUR" });
    expect(noEp.status).toBe(400);

    const c = await api(s, "/smartlink/connectors", {
      kind: "TAX_EFAKTUR", provider: "DJP", endpoint: mockBase + "/tax", apiKey: "secret-key",
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body).toMatchObject({ kind: "TAX_EFAKTUR", endpoint: mockBase + "/tax", hasApiKey: true, enabled: true });
    expect(c.body.apiKey).toBeUndefined();

    const list = await api(s, "/smartlink/connectors");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);

    const patched = await api(s, `/smartlink/connectors/${c.body.id}`, { enabled: false }, "PATCH");
    expect(patched.status).toBe(200);
    expect(patched.body.enabled).toBe(false);

    const del = await api(s, `/smartlink/connectors/${c.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    const delAgain = await api(s, `/smartlink/connectors/${c.body.id}`, undefined, "DELETE");
    expect(delAgain.status).toBe(404);
  });

  it("submit e-Faktur terkirim ke konektor, tercatat SENT + authorization Bearer", async () => {
    const s = await setup();
    const c = await api(s, "/smartlink/connectors", {
      kind: "TAX_EFAKTUR", endpoint: mockBase + "/tax", apiKey: "tax-key-1",
    });
    expect(c.status).toBe(201);
    const job = await api(s, "/smartlink/tax/submit", { kind: "EFAKTUR", month: "2026-06" });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    expect(job.body.status).toBe("SENT");
    expect(job.body.attempts).toBe(1);
    expect(job.body.period).toBe("2026-06");
    expect(lastAuth).toBe("Bearer tax-key-1");
    expect(lastBody).toContain("<eFaktur>");

    const jobs = await api(s, "/smartlink/tax/jobs?kind=EFAKTUR");
    expect(jobs.status).toBe(200);
    expect(jobs.body.data.length).toBeGreaterThanOrEqual(1);
    expect(jobs.body.data[0].hasResponse).toBe(true);
  });

  it("tanpa konektor job berstatus DRAFT; resend gagal 400; konektor 500 -> FAILED", async () => {
    const s = await setup();
    const draft = await api(s, "/smartlink/tax/submit", { kind: "BUPOT", month: "2026-06" });
    expect(draft.status).toBe(201);
    expect(draft.body).toMatchObject({ status: "DRAFT", connectorId: null, attempts: 0 });
    const send = await api(s, `/smartlink/tax/jobs/${draft.body.id}/send`, {}, "POST");
    expect(send.status, JSON.stringify(send.body)).toBe(400);

    const c = await api(s, "/smartlink/connectors", { kind: "TAX_BUPOT", endpoint: mockBase + "/tax-fail" });
    expect(c.status).toBe(201);
    const failed = await api(s, "/smartlink/tax/submit", { kind: "BUPOT", month: "2026-06" });
    expect(failed.status).toBe(201);
    expect(failed.body.status).toBe("FAILED");
    expect(failed.body.lastError).toContain("HTTP 500");

    const bad = await api(s, "/smartlink/tax/submit", { kind: "NOPE" });
    expect(bad.status).toBe(400);
    const badMonth = await api(s, "/smartlink/tax/submit", { kind: "SPT_PPN", month: "2026/06" });
    expect(badMonth.status).toBe(400);
  });

  it("SPT PPN & SPT PPh 21 dibentuk dan terkirim", async () => {
    const s = await setup();
    await api(s, "/smartlink/connectors", { kind: "TAX_SPT", endpoint: mockBase + "/tax" });
    const ppn = await api(s, "/smartlink/tax/submit", { kind: "SPT_PPN", month: "2026-06", priorCredit: "1000" });
    expect(ppn.status, JSON.stringify(ppn.body)).toBe(201);
    expect(ppn.body.status).toBe("SENT");
    const pph = await api(s, "/smartlink/tax/submit", { kind: "SPT_PPH21", month: "2026-06" });
    expect(pph.status).toBe(201);
    expect(pph.body.status).toBe("SENT");
    expect(pph.body.kind).toBe("SPT_PPH21");
  });

  it("sinkronisasi e-Banking real-time mengimpor dan mencocokkan statement", async () => {
    const s = await setup();
    const banks = await api(s, "/bank-accounts");
    expect(banks.status, JSON.stringify(banks.body)).toBe(200);
    const bank = { body: { id: banks.body.data[0].id as string } };
    const noConn = await api(s, "/smartlink/ebanking/sync", { bankAccountId: bank.body.id });
    expect(noConn.status).toBe(404);

    const c = await api(s, "/smartlink/connectors", {
      kind: "EBANKING", provider: "BCA", endpoint: mockBase + "/bank",
      apiKey: "bank-token", bankAccountId: bank.body.id,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.bankAccountId).toBe(bank.body.id);

    const sync = await api(s, "/smartlink/ebanking/sync", {});
    expect(sync.status, JSON.stringify(sync.body)).toBe(201);
    expect(sync.body).toMatchObject({ connectorId: c.body.id, bankAccountId: bank.body.id, imported: 2 });
    expect(sync.body.matched).toBe(0);
    expect(lastAuth).toBe("Bearer bank-token");

    const list = await api(s, "/smartlink/connectors");
    expect(list.body.data[0].lastStatus).toBe("SENT");
    expect(list.body.data[0].lastSyncAt).toBeTruthy();

    const c2 = await api(s, "/smartlink/connectors", { kind: "EBANKING", endpoint: mockBase + "/bank" });
    expect(c2.status).toBe(201);
    const syncNoBank = await api(s, "/smartlink/ebanking/sync", { connectorId: c2.body.id });
    expect(syncNoBank.status, JSON.stringify(syncNoBank.body)).toBe(400);
  });
});
