import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base = "";

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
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
  api: (path: string, opts?: { body?: unknown; method?: string }) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f167-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F167 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  return { token, companyId, api };
}

async function createDailyFormat(s: Ctx, over: Record<string, unknown> = {}) {
  const r = await s.api("/numbering-formats", {
    body: {
      prefix: "INV",
      name: "Invoice Harian",
      pattern: "{PREFIX}/{YYYY}{MM}{DD}/{SEQ:3}",
      resetPeriod: "DAILY",
      ...over,
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.resetPeriod).toBe("DAILY");
  return r.body as { id: string; prefix: string };
}

async function postJournal(s: Ctx, date: string, source: string) {
  const r = await s.api("/journals", {
    body: { date, source, lines: [{ code: "6100", debit: "100000" }, { code: "1110", credit: "100000" }] },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F167 penomoran reset harian", () => {
  it("mereset counter setiap hari dan memakai tanggal sebagai period key", async () => {
    const s = await setup();
    const fmt = await createDailyFormat(s);

    const a = await postJournal(s, "2026-12-29", "INV");
    expect(a.number).toBe("INV/20261229/001");
    const b = await postJournal(s, "2026-12-29", "INV");
    expect(b.number).toBe("INV/20261229/002");

    const c = await postJournal(s, "2026-12-30", "INV");
    expect(c.number).toBe("INV/20261230/001");
    const d = await postJournal(s, "2026-12-30", "INV");
    expect(d.number).toBe("INV/20261230/002");

    const counters = await s.api(`/numbering-formats/${fmt.id}/counters`);
    expect(counters.status, JSON.stringify(counters.body)).toBe(200);
    expect(counters.body.data).toHaveLength(2);
    expect(counters.body.data[0].periodKey).toBe("2026-12-29");
    expect(counters.body.data[0].lastNumber).toBe(2);
    expect(counters.body.data[0].nextNumber).toBe("INV/20261229/003");
    expect(counters.body.data[1].periodKey).toBe("2026-12-30");
    expect(counters.body.data[1].nextNumber).toBe("INV/20261230/003");
  });

  it("menerima periodKey tanggal harian, menolak period key bulanan/tanggal invalid, dan preview harian", async () => {
    const s = await setup();
    const fmt = await createDailyFormat(s, { prefix: "BUK" });

    const set = await s.api(`/numbering-formats/${fmt.id}/counters`, {
      method: "PUT",
      body: { date: "2027-01-05", lastNumber: 7 },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.periodKey).toBe("2027-01-05");
    expect(set.body.nextNumber).toBe("BUK/20270105/008");

    const badMonth = await s.api(`/numbering-formats/${fmt.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2027-01", lastNumber: 1 },
    });
    expect(badMonth.status).toBe(400);

    const badDate = await s.api(`/numbering-formats/${fmt.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2027-02-30", lastNumber: 1 },
    });
    expect(badDate.status).toBe(400);

    const preview = await s.api(`/numbering-formats/${fmt.id}/preview?date=2027-01-05`);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.preview).toBe("BUK/20270105/008");

    const previewOtherDay = await s.api(`/numbering-formats/${fmt.id}/preview?date=2027-01-06`);
    expect(previewOtherDay.status).toBe(200);
    expect(previewOtherDay.body.preview).toBe("BUK/20270106/001");
  });

  it("menolak reset period tidak dikenal", async () => {
    const s = await setup();
    const r = await s.api("/numbering-formats", {
      body: { prefix: "XYZ", name: "Bad", pattern: "{PREFIX}/{SEQ}", resetPeriod: "WEEKLY" },
    });
    expect(r.status).toBe(400);
    expect(String(r.body.message ?? r.body)).toContain("Invalid reset period");
  });
});
