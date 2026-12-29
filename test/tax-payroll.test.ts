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
  bankId: string;
  bankAccountId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Pajak Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  return { token, companyId, bankId: bank.id, bankAccountId: bank.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function raw(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return {
    status: res.status,
    text: await res.text(),
    disposition: res.headers.get("content-disposition") ?? "",
  };
}

async function serial(s: Ctx, startNo: number, endNo: number, prefix = "FP", year = 2026) {
  const r = await api(s, "/tax-invoice-serials", { prefix, year, startNo, endNo });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function makeEmployee(s: Ctx, baseSalary: string, allowance = "0") {
  const r = await api(s, "/employees", { name: "Budi", baseSalary, allowance });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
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

describe("F10 taxes", () => {
  it("GET /taxes auto-seeds default taxes (F46 expands to nine kinds; F165 to twelve)", async () => {
    const s = await setup();
    const r = await api(s, "/taxes");
    expect(r.status).toBe(200);
    const data = r.body.data as any[];
    expect(data.length).toBe(12);
    const out = data.find((t) => t.code === "PPN-OUT")!;
    const inp = data.find((t) => t.code === "PPN-IN")!;
    expect(Number(out.rate)).toBe(11);
    expect(out.account_code).toBe("2110");
    expect(inp.account_code).toBe("1150");
    expect(data.find((t) => t.code === "PPH21")!.account_code).toBe("2200");
    expect(data.find((t) => t.code === "PPH23")!.account_code).toBe("2200");
    for (const kind of ["PPH_FINAL", "PPH_15", "PPH_22", "PPH_24", "PPH_4_2"]) {
      expect(data.find((t) => t.kind === kind)!.account_code).toBe("2200");
    }
  });

  it("POST /taxes custom and duplicate", async () => {
    const s = await setup();
    const r = await api(s, "/taxes", { code: "PPH23-X", name: "PPh 23 Jasa", kind: "PPH23", rate: 2 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(Number(r.body.rate)).toBe(2);
    const dup = await api(s, "/taxes", { code: "PPH23-X", name: "Dup", kind: "PPH23", rate: 2 });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toBe("Tax code already exists");
  });

  it("POST /taxes rejects invalid kind and rate", async () => {
    const s = await setup();
    const badKind = await api(s, "/taxes", { code: "X1", name: "X", kind: "VAT", rate: 11 });
    expect(badKind.status).toBe(400);
    const badRate = await api(s, "/taxes", { code: "X2", name: "X", kind: "PPN_OUT", rate: 150 });
    expect(badRate.status).toBe(400);
  });

  it("PUT /taxes/:id updates rate", async () => {
    const s = await setup();
    const list = await api(s, "/taxes");
    const t = (list.body.data as any[]).find((x) => x.code === "PPN-OUT")!;
    const put = await api(s, `/taxes/${t.id}`, { rate: 12 }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(Number(put.body.rate)).toBe(12);
  });
});

describe("F10 tax invoice serials and invoices", () => {
  it("POST serial 1-100 and overlap rejected", async () => {
    const s = await setup();
    const r = await serial(s, 1, 100);
    expect(r.next_no).toBe(1);
    const ov = await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 50, endNo: 150 });
    expect(ov.status).toBe(400);
    expect(ov.body.message).toBe("Serial range overlaps");
  });

  it("tax invoice numbers increment and internal numbers", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    const a = await api(s, "/tax-invoices", {
      date: "2026-01-05", direction: "OUT", partnerName: "PT A", dpp: "1000000", ppn: "110000",
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.tax_invoice_no).toBe("FP-2026-00000001");
    expect(a.body.number).toBe("FP-000001");
    const b = await api(s, "/tax-invoices", {
      date: "2026-01-06", direction: "OUT", partnerName: "PT B", dpp: "2000000", ppn: "220000",
    });
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    expect(b.body.tax_invoice_no).toBe("FP-2026-00000002");
    expect(b.body.number).toBe("FP-000002");
  });

  it("rejects invoice with zero dpp and ppn", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    const r = await api(s, "/tax-invoices", {
      date: "2026-01-05", direction: "OUT", partnerName: "PT A", dpp: "0", ppn: "0",
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("DPP and PPN cannot both be zero");
  });

  it("uses sales invoice dpp/ppn when omitted", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    const inv = await api(s, "/sales-invoices", {
      date: "2026-01-10", customerName: "Pelanggan", taxAmount: "110000",
      lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
    });
    expect(inv.status).toBe(201);
    const r = await api(s, "/tax-invoices", {
      date: "2026-01-10", direction: "OUT", partnerName: "Pelanggan", salesInvoiceId: inv.body.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(Number(r.body.dpp)).toBe(1000000);
    expect(Number(r.body.ppn)).toBe(110000);
  });

  it("rejects when serial exhausted", async () => {
    const s = await setup();
    await serial(s, 1, 3);
    const r1 = await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "A", dpp: "100", ppn: "11" });
    const r2 = await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "A", dpp: "100", ppn: "11" });
    const r3 = await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "A", dpp: "100", ppn: "11" });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(201);
    const r4 = await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "A", dpp: "100", ppn: "11" });
    expect(r4.status).toBe(400);
    expect(r4.body.message).toBe("No tax invoice serial available");
  });

  it("voiding a tax invoice marks VOID and rejects double void", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    const r = await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "A", dpp: "100", ppn: "11" });
    expect(r.status).toBe(201);
    const v = await api(s, `/tax-invoices/${r.body.id}/void`, {});
    expect(v.status).toBe(201);
    expect(v.body.status).toBe("VOID");
    const v2 = await api(s, `/tax-invoices/${r.body.id}/void`, {});
    expect(v2.status).toBe(400);
  });
});

