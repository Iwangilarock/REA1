import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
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
    body: { email: `f107-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F107 Co" },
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

async function createFormat(
  s: Ctx,
  over: { prefix?: string; name?: string; pattern?: string; resetPeriod?: string } = {},
) {
  const r = await s.api("/numbering-formats", {
    body: {
      prefix: "INV",
      name: "Invoice",
      pattern: "{PREFIX}/{YYYY}{MM}/{SEQ:4}",
      resetPeriod: "MONTHLY",
      ...over,
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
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

describe("F107 counter per periode", () => {
  it("lists counters empty, sets counter per period, then continues numbering from manual counter", async () => {
    const s = await setup();
    const fmt = await createFormat(s);

    const empty = await s.api(`/numbering-formats/${fmt.id}/counters`);
    expect(empty.status, JSON.stringify(empty.body)).toBe(200);
    expect(empty.body.format.id).toBe(fmt.id);
    expect(empty.body.data).toEqual([]);

    const set = await s.api(`/numbering-formats/${fmt.id}/counters`, {
      method: "PUT",
      body: { date: "2026-12-20", lastNumber: 40 },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.prefix).toBe("INV");
    expect(set.body.periodKey).toBe("2026-12");
    expect(set.body.lastNumber).toBe(40);
    expect(set.body.nextNumber).toBe("INV/202612/0041");

    const posted = await postJournal(s, "2026-12-21", "INV");
    expect(posted.number).toBe("INV/202612/0041");

    const after = await s.api(`/numbering-formats/${fmt.id}/counters`);
    expect(after.status).toBe(200);
    expect(after.body.data).toHaveLength(1);
    expect(after.body.data[0].periodKey).toBe("2026-12");
    expect(after.body.data[0].lastNumber).toBe(41);
    expect(after.body.data[0].nextNumber).toBe("INV/202612/0042");
    expect(after.body.data[0].updatedAt).toBeTruthy();
  });

  it("accepts explicit periodKey and resets counter to 0 so next number starts at 1", async () => {
    const s = await setup();
    const fmt = await createFormat(s);

    const set = await s.api(`/numbering-formats/${fmt.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2027-01", lastNumber: 0 },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.periodKey).toBe("2027-01");
    expect(set.body.lastNumber).toBe(0);
    expect(set.body.nextNumber).toBe("INV/202701/0001");

    const posted = await postJournal(s, "2027-01-02", "INV");
    expect(posted.number).toBe("INV/202701/0001");
  });

  it("keeps counters independent per period and shows multiple rows sorted by period", async () => {
    const s = await setup();
    const fmt = await createFormat(s);

    await s.api(`/numbering-formats/${fmt.id}/counters`, { method: "PUT", body: { periodKey: "2027-01", lastNumber: 7 } });
    await s.api(`/numbering-formats/${fmt.id}/counters`, { method: "PUT", body: { periodKey: "2026-12", lastNumber: 99 } });

    const list = await s.api(`/numbering-formats/${fmt.id}/counters`);
    expect(list.status).toBe(200);
    expect(list.body.data.map((c: any) => c.periodKey)).toEqual(["2026-12", "2027-01"]);
    expect(list.body.data.map((c: any) => c.lastNumber)).toEqual([99, 7]);
    expect(list.body.data[0].nextNumber).toBe("INV/202612/0100");
    expect(list.body.data[1].nextNumber).toBe("INV/202701/0008");

    const dec = await postJournal(s, "2026-12-31", "INV");
    expect(dec.number).toBe("INV/202612/0100");
    const jan = await postJournal(s, "2027-01-01", "INV");
    expect(jan.number).toBe("INV/202701/0008");
  });

  it("validates periodKey per reset period and lastNumber", async () => {
    const s = await setup();
    const monthly = await createFormat(s);
    const yearly = await createFormat(s, { prefix: "YR", pattern: "{PREFIX}/{YYYY}/{SEQ:3}", resetPeriod: "YEARLY" });
    const none = await createFormat(s, { prefix: "NN", pattern: "{PREFIX}/{SEQ:3}", resetPeriod: "NONE" });

    const badMonth = await s.api(`/numbering-formats/${monthly.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026-13", lastNumber: 1 },
    });
    expect(badMonth.status).toBe(400);
    expect(badMonth.body.message).toBe("Invalid period key");

    const yearAsMonth = await s.api(`/numbering-formats/${monthly.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026", lastNumber: 1 },
    });
    expect(yearAsMonth.status).toBe(400);

    const yearlyOk = await s.api(`/numbering-formats/${yearly.id}/counters`, {
      method: "PUT",
      body: { date: "2026-12-20", lastNumber: 9 },
    });
    expect(yearlyOk.status).toBe(200);
    expect(yearlyOk.body.periodKey).toBe("2026");
    expect(yearlyOk.body.nextNumber).toBe("YR/2026/010");

    const yearlyBad = await s.api(`/numbering-formats/${yearly.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026-12", lastNumber: 1 },
    });
    expect(yearlyBad.status).toBe(400);

    const noneBad = await s.api(`/numbering-formats/${none.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026", lastNumber: 1 },
    });
    expect(noneBad.status).toBe(400);
    const noneOk = await s.api(`/numbering-formats/${none.id}/counters`, {
      method: "PUT",
      body: { periodKey: "ALL", lastNumber: 5 },
    });
    expect(noneOk.status).toBe(200);
    expect(noneOk.body.nextNumber).toBe("NN/006");

    const negative = await s.api(`/numbering-formats/${monthly.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026-12", lastNumber: -1 },
    });
    expect(negative.status).toBe(400);
    expect(negative.body.message).toBe("Invalid lastNumber");

    const decimal = await s.api(`/numbering-formats/${monthly.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026-12", lastNumber: 1.5 },
    });
    expect(decimal.status).toBe(400);

    const missingValue = await s.api(`/numbering-formats/${monthly.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026-12" },
    });
    expect(missingValue.status).toBe(400);
    expect(missingValue.body.message).toBe("lastNumber required");

    const noPeriod = await s.api(`/numbering-formats/${monthly.id}/counters`, {
      method: "PUT",
      body: { lastNumber: 1 },
    });
    expect(noPeriod.status).toBe(400);
    expect(noPeriod.body.message).toBe("periodKey or valid date required");

    const badDate = await s.api(`/numbering-formats/${monthly.id}/counters`, {
      method: "PUT",
      body: { date: "2026-02-30", lastNumber: 1 },
    });
    expect(badDate.status).toBe(400);

    const missingFormat = await s.api(`/numbering-formats/${randomUUID()}/counters`, {
      method: "PUT",
      body: { periodKey: "2026-12", lastNumber: 1 },
    });
    expect(missingFormat.status).toBe(404);
    expect(missingFormat.body.message).toBe("Numbering format not found");

    const missingList = await s.api(`/numbering-formats/${randomUUID()}/counters`);
    expect(missingList.status).toBe(404);
  });

  it("does not leak counters across companies and records audit log", async () => {
    const a = await setup();
    const b = await setup();
    const fmtA = await createFormat(a);
    const fmtB = await createFormat(b);

    const set = await a.api(`/numbering-formats/${fmtA.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026-12", lastNumber: 12 },
    });
    expect(set.status).toBe(200);

    const listB = await b.api(`/numbering-formats/${fmtB.id}/counters`);
    expect(listB.status).toBe(200);
    expect(listB.body.data).toEqual([]);

    const cross = await b.api(`/numbering-formats/${fmtA.id}/counters`, {
      method: "PUT",
      body: { periodKey: "2026-12", lastNumber: 1 },
    });
    expect(cross.status).toBe(404);

    const logs = await a.api("/audit-logs?entity=numbering_counter&action=UPDATE");
    expect(logs.status, JSON.stringify(logs.body)).toBe(200);
    expect(logs.body.data.length).toBe(1);
    expect(logs.body.data[0].entityId).toBe(fmtA.id);
    expect(logs.body.data[0].detail).toMatchObject({ prefix: "INV", periodKey: "2026-12", lastNumber: 12 });
    expect(logs.body.data[0].detail.previous).toBeNull();
  });

  it("UI exposes Counter Per Periode controls", async () => {
    const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    expect(html).toContain("Counter Per Periode");
    expect(html).toContain('id="numCounterFormat"');
    expect(html).toContain('id="numCounterBody"');
    expect(html).toContain('id="numCounterSave"');
    expect(html).toContain("/numbering-formats/${id}/counters");
  });
});
