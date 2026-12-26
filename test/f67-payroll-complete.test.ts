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
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Gaji Co" },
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

describe("F67 Pencatatan Gaji lengkap", () => {
  it("THR/Bonus memakai PPh 21 INCREMENTAL (tarif marginal)", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, { name: "Ani", baseSalary: "20000000", ptkpStatus: "TK/0" });
    const jan = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankAccountId,
      calculation: "RATE", pph21Rate: "5",
    });
    expect(jan.status, JSON.stringify(jan.body)).toBe(201);
    expect(jan.body.pph21).toBe("1000000.0000");
    expect(jan.body.pph21_due_date).toBe("2026-02-10");

    const thr = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-05-20", period: "2026-05", bankAccountId: s.bankAccountId,
      gross: "40000000", kind: "THR",
    });
    expect(thr.status, JSON.stringify(thr.body)).toBe(201);
    expect(thr.body.calculation).toBe("INCREMENTAL");
    expect(thr.body.kind).toBe("THR");
    expect(thr.body.pph21).toBe("150000.0000");
    expect(thr.body.net).toBe("39850000.0000");
    expect(thr.body.pph21_info.kind).toBe("THR");
    expect(thr.body.pph21_info.baseAnnualTax).toBe(0);
    expect(thr.body.pph21_info.annualTax).toBe(150000);
    expect(thr.body.pph21_info.marginalTax).toBe(150000);

    const bonus = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-06-20", period: "2026-06", bankAccountId: s.bankAccountId,
      gross: "40000000", kind: "BONUS", calculation: "INCREMENTAL",
    });
    expect(bonus.status, JSON.stringify(bonus.body)).toBe(201);
    expect(bonus.body.calculation).toBe("INCREMENTAL");
    expect(bonus.body.pph21_info.baseGross).toBe(60000000);
  });

  it("Desember otomatis TRUE_UP dan recount setahun", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, { name: "Budi", baseSalary: "20000000", ptkpStatus: "TK/0" });
    for (let m = 1; m <= 11; m++) {
      const period = `2026-${String(m).padStart(2, "0")}`;
      const r = await api(s, "/payrolls", {
        employeeId: emp.id, date: `${period}-28`, period, bankAccountId: s.bankAccountId,
        calculation: "RATE", pph21Rate: "5",
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.pph21).toBe("1000000.0000");
    }
    const dec = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-12-28", period: "2026-12", bankAccountId: s.bankAccountId,
    });
    expect(dec.status, JSON.stringify(dec.body)).toBe(201);
    expect(dec.body.calculation).toBe("TRUE_UP");
    expect(dec.body.pph21_info.annualGross).toBe(240000000);
    expect(dec.body.pph21_info.annualTax).toBe(21000000);
    expect(dec.body.pph21_info.ytdWithheld).toBe("11000000.0000");
    expect(dec.body.pph21).toBe("10000000.0000");
    expect(dec.body.net).toBe("10000000.0000");
    const lines = await journalLines(dec.body.journal_id);
    expect(lines).toEqual({
      "1110": { debit: "0", credit: "10000000" },
      "2200": { debit: "0", credit: "10000000" },
      "6100": { debit: "20000000", credit: "0" },
    });
  });

  it("karyawan baru: pro-rata bulan mulai, penghasilan & PPh sebelumnya", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, {
      name: "Citra", baseSalary: "20000000", ptkpStatus: "TK/0",
      pphStartDate: "2026-07", priorGross: "100000000", priorPph21: "2000000",
    });
    expect(emp.pph_start_date).toBe("2026-07-01");
    expect(emp.prior_gross).toBe("100000000.0000");
    expect(emp.prior_pph21).toBe("2000000.0000");
    expect(emp.taxable).toBe(true);

    const before = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-06-28", period: "2026-06", bankAccountId: s.bankAccountId,
    });
    expect(before.status).toBe(400);
    expect(before.body.message).toContain("before employee PPh 21 start month 2026-07");

    const jul = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-07-28", period: "2026-07", bankAccountId: s.bankAccountId,
      calculation: "ANNUAL",
    });
    expect(jul.status, JSON.stringify(jul.body)).toBe(201);
    expect(jul.body.pph21_info.months).toBe(6);
    expect(jul.body.pph21_info.annualGross).toBe(220000000);
    expect(jul.body.pph21_info.annualTax).toBe(18000000);
    expect(jul.body.pph21).toBe("3000000.0000");

    for (const m of [8, 9, 10, 11]) {
      const period = `2026-${String(m).padStart(2, "0")}`;
      const r = await api(s, "/payrolls", {
        employeeId: emp.id, date: `${period}-28`, period, bankAccountId: s.bankAccountId,
        calculation: "ANNUAL",
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const dec = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-12-28", period: "2026-12", bankAccountId: s.bankAccountId,
    });
    expect(dec.status, JSON.stringify(dec.body)).toBe(201);
    expect(dec.body.calculation).toBe("TRUE_UP");
    expect(dec.body.pph21_info.annualGross).toBe(220000000);
    expect(dec.body.pph21_info.annualTax).toBe(18000000);
    expect(dec.body.pph21_info.priorPph21).toBe("2000000.0000");
    expect(dec.body.pph21).toBe("1000000.0000");
  });

  it("karyawan non-taxable, akun kustom, jatuh tempo, gaji PAYABLE lalu bayar lalu void", async () => {
    const s = await setup();
    const accounts = (await api(s, "/accounts")).body.data as { id: string; code: string; type: string }[];
    const salaryAcc = accounts.find((a) => a.type === "EXPENSE" && a.code !== "6100")!;
    const taxAcc = accounts.find((a) => a.type === "LIABILITY" && a.code !== "2200" && a.code !== "2210" && a.code !== "2211")!;

    const nonTax = await makeEmployee(s, { name: "Dodi", baseSalary: "10000000", taxable: false });
    const rNon = await api(s, "/payrolls", {
      employeeId: nonTax.id, date: "2026-02-28", period: "2026-02", paymentMethod: "PAYABLE",
      salaryAccountId: salaryAcc.id, pph21AccountId: taxAcc.id, pph21DueDate: "2026-03-20",
    });
    expect(rNon.status, JSON.stringify(rNon.body)).toBe(201);
    expect(rNon.body.pph21).toBe("0.0000");
    expect(rNon.body.payment_method).toBe("PAYABLE");
    expect(rNon.body.bank_account_id).toBeNull();
    expect(rNon.body.pph21_due_date).toBe("2026-03-20");
    expect(rNon.body.salary_account_id).toBe(salaryAcc.id);
    expect(rNon.body.pph21_account_id).toBe(taxAcc.id);
    expect(rNon.body.pph21_info.taxable).toBe(false);
    expect(await journalLines(rNon.body.journal_id)).toEqual({
      [salaryAcc.code]: { debit: "10000000", credit: "0" },
      "2211": { debit: "0", credit: "10000000" },
    });

    const bankAcc = ((await api(s, "/bank-accounts")).body.data as any[]).find((b) => b.id === s.bankAccountId);
    const bankCode = accounts.find((a) => a.id === bankAcc.account_id)!.code;

    const taxable = await makeEmployee(s, { name: "Eka", baseSalary: "20000000", ptkpStatus: "TK/0" });
    const rTax = await api(s, "/payrolls", {
      employeeId: taxable.id, date: "2026-02-28", period: "2026-02", bankAccountId: s.bankAccountId,
      salaryAccountId: salaryAcc.id, pph21AccountId: taxAcc.id, pph21Rate: "5",
    });
    expect(rTax.status, JSON.stringify(rTax.body)).toBe(201);
    expect(rTax.body.pph21).toBe("1000000.0000");
    expect(rTax.body.net).toBe("19000000.0000");
    expect(await journalLines(rTax.body.journal_id)).toEqual({
      [salaryAcc.code]: { debit: "20000000", credit: "0" },
      [taxAcc.code]: { debit: "0", credit: "1000000" },
      [bankCode]: { debit: "0", credit: "19000000" },
    });

    const list = await api(s, "/payrolls?period=2026-02");
    const paid = list.body.data.find((x: any) => x.id === rNon.body.id);
    expect(paid.payment_method).toBe("PAYABLE");
    expect(paid.paid_date).toBeNull();
    expect(paid.payment_journal_id).toBeNull();

    const pay = await api(s, `/payrolls/${rNon.body.id}/pay`, { date: "2026-03-05", bankAccountId: s.bankAccountId });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.paid_date).toBe("2026-03-05");
    expect(pay.body.bank_account_id).toBe(s.bankAccountId);
    expect(await journalLines(pay.body.payment_journal_id)).toEqual({
      [bankCode]: { debit: "0", credit: "10000000" },
      "2211": { debit: "10000000", credit: "0" },
    });

    const payAgain = await api(s, `/payrolls/${rNon.body.id}/pay`, { date: "2026-03-06", bankAccountId: s.bankAccountId });
    expect(payAgain.status).toBe(400);
    expect(payAgain.body.message).toBe("Payroll already paid");

    const listPaid = await api(s, "/payrolls?period=2026-02");
    const paidRow = listPaid.body.data.find((x: any) => x.id === rNon.body.id);
    expect(paidRow.paid_date).toBe("2026-03-05");
    expect(paidRow.payment_journal_id).toBe(pay.body.payment_journal_id);

    const notPayable = await api(s, `/payrolls/${rTax.body.id}/pay`, { date: "2026-03-05", bankAccountId: s.bankAccountId });
    expect(notPayable.status).toBe(400);
    expect(notPayable.body.message).toBe("Payroll is not payable");

    const voided = await api(s, `/payrolls/${rNon.body.id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(voided.body.status).toBe("VOID");
    expect(voided.body.payment_reversal_number).toBeTruthy();
    const db = await getDb();
    const j = await db.query<{ status: string }>(
      `SELECT status FROM journals WHERE id IN ($1, $2)`,
      [rNon.body.journal_id, pay.body.payment_journal_id],
    );
    expect(j.rows.map((x) => x.status)).toEqual(["VOID", "VOID"]);

    const upd = await api(s, `/employees/${nonTax.id}`, { taxable: true, pphStartDate: "2026-02" }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.taxable).toBe(true);
    expect(upd.body.pph_start_date).toBe("2026-02-01");
  });

  it("validasi input payroll dan karyawan", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, { name: "Fajar", baseSalary: "10000000" });

    const noBank = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01",
    });
    expect(noBank.status).toBe(400);
    expect(noBank.body.message).toBe("bankAccountId required");

    const badMethod = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", paymentMethod: "CASH",
    });
    expect(badMethod.status).toBe(400);
    expect(badMethod.body.message).toBe("Invalid payment method");

    const badDate = await api(s, "/payrolls", {
      employeeId: emp.id, date: "31-01-2026", period: "2026-01", bankAccountId: s.bankAccountId,
    });
    expect(badDate.status).toBe(400);

    const badCalc = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankAccountId, calculation: "X",
    });
    expect(badCalc.status).toBe(400);
    expect(badCalc.body.message).toBe("Invalid calculation");

    const badEmp = await api(s, "/employees", { name: "Gina", pphStartDate: "2026-13-40" });
    expect(badEmp.status).toBe(400);
    expect(badEmp.body.message).toContain("pphStartDate");

    const negPrior = await api(s, "/employees", { name: "Hana", priorGross: "-1" });
    expect(negPrior.status).toBe(400);
    expect(negPrior.body.message).toContain("priorGross");

    const badTaxable = await api(s, "/employees", { name: "Ika", taxable: "yes" });
    expect(badTaxable.status).toBe(201);
    expect(badTaxable.body.taxable).toBe(true);

    const list = await api(s, "/employees");
    const rows = list.body.data as any[];
    expect(rows.some((x) => x.name === "Fajar" && x.taxable === true && x.pph_start_date === null)).toBe(true);

    const payMissing = await api(s, `/payrolls/${randomUUID()}/pay`, { date: "2026-02-01", bankAccountId: s.bankAccountId });
    expect(payMissing.status).toBe(404);
  });
});
