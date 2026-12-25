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
    body: { email: `rep${randomUUID()}@example.com`, password: "secret123", companyName: "Laporan Co" },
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
  return { status: res.status, text: await res.text(), disposition: res.headers.get("content-disposition") ?? "" };
}

async function postJournal(s: Ctx, date: string, lines: Record<string, unknown>[], memo = "") {
  const r = await api(s, "/journals", { date, memo, lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function seed(s: Ctx) {
  await postJournal(s, "2026-01-05", [
    { accountId: s.acc("1110"), debit: "1000000" },
    { accountId: s.acc("4100"), credit: "1000000" },
  ]);
  await postJournal(s, "2026-01-10", [
    { accountId: s.acc("6200"), debit: "400000" },
    { accountId: s.acc("1110"), credit: "400000" },
  ]);
  await postJournal(s, "2026-02-05", [
    { accountId: s.acc("1110"), debit: "1500000" },
    { accountId: s.acc("4100"), credit: "1500000" },
  ]);
  await postJournal(s, "2026-02-12", [
    { accountId: s.acc("6200"), debit: "500000" },
    { accountId: s.acc("1110"), credit: "500000" },
  ]);
  const si = await api(s, "/sales-invoices", {
    date: "2026-01-15",
    customerName: "PT Pembeli",
    lines: [{ description: "Jasa", qty: 1, unitPrice: 2500000 }],
  });
  expect(si.status, JSON.stringify(si.body)).toBe(201);
  return { invoice: si.body };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F53 laporan: grafik harta bersih, selisih penjualan vs laba rugi, format tersimpan", () => {
  it("GET /reports/net-worth-chart menghitung harta bersih per bulan", async () => {
    const s = await setup();
    await seed(s);
    const r = await api(s, "/reports/net-worth-chart?from=2026-01-01&to=2026-02-28&granularity=month");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.points.length).toBe(2);
    const [jan, feb] = r.body.points;
    expect(jan.label).toBe("Jan 2026");
    expect(jan.assets).toBe("3100000.0000"); // kas 600k + piutang 2.500k
    expect(jan.liabilities).toBe("0.0000");
    expect(feb.assets).toBe("4100000.0000");
    expect(feb.netWorth).toBe("4100000.0000");
    expect(feb.delta).toBe("1000000.0000");
    expect(r.body.maxAbs).toBe("4100000.0000");
    expect(r.body.latest.netWorth).toBe("4100000.0000");
  });

  it("rejects invalid granularity and date", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/net-worth-chart?from=2026-01-01&to=2026-02-28&granularity=day");
    expect(bad.status).toBe(400);
    const bad2 = await api(s, "/reports/net-worth-chart?from=2026-13-01&to=2026-02-28");
    expect(bad2.status).toBe(400);
  });

  it("GET /reports/sales-vs-profit membandingkan penjualan faktur vs laba rugi", async () => {
    const s = await setup();
    await seed(s);
    const r = await api(s, "/reports/sales-vs-profit?from=2026-01-01&to=2026-02-28");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // penjualan faktur 2.500.000 + jurnal pendapatan manual 2.500.000
    expect(r.body.invoices.count).toBe(1);
    expect(r.body.invoices.subtotal).toBe("2500000.0000");
    expect(r.body.revenue).toBe("5000000.0000");
    expect(r.body.expense).toBe("900000.0000");
    expect(r.body.netIncome).toBe("4100000.0000");
    expect(r.body.salesVsProfit).toBe("900000.0000");
    expect(r.body.invoiceVsLedger).toBe("-2500000.0000");
    expect(r.body.balanced).toBe(true);
    expect(r.body.marginPct).toBe("82.00");
  });

  it("GET /reports/export report=net-worth-chart & sales-vs-profit menghasilkan CSV", async () => {
    const s = await setup();
    await seed(s);
    const nw = await rawApi(s, "/reports/export?report=net-worth-chart&from=2026-01-01&to=2026-02-28&granularity=month");
    expect(nw.status).toBe(200);
    expect(nw.disposition).toContain("net-worth-chart");
    expect(nw.text).toContain("Periode,Aset,Liabilitas,Harta Bersih,Perubahan");
    expect(nw.text).toContain("Feb 2026,4100000.0000,0.0000,4100000.0000,1000000.0000");
    const sp = await rawApi(s, "/reports/export?report=sales-vs-profit&from=2026-01-01&to=2026-02-28");
    expect(sp.status).toBe(200);
    expect(sp.text).toContain("Selisih Penjualan vs Laba Rugi,900000.0000");
  });

  it("report-formats CRUD: buat, duplikat 409, list, update, get, delete, 404", async () => {
    const s = await setup();
    const created = await api(s, "/report-formats", {
      name: " Neraca Bulanan ",
      report: "balance-sheet",
      config: { asOf: "2026-02-28", junk: "drop" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.name).toBe("Neraca Bulanan");
    expect(created.body.config).toEqual({ asOf: "2026-02-28" });
    const id = created.body.id as string;

    const dup = await api(s, "/report-formats", { name: "Neraca Bulanan", report: "balance-sheet" });
    expect(dup.status).toBe(409);

    const badReport = await api(s, "/report-formats", { name: "X", report: "nope" });
    expect(badReport.status).toBe(400);

    const noName = await api(s, "/report-formats", { name: "  ", report: "balance-sheet" });
    expect(noName.status).toBe(400);

    const badConfig = await api(s, "/report-formats", { name: "Y", report: "balance-sheet", config: "str" });
    expect(badConfig.status).toBe(400);

    const list = await api(s, "/report-formats?report=balance-sheet");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.available).toContain("net-worth-chart");
    expect((await api(s, "/report-formats?report=net-worth-chart")).body.data.length).toBe(0);

    const one = await api(s, `/report-formats/${id}`);
    expect(one.status).toBe(200);
    expect(one.body.name).toBe("Neraca Bulanan");
    expect(one.body.createdAt).toBeTruthy();
    expect(one.body.updatedAt).toBeTruthy();

    const upd = await api(s, `/report-formats/${id}`, { name: "Neraca Feb", report: "net-worth-chart", config: { from: "2026-01-01", to: "2026-02-28", granularity: "month" } }, "PATCH");
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Neraca Feb");
    expect(upd.body.report).toBe("net-worth-chart");
    expect(upd.body.config.granularity).toBe("month");

    const updNameOnly = await api(s, `/report-formats/${id}`, { name: "Neraca Feb 2" }, "PATCH");
    expect(updNameOnly.status).toBe(200);
    expect(updNameOnly.body.report).toBe("net-worth-chart");
    expect(updNameOnly.body.config.to).toBe("2026-02-28");

    const del = await api(s, `/report-formats/${id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);

    const gone = await api(s, `/report-formats/${id}`);
    expect(gone.status).toBe(404);
    const delAgain = await api(s, `/report-formats/${id}`, undefined, "DELETE");
    expect(delAgain.status).toBe(404);
  });

  it("report-formats isolated per perusahaan", async () => {
    const a = await setup();
    const b = await setup();
    const created = await api(a, "/report-formats", { name: "Format A", report: "trial-balance" });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect((await api(b, "/report-formats")).body.data.length).toBe(0);
    expect((await api(b, `/report-formats/${id}`)).status).toBe(404);
    // nama sama di perusahaan lain boleh
    const other = await api(b, "/report-formats", { name: "Format A", report: "trial-balance" });
    expect(other.status).toBe(201);
  });
});
