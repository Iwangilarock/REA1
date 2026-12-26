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
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Komponen Co" },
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

async function journalLines(journalId: string) {
  const db = await getDb();
  const r = await db.query<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, jl.debit, jl.credit
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.journal_id = $1`,
    [journalId],
  );
  return Object.fromEntries(
    r.rows
      .map((x) => [x.code, { debit: String(Number(x.debit)), credit: String(Number(x.credit)) }] as const)
      .sort((a, b) => a[0].localeCompare(b[0])),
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

describe("F68 Master Karyawan & Komponen Gaji", () => {
  it("master karyawan menyimpan data lengkap dan menolak status tidak valid", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, {
      name: "Citra",
      ptkpStatus: "TK/0",
      baseSalary: "5000000",
      address: "Jl. Merdeka 1",
      idNumber: "3174001234567890",
      employmentStatus: "CONTRACT",
      isSalesperson: true,
      loginEnabled: true,
      bankName: "BCA",
      bankAccountNumber: "1234567890",
      bankAccountName: "Citra",
    });
    expect(emp.address).toBe("Jl. Merdeka 1");
    expect(emp.id_number).toBe("3174001234567890");
    expect(emp.employment_status).toBe("CONTRACT");
    expect(emp.is_salesperson).toBe(true);
    expect(emp.login_enabled).toBe(true);
    expect(emp.bank_name).toBe("BCA");
    expect(emp.bank_account_number).toBe("1234567890");

    const bad = await api(s, "/employees", { name: "X", employmentStatus: "FREELANCE" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("Invalid employment status");

    const upd = await api(s, `/employees/${emp.id}`, {
      bankAccountNumber: "999",
      employmentStatus: "PERMANENT",
      isSalesperson: false,
    }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.bank_account_number).toBe("999");
    expect(upd.body.employment_status).toBe("PERMANENT");
    expect(upd.body.is_salesperson).toBe(false);

    const list = await api(s, "/employees");
    const row = (list.body.data as any[]).find((e) => e.id === emp.id);
    expect(row.id_number).toBe("3174001234567890");
    expect(row.bank_name).toBe("BCA");
  });

  it("master komponen gaji: CRUD, kode unik, tipe dan akun divalidasi", async () => {
    const s = await setup();
    const accounts = (await api(s, "/accounts")).body.data as { id: string; code: string; type: string }[];
    const expAcc = accounts.find((a) => a.type === "EXPENSE" && a.code !== "6100")!;

    const c = await api(s, "/salary-components", {
      code: "tj-transport",
      name: "Tunjangan Transport",
      type: "EARNING",
      accountId: expAcc.id,
      isTaxable: false,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.code).toBe("TJ-TRANSPORT");
    expect(c.body.account_code).toBe(expAcc.code);
    expect(c.body.is_taxable).toBe(false);

    const dup = await api(s, "/salary-components", { code: "TJ-TRANSPORT", name: "Duplikat" });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toContain("already exists");

    const badType = await api(s, "/salary-components", { code: "X1", name: "X", type: "OTHER" });
    expect(badType.status).toBe(400);

    const badAcc = await api(s, "/salary-components", { code: "X2", name: "X", accountId: randomUUID() });
    expect(badAcc.status).toBe(400);
    expect(badAcc.body.message).toContain("Account not found");

    const upd = await api(s, `/salary-components/${c.body.id}`, {
      name: "Tunjangan Transportasi",
      isActive: false,
    }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.name).toBe("Tunjangan Transportasi");
    expect(upd.body.is_active).toBe(false);

    const list = await api(s, "/salary-components");
    expect((list.body.data as any[]).some((x) => x.id === c.body.id)).toBe(true);

    const del = await api(s, `/salary-components/${c.body.id}`, undefined, "DELETE");
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect(del.body.deleted).toBe(true);
  });

  it("payroll memakai komponen gaji: bruto, PPh 21 kena pajak, jurnal per akun, rincian tersimpan", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, { name: "Dodi", baseSalary: "9000000", ptkpStatus: "TK/0" });
    const pokok = await makeComponent(s, { code: "GAJI-POKOK", name: "Gaji Pokok", type: "EARNING" });
    const reimburse = await makeComponent(s, { code: "REIMBURSE", name: "Reimburse Kesehatan", type: "EARNING", isTaxable: false });
    const koperasi = await makeComponent(s, { code: "DED-KOPERASI", name: "Potongan Koperasi", type: "DEDUCTION" });

    const pr = await api(s, "/payrolls", {
      employeeId: emp.id,
      date: "2026-07-31",
      period: "2026-07",
      bankAccountId: s.bankAccountId,
      calculation: "RATE",
      pph21Rate: "5",
      components: [
        { componentId: pokok.id, amount: "1000000" },
        { componentId: reimburse.id, amount: "500000" },
        { componentId: koperasi.id, amount: "100000" },
      ],
    });
    expect(pr.status, JSON.stringify(pr.body)).toBe(201);
    expect(pr.body.gross).toBe("1500000.0000");
    expect(pr.body.total_deductions).toBe("100000.0000");
    expect(pr.body.pph21).toBe("50000.0000");
    expect(pr.body.net).toBe("1350000.0000");
    expect(pr.body.components).toHaveLength(3);

    const accounts = (await api(s, "/accounts")).body.data as { id: string; code: string }[];
    const bank = ((await api(s, "/bank-accounts")).body.data as any[]).find((b) => b.id === s.bankAccountId);
    const bankCode = accounts.find((a) => a.id === bank.account_id)!.code;
    const lines = await journalLines(pr.body.journal_id);
    expect(lines["6100"]).toEqual({ debit: "1500000", credit: "0" });
    expect(lines["2210"]).toEqual({ debit: "0", credit: "100000" });
    expect(lines["2200"]).toEqual({ debit: "0", credit: "50000" });
    expect(lines[bankCode]).toEqual({ debit: "0", credit: "1350000" });

    const list = await api(s, "/payrolls?period=2026-07");
    const row = (list.body.data as any[]).find((p) => p.id === pr.body.id);
    expect(row.components).toHaveLength(3);
    expect(row.components.map((c: any) => c.code).sort()).toEqual(["DED-KOPERASI", "GAJI-POKOK", "REIMBURSE"]);

    const used = await api(s, `/salary-components/${pokok.id}`, undefined, "DELETE");
    expect(used.status).toBe(400);
    expect(used.body.message).toContain("in use");
  });

  it("komponen tidak valid ditolak dan potongan tidak boleh melebihi bruto", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, { name: "Eka", baseSalary: "5000000" });
    const earn = await makeComponent(s, { code: "E1", name: "Earning", type: "EARNING" });
    const ded = await makeComponent(s, { code: "D1", name: "Deduction", type: "DEDUCTION" });

    const missing = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-08-31", period: "2026-08", bankAccountId: s.bankAccountId,
      components: [{ componentId: randomUUID(), amount: "100000" }],
    });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toContain("not found");

    const zero = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-08-31", period: "2026-08", bankAccountId: s.bankAccountId,
      components: [{ componentId: earn.id, amount: "0" }],
    });
    expect(zero.status).toBe(400);

    const over = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-08-31", period: "2026-08", bankAccountId: s.bankAccountId,
      pph21Rate: "0",
      components: [
        { componentId: earn.id, amount: "100000" },
        { componentId: ded.id, amount: "200000" },
      ],
    });
    expect(over.status).toBe(400);
    expect(over.body.message).toContain("Deductions exceed");
  });
});
