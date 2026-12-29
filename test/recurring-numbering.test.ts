import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { addPeriod } from "../src/ledger/recurring.service.js";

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
  userId: string;
  acc: (code: string) => string;
  api: (path: string, opts?: { body?: unknown; method?: string }) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `rn${randomUUID()}@example.com`, password: "secret123", companyName: "Recurring Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const userId = reg.body.user.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  return { token, companyId, userId, acc, api };
}

function balancedLines(s: Ctx, amount = "100000") {
  return [
    { accountId: s.acc("6100"), debit: amount },
    { accountId: s.acc("1110"), credit: amount },
  ];
}

async function postJournalApi(s: Ctx, date: string, source?: string, amount = "100000") {
  const r = await s.api("/journals", {
    body: {
      date,
      source,
      lines: [
        { code: "6100", debit: amount },
        { code: "1110", credit: amount },
      ],
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function createFormat(
  s: Ctx,
  over: { prefix?: string; name?: string; pattern?: string; resetPeriod?: string } = {},
) {
  return s.api("/numbering-formats", {
    body: {
      prefix: "INV",
      name: "Invoice",
      pattern: "{PREFIX}/{YYYY}{MM}/{SEQ:4}",
      resetPeriod: "MONTHLY",
      ...over,
    },
  });
}

async function createRecurring(s: Ctx, over: Record<string, unknown> = {}) {
  const r = await s.api("/recurring-transactions", {
    body: {
      name: "Biaya Sewa",
      frequency: "MONTHLY",
      startDate: "2026-01-31",
      lines: balancedLines(s),
      ...over,
    },
  });
  return r;
}

async function createRecurringOk(s: Ctx, over: Record<string, unknown> = {}) {
  const r = await createRecurring(s, over);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

async function makeItemAndWarehouse(s: Ctx, code = "BRG-001", name = "Barang A") {
  const item = await s.api("/items", {
    body: { code, name, unit: "PCS", sellingPrice: "5000" },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  const wh = await s.api("/warehouses", { body: { name: "Gudang Utama" } });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  return { item: item.body as { id: string }, warehouse: wh.body as { id: string } };
}

async function insertItemMovement(
  s: Ctx,
  itemId: string,
  warehouseId: string,
  type: "IN" | "OUT" | "ADJUSTMENT",
  qty: string,
  date = "2026-01-10",
) {
  const db = await getDb();
  await db.query(
    `INSERT INTO item_movements
       (id, company_id, item_id, warehouse_id, type, date, qty, unit_cost, amount, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [randomUUID(), s.companyId, itemId, warehouseId, type, date, qty, "1000", "3000", "test"],
  );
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

describe("flexible numbering", () => {
  it("POST /numbering-formats creates format with default resetPeriod YEARLY and GET lists it", async () => {
    const s = await setup();
    const r = await s.api("/numbering-formats", {
      body: { prefix: "INV", name: "Invoice", pattern: "{PREFIX}/{YYYY}{MM}/{SEQ:4}" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.prefix).toBe("INV");
    expect(r.body.name).toBe("Invoice");
    expect(r.body.pattern).toBe("{PREFIX}/{YYYY}{MM}/{SEQ:4}");
    expect(r.body.resetPeriod).toBe("YEARLY");
    expect(r.body.isActive).toBe(true);
    expect(r.body.id).toBeTruthy();
    expect(r.body.createdAt).toBeTruthy();

    const list = await s.api("/numbering-formats");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].id).toBe(r.body.id);
  });

  it("duplicate prefix returns 409 Prefix already exists", async () => {
    const s = await setup();
    expect((await createFormat(s)).status).toBe(201);
    const dup = await createFormat(s, { pattern: "{PREFIX}-{SEQ}" });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Prefix already exists");
  });

  it("invalid prefix, pattern, resetPeriod return 400 with exact messages", async () => {
    const s = await setup();
    const badPrefix = await createFormat(s, { prefix: "inv" });
    expect(badPrefix.status).toBe(400);
    expect(badPrefix.body.message).toBe("Invalid prefix");
    const tooLong = await createFormat(s, { prefix: "ABCDEFGHIJK" });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.message).toBe("Invalid prefix");

    const badPattern = await createFormat(s, { pattern: "{PREFIX}/{SEQ:0}" });
    expect(badPattern.status).toBe(400);
    expect(badPattern.body.message).toBe("Invalid numbering pattern");
    const badToken = await createFormat(s, { pattern: "{PREFIX}/{BOGUS}" });
    expect(badToken.status).toBe(400);
    expect(badToken.body.message).toBe("Invalid numbering pattern");
    const tooMany = await createFormat(s, { pattern: "{SEQ:11}" });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.message).toBe("Invalid numbering pattern");

    const badReset = await createFormat(s, { resetPeriod: "WEEKLY" });
    expect(badReset.status).toBe(400);
    expect(badReset.body.message).toBe("Invalid reset period");
  });

  it("pattern resolves PREFIX/YYYY/YY/MM/DD/ROMAN/SEQ/SEQ:n tokens", async () => {
    const s = await setup();
    const fmt = await createFormat(s, {
      prefix: "TKN",
      pattern: "{PREFIX}-{YYYY}-{YY}-{MM}-{DD}-{ROMAN}-{SEQ}-{SEQ:4}",
      resetPeriod: "NONE",
    });
    expect(fmt.status).toBe(201);
    const j = await postJournalApi(s, "2026-12-24", "TKN");
    expect(j.number).toBe("TKN-2026-26-12-24-XII-1-0001");
  });

  it("MONTHLY reset restarts sequence in Jan 2027", async () => {
    const s = await setup();
    await createFormat(s, { prefix: "INV", pattern: "{PREFIX}/{YYYY}{MM}/{SEQ:4}", resetPeriod: "MONTHLY" });
    expect((await postJournalApi(s, "2026-12-05", "INV")).number).toBe("INV/202612/0001");
    expect((await postJournalApi(s, "2026-12-10", "INV")).number).toBe("INV/202612/0002");
    expect((await postJournalApi(s, "2027-01-02", "INV")).number).toBe("INV/202701/0001");
    expect((await postJournalApi(s, "2027-01-20", "INV")).number).toBe("INV/202701/0002");
  });

  it("NONE reset keeps counter running across months and years", async () => {
    const s = await setup();
    await createFormat(s, { prefix: "INV", pattern: "{PREFIX}/{YY}/{SEQ:3}", resetPeriod: "NONE" });
    expect((await postJournalApi(s, "2026-12-01", "INV")).number).toBe("INV/26/001");
    expect((await postJournalApi(s, "2028-05-01", "INV")).number).toBe("INV/28/002");
    expect((await postJournalApi(s, "2030-01-01", "INV")).number).toBe("INV/30/003");
  });

  it("prefix without format keeps legacy PREFIX-000000 count-based numbering", async () => {
    const s = await setup();
    const a = await postJournalApi(s, "2026-01-01", "JV");
    const b = await postJournalApi(s, "2026-01-02", "JV");
    expect(a.number).toBe("JV-000001");
    expect(b.number).toBe("JV-000002");
  });

  it("preview resolves tokens without incrementing counter", async () => {
    const s = await setup();
    const fmt = await createFormat(s, {
      prefix: "INV",
      pattern: "{PREFIX}/{YYYY}{MM}/{SEQ:4}",
      resetPeriod: "MONTHLY",
    });
    await postJournalApi(s, "2026-12-05", "INV");
    await postJournalApi(s, "2026-12-06", "INV");

    const p1 = await s.api(`/numbering-formats/${fmt.body.id}/preview?date=2026-12-20`);
    expect(p1.status).toBe(200);
    expect(p1.body).toEqual({
      pattern: "{PREFIX}/{YYYY}{MM}/{SEQ:4}",
      preview: "INV/202612/0003",
    });
    const p2 = await s.api(`/numbering-formats/${fmt.body.id}/preview?date=2026-12-20`);
    expect(p2.body.preview).toBe("INV/202612/0003");
    const pJan = await s.api(`/numbering-formats/${fmt.body.id}/preview?date=2027-01-01`);
    expect(pJan.body.preview).toBe("INV/202701/0001");

    const posted = await postJournalApi(s, "2026-12-20", "INV");
    expect(posted.number).toBe("INV/202612/0003");
  });

  it("PUT updates format fields, validates pattern/resetPeriod, 404 for unknown id", async () => {
    const s = await setup();
    const fmt = await createFormat(s);
    const upd = await s.api(`/numbering-formats/${fmt.body.id}`, {
      method: "PUT",
      body: { name: "Faktur", pattern: "{PREFIX}-{YYYY}-{SEQ:2}", resetPeriod: "YEARLY", isActive: false },
    });
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Faktur");
    expect(upd.body.pattern).toBe("{PREFIX}-{YYYY}-{SEQ:2}");
    expect(upd.body.resetPeriod).toBe("YEARLY");
    expect(upd.body.isActive).toBe(false);

    const badPattern = await s.api(`/numbering-formats/${fmt.body.id}`, {
      method: "PUT",
      body: { pattern: "{NOPE}" },
    });
    expect(badPattern.status).toBe(400);
    expect(badPattern.body.message).toBe("Invalid numbering pattern");
    const badReset = await s.api(`/numbering-formats/${fmt.body.id}`, {
      method: "PUT",
      body: { resetPeriod: "WEEKLY" },
    });
    expect(badReset.status).toBe(400);
    expect(badReset.body.message).toBe("Invalid reset period");

    const missing = await s.api(`/numbering-formats/${randomUUID()}`, {
      method: "PUT",
      body: { name: "X" },
    });
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe("Numbering format not found");
  });

  it("DELETE format reverts to legacy numbering and keeps counters intact", async () => {
    const s = await setup();
    const fmt = await createFormat(s, {
      prefix: "INV",
      pattern: "{PREFIX}-{YYYY}{MM}-{SEQ:4}",
      resetPeriod: "MONTHLY",
    });
    const first = await postJournalApi(s, "2026-12-05", "INV");
    expect(first.number).toBe("INV-202612-0001");

    const del = await s.api(`/numbering-formats/${fmt.body.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true });
    const list = await s.api("/numbering-formats");
    expect(list.body.data.length).toBe(0);

    const db = await getDb();
    const counters = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM numbering_counters WHERE company_id = $1 AND prefix = 'INV'`,
      [s.companyId],
    );
    expect(counters.rows[0].n).toBe(1);

    const second = await postJournalApi(s, "2026-12-06", "INV");
    expect(second.number).toBe("INV-000002");

    const missing = await s.api(`/numbering-formats/${randomUUID()}`, { method: "DELETE" });
    expect(missing.status).toBe(404);
  });

  it("journal JV uses transaction date for numbering", async () => {
    const s = await setup();
    await createFormat(s, {
      prefix: "JV",
      pattern: "{PREFIX}/{YYYY}{MM}/{SEQ:3}",
      resetPeriod: "MONTHLY",
    });
    const dec = await postJournalApi(s, "2026-12-15", "JV");
    expect(dec.number).toBe("JV/202612/001");
    const nov = await postJournalApi(s, "2026-11-20", "JV");
    expect(nov.number).toBe("JV/202611/001");
    const dec2 = await postJournalApi(s, "2026-12-20", "JV");
    expect(dec2.number).toBe("JV/202612/002");
  });

  it("YEARLY reset restarts in new year and {SEQ} is unpadded", async () => {
    const s = await setup();
    await createFormat(s, { prefix: "YR", pattern: "{PREFIX}/{YYYY}/{SEQ}", resetPeriod: "YEARLY" });
    expect((await postJournalApi(s, "2026-01-01", "YR")).number).toBe("YR/2026/1");
    expect((await postJournalApi(s, "2026-12-31", "YR")).number).toBe("YR/2026/2");
    expect((await postJournalApi(s, "2027-01-01", "YR")).number).toBe("YR/2027/1");
  });
});

describe("recurring transactions", () => {
  it("POST /recurring-transactions creates with defaults and enriched lines", async () => {
    const s = await setup();
    const r = await createRecurring(s);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.name).toBe("Biaya Sewa");
    expect(r.body.frequency).toBe("MONTHLY");
    expect(r.body.interval).toBe(1);
    expect(r.body.startDate).toBe("2026-01-31");
    expect(r.body.endDate).toBeNull();
    expect(r.body.nextDate).toBe("2026-01-31");
    expect(r.body.lastRunDate).toBeNull();
    expect(r.body.memo).toBe("");
    expect(r.body.isActive).toBe(true);
    expect(r.body.lines.length).toBe(2);
    expect(r.body.lines[0]).toMatchObject({
      accountId: s.acc("6100"),
      accountCode: "6100",
      accountName: "Beban Gaji",
      debit: "100000.0000",
      credit: "0.0000",
      memo: "",
    });
    expect(r.body.lines[1].accountCode).toBe("1110");
  });

  it("validates name, frequency, interval, startDate and endDate", async () => {
    const s = await setup();
    const noName = await createRecurring(s, { name: "  " });
    expect(noName.status).toBe(400);
    const badFreq = await createRecurring(s, { frequency: "BOGUS" });
    expect(badFreq.status).toBe(400);
    expect(badFreq.body.message).toBe("Invalid frequency");
    for (const interval of [0, -1, 1.5, "2"]) {
      const r = await createRecurring(s, { interval });
      expect(r.status).toBe(400);
      expect(r.body.message).toBe("Invalid interval");
    }
    const badStart = await createRecurring(s, { startDate: "2026-02-30" });
    expect(badStart.status).toBe(400);
    const badEnd = await createRecurring(s, { startDate: "2026-02-10", endDate: "2026-02-01" });
    expect(badEnd.status).toBe(400);
    expect(badEnd.body.message).toBe("endDate before startDate");
    const badEndFmt = await createRecurring(s, { startDate: "2026-02-10", endDate: "nope" });
    expect(badEndFmt.status).toBe(400);
  });

  it("validates lines: unbalanced, zero, too few, unknown account, invalid amount, both sides", async () => {
    const s = await setup();
    const unbalanced = await createRecurring(s, {
      lines: [
        { accountId: s.acc("6100"), debit: "100" },
        { accountId: s.acc("1110"), credit: "90" },
      ],
    });
    expect(unbalanced.status).toBe(400);
    expect(unbalanced.body.message).toBe("Journal is not balanced");

    const zero = await createRecurring(s, {
      lines: [
        { accountId: s.acc("6100"), debit: "0" },
        { accountId: s.acc("1110"), credit: "0" },
      ],
    });
    expect(zero.status).toBe(400);
    expect(zero.body.message).toBe("Journal lines cannot be zero");

    const oneLine = await createRecurring(s, {
      lines: [{ accountId: s.acc("6100"), debit: "100" }],
    });
    expect(oneLine.status).toBe(400);

    const unknown = await createRecurring(s, {
      lines: [
        { accountId: randomUUID(), debit: "100" },
        { accountId: s.acc("1110"), credit: "100" },
      ],
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toBe("Account not found");

    const badAmount = await createRecurring(s, {
      lines: [
        { accountId: s.acc("6100"), debit: "abc" },
        { accountId: s.acc("1110"), credit: "100" },
      ],
    });
    expect(badAmount.status).toBe(400);
    expect(badAmount.body.message).toBe("Invalid amount");
    const negative = await createRecurring(s, {
      lines: [
        { accountId: s.acc("6100"), debit: "-100" },
        { accountId: s.acc("1110"), credit: "100" },
      ],
    });
    expect(negative.status).toBe(400);
    expect(negative.body.message).toBe("Invalid amount");

    const both = await createRecurring(s, {
      lines: [
        { accountId: s.acc("6100"), debit: "100", credit: "100" },
        { accountId: s.acc("1110"), credit: "100" },
      ],
    });
    expect(both.status).toBe(400);
    expect(both.body.message).toBe("Line cannot have both debit and credit");
  });

  it("GET list filters by status and due, GET detail 404 for unknown", async () => {
    const s = await setup();
    const r1 = await createRecurringOk(s, { name: "R1", startDate: "2026-01-31" });
    const r2 = await createRecurringOk(s, { name: "R2", startDate: "2026-02-15" });
    const off = await s.api(`/recurring-transactions/${r2.id}`, { method: "PUT", body: { isActive: false } });
    expect(off.status).toBe(200);
    expect(off.body.isActive).toBe(false);

    const all = await s.api("/recurring-transactions");
    expect(all.status).toBe(200);
    expect(all.body.data.map((x: any) => x.name)).toEqual(["R1", "R2"]);

    const active = await s.api("/recurring-transactions?status=ACTIVE");
    expect(active.body.data.map((x: any) => x.id)).toEqual([r1.id]);
    const inactive = await s.api("/recurring-transactions?status=INACTIVE");
    expect(inactive.body.data.map((x: any) => x.id)).toEqual([r2.id]);

    const due = await s.api("/recurring-transactions?due=2026-02-14");
    expect(due.body.data.map((x: any) => x.id)).toEqual([r1.id]);
    const dueBoth = await s.api("/recurring-transactions?due=2026-02-15");
    expect(dueBoth.body.data.map((x: any) => x.id)).toEqual([r1.id, r2.id]);

    const detail = await s.api(`/recurring-transactions/${r1.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.id).toBe(r1.id);
    const missing = await s.api(`/recurring-transactions/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe("Recurring transaction not found");
  });

  it("PUT updates fields and revalidates lines", async () => {
    const s = await setup();
    const rec = await createRecurringOk(s);
    const upd = await s.api(`/recurring-transactions/${rec.id}`, {
      method: "PUT",
      body: {
        name: "Sewa Baru",
        frequency: "QUARTERLY",
        interval: 2,
        endDate: "2026-12-31",
        memo: "Memo baru",
        lines: [
          { accountId: s.acc("6200"), debit: "250000" },
          { accountId: s.acc("1110"), credit: "250000" },
        ],
      },
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.name).toBe("Sewa Baru");
    expect(upd.body.frequency).toBe("QUARTERLY");
    expect(upd.body.interval).toBe(2);
    expect(upd.body.endDate).toBe("2026-12-31");
    expect(upd.body.memo).toBe("Memo baru");
    expect(upd.body.lines[0].accountCode).toBe("6200");
    expect(upd.body.lines[0].debit).toBe("250000.0000");

    const bad = await s.api(`/recurring-transactions/${rec.id}`, {
      method: "PUT",
      body: {
        lines: [
          { accountId: s.acc("6200"), debit: "250000" },
          { accountId: s.acc("1110"), credit: "100" },
        ],
      },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Journal is not balanced");
  });

  it("run posts REC journal with default memo and advances nextDate monthly", async () => {
    const s = await setup();
    const rec = await createRecurringOk(s, { startDate: "2026-01-15", lines: balancedLines(s, "50000") });
    const run = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body.recurringId).toBe(rec.id);
    expect(run.body.name).toBe("Biaya Sewa");
    expect(run.body.date).toBe("2026-01-15");
    expect(run.body.status).toBe("POSTED");
    expect(run.body.journalNumber).toMatch(/^REC-\d{6}$/);
    expect(run.body.nextDate).toBe("2026-02-15");
    expect(run.body.lines[0].accountCode).toBe("6100");

    const j = await s.api(`/journals/${run.body.journalId}`);
    expect(j.status).toBe(200);
    expect(j.body.source).toBe("REC");
    expect(j.body.memo).toBe("Transaksi berulang: Biaya Sewa");
    const debitLine = j.body.lines.find((l: any) => l.code === "6100");
    const creditLine = j.body.lines.find((l: any) => l.code === "1110");
    expect(debitLine.debit).toBe("50000.0000");
    expect(creditLine.credit).toBe("50000.0000");

    const detail = await s.api(`/recurring-transactions/${rec.id}`);
    expect(detail.body.lastRunDate).toBe("2026-01-15");
    expect(detail.body.nextDate).toBe("2026-02-15");
  });

  it("run uses template memo when provided", async () => {
    const s = await setup();
    const rec = await createRecurringOk(s, { memo: "Sewa Kantor", startDate: "2026-01-10" });
    const run = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(run.status).toBe(200);
    const j = await s.api(`/journals/${run.body.journalId}`);
    expect(j.body.memo).toBe("Sewa Kantor");
  });

  it("run clamps month-end dates: Jan 31 -> Feb 28 -> Mar 28 (and leap Feb 29)", async () => {
    const s = await setup();
    const rec = await createRecurringOk(s, { startDate: "2026-01-31" });
    const r1 = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(r1.status).toBe(200);
    expect(r1.body.nextDate).toBe("2026-02-28");
    const r2 = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(r2.status).toBe(200);
    expect(r2.body.date).toBe("2026-02-28");
    expect(r2.body.nextDate).toBe("2026-03-28");

    const leap = await createRecurringOk(s, { startDate: "2028-01-31" });
    const lr = await s.api(`/recurring-transactions/${leap.id}/run`, { body: {} });
    expect(lr.status).toBe(200);
    expect(lr.body.nextDate).toBe("2028-02-29");

    expect(addPeriod("2026-01-31", "WEEKLY", 2)).toBe("2026-02-14");
    expect(addPeriod("2026-01-31", "DAILY", 3)).toBe("2026-02-03");
    expect(addPeriod("2026-01-31", "QUARTERLY", 2)).toBe("2026-07-31");
    expect(addPeriod("2026-01-31", "YEARLY", 1)).toBe("2027-01-31");
  });

  it("run errors: before next_date 400, duplicate 409, inactive 409, after endDate 409", async () => {
    const s = await setup();
    const rec = await createRecurringOk(s, {
      startDate: "2026-03-10",
      endDate: "2026-05-10",
    });
    const early = await s.api(`/recurring-transactions/${rec.id}/run`, { body: { date: "2026-03-09" } });
    expect(early.status).toBe(400);
    expect(early.body.message).toBe("Date before next scheduled date");

    const afterEnd = await s.api(`/recurring-transactions/${rec.id}/run`, { body: { date: "2026-05-11" } });
    expect(afterEnd.status).toBe(409);
    expect(afterEnd.body.message).toBe("Recurring transaction has ended");

    const ok = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(ok.status).toBe(200);

    const db = await getDb();
    await db.query(
      `INSERT INTO recurring_runs (id, company_id, recurring_id, run_date, journal_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), s.companyId, rec.id, "2026-04-10", randomUUID()],
    );
    const dup = await s.api(`/recurring-transactions/${rec.id}/run`, { body: { date: "2026-04-10" } });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Recurring transaction already run for this date");

    await s.api(`/recurring-transactions/${rec.id}`, { method: "PUT", body: { isActive: false } });
    const inactive = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(inactive.status).toBe(409);
    expect(inactive.body.message).toBe("Recurring transaction is inactive");
  });

  it("run on last period deactivates transaction once nextDate passes endDate", async () => {
    const s = await setup();
    const rec = await createRecurringOk(s, {
      startDate: "2026-01-31",
      endDate: "2026-02-28",
    });
    const r1 = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(r1.status).toBe(200);
    expect(r1.body.nextDate).toBe("2026-02-28");
    const mid = await s.api(`/recurring-transactions/${rec.id}`);
    expect(mid.body.isActive).toBe(true);

    const r2 = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(r2.status).toBe(200);
    expect(r2.body.date).toBe("2026-02-28");
    expect(r2.body.nextDate).toBe("2026-03-28");
    const end = await s.api(`/recurring-transactions/${rec.id}`);
    expect(end.body.isActive).toBe(false);
    expect(end.body.lastRunDate).toBe("2026-02-28");

    const again = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(again.status).toBe(409);
    expect(again.body.message).toBe("Recurring transaction is inactive");
  });

  it("POST /run-due catches up 3 monthly periods", async () => {
    const s = await setup();
    const rec = await createRecurringOk(s, { startDate: "2026-02-15" });
    const res = await s.api("/recurring-transactions/run-due", { body: { asOf: "2026-04-20" } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.asOf).toBe("2026-04-20");
    expect(res.body.count).toBe(3);
    const dates = res.body.processed.map((p: any) => p.date);
    expect(dates).toEqual(["2026-02-15", "2026-03-15", "2026-04-15"]);
    expect(res.body.processed.every((p: any) => p.status === "POSTED")).toBe(true);
    expect(res.body.processed.every((p: any) => /^REC-\d{6}$/.test(p.journalNumber))).toBe(true);

    const detail = await s.api(`/recurring-transactions/${rec.id}`);
    expect(detail.body.nextDate).toBe("2026-05-15");
    expect(detail.body.lastRunDate).toBe("2026-04-15");
  });

  it("run-due continues to other transactions when one fails (closed period)", async () => {
    const s = await setup();
    const failing = await createRecurringOk(s, { name: "Jan", startDate: "2026-01-10" });
    const ok = await createRecurringOk(s, { name: "Feb", startDate: "2026-02-10" });

    await s.api("/journals", {
      body: {
        date: "2026-01-05",
        lines: [
          { code: "6100", debit: "1000" },
          { code: "1110", credit: "1000" },
        ],
      },
    });
    const closing = await s.api("/period-closings", { body: { period: "2026-01" } });
    expect(closing.status, JSON.stringify(closing.body)).toBe(201);

    const res = await s.api("/recurring-transactions/run-due", { body: { asOf: "2026-02-28" } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.count).toBe(2);
    const failItem = res.body.processed.find((p: any) => p.recurringId === failing.id);
    const okItem = res.body.processed.find((p: any) => p.recurringId === ok.id);
    expect(failItem.status).toBe("ERROR");
    expect(failItem.message).toBe("Period is closed");
    expect(okItem.status).toBe("POSTED");
    expect(okItem.journalNumber).toMatch(/^REC-\d{6}$/);

    const okDetail = await s.api(`/recurring-transactions/${ok.id}`);
    expect(okDetail.body.nextDate).toBe("2026-03-10");
    const failDetail = await s.api(`/recurring-transactions/${failing.id}`);
    expect(failDetail.body.nextDate).toBe("2026-01-10");
  });

  it("run-due with no due transactions returns count 0", async () => {
    const s = await setup();
    await createRecurringOk(s, { startDate: "2026-05-01" });
    const due = await s.api("/recurring-transactions/run-due", { body: { asOf: "2026-04-30" } });
    expect(due.status).toBe(200);
    expect(due.body.count).toBe(0);
    expect(due.body.processed).toEqual([]);
  });

  it("DELETE removes transaction and its runs but keeps posted journals", async () => {
    const s = await setup();
    const rec = await createRecurringOk(s, { startDate: "2026-01-05" });
    const run = await s.api(`/recurring-transactions/${rec.id}/run`, { body: {} });
    expect(run.status).toBe(200);
    const journalId = run.body.journalId as string;

    const del = await s.api(`/recurring-transactions/${rec.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true });

    const detail = await s.api(`/recurring-transactions/${rec.id}`);
    expect(detail.status).toBe(404);
    const db = await getDb();
    const runs = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM recurring_runs WHERE recurring_id = $1`,
      [rec.id],
    );
    expect(runs.rows[0].n).toBe(0);
    const journal = await s.api(`/journals/${journalId}`);
    expect(journal.status).toBe(200);
  });
});

describe("month-end process", () => {
  it("GET /month-end/preview returns period info, due recurrings and nextClosingAllowed", async () => {
    const s = await setup();
    const dueRec = await createRecurringOk(s, { name: "Due", startDate: "2026-01-15" });
    await createRecurringOk(s, { name: "Later", startDate: "2026-03-01" });
    const r = await s.api("/month-end/preview?period=2026-01");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.period).toBe("2026-01");
    expect(r.body.periodStart).toBe("2026-01-01");
    expect(r.body.periodEnd).toBe("2026-01-31");
    expect(r.body.closed).toBe(false);
    expect(r.body.negativeStock).toEqual([]);
    expect(r.body.dueRecurrings).toEqual([
      { id: dueRec.id, name: "Due", nextDate: "2026-01-15" },
    ]);
    expect(r.body.nextClosingAllowed).toBe(true);
  });

  it("GET /month-end/preview lists negative stock from item movements", async () => {
    const s = await setup();
    const { item, warehouse } = await makeItemAndWarehouse(s);
    await insertItemMovement(s, item.id, warehouse.id, "IN", "2", "2026-01-05");
    await insertItemMovement(s, item.id, warehouse.id, "OUT", "5", "2026-01-10");
    const r = await s.api("/month-end/preview?period=2026-01");
    expect(r.status).toBe(200);
    expect(r.body.negativeStock.length).toBe(1);
    expect(r.body.negativeStock[0]).toMatchObject({
      itemId: item.id,
      itemCode: "BRG-001",
      itemName: "Barang A",
      warehouseName: "Gudang Utama",
    });
    expect(Number(r.body.negativeStock[0].qty)).toBe(-3);
  });

  it("preview and process reject invalid period; process rejects invalid step", async () => {
    const s = await setup();
    const p1 = await s.api("/month-end/preview?period=2026-13");
    expect(p1.status).toBe(400);
    expect(p1.body.message).toBe("Invalid period");
    const p2 = await s.api("/month-end/preview");
    expect(p2.status).toBe(400);
    expect(p2.body.message).toBe("Invalid period");
    const proc = await s.api("/month-end/process", {
      body: { period: "2026-01", steps: ["recurring", "bogus"] },
    });
    expect(proc.status).toBe(400);
    expect(proc.body.message).toBe("Invalid step");
  });

    it("process with negative stock returns 400 and posts nothing", async () => {
    const s = await setup();
    const { item, warehouse } = await makeItemAndWarehouse(s);
    await insertItemMovement(s, item.id, warehouse.id, "OUT", "3", "2026-01-10");
    const rec = await createRecurringOk(s, { startDate: "2026-01-15" });

    const listBefore = await s.api("/journals?limit=500");
    const journalsBefore = listBefore.body.total as number;
    const res = await s.api("/month-end/process", { body: { period: "2026-01" } });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.message).toBe("Stok minus: BRG-001 Barang A di Gudang Utama = -3.0000");

    const listAfter = await s.api("/journals?limit=500");
    expect(listAfter.body.total).toBe(journalsBefore);
    const closings = await s.api("/period-closings");
    expect(closings.body.rows).toEqual([]);
    const detail = await s.api(`/recurring-transactions/${rec.id}`);
    expect(detail.body.nextDate).toBe("2026-01-15");
  });

  it("process runs recurring + depreciation + fx + closing, ok true, P&L excludes CLOSE", async () => {
    const s = await setup();
    const fa = await s.api("/fixed-assets", {
      body: {
        name: "Mesin",
        acquisitionDate: "2026-01-15",
        cost: "12000000",
        salvageValue: "0",
        usefulLifeMonths: 12,
        method: "SL",
      },
    });
    expect(fa.status, JSON.stringify(fa.body)).toBe(201);

    const banks = await s.api("/bank-accounts");
    const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
    const fxAcc = await s.api("/fx-accounts", { body: { bankAccountId: bank.id, currencyCode: "USD" } });
    expect(fxAcc.status, JSON.stringify(fxAcc.body)).toBe(201);
    const rate1 = await s.api("/currencies/rates", {
      body: { currencyCode: "USD", date: "2026-01-10", rate: 15000 },
    });
    expect(rate1.status).toBe(201);
    const fxTx = await s.api("/fx-transactions", {
      body: {
        fxAccountId: fxAcc.body.id,
        date: "2026-01-10",
        type: "IN",
        qty: "10",
        rate: "15000",
        counterAccountCode: "3100",
      },
    });
    expect(fxTx.status, JSON.stringify(fxTx.body)).toBe(201);
    const rate2 = await s.api("/currencies/rates", {
      body: { currencyCode: "USD", date: "2026-01-31", rate: 16000 },
    });
    expect(rate2.status).toBe(201);

    const rec = await createRecurringOk(s, { startDate: "2026-01-20", lines: balancedLines(s, "50000") });
    const sale = await s.api("/journals", {
      body: {
        date: "2026-01-25",
        lines: [
          { code: "1110", debit: "200000" },
          { code: "4100", credit: "200000" },
        ],
      },
    });
    expect(sale.status).toBe(201);

    const res = await s.api("/month-end/process", { body: { period: "2026-01" } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.period).toBe("2026-01");
    expect(res.body.ok).toBe(true);
    expect(res.body.closed).toBe(true);
    const stepNames = res.body.steps.map((x: any) => x.name);
    expect(stepNames).toEqual(["recurring", "depreciation", "fx", "manufacturing", "closing"]);
    const recStep = res.body.steps.find((x: any) => x.name === "recurring");
    expect(recStep.status).toBe("DONE");
    expect(recStep.count).toBe(1);
    expect(recStep.items[0].recurringId).toBe(rec.id);
    const depStep = res.body.steps.find((x: any) => x.name === "depreciation");
    expect(depStep.status).toBe("DONE");
    expect(depStep.number).toBe("DEP-000001");
    expect(depStep.totalAmount).toBe("1000000.0000");
    const fxStep = res.body.steps.find((x: any) => x.name === "fx");
    expect(fxStep.status).toBe("DONE");
    expect(fxStep.number).toBe("FXR-000001");
    const closeStep = res.body.steps.find((x: any) => x.name === "closing");
    expect(closeStep.status).toBe("DONE");
    expect(closeStep.closingId).toBeTruthy();
    expect(closeStep.journalNumber).toMatch(/^CLOSE-/);

    const pl = await s.api("/reports/income-statement?from=2026-01-01&to=2026-01-31");
    expect(pl.status).toBe(200);
    expect(pl.body.revenue).toBe("210000.0000");
    expect(pl.body.expense).toBe("1050000.0000");
    expect(pl.body.netIncome).toBe("-840000.0000");
  });

  it("process again on an already closed period skips all steps and ok true", async () => {
    const s = await setup();
    const banks = await s.api("/bank-accounts");
    const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
    const fxAcc = await s.api("/fx-accounts", { body: { bankAccountId: bank.id, currencyCode: "USD" } });
    expect(fxAcc.status, JSON.stringify(fxAcc.body)).toBe(201);
    await s.api("/currencies/rates", {
      body: { currencyCode: "USD", date: "2026-02-10", rate: 15000 },
    });
    const fxTx = await s.api("/fx-transactions", {
      body: {
        fxAccountId: fxAcc.body.id,
        date: "2026-02-10",
        type: "IN",
        qty: "10",
        rate: "15000",
        counterAccountCode: "3100",
      },
    });
    expect(fxTx.status, JSON.stringify(fxTx.body)).toBe(201);
    await s.api("/currencies/rates", {
      body: { currencyCode: "USD", date: "2026-02-28", rate: 16000 },
    });
    await s.api("/journals", {
      body: {
        date: "2026-02-10",
        lines: [
          { code: "1110", debit: "300000" },
          { code: "4100", credit: "300000" },
        ],
      },
    });
    const first = await s.api("/month-end/process", { body: { period: "2026-02" } });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.closed).toBe(true);
    expect(first.body.steps.find((x: any) => x.name === "closing").status).toBe("DONE");

    const second = await s.api("/month-end/process", { body: { period: "2026-02" } });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.ok).toBe(true);
    expect(second.body.closed).toBe(true);
    expect(second.body.steps.every((x: any) => x.status === "SKIPPED")).toBe(true);
    expect(second.body.steps.find((x: any) => x.name === "recurring").message).toBe(
      "Tidak ada transaksi berulang jatuh tempo",
    );
    expect(second.body.steps.find((x: any) => x.name === "depreciation").status).toBe("SKIPPED");
    expect(second.body.steps.find((x: any) => x.name === "fx").message).toBe("Revaluasi sudah ada");
    expect(second.body.steps.find((x: any) => x.name === "closing").message).toBe(
      "Periode sudah ditutup",
    );
  });

  it("process stops after a recurring step error and returns ok false", async () => {
    const s = await setup();
    await createRecurringOk(s, { name: "Jan", startDate: "2026-01-15" });
    await s.api("/journals", {
      body: {
        date: "2026-01-05",
        lines: [
          { code: "6100", debit: "1000" },
          { code: "1110", credit: "1000" },
        ],
      },
    });
    const closing = await s.api("/period-closings", { body: { period: "2026-01" } });
    expect(closing.status, JSON.stringify(closing.body)).toBe(201);

    const res = await s.api("/month-end/process", { body: { period: "2026-02" } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.closed).toBe(false);
    expect(res.body.steps.length).toBe(1);
    expect(res.body.steps[0].name).toBe("recurring");
    expect(res.body.steps[0].status).toBe("ERROR");
    expect(res.body.steps[0].items[0].message).toBe("Period is closed");

    const dep = await s.api("/depreciation-runs");
    expect(dep.body.data).toEqual([]);
    const closings = await s.api("/period-closings");
    expect(closings.body.rows.length).toBe(1);
  });

  it("process executes steps in fixed order regardless of requested order", async () => {
    const s = await setup();
    await s.api("/journals", {
      body: {
        date: "2026-02-10",
        lines: [
          { code: "1110", debit: "300000" },
          { code: "4100", credit: "300000" },
        ],
      },
    });
    const res = await s.api("/month-end/process", {
      body: { period: "2026-02", steps: ["closing", "recurring"] },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.closed).toBe(true);
    expect(res.body.steps.map((x: any) => x.name)).toEqual(["recurring", "closing"]);
    expect(res.body.steps[0].status).toBe("SKIPPED");
    expect(res.body.steps[1].status).toBe("DONE");
  });
});