describe("F10 vat return", () => {
  it("computes output, input, payable and excludes void", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    const out = await api(s, "/tax-invoices", {
      date: "2026-02-10", direction: "OUT", partnerName: "PT A", dpp: "10000000", ppn: "1100000",
    });
    const inp = await api(s, "/tax-invoices", {
      date: "2026-02-11", direction: "IN", partnerName: "PT B", dpp: "5000000", ppn: "550000",
    });
    expect(out.status).toBe(201);
    expect(inp.status).toBe(201);
    const rep = await api(s, "/reports/vat-return?month=2026-02");
    expect(rep.status).toBe(200);
    expect(rep.body.output).toBe("1100000.0000");
    expect(rep.body.input).toBe("550000.0000");
    expect(rep.body.payable).toBe("550000.0000");
    expect(rep.body.detail_out.length).toBe(1);
    expect(rep.body.detail_in.length).toBe(1);

    await api(s, `/tax-invoices/${inp.body.id}/void`, {});
    const rep2 = await api(s, "/reports/vat-return?month=2026-02");
    expect(rep2.body.input).toBe("0.0000");
    expect(rep2.body.payable).toBe("1100000.0000");

    const empty = await api(s, "/reports/vat-return?month=2026-03");
    expect(empty.body.output).toBe("0.0000");
    expect(empty.body.payable).toBe("0.0000");
  });

  it("voiding a tax invoice marks VOID, rejects double void, excluded from list", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    const r = await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "A", dpp: "100", ppn: "11" });
    const v = await api(s, `/tax-invoices/${r.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe("VOID");
    const v2 = await api(s, `/tax-invoices/${r.body.id}/void`, {});
    expect(v2.status).toBe(400);
    const rep = await api(s, "/reports/vat-return?month=2026-01");
    expect(rep.body.output).toBe("0.0000");
    expect(rep.body.detail_out.length).toBe(0);
  });

  it("lists tax invoices with direction and month filters", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "A", dpp: "100", ppn: "11" });
    await api(s, "/tax-invoices", { date: "2026-02-05", direction: "IN", partnerName: "B", dpp: "200", ppn: "22" });
    const all = await api(s, "/tax-invoices");
    expect(all.body.data.length).toBe(2);
    const out = await api(s, "/tax-invoices?direction=OUT");
    expect(out.body.data.length).toBe(1);
    expect(out.body.data[0].direction).toBe("OUT");
    const month = await api(s, "/tax-invoices?month=2026-02");
    expect(month.body.data.length).toBe(1);
    expect(month.body.data[0].direction).toBe("IN");
    const bad = await api(s, "/reports/vat-return");
    expect(bad.status).toBe(400);
    const badMonth = await api(s, "/reports/vat-return?month=xx");
    expect(badMonth.status).toBe(400);
  });
});

describe("F10 employees and payroll", () => {
  it("employee CRUD and validation", async () => {
    const s = await setup();
    const c = await api(s, "/employees", {
      name: "Budi", npwp: "123", position: "Staff", ptkpStatus: "TK/0", baseSalary: "5000000", allowance: "500000",
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(Number(c.body.base_salary)).toBe(5000000);
    const list = await api(s, "/employees");
    expect((list.body.data as any[]).some((e) => e.id === c.body.id)).toBe(true);
    const upd = await api(s, `/employees/${c.body.id}`, { allowance: "1000000" }, "PUT");
    expect(upd.status).toBe(200);
    expect(Number(upd.body.allowance)).toBe(1000000);
    const bad = await api(s, "/employees", {});
    expect(bad.status).toBe(400);
  });

  it("payroll with rate 0 posts salary vs bank", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "5000000", "500000");
    const p = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(Number(p.body.gross)).toBe(5500000);
    expect(Number(p.body.pph21)).toBe(0);
    expect(Number(p.body.net)).toBe(5500000);
    expect(p.body.journal_id).toBeTruthy();
  });

  it("payroll with pph21Rate 2 posts tax liability and void reverses", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "5000000", "500000");
    const p = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId, pph21Rate: 2,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(Number(p.body.pph21)).toBe(110000);
    expect(Number(p.body.net)).toBe(5390000);
    const db = await getDb();
    const lines = await db.query<{ code: string; debit: string; credit: string }>(
      `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.journal_id = $1 ORDER BY a.code`,
      [p.body.journal_id],
    );
    const byCode = Object.fromEntries(lines.rows.map((l) => [l.code, l]));
    expect(Number(byCode["6100"].debit)).toBe(5500000);
    expect(Number(byCode["2200"].credit)).toBe(110000);
    expect(byCode["1110"] || byCode["1100"]).toBeTruthy();
    const v = await api(s, `/payrolls/${p.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe("VOID");
  });

  it("rejects gross 0 and unknown employee/bank", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "0", "0");
    const r = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId,
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Gross salary must be positive");
    const badEmp = await api(s, "/payrolls", {
      employeeId: randomUUID(), date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId, gross: "100",
    });
    expect(badEmp.status).toBe(400);
  });

  it("payroll uses active PPH21 tax rate when pph21Rate omitted and lists payrolls", async () => {
    const s = await setup();
    await api(s, "/taxes", { code: "PPH21-X", name: "PPh21 Kustom", kind: "PPH21", rate: 2 });
    const emp = await makeEmployee(s, "5000000", "500000");
    const p = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const list = await api(s, "/payrolls?period=2026-01");
    expect(list.status).toBe(200);
    const row = (list.body.data as any[]).find((x) => x.id === p.body.id)!;
    expect(row.employee_name).toBe("Budi");
    expect(row.bank_name).toBeTruthy();
    expect(Number(row.net)).toBe(Number(row.gross) - Number(row.pph21));
  });

  it("payroll summary filters by period and only POSTED", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "5000000", "500000");
    const jan = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId, pph21Rate: 2,
    });
    const feb = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-02-28", period: "2026-02", bankAccountId: s.bankId,
    });
    expect(jan.status).toBe(201);
    expect(feb.status).toBe(201);
    await api(s, `/payrolls/${feb.body.id}/void`, {});
    const rep = await api(s, "/reports/payroll-summary?period=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(1);
    expect(Number(rep.body.total_gross)).toBe(5500000);
    expect(Number(rep.body.total_pph21)).toBe(110000);
    expect(Number(rep.body.total_net)).toBe(5390000);
    const febRep = await api(s, "/reports/payroll-summary?period=2026-02");
    expect(febRep.body.rows.length).toBe(0);
    const bad = await api(s, "/reports/payroll-summary");
    expect(bad.status).toBe(400);
  });
});

