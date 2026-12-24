import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { hashToken } from "../src/auth/auth.service.js";

let app: INestApplication;
let base: string;

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Aset Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

function assetBody(over: Record<string, unknown> = {}) {
  return {
    name: "Mesin",
    acquisitionDate: "2026-01-15",
    cost: "12000000",
    salvageValue: "0",
    usefulLifeMonths: 12,
    method: "SL",
    ...over,
  };
}

async function createAsset(s: Ctx, over: Record<string, unknown> = {}) {
  const r = await api(s, "/fixed-assets", assetBody(over));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function journalBySource(s: Ctx, source: string) {
  const list = await api(s, "/journals?limit=500");
  expect(list.status).toBe(200);
  const j = (list.body.data as { id: string; source: string }[]).filter((x) => x.source === source);
  if (!j.length) return null;
  const d = await api(s, `/journals/${j[j.length - 1].id}`);
  expect(d.status).toBe(200);
  return d.body as {
    id: string;
    number: string;
    source: string;
    lines: { code: string; debit: string; credit: string }[];
  };
}

function lineAmount(j: { lines: { code: string; debit: string; credit: string }[] }, code: string, side: "D" | "C") {
  return j.lines.filter((l) => l.code === code).reduce((acc, l) => acc + Number(side === "D" ? l.debit : l.credit), 0);
}

async function balance(s: Ctx, code: string) {
  const tb = await api(s, "/reports/trial-balance");
  expect(tb.status).toBe(200);
  const rows = (tb.body.lines ?? []) as { code: string; balance: string }[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

async function viewerToken(s: Ctx) {
  const db = await getDb();
  const email = `viewer${randomUUID()}@example.com`;
  const userId = randomUUID();
  await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
  await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [s.companyId, userId]);
  const token = "viewer-" + randomUUID();
  await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [
    randomUUID(),
    userId,
    hashToken(token),
  ]);
  return token;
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

describe("F7 fixed assets", () => {
  it("register seeds accounts 1500, 1510, 6300", async () => {
    const s = await setup();
    const acc = await api(s, "/accounts");
    expect(acc.status).toBe(200);
    const list = (acc.body.data ?? acc.body) as { code: string }[];
    for (const code of ["1500", "1510", "6300"]) expect(list.some((a) => a.code === code)).toBe(true);
  });

  it("create asset FA-000001 posts Dr 1500 / Cr 1110 and book_value = cost", async () => {
    const s = await setup();
    const r = await api(s, "/fixed-assets", assetBody());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("FA-000001");
    expect(r.body.status).toBe("ACTIVE");
    const j = await journalBySource(s, "FA-000001");
    expect(j).not.toBeNull();
    expect(lineAmount(j!, "1500", "D")).toBe(12000000);
    expect(lineAmount(j!, "1110", "C")).toBe(12000000);
    const list = await api(s, "/fixed-assets");
    expect(list.body.data.length).toBe(1);
    expect(Number(list.body.data[0].book_value)).toBe(12000000);
    expect(Number(list.body.data[0].accumulated_depreciation)).toBe(0);
  });

  it("validates create input", async () => {
    const s = await setup();
    expect((await api(s, "/fixed-assets", assetBody({ cost: "0" }))).status).toBe(400);
    expect((await api(s, "/fixed-assets", assetBody({ salvageValue: "12000000" }))).status).toBe(400);
    expect((await api(s, "/fixed-assets", assetBody({ salvageValue: "-1" }))).status).toBe(400);
    expect((await api(s, "/fixed-assets", assetBody({ usefulLifeMonths: 0 }))).status).toBe(400);
    expect((await api(s, "/fixed-assets", assetBody({ method: "XYZ" }))).status).toBe(400);
    expect((await api(s, "/fixed-assets", assetBody({ name: "" }))).status).toBe(400);
    expect((await api(s, "/fixed-assets", assetBody({ acquisitionDate: "2026-13-40" }))).status).toBe(400);
    expect((await api(s, "/fixed-assets", assetBody({ assetAccountId: randomUUID() }))).status).toBe(404);
  });

  it("SL 12.000.000 life 12, run 2026-03-01 after acquisition 2026-01-15 → 3 months", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const run = await api(s, "/depreciation-runs", { date: "2026-03-01" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body.number).toBe("DEP-000001");
    expect(run.body.lines.length).toBe(1);
    expect(run.body.lines[0].months).toBe(3);
    expect(Number(run.body.lines[0].amount)).toBe(3000000);
    const j = await journalBySource(s, "DEP-000001");
    expect(lineAmount(j!, "6300", "D")).toBe(3000000);
    expect(lineAmount(j!, "1510", "C")).toBe(3000000);
    const detail = await api(s, `/fixed-assets/${fa.id}`);
    expect(Number(detail.body.book_value)).toBe(9000000);
    expect(detail.body.months_depreciated).toBe(3);
    expect(detail.body.history.length).toBe(1);
    const list = await api(s, "/fixed-assets");
    expect(Number(list.body.data[0].accumulated_depreciation)).toBe(3000000);
  });

  it("SL non-integer cost 1.000.000 life 3 rounds to 0.0001 and totals exactly", async () => {
    const s = await setup();
    const fa = await createAsset(s, { cost: "1000000", usefulLifeMonths: 3, acquisitionDate: "2026-01-15" });
    const months: number[] = [];
    for (const date of ["2026-01-31", "2026-02-28", "2026-03-31"]) {
      const run = await api(s, "/depreciation-runs", { date });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      months.push(Number(run.body.lines[0].amount));
    }
    expect(months).toEqual([333333.3333, 333333.3333, 333333.3334]);
    expect(months.reduce((a, b) => a + b, 0)).toBeCloseTo(1000000, 4);
    const detail = await api(s, `/fixed-assets/${fa.id}`);
    expect(Number(detail.body.accumulated_depreciation)).toBeCloseTo(1000000, 4);
    expect(Number(detail.body.book_value)).toBeCloseTo(0, 4);
  });

  it("DDB first month is 4.000.000 for cost 120.000.000 life 60", async () => {
    const s = await setup();
    await createAsset(s, { cost: "120000000", usefulLifeMonths: 60, method: "DDB" });
    const run = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(Number(run.body.lines[0].amount)).toBe(4000000);
  });

  it("SYD first month is 1.200.000 for cost 7.800.000 life 12", async () => {
    const s = await setup();
    await createAsset(s, { cost: "7800000", usefulLifeMonths: 12, method: "SYD" });
    const run = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(Number(run.body.lines[0].amount)).toBe(1200000);
  });

  it("run before acquisition and same month twice return 400", async () => {
    const s = await setup();
    await createAsset(s, { acquisitionDate: "2026-03-15" });
    const before = await api(s, "/depreciation-runs", { date: "2026-02-01" });
    expect(before.status).toBe(400);
    const first = await api(s, "/depreciation-runs", { date: "2026-03-31" });
    expect(first.status).toBe(201);
    expect(first.body.lines[0].months).toBe(1);
    const second = await api(s, "/depreciation-runs", { date: "2026-03-15" });
    expect(second.status).toBe(400);
  });

  it("void depreciation run reverses journal and restores months", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const run = await api(s, "/depreciation-runs", { date: "2026-03-01" });
    expect(run.status).toBe(201);
    expect(await balance(s, "6300")).toBe(3000000);
    expect(await balance(s, "1510")).toBe(-3000000);
    const v = await api(s, `/depreciation-runs/${run.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(await balance(s, "6300")).toBe(0);
    expect(await balance(s, "1510")).toBe(0);
    const detail = await api(s, `/fixed-assets/${fa.id}`);
    expect(detail.body.months_depreciated).toBe(0);
    const v2 = await api(s, `/depreciation-runs/${run.body.id}/void`, {});
    expect(v2.status).toBe(400);
  });

  it("dispose with gain: 3.000.000 accum, 9.000.000 NBV, 10.000.000 proceeds → gain 1.000.000", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const run = await api(s, "/depreciation-runs", { date: "2026-03-01" });
    expect(run.status).toBe(201);
    const d = await api(s, `/fixed-assets/${fa.id}/dispose`, { date: "2026-04-01", proceeds: "10000000" });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect(Number(d.body.disposal_gain_loss)).toBe(1000000);
    const dj = await api(s, `/journals/${d.body.journal_id}`);
    expect(dj.status).toBe(200);
    const j = dj.body as { lines: { code: string; debit: string; credit: string }[] };
    expect(lineAmount(j, "1110", "D")).toBe(10000000);
    expect(lineAmount(j, "1510", "D")).toBe(3000000);
    expect(lineAmount(j, "1500", "C")).toBe(12000000);
    expect(lineAmount(j, "4200", "C")).toBe(1000000);
    const detail = await api(s, `/fixed-assets/${fa.id}`);
    expect(detail.body.status).toBe("DISPOSED");
    const again = await api(s, `/fixed-assets/${fa.id}/dispose`, { date: "2026-04-02", proceeds: "0" });
    expect(again.status).toBe(400);
    const jl = await api(s, `/fixed-assets/${fa.id}`);
    expect(jl.body.status).toBe("DISPOSED");
  });

  it("dispose with loss posts to 6900", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    await api(s, "/depreciation-runs", { date: "2026-03-01" });
    const d = await api(s, `/fixed-assets/${fa.id}/dispose`, { date: "2026-04-01", proceeds: "8000000" });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect(Number(d.body.disposal_gain_loss)).toBe(-1000000);
    expect(await balance(s, "6900")).toBe(1000000);
  });

  it("DISPOSED asset is excluded from later runs", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const other = await createAsset(s, { name: "Mesin 2" });
    await api(s, "/depreciation-runs", { date: "2026-02-01" });
    await api(s, `/fixed-assets/${fa.id}/dispose`, { date: "2026-02-15", proceeds: "0" });
    const run = await api(s, "/depreciation-runs", { date: "2026-03-01" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body.lines.length).toBe(1);
    expect(run.body.lines[0].asset_id).toBe(other.id);
  });

  it("void asset allowed before depreciation, blocked after", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const v = await api(s, `/fixed-assets/${fa.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(await balance(s, "1500")).toBe(0);
    const fa2 = await createAsset(s, { name: "Mesin 2" });
    await api(s, "/depreciation-runs", { date: "2026-03-01" });
    const v2 = await api(s, `/fixed-assets/${fa2.id}/void`, {});
    expect(v2.status).toBe(400);
  });

  it("void asset blocked after disposal", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    await api(s, `/fixed-assets/${fa.id}/dispose`, { date: "2026-02-01", proceeds: "0" });
    const v = await api(s, `/fixed-assets/${fa.id}/void`, {});
    expect(v.status).toBe(400);
  });

  it("viewer cannot POST fixed asset endpoints", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const vt = await viewerToken(s);
    const calls: [string, unknown][] = [
      ["/fixed-assets", assetBody()],
      ["/depreciation-runs", { date: "2026-03-01" }],
      [`/fixed-assets/${fa.id}/void`, {}],
    ];
    for (const [path, body] of calls) {
      const r = await call(`/api/v1${path}`, { token: vt, companyId: s.companyId, body });
      expect(r.status).toBe(403);
    }
  });

  it("unknown asset id returns 404 on detail", async () => {
    const s = await setup();
    const r = await api(s, `/fixed-assets/${randomUUID()}`);
    expect(r.status).toBe(404);
  });

  it("assetIds filter limits depreciation run to given assets", async () => {
    const s = await setup();
    const a = await createAsset(s);
    const b = await createAsset(s, { name: "Mesin B" });
    const run = await api(s, "/depreciation-runs", { date: "2026-03-01", assetIds: [a.id], memo: "khusus" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body.lines.length).toBe(1);
    expect(run.body.lines[0].asset_id).toBe(a.id);
    const da = await api(s, `/fixed-assets/${a.id}`);
    const db = await api(s, `/fixed-assets/${b.id}`);
    expect(da.body.months_depreciated).toBe(3);
    expect(db.body.months_depreciated).toBe(0);
  });

  it("dispose with zero accumulated and no proceeds posts loss to 6900", async () => {
    const s = await setup();
    const fa = await createAsset(s, { cost: "5000000", usefulLifeMonths: 12 });
    const d = await api(s, `/fixed-assets/${fa.id}/dispose`, { date: "2026-02-01", proceeds: "0" });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect(Number(d.body.disposal_gain_loss)).toBe(-5000000);
    expect(await balance(s, "1500")).toBe(0);
    expect(await balance(s, "6900")).toBe(5000000);
  });

  it("void run blocked after asset disposal", async () => {
    const s = await setup();
    const fa = await createAsset(s);
    const run = await api(s, "/depreciation-runs", { date: "2026-03-01" });
    expect(run.status).toBe(201);
    await api(s, `/fixed-assets/${fa.id}/dispose`, { date: "2026-04-01", proceeds: "0" });
    const v = await api(s, `/depreciation-runs/${run.body.id}/void`, {});
    expect(v.status).toBe(400);
  });
});
