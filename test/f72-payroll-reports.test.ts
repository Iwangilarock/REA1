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
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(text) as Record<string, any>;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Payroll Report Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  return { token, companyId, bankAccountId: bank.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function rawApi(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return {
    status: res.status,
    contentType: res.headers.get("content-type") ?? "",
    disposition: res.headers.get("content-disposition") ?? "",
    text: await res.text(),
  };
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

async function makeEmployee(s: Ctx, body: Record<string, unknown>) {
  const r = await api(s, "/employees", body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string } & Record<string, any>;
}

async function makeComponent(s: Ctx, body: Record<string, unknown>) {
  const r = await api(s, "/salary-components", body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string } & Record<string, any>;
}

async function makePayroll(
  s: Ctx,
  employeeId: string,
  date: string,
  period: string,
  componentId: string,
  amount: string,
  opts: { pph21Rate?: string; components?: { componentId: string; amount: string }[] } = {},
) {
  const r = await api(s, "/payrolls", {
    employeeId,
    date,
    period,
    bankAccountId: s.bankAccountId,
    calculation: "RATE",
    pph21Rate: opts.pph21Rate ?? "0",
    components: opts.components ?? [{ componentId, amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string } & Record<string, any>;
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

describe("F72 Laporan Gaji & Slip Gaji", () => {
  it("rincian gaji per tahun: baris per payroll, rekap karyawan, total, validasi tahun", async () => {
    const s = await setup();
    const earn = await makeComponent(s, { code: "GP", name: "Gaji Pokok", type: "EARNING" });
    const a = await makeEmployee(s, { name: "Andi", position: "Staff", baseSalary: "1000000" });
    const b = await makeEmployee(s, { name: "Budi", position: "Supervisor", baseSalary: "3000000" });

    await makePayroll(s, a.id, "2026-01-31", "2026-01", earn.id, "1000000", { pph21Rate: "5" });
    await makePayroll(s, a.id, "2026-02-28", "2026-02", earn.id, "2000000", { pph21Rate: "5" });
    await makePayroll(s, b.id, "2026-01-31", "2026-01", earn.id, "3000000", { pph21Rate: "0" });

    const rep = await api(s, "/reports/payroll-yearly?year=2026");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.year).toBe("2026");
    expect(rep.body.total_gross).toBe("6000000.0000");
    expect(rep.body.total_pph21).toBe("150000.0000");
    expect(rep.body.total_net).toBe("5850000.0000");
    expect(rep.body.rows).toHaveLength(3);
    expect(rep.body.rows.map((r: any) => r.employee_name)).toEqual(["Andi", "Andi", "Budi"]);
    expect(rep.body.rows[0].period).toBe("2026-01");
    expect(rep.body.rows[0].date).toBe("2026-01-31");
    expect(rep.body.rows[0].gross).toBe("1000000.0000");
    expect(rep.body.rows[0].pph21).toBe("50000.0000");
    expect(rep.body.rows[0].net).toBe("950000.0000");

    expect(rep.body.employees).toHaveLength(2);
    const andi = rep.body.employees.find((e: any) => e.employee_id === a.id);
    expect(andi.months).toBe(2);
    expect(andi.position).toBe("Staff");
    expect(andi.gross).toBe("3000000.0000");
    expect(andi.pph21).toBe("150000.0000");
    expect(andi.net).toBe("2850000.0000");
    const budi = rep.body.employees.find((e: any) => e.employee_id === b.id);
    expect(budi.months).toBe(1);
    expect(budi.gross).toBe("3000000.0000");

    const empty = await api(s, "/reports/payroll-yearly?year=2025");
    expect(empty.status).toBe(200);
    expect(empty.body.rows).toHaveLength(0);
    expect(empty.body.total_gross).toBe("0.0000");

    const missing = await api(s, "/reports/payroll-yearly");
    expect(missing.status).toBe(400);
    expect(missing.body.message).toContain("year required");
    const bad = await api(s, "/reports/payroll-yearly?year=26");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("year required");

    const csv = await rawApi(s, "/reports/payroll-yearly.csv?year=2026");
    expect(csv.status).toBe(200);
    expect(csv.contentType).toContain("text/csv");
    expect(csv.contentType).toContain("charset=utf-8");
    expect(csv.disposition).toContain("payroll-yearly-2026.csv");
    const lines = csv.text.trimEnd().split("\r\n");
    expect(lines).toHaveLength(4);
    expect(csvCols(lines[0])).toHaveLength(11);
    expect(csvCols(lines[0])[0]).toBe("Tahun");
    expect(csvCols(lines[1])[0]).toBe("2026");
    expect(csvCols(lines[1])[1]).toBe("2026-01");
    expect(csvCols(lines[1])[4]).toBe("Andi");
    expect(csvCols(lines[1])[6]).toBe("1000000.0000");
    expect(csvCols(lines[1])[7]).toBe("50000.0000");
    expect(csvCols(lines[3])[4]).toBe("Budi");
  });

  it("porsi gaji karyawan: persentase bruto tiap karyawan dalam satu periode + CSV", async () => {
    const s = await setup();
    const earn = await makeComponent(s, { code: "GP", name: "Gaji Pokok", type: "EARNING" });
    const a = await makeEmployee(s, { name: "Ani", baseSalary: "1000000" });
    const b = await makeEmployee(s, { name: "Bambang", baseSalary: "3000000" });

    await makePayroll(s, a.id, "2026-03-31", "2026-03", earn.id, "1000000");
    await makePayroll(s, b.id, "2026-03-31", "2026-03", earn.id, "3000000");
    await makePayroll(s, b.id, "2026-04-30", "2026-04", earn.id, "5000000");

    const rep = await api(s, "/reports/payroll-proportion?period=2026-03");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.period).toBe("2026-03");
    expect(rep.body.total_gross).toBe("4000000.0000");
    expect(rep.body.rows).toHaveLength(2);
    expect(rep.body.rows[0].employee_name).toBe("Bambang");
    expect(rep.body.rows[0].gross).toBe("3000000.0000");
    expect(rep.body.rows[0].proportion).toBe("75.0000");
    expect(rep.body.rows[1].employee_name).toBe("Ani");
    expect(rep.body.rows[1].proportion).toBe("25.0000");

    const empty = await api(s, "/reports/payroll-proportion?period=2025-01");
    expect(empty.status).toBe(200);
    expect(empty.body.rows).toHaveLength(0);
    expect(empty.body.total_gross).toBe("0.0000");

    const bad = await api(s, "/reports/payroll-proportion?period=2026-3");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("period required");

    const csv = await rawApi(s, "/reports/payroll-proportion.csv?period=2026-03");
    expect(csv.status).toBe(200);
    expect(csv.disposition).toContain("payroll-proportion-2026-03.csv");
    const lines = csv.text.trimEnd().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(csvCols(lines[0])).toEqual(["Periode", "Karyawan", "Bruto", "Porsi (%)"]);
    expect(csvCols(lines[1])).toEqual(["2026-03", "Bambang", "3000000.0000", "75.0000"]);
    expect(csvCols(lines[2])).toEqual(["2026-03", "Ani", "1000000.0000", "25.0000"]);
  });

  it("slip gaji: identitas karyawan, komponen, total, validasi id, dan CSV", async () => {
    const s = await setup();
    const earn = await makeComponent(s, { code: "GP", name: "Gaji Pokok", type: "EARNING" });
    const ded = await makeComponent(s, { code: "KOP", name: "Potongan Koperasi", type: "DEDUCTION" });
    const emp = await makeEmployee(s, {
      name: "Citra",
      npwp: "123456789012345",
      position: "Admin",
      ptkpStatus: "TK/0",
      baseSalary: "5000000",
      bankName: "BCA",
      bankAccountNumber: "9876543210",
      bankAccountName: "Citra",
    });
    const pr = await makePayroll(s, emp.id, "2026-05-31", "2026-05", earn.id, "0", {
      pph21Rate: "5",
      components: [
        { componentId: earn.id, amount: "1000000" },
        { componentId: ded.id, amount: "100000" },
      ],
    });

    const slip = await api(s, `/payrolls/${pr.id}/slip`);
    expect(slip.status, JSON.stringify(slip.body)).toBe(200);
    expect(slip.body.number).toBe(pr.number);
    expect(slip.body.period).toBe("2026-05");
    expect(slip.body.date).toBe("2026-05-31");
    expect(slip.body.employee.name).toBe("Citra");
    expect(slip.body.employee.npwp).toBe("123456789012345");
    expect(slip.body.employee.position).toBe("Admin");
    expect(slip.body.employee.bank_name).toBe("BCA");
    expect(slip.body.employee.bank_account_number).toBe("9876543210");
    expect(slip.body.payment_bank_name).toBe("Bank");
    expect(slip.body.gross).toBe("1000000.0000");
    expect(slip.body.pph21).toBe("50000.0000");
    expect(slip.body.net).toBe("850000.0000");
    expect(slip.body.components).toHaveLength(2);
    expect(slip.body.components.map((c: any) => c.code).sort()).toEqual(["GP", "KOP"]);

    const missing = await api(s, `/payrolls/${randomUUID()}/slip`);
    expect(missing.status).toBe(404);
    expect(missing.body.message).toContain("Payroll not found");
    const badId = await api(s, "/payrolls/not-a-uuid/slip");
    expect(badId.status).toBe(404);

    const csv = await rawApi(s, `/payrolls/${pr.id}/slip.csv`);
    expect(csv.status).toBe(200);
    expect(csv.contentType).toContain("text/csv");
    expect(csv.disposition).toContain(`slip-gaji-${pr.number}.csv`);
    const lines = csv.text.trimEnd().split("\r\n");
    expect(csvCols(lines[0])).toEqual(["Jenis", "Kode", "Komponen", "Nilai"]);
    expect(lines).toHaveLength(1 + 2 + 5);
    const body = lines.slice(1).map(csvCols);
    expect(body.some((r) => r[0] === "EARNING" && r[1] === "GP" && r[3] === "1000000.0000")).toBe(true);
    expect(body.some((r) => r[0] === "DEDUCTION" && r[1] === "KOP" && r[3] === "100000.0000")).toBe(true);
    expect(body.find((r) => r[2] === "Bruto")?.[3]).toBe("1000000.0000");
    expect(body.find((r) => r[2] === "PPh 21")?.[3]).toBe("50000.0000");
    expect(body.find((r) => r[2] === "Neto")?.[3]).toBe("850000.0000");

    // payroll void tetap bisa dilihat slip-nya, status VOID
    const v = await api(s, `/payrolls/${pr.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    const afterVoid = await api(s, `/payrolls/${pr.id}/slip`);
    expect(afterVoid.status).toBe(200);
    expect(afterVoid.body.status).toBe("VOID");
    // payroll VOID tidak masuk laporan tahunan
    const repAfterVoid = await api(s, "/reports/payroll-yearly?year=2026");
    expect(repAfterVoid.body.rows).toHaveLength(0);
    expect(repAfterVoid.body.total_gross).toBe("0.0000");
  });
});
