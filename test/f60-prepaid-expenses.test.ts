import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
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
  return { status: res.status, body, text, headers: res.headers };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  acc: (code: string) => string;
  codeOf: (accountId: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f60${randomUUID()}@example.com`, password: "secret123", companyName: "F60 Prepaid Co" },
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
  const codeOf = (accountId: string) => list.find((x) => x.id === accountId)?.code ?? "";
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  const st = await call("/api/v1/settings", {
    token,
    companyId,
    method: "PUT",
    body: { npwp: "012345678901234", address: "Jl. Sudirman No. 1, Jakarta" },
  });
  expect(st.status, JSON.stringify(st.body)).toBe(200);
  return { token, companyId, bankAccountId: bank.id, acc, codeOf };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function getJournal(s: Ctx, id: string) {
  const r = await api(s, `/journals/${id}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string; number: string; lines: { accountId: string; debit: string; credit: string }[] };
}

function lineMap(j: { lines: { accountId: string; debit: string; credit: string }[] }, codeOf: (id: string) => string) {
  const out: Record<string, { debit: string; credit: string }> = {};
  for (const l of j.lines) {
    const code = codeOf(l.accountId);
    if (!out[code]) out[code] = { debit: "0.0000", credit: "0.0000" };
    out[code].debit = l.debit;
    out[code].credit = l.credit;
  }
  return out;
}

function csvLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.length > 0);
}

