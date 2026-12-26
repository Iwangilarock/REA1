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
  return { status: res.status, body, text };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  acc: (code: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `epph${randomUUID()}@example.com`, password: "secret123", companyName: "ePPh Co" },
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

async function makeContact(s: Ctx, body: Record<string, unknown>) {
  const r = await api(s, "/contacts", {
    type: "BOTH",
    code: `C-${randomUUID().slice(0, 8)}`,
    ...body,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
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

describe("F55 ePPh 2326 dan ePPh 1771 CSV", () => {
  it("ePPh 2326: gabung bukti potong PPh 23 dan PPh 26, JSON dan CSV", async () => {
    const s = await setup();
    const supplier = await makeContact(s, { name: "PT Jasa Konsultan", npwp: "01.234.567.8-901.234" });

    const w23 = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa Konsultan",
      contactId: supplier.id,
      taxObject: "Jasa Konsultan",
      baseAmount: "10000000",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(w23.status, JSON.stringify(w23.body)).toBe(201);
    expect(w23.body.amount).toBe("200000.0000");

    const w26 = await api(s, "/pph21-withholdings", {
      date: "2026-01-18",
      taxKind: "PPH_26",
      type: "WITHHELD",
      counterpartName: "John Foreign",
      counterpartTin: "",
      counterpartCountry: "USA",
      counterpartDob: "1980-05-01",
      counterpartPassport: "P1234567",
      taxObjectCode: "27-100-01",
      taxObject: "Jasa konsultasi",
      grossAmount: "1000000",
      deemed: "50",
      rate: "20",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(w26.status, JSON.stringify(w26.body)).toBe(201);
    expect(w26.body.amount).toBe("100000.0000");

    // masa berbeda: tidak ikut laporan Januari
    const feb = await api(s, "/pph23-withholdings", {
      date: "2026-02-10",
      type: "WITHHELD",
      counterpartName: "PT Jasa Konsultan",
      contactId: supplier.id,
      taxObject: "Jasa Konsultan",
      baseAmount: "5000000",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(feb.status, JSON.stringify(feb.body)).toBe(201);

    const rep = await api(s, "/reports/epph-2326?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.rows.length).toBe(2);
    expect(rep.body.rows[0].no).toBe(1);
    expect(rep.body.rows[0].taxType).toBe("23");
    expect(rep.body.rows[0].npwp).toBe("012345678901234");
    expect(rep.body.rows[0].hasNpwp).toBe(true);
    expect(rep.body.rows[0].counterpartName).toBe("PT Jasa Konsultan");
    expect(rep.body.rows[0].signer).toBe("ePPh Co");
    expect(rep.body.rows[1].taxType).toBe("26");
    expect(rep.body.rows[1].hasNpwp).toBe(false);
    expect(rep.body.rows[1].country).toBe("USA");
    expect(rep.body.rows[1].passport).toBe("P1234567");
    expect(rep.body.rows[1].objectCode).toBe("27-100-01");
    expect(rep.body.totals.count).toBe(2);
    expect(rep.body.totals.grossAmount).toBe("11000000.0000");
    expect(rep.body.totals.amount).toBe("300000.0000");
    expect(rep.body.totals.pph23Amount).toBe("200000.0000");
    expect(rep.body.totals.pph26Amount).toBe("100000.0000");

    const csv = await api(s, "/reports/epph-2326.csv?month=2026-01");
    expect(csv.status, csv.text).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0]).toContain("Ber-NPWP ? (Y/N)");
    expect(lines[0]).toContain("Penghasilan Bruto");
    expect(lines[0]).toContain("PPh Dipotong");
    expect(lines.length).toBe(3);
    expect(lines[1]).toContain("15/01/2026");
    expect(lines[1]).toContain("Y,012345678901234");
    expect(lines[1]).toContain(",10000000,2,200000,");
    expect(lines[2]).toContain("N,,");
    expect(lines[2]).toContain("John Foreign");
    expect(lines[2]).toContain("USA");
    expect(lines[2]).toContain("01/05/1980");
    expect(lines[2]).toContain(",1000000,20,100000,");

    const bad = await api(s, "/reports/epph-2326?month=2026-13");
    expect(bad.status).toBe(400);
    const unauth = await call("/api/v1/reports/epph-2326?month=2026-01");
    expect(unauth.status).toBe(401);
  });

  it("ePPh 1771: Lampiran III kredit pajak PPh 23 (bukti potong diterima)", async () => {
    const s = await setup();
    const customer = await makeContact(s, {
      name: "PT Pelanggan",
      npwp: "09.876.543.2-109.876",
      address: "Jl. Sudirman No. 1, Jakarta",
    });

    const recv = await api(s, "/pph23-withholdings", {
      date: "2026-03-20",
      type: "RECEIVED",
      counterpartName: "PT Pelanggan",
      contactId: customer.id,
      taxObject: "Jasa Perbaikan",
      baseAmount: "10000000",
      bankAccountId: s.bankAccountId,
    });
    expect(recv.status, JSON.stringify(recv.body)).toBe(201);
    expect(recv.body.amount).toBe("200000.0000");

    const sewa = await api(s, "/pph23-withholdings", {
      date: "2026-04-05",
      type: "RECEIVED",
      counterpartName: "PT Pelanggan",
      contactId: customer.id,
      taxObject: "Sewa Mesin",
      baseAmount: "4000000",
      bankAccountId: s.bankAccountId,
    });
    expect(sewa.status, JSON.stringify(sewa.body)).toBe(201);

    // tahun berbeda: tidak ikut 2026
    const other = await api(s, "/pph23-withholdings", {
      date: "2025-12-31",
      type: "RECEIVED",
      counterpartName: "PT Pelanggan",
      contactId: customer.id,
      taxObject: "Jasa Perbaikan",
      baseAmount: "1000000",
      bankAccountId: s.bankAccountId,
    });
    expect(other.status, JSON.stringify(other.body)).toBe(201);

    const rep = await api(s, "/reports/epph-1771?year=2026");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.year).toBe("2026");
    expect(rep.body.rows.length).toBe(2);
    expect(rep.body.rows[0].npwp).toBe("098765432109876");
    expect(rep.body.rows[0].taxType).toBe("23");
    expect(rep.body.rows[0].incomeType).toBe("24");
    expect(rep.body.rows[0].address).toBe("Jl. Sudirman No. 1, Jakarta");
    expect(rep.body.rows[0].objectAmount).toBe("10000000.0000");
    expect(rep.body.rows[0].amount).toBe("200000.0000");
    expect(rep.body.rows[1].incomeType).toBe("25");
    expect(rep.body.totals.count).toBe(2);
    expect(rep.body.totals.objectAmount).toBe("14000000.0000");
    expect(rep.body.totals.amount).toBe("280000.0000");

    const csv = await api(s, "/reports/epph-1771.csv?year=2026");
    expect(csv.status, csv.text).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0]).toContain("Nama Pemotong/Pemungut");
    expect(lines[0]).toContain("Objek Potput (Rupiah)");
    expect(lines[0]).toContain("PPh Potput");
    expect(lines.length).toBe(3);
    expect(lines[1]).toContain("PT Pelanggan,098765432109876,23,24,10000000,200000,");
    expect(lines[1]).toContain("20/03/2026");
    expect(lines[1]).toContain("Jl. Sudirman No. 1, Jakarta");
    expect(lines[2]).toContain(",23,25,4000000,80000,");

    const bad = await api(s, "/reports/epph-1771?year=26");
    expect(bad.status).toBe(400);
    const unauth = await call("/api/v1/reports/epph-1771.csv?year=2026");
    expect(unauth.status).toBe(401);
  });
});