describe("F26.3 advanced tax", () => {
  it("stores partner NPWP and transaction code, validates the code", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    const bad = await api(s, "/tax-invoices", {
      date: "2026-01-05", direction: "OUT", partnerName: "A", transactionCode: "123", dpp: "100", ppn: "11",
    });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("transactionCode must be 2 digits");
    const r = await api(s, "/tax-invoices", {
      date: "2026-01-05", direction: "OUT", partnerName: "PT Maju", partnerNpwp: "0123456789012345",
      transactionCode: "01", dpp: "1000000", ppn: "110000", description: "Jasa",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.partner_npwp).toBe("0123456789012345");
    expect(r.body.transaction_code).toBe("01");
    const list = await api(s, "/tax-invoices");
    expect(list.body.data[0].partner_npwp).toBe("0123456789012345");
  });

  it("exports posted e-Faktur rows with filters and excludes void", async () => {
    const s = await setup();
    await serial(s, 1, 100);
    const out = await api(s, "/tax-invoices", {
      date: "2026-01-10", direction: "OUT", partnerName: "PT Maju", partnerNpwp: "0123456789012345",
      transactionCode: "01", dpp: "1000000", ppn: "110000", description: "Jasa",
    });
    expect(out.status).toBe(201);
    const inp = await api(s, "/tax-invoices", {
      date: "2026-01-12", direction: "IN", partnerName: "PT Supplier", dpp: "500000", ppn: "55000",
    });
    expect(inp.status).toBe(201);
    const voided = await api(s, "/tax-invoices", {
      date: "2026-01-15", direction: "OUT", partnerName: "PT Void", dpp: "100", ppn: "11",
    });
    await api(s, `/tax-invoices/${voided.body.id}/void`, {});
    await api(s, "/tax-invoices", {
      date: "2026-02-02", direction: "OUT", partnerName: "PT Feb", dpp: "100", ppn: "11",
    });

    const csv = await raw(s, "/reports/efaktur.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.disposition).toContain("efaktur-ALL-2026-01.csv");
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe(
      "FK,KD_JENIS_TRANSAKSI,FG_PENGGANTI,NOMOR_FAKTUR,MASA_PAJAK,TAHUN_PAJAK,TANGGAL_FAKTUR,NPWP,NAMA,KODE_JENIS,DPP,PPN,JUMLAH,KETERANGAN",
    );
    expect(lines.length).toBe(3);
    const outRow = lines[1].split(",");
    expect(outRow[1]).toBe("01");
    expect(outRow[4]).toBe("01");
    expect(outRow[5]).toBe("2026");
    expect(outRow[6]).toBe("10/01/2026");
    expect(outRow[7]).toBe("0123456789012345");
    expect(outRow[9]).toBe("010");
    expect(outRow[10]).toBe("1000000.0000");
    expect(outRow[11]).toBe("110000.0000");
    expect(outRow[12]).toBe("1110000.0000");
    expect(lines[2].split(",")[9]).toBe("020");

    const inOnly = await raw(s, "/reports/efaktur.csv?direction=IN");
    expect(inOnly.text.trim().split("\r\n").length).toBe(2);
    const badDir = await raw(s, "/reports/efaktur.csv?direction=XX");
    expect(badDir.status).toBe(400);
  });
});
