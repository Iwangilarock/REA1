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
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  acc: (code: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `pf${randomUUID()}@example.com`, password: "secret123", companyName: "PPh Final Co" },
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
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  return { token, companyId, bankAccountId: bank.id, acc };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function rawApi(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return { status: res.status, text: await res.text(), type: res.headers.get("content-type") ?? "" };
}

async function getJournal(s: Ctx, journalId: string) {
  const r = await api(s, `/journals/${journalId}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { status: string; lines: { code: string; debit: string; credit: string }[] };
}

function lineMap(j: { lines: { code: string; debit: string; credit: string }[] }) {
  return Object.fromEntries(j.lines.map((l) => [l.code, l]));
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F48 PPh Final / PPh 4 ayat 2", () => {
  it("withheld + received journals, list, report, CSV, bupot, void", async () => {
    const s = await setup();

    // WITHHELD PPh 4 ayat 2: sewa 10% dari 1.000.000
    const w = await api(s, "/pph-final-withholdings", {
      date: "2026-01-15",
      taxKind: "PPH_4_2",
      type: "WITHHELD",
      counterpartName: "PT Sewa Gedung",
      taxObject: "Sewa Tanah dan/atau Bangunan",
      baseAmount: "1000000",
      rate: "10",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
      note: "sewa januari",
    });
    expect(w.status, JSON.stringify(w.body)).toBe(201);
    expect(w.body.number).toMatch(/^BP42-\d{6}$/);
    expect(w.body.amount).toBe("100000.0000");
    expect(w.body.baseAmount).toBe("1000000.0000");
    expect(w.body.status).toBe("POSTED");

    const wj = lineMap(await getJournal(s, w.body.journalId));
    expect(wj["6200"].debit).toBe("1000000.0000");
    expect(wj["2200"].credit).toBe("100000.0000");
    // Bank default account (1100) menerima bersih
    const bankLine = Object.values(wj).find((l) => l.credit === "900000.0000");
    expect(bankLine).toBeTruthy();

    // RECEIVED PPh Final (bunga deposito 20% dari 500.000)
    const r = await api(s, "/pph-final-withholdings", {
      date: "2026-01-20",
      taxKind: "PPH_FINAL",
      type: "RECEIVED",
      counterpartName: "Bank XYZ",
      taxObject: "Bunga Deposito",
      baseAmount: "500000",
      rate: "20",
      revenueAccountId: s.acc("4100"),
      bankAccountId: s.bankAccountId,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toMatch(/^BPF-\d{6}$/);
    expect(r.body.amount).toBe("100000.0000");

    const rj = lineMap(await getJournal(s, r.body.journalId));
    expect(rj["4100"].credit).toBe("500000.0000");
    expect(rj["1160"].debit).toBe("100000.0000");
    const bankDebit = Object.values(rj).find((l) => l.debit === "400000.0000");
    expect(bankDebit).toBeTruthy();

    // List + filter
    const list = await api(s, "/pph-final-withholdings?month=2026-01");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(2);
    expect(list.body.total.amount).toBe("200000.0000");
    const filtered = await api(s, "/pph-final-withholdings?month=2026-01&kind=PPH_4_2&type=WITHHELD");
    expect(filtered.body.data.length).toBe(1);
    expect(filtered.body.data[0].id).toBe(w.body.id);

    const got = await api(s, `/pph-final-withholdings/${w.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.counterpartName).toBe("PT Sewa Gedung");

    // Report SPT Masa PPh Final
    const rep = await api(s, "/reports/pph-final-return?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.rows.length).toBe(2);
    expect(rep.body.totals.withheld.amount).toBe("100000.0000");
    expect(rep.body.totals.received.amount).toBe("100000.0000");
    expect(rep.body.totals.amount).toBe("200000.0000");
    expect(rep.body.totals.baseAmount).toBe("1500000.0000");

    const csv = await rawApi(s, "/reports/pph-final-return.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.type).toContain("text/csv");
    expect(csv.text.split("\n")[0]).toContain("Jenis Pajak");
    expect(csv.text).toContain("PPH_4_2");
    expect(csv.text).toContain("100000.0000");

    const bupot = await api(s, "/reports/pph-final-bupot?month=2026-01");
    expect(bupot.status).toBe(200);
    expect(bupot.body.rows.length).toBe(2);
    expect(bupot.body.total.amount).toBe("200000.0000");

    // Void withholding → status VOID, jurnal reversal, laporan tidak hanya 1
    const v = await api(s, `/pph-final-withholdings/${w.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.status).toBe("VOID");
    expect(v.body.voidJournalId).toBeTruthy();
    const rev = await api(s, `/journals/${v.body.voidJournalId}`);
    expect(rev.status).toBe(200);
    expect(rev.body.source).toBe("JV");

    const again = await api(s, `/pph-final-withholdings/${w.body.id}/void`, {});
    expect(again.status).toBe(409);

    const repAfter = await api(s, "/reports/pph-final-return?month=2026-01");
    expect(repAfter.body.rows.length).toBe(1);
    expect(repAfter.body.totals.amount).toBe("100000.0000");
  });

  it("validations", async () => {
    const s = await setup();
    const badKind = await api(s, "/pph-final-withholdings", {
      date: "2026-01-15",
      taxKind: "PPN_OUT",
      type: "WITHHELD",
      counterpartName: "X",
      taxObject: "Y",
      baseAmount: "1000",
      rate: "10",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(badKind.status).toBe(400);

    const badType = await api(s, "/pph-final-withholdings", {
      date: "2026-01-15",
      type: "OTHER",
      counterpartName: "X",
      taxObject: "Y",
      baseAmount: "1000",
      rate: "10",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(badType.status).toBe(400);

    const zeroBase = await api(s, "/pph-final-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "X",
      taxObject: "Y",
      baseAmount: "0",
      rate: "10",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(zeroBase.status).toBe(400);

    const noRate = await api(s, "/pph-final-withholdings", {
      date: "2026-01-15",
      taxKind: "PPH_FINAL",
      type: "WITHHELD",
      counterpartName: "X",
      taxObject: "Y",
      baseAmount: "1000",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(noRate.status).toBe(400);

    const badExpense = await api(s, "/pph-final-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "X",
      taxObject: "Y",
      baseAmount: "1000",
      rate: "10",
      expenseAccountId: s.acc("4100"),
      bankAccountId: s.bankAccountId,
    });
    expect(badExpense.status).toBe(400);

    const badMonth = await api(s, "/reports/pph-final-return?month=2026-13");
    expect(badMonth.status).toBe(400);

    const notFound = await api(s, `/pph-final-withholdings/${randomUUID()}`);
    expect(notFound.status).toBe(404);

    const unauth = await call("/api/v1/pph-final-withholdings");
    expect(unauth.status).toBe(401);
  });
});
