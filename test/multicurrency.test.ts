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
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Valas Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function defaultBankId(s: Ctx): Promise<string> {
  const r = await api(s, "/bank-accounts");
  expect(r.status).toBe(200);
  const bank = (r.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank");
  expect(bank).toBeTruthy();
  return bank!.id;
}

async function makeFxAccount(s: Ctx, currencyCode = "USD") {
  const bankAccountId = await defaultBankId(s);
  const r = await api(s, "/fx-accounts", { bankAccountId, currencyCode });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; bank_account_id: string; currency_code: string };
}

async function addRate(s: Ctx, currencyCode: string, date: string, rate: string | number) {
  const r = await api(s, "/currencies/rates", { currencyCode, date, rate });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function fxTx(s: Ctx, fxAccountId: string, over: Record<string, unknown> = {}) {
  return api(s, "/fx-transactions", {
    fxAccountId,
    date: "2026-01-10",
    type: "IN",
    qty: "100",
    rate: "16000",
    counterAccountCode: "3100",
    ...over,
  });
}

async function fxAccountRow(s: Ctx, id: string) {
  const r = await api(s, "/fx-accounts");
  expect(r.status).toBe(200);
  return (r.body.data as Record<string, any>[]).find((a) => a.id === id)!;
}

async function journalBySource(s: Ctx, source: string) {
  const list = await api(s, "/journals?limit=500");
  expect(list.status).toBe(200);
  const j = (list.body.data as { id: string; source: string; number: string }[]).filter(
    (x) => x.source === source || x.number === source,
  );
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

describe("F8 currencies", () => {
  it("GET /currencies includes IDR, USD, CNY", async () => {
    const s = await setup();
    const r = await api(s, "/currencies");
    expect(r.status).toBe(200);
    const codes = (r.body.data as { code: string }[]).map((c) => c.code);
    expect(codes).toEqual(expect.arrayContaining(["IDR", "USD", "CNY"]));
  });

  it("POST /currencies/rates upserts rate", async () => {
    const s = await setup();
    const r = await addRate(s, "USD", "2026-01-01", 16000);
    expect(r.currency_code).toBe("USD");
    expect(Number(r.rate)).toBe(16000);
    const upd = await addRate(s, "USD", "2026-01-01", 16200);
    expect(Number(upd.rate)).toBe(16200);
    const list = await api(s, "/currencies/rates?currencyCode=USD");
    expect(list.body.data.length).toBe(1);
  });

  it("rejects rate 0, base currency IDR, unknown currency", async () => {
    const s = await setup();
    const zero = await api(s, "/currencies/rates", { currencyCode: "USD", date: "2026-01-01", rate: 0 });
    expect(zero.status).toBe(400);
    const idr = await api(s, "/currencies/rates", { currencyCode: "IDR", date: "2026-01-01", rate: 1 });
    expect(idr.status).toBe(400);
    expect(idr.body.message).toContain("Base currency rate not allowed");
    const xxx = await api(s, "/currencies/rates", { currencyCode: "XXX", date: "2026-01-01", rate: 1 });
    expect(xxx.status).toBe(404);
  });

  it("GET rates sorted date desc", async () => {
    const s = await setup();
    await addRate(s, "USD", "2026-01-01", 16000);
    await addRate(s, "USD", "2026-01-15", 16100);
    await addRate(s, "USD", "2026-01-10", 16050);
    const r = await api(s, "/currencies/rates?currencyCode=USD");
    const dates = (r.body.data as { date: string }[]).map((x) => String(x.date).slice(0, 10));
    expect(dates).toEqual(["2026-01-15", "2026-01-10", "2026-01-01"]);
  });
});

describe("F8 fx accounts", () => {
  it("creates USD fx account; rejects IDR; rejects duplicate", async () => {
    const s = await setup();
    const bankAccountId = await defaultBankId(s);
    const idr = await api(s, "/fx-accounts", { bankAccountId, currencyCode: "IDR" });
    expect(idr.status).toBe(400);
    const ok = await api(s, "/fx-accounts", { bankAccountId, currencyCode: "USD" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.currency_code).toBe("USD");
    const dup = await api(s, "/fx-accounts", { bankAccountId, currencyCode: "CNY" });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toContain("Bank account already has currency");
  });
});

describe("F8 validation edges", () => {
  it("rejects invalid rate date and unknown fx account", async () => {
    const s = await setup();
    const badDate = await api(s, "/currencies/rates", { currencyCode: "USD", date: "2026-13-40", rate: 16000 });
    expect(badDate.status).toBe(400);
    const fx = await makeFxAccount(s);
    const missing = await fxTx(s, randomUUID());
    expect(missing.status).toBe(404);
    const badType = await fxTx(s, fx.id, { type: "SIDEWAYS" });
    expect(badType.status).toBe(400);
    const investor = await api(s, "/marketplace-payouts", {
      date: "2026-02-05", channel: "SHOPEE", bankAccountId: randomUUID(), grossAmount: "1000",
    });
    expect(investor.status).toBe(404);
  });

  it("viewer cannot POST fx transactions or rates", async () => {
    const s = await setup();
    const token = await viewerToken(s);
    const rate = await call("/api/v1/currencies/rates", {
      token, companyId: s.companyId, body: { currencyCode: "USD", date: "2026-01-01", rate: 16000 },
    });
    expect(rate.status).toBe(403);
    const tx = await call("/api/v1/fx-transactions", {
      token, companyId: s.companyId, body: { fxAccountId: randomUUID(), date: "2026-01-01", type: "IN", qty: "1" },
    });
    expect(tx.status).toBe(403);
  });
});

describe("F8 fx transactions", () => {
  it("FX IN 100 @16000 posts Dr bank GL / Cr counter", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    const r = await fxTx(s, fx.id);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("FX-000001");
    expect(Number(r.body.amount)).toBe(1600000);
    const row = await fxAccountRow(s, fx.id);
    expect(Number(row.qty)).toBe(100);
    expect(Number(row.book_value)).toBe(1600000);
    const j = await journalBySource(s, "FX-000001");
    expect(j).not.toBeNull();
    expect(lineAmount(j!, "1110", "D")).toBe(1600000);
    expect(lineAmount(j!, "3100", "C")).toBe(1600000);
  });

  it("FX IN without rate uses latest rate on/before date; missing rate gives 400", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    const noRate = await fxTx(s, fx.id, { rate: undefined, date: "2026-01-10" });
    expect(noRate.status).toBe(400);
    await addRate(s, "USD", "2026-01-05", 16000);
    const r = await fxTx(s, fx.id, { rate: undefined, qty: "10", date: "2026-01-10" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(Number(r.body.amount)).toBe(160000);
    expect(Number(r.body.rate)).toBe(16000);
  });

  it("FX OUT 40 @16500 posts Dr counter / Cr bank; qty 60", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    await fxTx(s, fx.id);
    const out = await fxTx(s, fx.id, { type: "OUT", qty: "40", rate: "16500", date: "2026-01-12" });
    expect(out.status, JSON.stringify(out.body)).toBe(201);
    expect(Number(out.body.amount)).toBe(660000);
    expect(out.body.number).toBe("FX-000002");
    const j = await journalBySource(s, "FX-000002");
    expect(lineAmount(j!, "3100", "D")).toBe(660000);
    expect(lineAmount(j!, "1110", "C")).toBe(660000);
    const row = await fxAccountRow(s, fx.id);
    expect(Number(row.qty)).toBe(60);
    expect(Number(row.book_value)).toBe(940000);
  });

  it("FX OUT exceeding balance rejected", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    await fxTx(s, fx.id);
    const out = await fxTx(s, fx.id, { type: "OUT", qty: "999" });
    expect(out.status).toBe(400);
    expect(out.body.message).toContain("Insufficient");
  });

  it("void OUT restores qty; void IN causing negative rejected", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    const first = await fxTx(s, fx.id);
    const out = await fxTx(s, fx.id, { type: "OUT", qty: "40", rate: "16500", date: "2026-01-12" });
    const voidIn = await api(s, `/fx-transactions/${first.body.id}/void`, {});
    expect(voidIn.status).toBe(400);
    expect(voidIn.body.message).toContain("negative balance");
    const voidOut = await api(s, `/fx-transactions/${out.body.id}/void`, {});
    expect(voidOut.status, JSON.stringify(voidOut.body)).toBe(201);
    expect(voidOut.body.status).toBe("VOID");
    const row = await fxAccountRow(s, fx.id);
    expect(Number(row.qty)).toBe(100);
    const j = await journalBySource(s, voidOut.body.reversalNumber);
    expect(lineAmount(j!, "1110", "D")).toBe(660000);
    expect(lineAmount(j!, "3100", "C")).toBe(660000);
  });
});

