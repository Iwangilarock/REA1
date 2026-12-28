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
    body: { email: `p15${randomUUID()}@example.com`, password: "secret123", companyName: "PPh 15 Co" },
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

describe("F159 SPT Masa PPh 15 + bukti potong", () => {
  it("agregasi norma pelayaran/penerbangan, CSV, bukti potong, void dikecualikan", async () => {
    const s = await setup();

    // Pelayaran dalam negeri 1,8% dari 100.000.000
    const sea = await api(s, "/pph-final-withholdings", {
      date: "2026-01-10",
      taxKind: "PPH_15",
      type: "WITHHELD",
      counterpartName: "PT Samudra Line",
      taxObject: "PELAYARAN_DALAM_NEGERI",
      baseAmount: "100000000",
      rate: "1.8",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(sea.status, JSON.stringify(sea.body)).toBe(201);
    expect(sea.body.number).toMatch(/^BP15-\d{6}$/);
    expect(sea.body.amount).toBe("1800000.0000");

    // Penerbangan dalam negeri 1,2% dari 50.000.000
    const air = await api(s, "/pph-final-withholdings", {
      date: "2026-01-20",
      taxKind: "PPH_15",
      type: "WITHHELD",
      counterpartName: "PT Angkasa Air",
      taxObject: "PENERBANGAN_DALAM_NEGERI",
      baseAmount: "50000000",
      rate: "1.2",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(air.status, JSON.stringify(air.body)).toBe(201);
    expect(air.body.amount).toBe("600000.0000");

    // Bulan lain: tidak masuk SPT Januari
    const feb = await api(s, "/pph-final-withholdings", {
      date: "2026-02-05",
      taxKind: "PPH_15",
      type: "WITHHELD",
      counterpartName: "PT Samudra Line",
      taxObject: "PELAYARAN_DALAM_NEGERI",
      baseAmount: "20000000",
      rate: "1.8",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(feb.status, JSON.stringify(feb.body)).toBe(201);

    // Dokumen di-void: dikecualikan dari SPT
    const voided = await api(s, "/pph-final-withholdings", {
      date: "2026-01-25",
      taxKind: "PPH_15",
      type: "WITHHELD",
      counterpartName: "PT Batal Laut",
      taxObject: "PELAYARAN_DALAM_NEGERI",
      baseAmount: "10000000",
      rate: "1.8",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    const v = await api(s, `/pph-final-withholdings/${voided.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(200);

    const rep = await api(s, "/reports/pph15-return?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.norma.length).toBe(2);
    expect(rep.body.rows.length).toBe(2);
    expect(rep.body.total.count).toBe(2);
    expect(rep.body.total.baseAmount).toBe("150000000.0000");
    expect(rep.body.total.amount).toBe("2400000.0000");
    const seaRow = rep.body.rows.find((r: any) => r.counterpartName === "PT Samudra Line");
    expect(seaRow.normaLabel).toBe("Pelayaran dalam negeri");
    expect(seaRow.normaRate).toBe("1.8");
    const airRow = rep.body.rows.find((r: any) => r.counterpartName === "PT Angkasa Air");
    expect(airRow.normaLabel).toBe("Penerbangan dalam negeri");
    expect(airRow.normaRate).toBe("1.2");
    expect(rep.body.rows.find((r: any) => r.counterpartName === "PT Batal Laut")).toBeUndefined();

    const csv = await rawApi(s, "/reports/pph15-return.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.type).toContain("text/csv");
    expect(csv.text).toContain("PT Samudra Line");
    expect(csv.text).toContain("PELAYARAN_DALAM_NEGERI");
    expect(csv.text).not.toContain("PT Batal Laut");

    const bupot = await api(s, "/reports/pph15-bupot?month=2026-01");
    expect(bupot.status, JSON.stringify(bupot.body)).toBe(200);
    expect(bupot.body.rows.length).toBe(2);
    expect(bupot.body.total.amount).toBe("2400000.0000");
    expect(bupot.body.rows[0].number).toMatch(/^BP15-/);

    const bad = await api(s, "/reports/pph15-return?month=2026-13");
    expect(bad.status).toBe(400);
  });
});
