import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";

let app: INestApplication;
let base: string;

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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  acc: (code: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `as${randomUUID()}@example.com`, password: "secret123", companyName: "Accrual Schedule Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  return { token, companyId, acc };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F45 accrual schedules", () => {
  it("creates schedule, generates monthly accruals idempotently, respects endPeriod and clamps day", async () => {
    const s = await setup();
    const expId = s.acc("6900");
    const payId = s.acc("2160");

    const c = await api(s, "/accrual-schedules", {
      expenseAccountId: expId,
      payableAccountId: payId,
      amount: "250000",
      memo: "Sewa kantor",
      dayOfMonth: 31,
      startPeriod: "2026-01",
      endPeriod: "2026-03",
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.number).toBe("ACS-000001");
    expect(c.body.amount).toBe("250000.0000");
    expect(c.body.dayOfMonth).toBe(31);
    expect(c.body.startPeriod).toBe("2026-01");
    expect(c.body.endPeriod).toBe("2026-03");
    expect(c.body.isActive).toBe(true);
    expect(c.body.lastGeneratedPeriod).toBeNull();
    expect(c.body.nextPeriod).toBe("2026-01");
    expect(c.body.expenseAccountCode).toBe("6900");
    expect(c.body.payableAccountCode).toBe("2160");

    // through sebelum startPeriod -> tidak generate
    const r0 = await api(s, "/accruals/run-due", { through: "2025-12" });
    expect(r0.status, JSON.stringify(r0.body)).toBe(200);
    expect(r0.body.generated).toBe(0);

    // generate Jan..Mar, tanggal diklem ke akhir bulan (Feb 28, Mar 31)
    const r1 = await api(s, "/accruals/run-due", { through: "2026-05" });
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.generated).toBe(3);
    const rows = r1.body.data as { period: string; date: string; number: string; journalNumber: string; amount: string }[];
    expect(rows.map((x) => x.period)).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(rows.map((x) => x.date)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    expect(rows[0].amount).toBe("250000.0000");
    expect(rows[0].number).toBe("ACC-000001");
    expect(rows[0].journalNumber).toMatch(/^ACCR-\d{6}$/);

    // idempotent: run lagi -> 0
    const r2 = await api(s, "/accruals/run-due", { through: "2026-05" });
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
    expect(r2.body.generated).toBe(0);

    const list = await api(s, "/accrual-schedules");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].lastGeneratedPeriod).toBe("2026-03");
    expect(list.body.data[0].nextPeriod).toBe("2026-04");

    const accr = await api(s, "/accruals");
    expect(accr.status).toBe(200);
    expect(accr.body.data.length).toBe(3);
    const dates = (accr.body.data as { date: string; memo: string; status: string }[]).map((a) => a.date).sort();
    expect(dates).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    expect(accr.body.data[0].memo).toContain("Sewa kantor 2026-");

    // Validasi
    const badDay = await api(s, "/accrual-schedules", {
      expenseAccountId: expId, amount: "1000", startPeriod: "2026-01", dayOfMonth: 32,
    });
    expect(badDay.status).toBe(400);
    const badPeriod = await api(s, "/accrual-schedules", {
      expenseAccountId: expId, amount: "1000", startPeriod: "2026-13",
    });
    expect(badPeriod.status).toBe(400);
    const badEnd = await api(s, "/accrual-schedules", {
      expenseAccountId: expId, amount: "1000", startPeriod: "2026-03", endPeriod: "2026-02",
    });
    expect(badEnd.status).toBe(400);
    const badThrough = await api(s, "/accruals/run-due", { through: "xx" });
    expect(badThrough.status).toBe(400);
    const nonExp = await api(s, "/accrual-schedules", {
      expenseAccountId: payId, amount: "1000", startPeriod: "2026-01",
    });
    expect(nonExp.status).toBe(400);

    // Update: nonaktifkan -> run tidak generate
    const u = await api(s, `/accrual-schedules/${c.body.id}`, { isActive: false }, "PUT");
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    expect(u.body.isActive).toBe(false);
    const r3 = await api(s, "/accruals/run-due", { through: "2026-06" });
    expect(r3.body.generated).toBe(0);

    // Delete
    const d = await api(s, `/accrual-schedules/${c.body.id}`, undefined, "DELETE");
    expect(d.status).toBe(200);
    expect(d.body.deleted).toBe(true);
    const list2 = await api(s, "/accrual-schedules");
    expect(list2.body.data.length).toBe(0);
    const del2 = await api(s, `/accrual-schedules/${c.body.id}`, undefined, "DELETE");
    expect(del2.status).toBe(404);
  });
});