describe("F8 fx revaluation", () => {
  it("gain revaluation posts Dr bank GL / Cr 4200, lines stored, same date rejected", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    await fxTx(s, fx.id);
    await addRate(s, "USD", "2026-01-31", 17000);
    const rv = await api(s, "/fx-revaluations", { date: "2026-01-31" });
    expect(rv.status, JSON.stringify(rv.body)).toBe(201);
    expect(rv.body.number).toBe("FXR-000001");
    expect(Number(rv.body.lines[0].revalued_value)).toBe(1700000);
    expect(Number(rv.body.lines[0].diff)).toBe(100000);
    const g = await api(s, `/fx-revaluations/${rv.body.id}`);
    expect(g.status).toBe(200);
    expect(g.body.lines.length).toBe(1);
    const j = await journalBySource(s, "FXR-000001");
    expect(lineAmount(j!, "1110", "D")).toBe(100000);
    expect(lineAmount(j!, "4200", "C")).toBe(100000);
    const dup = await api(s, "/fx-revaluations", { date: "2026-01-31" });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toContain("already exists");
    const row = await fxAccountRow(s, fx.id);
    expect(Number(row.book_value)).toBe(1700000);
  });

  it("loss revaluation posts Dr 6900 / Cr bank GL", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    await fxTx(s, fx.id);
    await addRate(s, "USD", "2026-01-31", 17000);
    const g = await api(s, "/fx-revaluations", { date: "2026-01-31" });
    expect(g.status).toBe(201);
    await addRate(s, "USD", "2026-02-28", 15000);
    const loss = await api(s, "/fx-revaluations", { date: "2026-02-28" });
    expect(loss.status, JSON.stringify(loss.body)).toBe(201);
    expect(loss.body.number).toBe("FXR-000002");
    expect(Number(loss.body.lines[0].book_value)).toBe(1700000);
    expect(Number(loss.body.lines[0].diff)).toBe(-200000);
    const j = await journalBySource(s, "FXR-000002");
    expect(lineAmount(j!, "6900", "D")).toBe(200000);
    expect(lineAmount(j!, "1110", "C")).toBe(200000);
    expect(await balance(s, "4200")).toBe(-100000);
    expect(await balance(s, "6900")).toBe(200000);
  });

  it("no difference rejected", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    await fxTx(s, fx.id);
    await addRate(s, "USD", "2026-01-31", 16000);
    const rv = await api(s, "/fx-revaluations", { date: "2026-01-31" });
    expect(rv.status).toBe(400);
    expect(rv.body.message).toContain("No revaluation difference");
  });

  it("void revaluation reverses journal and restores 4200/6900", async () => {
    const s = await setup();
    const fx = await makeFxAccount(s);
    await fxTx(s, fx.id);
    await addRate(s, "USD", "2026-01-31", 17000);
    const rv = await api(s, "/fx-revaluations", { date: "2026-01-31" });
    expect(rv.status).toBe(201);
    expect(await balance(s, "4200")).toBe(-100000);
    const v = await api(s, `/fx-revaluations/${rv.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe("VOID");
    const rev = await journalBySource(s, v.body.reversalNumber);
    expect(lineAmount(rev!, "4200", "D")).toBe(100000);
    expect(lineAmount(rev!, "1110", "C")).toBe(100000);
    expect(await balance(s, "4200")).toBe(0);
    const row = await fxAccountRow(s, fx.id);
    expect(Number(row.book_value)).toBe(1600000);
  });
});

describe("F8 marketplace payouts", () => {
  async function payout(s: Ctx, over: Record<string, unknown> = {}) {
    const bankAccountId = await defaultBankId(s);
    return api(s, "/marketplace-payouts", {
      date: "2026-02-05",
      channel: "SHOPEE",
      bankAccountId,
      grossAmount: "10000000",
      feeAmount: "500000",
      ...over,
    });
  }

  it("creates MPY payout with net, fee journal, and appears in list", async () => {
    const s = await setup();
    const r = await payout(s);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("MPY-000001");
    expect(Number(r.body.net_amount)).toBe(9500000);
    expect(r.body.journalNumber).toMatch(/^MPY-000001/);
    const j = await journalBySource(s, "MPY-000001");
    expect(lineAmount(j!, "1110", "D")).toBe(9500000);
    expect(lineAmount(j!, "5230", "D")).toBe(500000);
    expect(lineAmount(j!, "1200", "C")).toBe(10000000);
    const list = await api(s, "/marketplace-payouts");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].channel).toBe("SHOPEE");
    expect(Number(list.body.data[0].net_amount)).toBe(9500000);
  });

  it("fee 0 allowed; fee = gross rejected; invalid channel rejected; gross 0 rejected", async () => {
    const s = await setup();
    const zeroFee = await payout(s, { feeAmount: "0" });
    expect(zeroFee.status, JSON.stringify(zeroFee.body)).toBe(201);
    expect(Number(zeroFee.body.net_amount)).toBe(10000000);
    const feeEq = await payout(s, { feeAmount: "10000000" });
    expect(feeEq.status).toBe(400);
    expect(feeEq.body.message).toContain("Fee must be less than gross amount");
    const badChannel = await payout(s, { channel: "X" });
    expect(badChannel.status).toBe(400);
    expect(badChannel.body.message).toContain("Invalid channel");
    const zeroGross = await payout(s, { grossAmount: "0" });
    expect(zeroGross.status).toBe(400);
  });

  it("void payout reverses journal", async () => {
    const s = await setup();
    const r = await payout(s);
    expect(r.status).toBe(201);
    const v = await api(s, `/marketplace-payouts/${r.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe("VOID");
    const rev = await journalBySource(s, v.body.reversalNumber);
    expect(lineAmount(rev!, "1110", "C")).toBe(9500000);
    expect(lineAmount(rev!, "5230", "C")).toBe(500000);
    expect(lineAmount(rev!, "1200", "D")).toBe(10000000);
  });

  it("viewer cannot POST marketplace payouts", async () => {
    const s = await setup();
    const token = await viewerToken(s);
    const bankAccountId = await defaultBankId(s);
    const r = await call("/api/v1/marketplace-payouts", {
      token,
      companyId: s.companyId,
      body: { date: "2026-02-05", channel: "SHOPEE", bankAccountId, grossAmount: "1000", feeAmount: "0" },
    });
    expect(r.status).toBe(403);
  });
});
