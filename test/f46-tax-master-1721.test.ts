import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { pph21Annual } from "../src/ledger/pph21.js";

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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f46${randomUUID()}@example.com`, password: "secret123", companyName: "Form 1721 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  return { token, companyId, bankAccountId: bank.id };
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
  const text = await res.text();
  return {
    status: res.status,
    text,
    contentType: res.headers.get("content-type") ?? "",
    disposition: res.headers.get("content-disposition") ?? "",
  };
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
  if (app) await app.close();
});

describe("F46 tax master & Form 1721", () => {
  it("seeds all nine tax kinds, creates custom kind, deletes, and rejects invalid kind", async () => {
    const s = await setup();
    const list = await api(s, "/taxes");
    expect(list.status).toBe(200);
    const kinds = (list.body.data as any[]).map((t) => t.kind);
    for (const k of ["PPN_OUT", "PPN_IN", "PPH21", "PPH23", "PPH_FINAL", "PPH_15", "PPH_22", "PPH_24", "PPH_4_2"]) {
      expect(kinds).toContain(k);
    }

    const created = await api(s, "/taxes", { code: "P4-2", name: "PPh Final 4 ayat 2", kind: "PPH_4_2", rate: 2 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.kind).toBe("PPH_4_2");
    expect(created.body.account_code).toBe("2200");

    const bad = await api(s, "/taxes", { code: "BAD", name: "Bad", kind: "PPH_99", rate: 1 });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid tax kind");

    const del = await api(s, `/taxes/${created.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const again = await api(s, `/taxes/${created.body.id}`, undefined, "DELETE");
    expect(again.status).toBe(404);
    const after = await api(s, "/taxes");
    expect((after.body.data as any[]).some((t) => t.code === "P4-2")).toBe(false);
  });

  it("builds Form 1721 with 12 monthly periods, 1721-I rows, totals and CSV", async () => {
    const s = await setup();
    await api(s, "/settings", { npwp: "0123456789012345", address: "Jl. Sudirman No. 1, Jakarta" }, "PUT");

    const emp = await api(s, "/employees", {
      name: "Rina", npwp: "0123456789012345", position: "Staff",
      baseSalary: "30000000", ptkpStatus: "TK/0", pensionContribution: "100000",
    });
    expect(emp.status, JSON.stringify(emp.body)).toBe(201);
    for (const [period, date] of [["2026-01", "2026-01-31"], ["2026-02", "2026-02-28"]]) {
      const p = await api(s, "/payrolls", {
        employeeId: emp.body.id, date, period, bankAccountId: s.bankAccountId, pph21Rate: "5",
      });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
    }

    const rep = await api(s, "/reports/pph21-1721?year=2026");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.form).toBe("1721");
    expect(rep.body.year).toBe("2026");
    expect(rep.body.company.npwp).toBe("0123456789012345");
    expect(rep.body.company.address).toBe("Jl. Sudirman No. 1, Jakarta");
    expect(rep.body.months.length).toBe(12);
    expect(rep.body.months[0]).toEqual({
      period: "2026-01", employees: 1, gross: "30000000.0000", pph21: "1500000.0000",
    });
    expect(rep.body.months[1]).toEqual({
      period: "2026-02", employees: 1, gross: "30000000.0000", pph21: "1500000.0000",
    });
    expect(rep.body.months[2]).toEqual({
      period: "2026-03", employees: 0, gross: "0.0000", pph21: "0.0000",
    });

    expect(rep.body.rows.length).toBe(1);
    expect(rep.body.rows[0].employee_name).toBe("Rina");
    expect(rep.body.rows[0].months).toBe(2);
    const annual = pph21Annual(60_000_000, "TK/0", 200_000);
    expect(Number(rep.body.total.gross)).toBe(60000000);
    expect(Number(rep.body.total.withheld)).toBe(3000000);
    expect(Number(rep.body.total.tax_annual)).toBe(annual.tax);
    expect(Number(rep.body.total.difference)).toBe(annual.tax - 3000000);
    expect(rep.body.total.employees).toBe(1);

    const csv = await rawApi(s, "/reports/pph21-1721.csv?year=2026");
    expect(csv.status).toBe(200);
    expect(csv.contentType).toContain("text/csv");
    expect(csv.disposition).toContain("1721-2026.csv");
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe(
      "Tahun,NPWP Pemberi Kerja,Nama Pemberi Kerja,NPWP,Nama,PTKP,Masa Kerja (Bulan),Bruto,PPh 21 Dipotong,PPh 21 Terutang,Selisih",
    );
    expect(lines.length).toBe(3);
    expect(lines[1]).toBe(
      `2026,0123456789012345,Form 1721 Co,0123456789012345,Rina,TK/0,2,60000000.0000,3000000.0000,${annual.tax}.0000,${annual.tax - 3000000}.0000`,
    );
    expect(lines[2]).toBe(
      `2026,0123456789012345,Form 1721 Co,TOTAL,1 karyawan,,,60000000.0000,3000000.0000,${annual.tax}.0000,${annual.tax - 3000000}.0000`,
    );

    const bad = await api(s, "/reports/pph21-1721?year=26");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("year must be YYYY");
  });
});
