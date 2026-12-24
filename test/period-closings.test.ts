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

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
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

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `p${randomUUID()}@example.com`, password: "secret123", companyName: "Closing Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => list.find((a) => a.code === code)!.id;
  const j = async (date: string, lines: { code: string; debit?: string; credit?: string }[]) => {
    const r = await call("/api/v1/journals", { token, companyId, body: { date, lines } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; number: string };
  };
  const close = (period: string, memo?: string) =>
    call("/api/v1/period-closings", { token, companyId, body: { period, ...(memo !== undefined ? { memo } : {}) } });
  const listClosings = () => call("/api/v1/period-closings", { token, companyId });
  const reopen = (id: string) => call(`/api/v1/period-closings/${id}`, { token, companyId, method: "DELETE" });
  return { token, companyId, acc, j, close, listClosings, reopen };
}

async function janData(s: Awaited<ReturnType<typeof setup>>) {
  await s.j("2026-01-10", [{ code: "1100", debit: "100000" }, { code: "4100", credit: "100000" }]);
  await s.j("2026-01-15", [{ code: "6100", debit: "60000" }, { code: "1100", credit: "60000" }]);
}

async function tb(s: Awaited<ReturnType<typeof setup>>, asOf?: string) {
  const r = await call(`/api/v1/reports/trial-balance${asOf ? `?asOf=${asOf}` : ""}`, { token: s.token, companyId: s.companyId });
  expect(r.status).toBe(200);
  return r.body;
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
  await app?.close();
});

