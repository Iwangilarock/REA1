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
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
  raw: (path: string) => Promise<Response>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f214${randomUUID()}@example.com`, password: "secret123", companyName: "F214 Rekap PPh" },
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
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const raw = (path: string) =>
    fetch(base + `/api/v1${path}`, { headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId } });
  return { token, companyId, bankAccountId: bank.id, acc, api, raw };
}

async function makePph21(s: Ctx, date: string, grossAmount: string) {
  const r = await s.api("/pph21-withholdings", {
    date, type: "WITHHELD", taxKind: "PPH_21", counterpartName: "Citra Tenaga Ahli",
    counterpartTin: "3171000000000123", taxObjectCode: "21-100-07", taxObject: "Imbalan jasa tenaga ahli",
    grossAmount, deemed: "50", rate: "10", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function makePph23(s: Ctx, date: string, baseAmount: string) {
  const r = await s.api("/pph23-withholdings", {
    date, type: "WITHHELD", counterpartName: "PT Jasa Konsultan", taxObject: "Jasa Konsultan",
    baseAmount, expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function makeFinal(s: Ctx, date: string, taxKind: string, type: string, baseAmount: string, rate: string) {
  const r = await s.api("/pph-final-withholdings", {
    date, taxKind, type, counterpartName: `Lawan ${taxKind}`, taxObject: "Objek pajak",
    baseAmount, rate, expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F214: Rekap PPh potong/pungut lintas jenis per masa", () => {
  it("menggabungkan PPh 21/23/15/4(2)/22/24/26/Final; mengecualikan VOID; total per jenis & per arah", async () => {
    const s = await setup();
    const w21 = await makePph21(s, "2026-01-15", "10000000"); // deemed 50% x 10% = 500.000
    expect(w21.amount).toBe("500000.0000");
    const w23 = await makePph23(s, "2026-01-20", "10000000"); // 2% = 200.000
    expect(w23.amount).toBe("200000.0000");
    const w42 = await makeFinal(s, "2026-01-25", "PPH_4_2", "WITHHELD", "1000000", "10"); // 100.000
    expect(w42.amount).toBe("100000.0000");
    const w22 = await makeFinal(s, "2026-02-05", "PPH_22", "WITHHELD", "5000000", "1.5"); // 75.000
    expect(w22.amount).toBe("75000.0000");
    const wfin = await makeFinal(s, "2026-02-10", "PPH_FINAL", "RECEIVED", "500000", "20"); // 100.000
    expect(wfin.amount).toBe("100000.0000");
    const wVoid = await makePph23(s, "2026-02-12", "2000000");
    const v = await s.api(`/pph23-withholdings/${wVoid.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(200);

    const all = await s.api("/reports/withholding-recap");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.count).toBe(5);
    expect(all.body.rows.map((r: any) => [r.month, r.kind, r.type])).toEqual([
      ["2026-01", "PPH21", "WITHHELD"],
      ["2026-01", "PPH23", "WITHHELD"],
      ["2026-01", "PPH42", "WITHHELD"],
      ["2026-02", "PPH22", "WITHHELD"],
      ["2026-02", "PPH_FINAL", "RECEIVED"],
    ]);
    expect(all.body.rows[0]).toMatchObject({
      label: "PPh 21", directionLabel: "Dipotong", count: 1, base: "10000000.0000", amount: "500000.0000",
    });
    expect(all.body.rows[4]).toMatchObject({ label: "PPh Final", directionLabel: "Diterima", amount: "100000.0000" });
    // total: base 26.500.000, pajak 975.000
    expect(all.body.summary).toEqual({ count: 5, base: "26500000.0000", amount: "975000.0000" });
    expect(all.body.byType.withheld).toEqual({ count: 4, base: "26000000.0000", amount: "875000.0000" });
    expect(all.body.byType.received).toEqual({ count: 1, base: "500000.0000", amount: "100000.0000" });
    expect(all.body.byKind.map((k: any) => [k.kind, k.amount])).toEqual([
      ["PPH21", "500000.0000"],
      ["PPH23", "200000.0000"],
      ["PPH42", "100000.0000"],
      ["PPH22", "75000.0000"],
      ["PPH_FINAL", "100000.0000"],
    ]);

    // filter tahun
    const y = await s.api("/reports/withholding-recap?year=2026");
    expect(y.body.count).toBe(5);
    const y0 = await s.api("/reports/withholding-recap?year=2025");
    expect(y0.body.count).toBe(0);
    expect(y0.body.summary).toEqual({ count: 0, base: "0.0000", amount: "0.0000" });

    // filter bulan
    const jan = await s.api("/reports/withholding-recap?month=2026-01");
    expect(jan.body.count).toBe(3);
    expect(jan.body.summary.amount).toBe("800000.0000");

    // filter jenis + type
    const p23 = await s.api("/reports/withholding-recap?kind=PPH23");
    expect(p23.body.count).toBe(1);
    expect(p23.body.rows[0].amount).toBe("200000.0000");
    const p42alias = await s.api("/reports/withholding-recap?kind=4(2)");
    expect(p42alias.status, JSON.stringify(p42alias.body)).toBe(200);
    expect(p42alias.body.rows[0].kind).toBe("PPH42");
    const recv = await s.api("/reports/withholding-recap?type=RECEIVED");
    expect(recv.body.count).toBe(1);
    expect(recv.body.rows[0].type).toBe("RECEIVED");
    const janFinal = await s.api("/reports/withholding-recap?month=2026-01&kind=PPH_FINAL&type=WITHHELD");
    expect(janFinal.body.count).toBe(0);
  });

  it("validasi parameter tidak sah → 400", async () => {
    const s = await setup();
    for (const qs of ["month=2026-1", "month=xx", "year=26", "year=2026x", "month=2026-01&year=2026", "kind=SALAH", "type=LAIN"]) {
      const r = await s.api(`/reports/withholding-recap?${qs}`);
      expect(r.status, `${qs}: ${JSON.stringify(r.body)}`).toBe(400);
    }
  });

  it("CSV: header, nama file per masa/jenis, isi baris", async () => {
    const s = await setup();
    await makePph21(s, "2026-01-15", "10000000");
    await makeFinal(s, "2026-01-25", "PPH_4_2", "WITHHELD", "1000000", "10");

    const res = await s.raw("/reports/withholding-recap.csv?month=2026-01");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain('filename="rekap-pajak-potong-2026-01.csv"');
    const text = (await res.text()).replace(/^\uFEFF/, "").trim();
    const lines = text.split(/\r?\n/);
    expect(lines[0]).toBe("Bulan,Jenis Pajak,Arah,Jumlah,DPP,Pajak");
    expect(lines.length).toBe(3);
    expect(lines[1]).toContain("2026-01,PPh 21,Dipotong,1,10000000.0000,500000.0000");
    expect(lines[2]).toContain("2026-01,PPh 4(2),Dipotong,1,1000000.0000,100000.0000");

    const resYear = await s.raw("/reports/withholding-recap.csv?year=2026&kind=PPH42");
    expect(resYear.headers.get("content-disposition")).toContain('filename="rekap-pajak-potong-2026-pph42.csv"');
  });
});