function csvCols(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        q = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      q = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  (app as unknown as NestExpressApplication).useBodyParser("json", { limit: "10mb" });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F60 Sewa Dibayar Dimuka & Renovasi/Pembangunan", () => {
  it("mencatat sewa dibayar dimuka, jurnal Dr 1540 / Cr bank, jadwal 12 bulan, amortisasi idempoten + void", async () => {
    const s = await setup();

    const created = await api(s, "/prepaid-expenses", {
      kind: "RENT",
      name: "Sewa Gudang 2026",
      startDate: "2026-01-05",
      months: 12,
      total: "12000000",
      bankAccountId: s.bankAccountId,
      memo: "Sewa gudang setahun",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.number).toBe("PBD-000001");
    expect(created.body.kindLabel).toBe("Sewa Dibayar Dimuka");
    expect(created.body.total).toBe("12000000.0000");
    expect(created.body.monthlyAmount).toBe("1000000.0000");
    expect(created.body.amortizedAmount).toBe("0.0000");
    expect(created.body.remainingAmount).toBe("12000000.0000");
    expect(created.body.endDate).toBe("2026-12-31");
    expect(created.body.prepaidAccountCode).toBe("1540");
    expect(created.body.expenseAccountCode).toBe("6200");
    expect(created.body.status).toBe("ACTIVE");
    expect(created.body.schedule).toHaveLength(12);
    expect(created.body.schedule[0]).toMatchObject({ seq: 1, period: "2026-01", date: "2026-01-31", amount: "1000000.0000", status: "PENDING" });
    expect(created.body.schedule[11]).toMatchObject({ seq: 12, period: "2026-12", date: "2026-12-31", amount: "1000000.0000" });

    const j = await getJournal(s, created.body.journalId);
    const m = lineMap(j, s.codeOf);
    expect(m["1540"].debit).toBe("12000000.0000");
    expect(m["1110"].credit).toBe("12000000.0000");

    // amortisasi 2026-01
    const run1 = await api(s, "/prepaid-expenses/amortize", { period: "2026-01" });
    expect(run1.status, JSON.stringify(run1.body)).toBe(200);
    expect(run1.body.period).toBe("2026-01");
    expect(run1.body.date).toBe("2026-01-31");
    expect(run1.body.count).toBe(1);
    expect(run1.body.total).toBe("1000000.0000");
    expect(run1.body.rows[0]).toMatchObject({ prepaidNumber: "PBD-000001", period: "2026-01", seq: 1, amount: "1000000.0000", status: "POSTED" });

    const aj = await getJournal(s, run1.body.rows[0].journalId);
    const am = lineMap(aj, s.codeOf);
    expect(am["6200"].debit).toBe("1000000.0000");
    expect(am["1540"].credit).toBe("1000000.0000");

    // run ulang masa sama → tidak dobel
    const dup = await api(s, "/prepaid-expenses/amortize", { period: "2026-01" });
    expect(dup.status, JSON.stringify(dup.body)).toBe(200);
    expect(dup.body.count).toBe(0);
    expect(dup.body.total).toBe("0.0000");

    // masa 2026-02
    const run2 = await api(s, "/prepaid-expenses/amortize", { date: "2026-02-28" });
    expect(run2.status, JSON.stringify(run2.body)).toBe(200);
    expect(run2.body.period).toBe("2026-02");
    expect(run2.body.count).toBe(1);
    expect(run2.body.rows[0].seq).toBe(2);

    const detail = await api(s, `/prepaid-expenses/${created.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.amortizedAmount).toBe("2000000.0000");
    expect(detail.body.remainingAmount).toBe("10000000.0000");
    expect(detail.body.schedule[0].status).toBe("POSTED");
    expect(detail.body.schedule[1].status).toBe("POSTED");
    expect(detail.body.schedule[2].status).toBe("PENDING");

    // daftar amortisasi per masa
    const amList = await api(s, "/prepaid-amortizations?period=2026-02");
    expect(amList.status).toBe(200);
    expect(amList.body.data).toHaveLength(1);
    expect(amList.body.total.amount).toBe("1000000.0000");

    // void amortisasi 2026-02 → reversal, lalu run ulang berhasil
    const voided = await api(s, `/prepaid-amortizations/${run2.body.rows[0].id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(voided.body.status).toBe("VOID");
    expect(voided.body.voidJournalNumber).toMatch(/^JV-/);
    const rj = await getJournal(s, voided.body.voidJournalId);
    const rm = lineMap(rj, s.codeOf);
    expect(rm["1540"].debit).toBe("1000000.0000");
    expect(rm["6200"].credit).toBe("1000000.0000");

    const afterVoid = await api(s, `/prepaid-expenses/${created.body.id}`);
    expect(afterVoid.body.amortizedAmount).toBe("1000000.0000");
    expect(afterVoid.body.schedule[1].status).toBe("VOID");

    const rerun = await api(s, "/prepaid-expenses/amortize", { period: "2026-02" });
    expect(rerun.status).toBe(200);
    expect(rerun.body.count).toBe(1);
    expect(rerun.body.rows[0].seq).toBe(2);
  });

  it("renovasi 3 bulan: pembulatan sisa di bulan terakhir, laporan roll-forward, CSV, validasi dan void", async () => {
    const s = await setup();

    const ren = await api(s, "/prepaid-expenses", {
      kind: "RENOVATION",
      name: "Renovasi Kantor",
      startDate: "2026-01-15",
      months: 3,
      total: "10000000",
      bankAccountId: s.bankAccountId,
    });
    expect(ren.status, JSON.stringify(ren.body)).toBe(201);
    expect(ren.body.number).toBe("PBD-000001");
    expect(ren.body.kindLabel).toBe("Renovasi/Pembangunan");
    expect(ren.body.prepaidAccountCode).toBe("1550");
    expect(ren.body.expenseAccountCode).toBe("6320");
    expect(ren.body.monthlyAmount).toBe("3333333.3333");
    expect(ren.body.endDate).toBe("2026-03-31");
    expect(ren.body.schedule.map((x: any) => x.amount)).toEqual([
      "3333333.3333",
      "3333333.3333",
      "3333333.3334",
    ]);

    // validasi
    const badKind = await api(s, "/prepaid-expenses", {
      kind: "OTHER",
      startDate: "2026-01-01",
      months: 3,
      total: "1000",
      bankAccountId: s.bankAccountId,
    });
    expect(badKind.status).toBe(400);
    const badMonths = await api(s, "/prepaid-expenses", {
      kind: "RENT",
      startDate: "2026-01-01",
      months: 0,
      total: "1000",
      bankAccountId: s.bankAccountId,
    });
    expect(badMonths.status).toBe(400);
    const badTotal = await api(s, "/prepaid-expenses", {
      kind: "RENT",
      startDate: "2026-01-01",
      months: 3,
      total: "0",
      bankAccountId: s.bankAccountId,
    });
    expect(badTotal.status).toBe(400);
    const tiny = await api(s, "/prepaid-expenses", {
      kind: "RENT",
      startDate: "2026-01-01",
      months: 3,
      total: "0.0002",
      bankAccountId: s.bankAccountId,
    });
    expect(tiny.status).toBe(400);
    const badPeriod = await api(s, "/prepaid-expenses/amortize", { period: "2026-13" });
    expect(badPeriod.status).toBe(400);
    const mismatch = await api(s, "/prepaid-expenses/amortize", { period: "2026-02", date: "2026-03-31" });
    expect(mismatch.status).toBe(400);

    // amortisasi 3 bulan sampai lunas
    const r1 = await api(s, "/prepaid-expenses/amortize", { period: "2026-01" });
    expect(r1.body.total).toBe("3333333.3333");
    const r2 = await api(s, "/prepaid-expenses/amortize", { period: "2026-02" });
    expect(r2.body.total).toBe("3333333.3333");
    const r3 = await api(s, "/prepaid-expenses/amortize", { period: "2026-03" });
    expect(r3.body.total).toBe("3333333.3334");

    const detail = await api(s, `/prepaid-expenses/${ren.body.id}`);
    expect(detail.body.amortizedAmount).toBe("10000000.0000");
    expect(detail.body.remainingAmount).toBe("0.0000");
    expect(detail.body.schedule.every((x: any) => x.status === "POSTED")).toBe(true);

    // bulan ke-4 di luar jadwal → tidak ada amortisasi
    const r4 = await api(s, "/prepaid-expenses/amortize", { period: "2026-04" });
    expect(r4.status).toBe(200);
    expect(r4.body.count).toBe(0);

    // laporan roll-forward
    const repFeb = await api(s, "/reports/prepaid-expenses?period=2026-02");
    expect(repFeb.status, JSON.stringify(repFeb.body)).toBe(200);
    expect(repFeb.body.period).toBe("2026-02");
    expect(repFeb.body.totals).toEqual({
      count: 1,
      opening: "6666666.6667",
      addition: "0.0000",
      amortization: "3333333.3333",
      closing: "3333333.3334",
    });
    expect(repFeb.body.rows[0]).toMatchObject({
      number: "PBD-000001",
      name: "Renovasi Kantor",
      kindLabel: "Renovasi/Pembangunan",
      opening: "6666666.6667",
      addition: "0.0000",
      amortization: "3333333.3333",
      closing: "3333333.3334",
    });
    expect(repFeb.body.amortizations).toHaveLength(1);

    const repJan = await api(s, "/reports/prepaid-expenses?period=2026-01");
    expect(repJan.body.totals).toEqual({
      count: 1,
      opening: "0.0000",
      addition: "10000000.0000",
      amortization: "3333333.3333",
      closing: "6666666.6667",
    });

    const badRep = await api(s, "/reports/prepaid-expenses?period=2026");
    expect(badRep.status).toBe(400);

    // CSV
    const csv = await api(s, "/reports/prepaid-expenses.csv?period=2026-02");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain('filename="prepaid-expenses-2026-02.csv"');
    const lines = csvLines(csv.text);
    expect(lines).toHaveLength(3);
    const h = csvCols(lines[0]);
    expect(h[0]).toBe("Masa");
    expect(h).toContain("Saldo Awal");
    expect(h).toContain("Saldo Akhir");
    const row = csvCols(lines[1]);
    expect(row[0]).toBe("2026-02");
    expect(row[1]).toBe("PBD-000001");
    expect(row[2]).toBe("Renovasi Kantor");
    expect(row[3]).toBe("Renovasi/Pembangunan");
    expect(row[4]).toBe("15/01/2026");
    expect(row[5]).toBe("3");
    expect(row[6]).toBe("10000000");
    expect(row[7]).toBe("6666666.6667");
    expect(row[8]).toBe("0");
    expect(row[9]).toBe("3333333.3333");
    expect(row[10]).toBe("3333333.3334");
    const foot = csvCols(lines[2]);
    expect(foot[2]).toBe("Jumlah");
    expect(foot[10]).toBe("3333333.3334");

    // void prepaid ditolak saat masih ada amortisasi POSTED
    const blocked = await api(s, `/prepaid-expenses/${ren.body.id}/void`, {});
    expect(blocked.status).toBe(409);

    // void semua amortisasi lalu void prepaid → jurnal reversal, status VOID
    for (const a of [r1.body.rows[0], r2.body.rows[0], r3.body.rows[0]]) {
      const v = await api(s, `/prepaid-amortizations/${a.id}/void`, {});
      expect(v.status, JSON.stringify(v.body)).toBe(200);
      expect(v.body.status).toBe("VOID");
    }
    const voided = await api(s, `/prepaid-expenses/${ren.body.id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(voided.body.status).toBe("VOID");
    expect(voided.body.voidJournalNumber).toMatch(/^JV-/);
    const vj = await getJournal(s, voided.body.voidJournalId);
    const vm = lineMap(vj, s.codeOf);
    expect(vm["1110"].debit).toBe("10000000.0000");
    expect(vm["1550"].credit).toBe("10000000.0000");

    const alreadyVoid = await api(s, `/prepaid-expenses/${ren.body.id}/void`, {});
    expect(alreadyVoid.status).toBe(409);

    // daftar aktif kosong setelah void
    const active = await api(s, "/prepaid-expenses?status=ACTIVE");
    expect(active.status).toBe(200);
    expect(active.body.data).toHaveLength(0);
    expect(active.body.totals.total).toBe("0.0000");
    const all = await api(s, "/prepaid-expenses");
    expect(all.body.data).toHaveLength(1);
    expect(all.body.totals.remaining).toBe("0.0000");
  });

  it("filter daftar berdasarkan jenis dan pembatasan prepaidIds pada amortisasi", async () => {
    const s = await setup();

    const rent = await api(s, "/prepaid-expenses", {
      kind: "RENT",
      name: "Sewa Toko",
      startDate: "2026-01-01",
      months: 6,
      total: "6000000",
      bankAccountId: s.bankAccountId,
    });
    expect(rent.status).toBe(201);
    const renov = await api(s, "/prepaid-expenses", {
      kind: "RENOVATION",
      name: "Renovasi Gudang",
      startDate: "2026-01-10",
      months: 4,
      total: "4000000",
      bankAccountId: s.bankAccountId,
    });
    expect(renov.status).toBe(201);
    expect(renov.body.number).toBe("PBD-000002");

    const rents = await api(s, "/prepaid-expenses?kind=RENT");
    expect(rents.body.data).toHaveLength(1);
    expect(rents.body.data[0].name).toBe("Sewa Toko");
    expect(rents.body.totals.total).toBe("6000000.0000");

    const badKind = await api(s, "/prepaid-expenses?kind=XXX");
    expect(badKind.status).toBe(400);

    const run = await api(s, "/prepaid-expenses/amortize", {
      period: "2026-01",
      prepaidIds: [renov.body.id],
    });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body.count).toBe(1);
    expect(run.body.rows[0].prepaidNumber).toBe("PBD-000002");
    expect(run.body.total).toBe("1000000.0000");

    const detailRent = await api(s, `/prepaid-expenses/${rent.body.id}`);
    expect(detailRent.body.amortizedAmount).toBe("0.0000");

    const notFound = await api(s, `/prepaid-expenses/${randomUUID()}`);
    expect(notFound.status).toBe(404);
  });
});