describe("period closings", () => {
  it("GET returns empty rows initially", async () => {
    const s = await setup();
    const r = await s.listClosings();
    expect(r.status).toBe(200);
    expect(r.body.rows).toEqual([]);
  });

  it("closes January: net income 40k, revenue/expense zeroed, 3200 = 40k", async () => {
    const s = await setup();
    await janData(s);
    const c = await s.close("2026-01", "tutup Jan");
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.period).toBe("2026-01");
    expect(c.body.netIncome).toBe("40000.0000");
    expect(c.body.totalRevenue).toBe("100000.0000");
    expect(c.body.totalExpense).toBe("60000.0000");
    expect(c.body.memo).toBe("tutup Jan");
    expect(c.body.journalId).toBeTruthy();
    expect(c.body.journalNumber).toMatch(/^CLOSE-/);

    const jr = await call(`/api/v1/journals/${c.body.journalId}`, { token: s.token, companyId: s.companyId });
    expect(jr.body.source).toBe("CLOSE");
    expect(String(jr.body.date).slice(0, 10)).toBe("2026-01-31");

    const t = await tb(s);
    const rev = t.lines.find((l: any) => l.code === "4100");
    const exp = t.lines.find((l: any) => l.code === "6100");
    const re = t.lines.find((l: any) => l.code === "3200");
    expect(rev.balance).toBe("0.0000");
    expect(exp.balance).toBe("0.0000");
    expect(re.balance).toBe("-40000.0000");
    expect(t.balanced).toBe(true);

    const list = await s.listClosings();
    expect(list.body.rows.length).toBe(1);
    expect(list.body.rows[0].journalNumber).toMatch(/^CLOSE-/);
  });

  it("balance-sheet after closing: retainedEarnings 0, equity 40k, balanced", async () => {
    const s = await setup();
    await janData(s);
    await s.close("2026-01");
    const bs = await call("/api/v1/reports/balance-sheet", { token: s.token, companyId: s.companyId });
    expect(bs.status).toBe(200);
    expect(bs.body.retainedEarnings).toBe("0.0000");
    expect(bs.body.equity).toBe("40000.0000");
    expect(bs.body.balanced).toBe(true);
  });

  it("income-statement excludes CLOSE journal, keeps Jan figures", async () => {
    const s = await setup();
    await janData(s);
    await s.close("2026-01");
    const r = await call("/api/v1/reports/income-statement?from=2026-01-01&to=2026-01-31", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.body.revenue).toBe("100000.0000");
    expect(r.body.expense).toBe("60000.0000");
    expect(r.body.netIncome).toBe("40000.0000");
    const all = await call("/api/v1/reports/income-statement", { token: s.token, companyId: s.companyId });
    expect(all.body.revenue).toBe("100000.0000");
    expect(all.body.expense).toBe("60000.0000");
    expect(all.body.netIncome).toBe("40000.0000");
  });

  it("cogs and gross-profit-by-item unchanged after closing", async () => {
    const s = await setup();
    await janData(s);
    const before = await call("/api/v1/reports/cogs?from=2026-01-01&to=2026-01-31", { token: s.token, companyId: s.companyId });
    const gpBefore = await call("/api/v1/reports/gross-profit-by-item?from=2026-01-01&to=2026-01-31", { token: s.token, companyId: s.companyId });
    await s.close("2026-01");
    const after = await call("/api/v1/reports/cogs?from=2026-01-01&to=2026-01-31", { token: s.token, companyId: s.companyId });
    const gpAfter = await call("/api/v1/reports/gross-profit-by-item?from=2026-01-01&to=2026-01-31", { token: s.token, companyId: s.companyId });
    expect(after.body.revenue).toBe("100000.0000");
    expect(after.body.revenue).toBe(before.body.revenue);
    expect(after.body.cogs).toBe(before.body.cogs);
    expect(after.body.grossProfit).toBe(before.body.grossProfit);
    expect(gpAfter.body.totals).toEqual(gpBefore.body.totals);
  });

  it("rejects same and earlier periods with 409", async () => {
    const s = await setup();
    await janData(s);
    expect((await s.close("2026-01")).status).toBe(201);
    const same = await s.close("2026-01");
    expect(same.status).toBe(409);
    expect(same.body.message).toBe("Period already closed");
    const earlier = await s.close("2025-12");
    expect(earlier.status).toBe(409);
    expect(earlier.body.message).toBe("Period must be after last closed period");
  });

  it("rejects invalid period formats", async () => {
    const s = await setup();
    const a = await s.close("2026-13");
    expect(a.status).toBe(400);
    expect(a.body.message).toBe("Invalid period");
    const b = await s.close("abc");
    expect(b.status).toBe(400);
    expect(b.body.message).toBe("Invalid period");
  });

  it("closes February after January: only Feb net income moved, 3200 cumulative", async () => {
    const s = await setup();
    await janData(s);
    expect((await s.close("2026-01")).status).toBe(201);
    await s.j("2026-02-10", [{ code: "1100", debit: "50000" }, { code: "4100", credit: "50000" }]);
    await s.j("2026-02-20", [{ code: "6200", debit: "20000" }, { code: "1100", credit: "20000" }]);

    const feb = await s.close("2026-02");
    expect(feb.status, JSON.stringify(feb.body)).toBe(201);
    expect(feb.body.netIncome).toBe("30000.0000");
    expect(feb.body.totalRevenue).toBe("50000.0000");
    expect(feb.body.totalExpense).toBe("20000.0000");

    const t = await tb(s);
    expect(t.lines.find((l: any) => l.code === "4100").balance).toBe("0.0000");
    expect(t.lines.find((l: any) => l.code === "6200").balance).toBe("0.0000");
    expect(t.lines.find((l: any) => l.code === "3200").balance).toBe("-70000.0000");
    expect(t.balanced).toBe(true);

    const list = await s.listClosings();
    expect(list.body.rows.map((r: any) => r.period)).toEqual(["2026-02", "2026-01"]);

    const is = await call("/api/v1/reports/income-statement?from=2026-02-01&to=2026-02-28", { token: s.token, companyId: s.companyId });
    expect(is.body.netIncome).toBe("30000.0000");
  });

  it("locks January after closing: Jan posting 409, Feb posting ok", async () => {
    const s = await setup();
    await janData(s);
    await s.close("2026-01");
    const janPost = await call("/api/v1/journals", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-01-15", lines: [{ code: "1100", debit: "10" }, { code: "4100", credit: "10" }] },
    });
    expect(janPost.status).toBe(409);
    expect(janPost.body.message).toBe("Period is closed");
    const febPost = await call("/api/v1/journals", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-02-01", lines: [{ code: "1100", debit: "10" }, { code: "4100", credit: "10" }] },
    });
    expect(febPost.status).toBe(201);
  });

  it("real endpoint in closed January returns 409", async () => {
    const s = await setup();
    await janData(s);
    await s.close("2026-01");
    const inv = await call("/api/v1/sales-invoices", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-01-20", customerName: "A", lines: [{ description: "Barang", qty: "1", unitPrice: "1000" }] },
    });
    expect(inv.status).toBe(409);
    expect(inv.body.message).toBe("Period is closed");
  });

  it("reopen latest: journal void, January posting allowed again, balances restored", async () => {
    const s = await setup();
    await janData(s);
    const c = await s.close("2026-01");
    const r = await s.reopen(c.body.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.deleted).toBe(true);

    const jr = await call(`/api/v1/journals/${c.body.journalId}`, { token: s.token, companyId: s.companyId });
    expect(jr.body.status).toBe("VOID");

    const postJan = await call("/api/v1/journals", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-01-20", lines: [{ code: "1100", debit: "10" }, { code: "4100", credit: "10" }] },
    });
    expect(postJan.status).toBe(201);

    const bs = await call("/api/v1/reports/balance-sheet", { token: s.token, companyId: s.companyId });
    expect(bs.body.retainedEarnings).toBe("40010.0000");
    expect(bs.body.equity).toBe("0.0000");
    expect(bs.body.balanced).toBe(true);
    const t = await tb(s);
    expect(t.lines.find((l: any) => l.code === "3200").balance).toBe("0.0000");
  });

  it("reopen non-latest returns 409", async () => {
    const s = await setup();
    await janData(s);
    const jan = await s.close("2026-01");
    await s.j("2026-02-10", [{ code: "1100", debit: "50000" }, { code: "4100", credit: "50000" }]);
    expect((await s.close("2026-02")).status).toBe(201);
    const r = await s.reopen(jan.body.id);
    expect(r.status).toBe(409);
    expect(r.body.message).toBe("Only the latest closing can be reopened");
  });

  it("reopen unknown id returns 404", async () => {
    const s = await setup();
    const r = await s.reopen(randomUUID());
    expect(r.status).toBe(404);
  });

  it("loss period: 3200 debited, negative net income, balanced", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ code: "1100", debit: "50000" }, { code: "4100", credit: "50000" }]);
    await s.j("2026-01-15", [{ code: "6100", debit: "80000" }, { code: "1100", credit: "80000" }]);
    const c = await s.close("2026-01");
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.netIncome).toBe("-30000.0000");
    expect(c.body.totalRevenue).toBe("50000.0000");
    expect(c.body.totalExpense).toBe("80000.0000");

    const t = await tb(s);
    expect(t.lines.find((l: any) => l.code === "3200").balance).toBe("30000.0000");
    expect(t.lines.find((l: any) => l.code === "4100").balance).toBe("0.0000");
    expect(t.lines.find((l: any) => l.code === "6100").balance).toBe("0.0000");
    expect(t.balanced).toBe(true);
    const bs = await call("/api/v1/reports/balance-sheet", { token: s.token, companyId: s.companyId });
    expect(bs.body.retainedEarnings).toBe("0.0000");
    expect(bs.body.equity).toBe("-30000.0000");
    expect(bs.body.balanced).toBe(true);
  });

  it("missing 3200 account returns 400 Retained earnings account not found", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ code: "1100", debit: "100000" }, { code: "4100", credit: "100000" }]);
    const db = await getDb();
    await db.query(`DELETE FROM accounts WHERE company_id = $1 AND code = '3200'`, [s.companyId]);
    const c = await s.close("2026-01");
    expect(c.status).toBe(400);
    expect(c.body.message).toBe("Retained earnings account not found");
    const list = await s.listClosings();
    expect(list.body.rows.length).toBe(0);
  });
});
