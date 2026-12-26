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
  return { status: res.status, body, text, headers: res.headers };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  acc: (code: string) => string;
  codeOf: (accountId: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f59${randomUUID()}@example.com`, password: "secret123", companyName: "F59 Tax Payment Co" },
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
  const codeOf = (accountId: string) => list.find((x) => x.id === accountId)?.code ?? "";
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  const st = await call("/api/v1/settings", {
    token,
    companyId,
    method: "PUT",
    body: { npwp: "012345678901234", address: "Jl. Sudirman No. 1, Jakarta" },
  });
  expect(st.status, JSON.stringify(st.body)).toBe(200);
  return { token, companyId, bankAccountId: bank.id, acc, codeOf };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function getJournal(s: Ctx, id: string) {
  const r = await api(s, `/journals/${id}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string; number: string; lines: { accountId: string; debit: string; credit: string }[] };
}

function lineMap(j: { lines: { accountId: string; debit: string; credit: string }[] }, codeOf: (id: string) => string) {
  const out: Record<string, { debit: string; credit: string }> = {};
  for (const l of j.lines) {
    const code = codeOf(l.accountId);
    if (!out[code]) out[code] = { debit: "0.0000", credit: "0.0000" };
    out[code].debit = l.debit;
    out[code].credit = l.credit;
  }
  return out;
}

function csvLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.length > 0);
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

async function makeEmployee(s: Ctx, name: string, baseSalary: string, npwp: string, ptkpStatus = "TK/0") {
  const r = await api(s, "/employees", { name, baseSalary, allowance: "0", ptkpStatus, npwp });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; name: string };
}

async function makePayroll(s: Ctx, empId: string, period = "2026-01") {
  const r = await api(s, "/payrolls", {
    employeeId: empId,
    date: `${period}-28`,
    period,
    bankAccountId: s.bankAccountId,
    calculation: "ANNUAL",
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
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

describe("F59 Setoran pajak + Formulir 1721-IV", () => {
  it("mencatat setoran pajak, posting jurnal Dr utang pajak / Cr bank, list, get, void dengan jurnal reversal", async () => {
    const s = await setup();

    const created = await api(s, "/tax-payments", {
      date: "2026-02-10",
      taxKind: "PPH_21",
      period: "2026-01",
      paymentType: "SSP",
      amount: "1500000",
      ntpn: "1234567890ABCDEF",
      reference: "1234567890123456",
      bankAccountId: s.bankAccountId,
      memo: "Setoran PPh 21 Januari",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.number).toBe("SSP-000001");
    expect(created.body.amount).toBe("1500000.0000");
    expect(created.body.taxKindLabel).toBe("PPh 21");
    expect(created.body.status).toBe("POSTED");
    expect(created.body.journalNumber).toMatch(/^SSP-000001/);

    const j = await getJournal(s, created.body.journalId);
    const m = lineMap(j, s.codeOf);
    expect(m["2200"].debit).toBe("1500000.0000");
    const creditTotal = Object.values(m).reduce((acc, l) => acc + Number(l.credit), 0);
    expect(creditTotal).toBe(1500000);
    expect(m["2200"].credit).toBe("0.0000");

    const got = await api(s, `/tax-payments/${created.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.ntpn).toBe("1234567890ABCDEF");

    const list = await api(s, "/tax-payments?period=2026-01&kind=PPH_21");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.total.amount).toBe("1500000.0000");

    // nomor urut naik
    const second = await api(s, "/tax-payments", {
      date: "2026-02-11",
      taxKind: "PPH_21",
      period: "2026-01",
      paymentType: "PBK",
      amount: "250000",
      reference: "PBK-01",
      bankAccountId: s.bankAccountId,
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.number).toBe("SSP-000002");
    const j2 = await getJournal(s, second.body.journalId);
    expect((j2 as unknown as { memo: string }).memo).toContain("Setoran PPh 21 masa 2026-01");
    const list2 = await api(s, "/tax-payments?period=2026-01");
    expect(list2.body.data.length).toBe(2);
    expect(list2.body.total.amount).toBe("1750000.0000");

    // void → jurnal reversal, status VOID
    const voided = await api(s, `/tax-payments/${created.body.id}/void`, {}, "POST");
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(voided.body.status).toBe("VOID");
    expect(voided.body.voidJournalNumber).toMatch(/^JV-/);
    const rev = await getJournal(s, voided.body.voidJournalId);
    const rm = lineMap(rev, s.codeOf);
    expect(rm["2200"].credit).toBe("1500000.0000");
    expect(rm["2200"].debit).toBe("0.0000");

    // total list hanya setoran POSTED
    const list3 = await api(s, "/tax-payments?period=2026-01");
    expect(list3.body.data.length).toBe(2);
    expect(list3.body.total.amount).toBe("250000.0000");

    // void dua kali ditolak
    const again = await api(s, `/tax-payments/${created.body.id}/void`, {}, "POST");
    expect(again.status).toBe(409);

    // validasi
    const badDate = await api(s, "/tax-payments", {
      date: "2026-13-40", taxKind: "PPH_21", amount: "100", bankAccountId: s.bankAccountId,
    });
    expect(badDate.status).toBe(400);
    const badKind = await api(s, "/tax-payments", {
      date: "2026-02-10", taxKind: "XYZ", amount: "100", bankAccountId: s.bankAccountId,
    });
    expect(badKind.status).toBe(400);
    const badPeriod = await api(s, "/tax-payments", {
      date: "2026-02-10", taxKind: "PPH_21", period: "2026-13", amount: "100", bankAccountId: s.bankAccountId,
    });
    expect(badPeriod.status).toBe(400);
    const badAmount = await api(s, "/tax-payments", {
      date: "2026-02-10", taxKind: "PPH_21", amount: "0", bankAccountId: s.bankAccountId,
    });
    expect(badAmount.status).toBe(400);
    const badBank = await api(s, "/tax-payments", {
      date: "2026-02-10", taxKind: "PPH_21", amount: "100", bankAccountId: randomUUID(),
    });
    expect(badBank.status).toBe(400);
  });

  it("menyusun Formulir 1721-IV, mengisi baris 7 Induk 1721, dan menutup status kurang bayar", async () => {
    const s = await setup();

    const ani = await makeEmployee(s, "Ani Tetap", "15000000", "012345678901234", "TK/0");
    await makePayroll(s, ani.id, "2026-01");

    // sebelum setoran
    const before = await api(s, "/reports/spt-1721?month=2026-01");
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.induk.totals.telahDisetor).toBe("0.0000");
    expect(before.body.induk.totals.status).toBe("KURANG_BAYAR");
    const harus = before.body.induk.totals.jumlahHarusDibayar as string;
    expect(BigInt(harus.split(".")[0])).toBeGreaterThan(0n);
    expect(before.body.lampiranIV.totals.count).toBe(0);

    // setoran sebagian
    const partial = await api(s, "/tax-payments", {
      date: "2026-02-10",
      taxKind: "PPH_21",
      period: "2026-01",
      paymentType: "SSP",
      amount: "100000",
      ntpn: "NTPN0001",
      bankAccountId: s.bankAccountId,
    });
    expect(partial.status, JSON.stringify(partial.body)).toBe(201);
    const mid = await api(s, "/reports/spt-1721?month=2026-01");
    expect(mid.body.induk.totals.telahDisetor).toBe("100000.0000");
    expect(mid.body.induk.totals.status).toBe("KURANG_BAYAR");
    expect(mid.body.lampiranIV.totals.count).toBe(1);

    // setoran PPh 26 pada masa sama ikut 1721-IV
    const pph26 = await api(s, "/tax-payments", {
      date: "2026-02-11",
      taxKind: "PPH_26",
      period: "2026-01",
      paymentType: "SSP",
      amount: "50000",
      ntpn: "NTPN0002",
      bankAccountId: s.bankAccountId,
    });
    expect(pph26.status).toBe(201);
    // setoran masa lain & jenis lain tidak masuk 1721-IV Januari
    await api(s, "/tax-payments", {
      date: "2026-03-10", taxKind: "PPH_21", period: "2026-02", amount: "100000", bankAccountId: s.bankAccountId,
    });
    await api(s, "/tax-payments", {
      date: "2026-02-12", taxKind: "PPH_23", period: "2026-01", amount: "75000", bankAccountId: s.bankAccountId,
    });

    const iv = await api(s, "/reports/spt-1721?month=2026-01");
    expect(iv.body.lampiranIV.form).toBe("1721-IV");
    expect(iv.body.lampiranIV.month).toBe("2026-01");
    expect(iv.body.lampiranIV.rows.length).toBe(2);
    expect(iv.body.lampiranIV.rows[0].taxKind).toBe("PPH_21");
    expect(iv.body.lampiranIV.rows[1].taxKind).toBe("PPH_26");
    expect(iv.body.lampiranIV.totals.pph21).toBe("100000.0000");
    expect(iv.body.lampiranIV.totals.pph26).toBe("50000.0000");
    expect(iv.body.lampiranIV.totals.amount).toBe("150000.0000");
    expect(iv.body.induk.totals.telahDisetor).toBe("150000.0000");
    expect(iv.body.induk.items.find((x: any) => x.no === "7").amount).toBe("150000.0000");
    expect(iv.body.induk.items.find((x: any) => x.no === "6").amount).toBe(harus);

    // setoran pelunasan = jumlah harus dibayar
    const must = BigInt(harus.split(".")[0]);
    const paid = 150000n;
    const rest = must - paid;
    expect(rest > 0n).toBe(true);
    const payRest = await api(s, "/tax-payments", {
      date: "2026-02-20",
      taxKind: "PPH_21",
      period: "2026-01",
      paymentType: "SSP",
      amount: rest.toString(),
      ntpn: "NTPN0003",
      bankAccountId: s.bankAccountId,
    });
    expect(payRest.status, JSON.stringify(payRest.body)).toBe(201);
    const full = await api(s, "/reports/spt-1721?month=2026-01");
    expect(full.body.induk.totals.telahDisetor).toBe(harus);
    expect(full.body.induk.totals.kurangBayar).toBe("0.0000");
    expect(full.body.induk.totals.lebihBayar).toBe("0.0000");
    expect(full.body.induk.totals.status).toBe("NIHIL");

    // kelebihan setor → LEBIH_BAYAR
    const over = await api(s, "/tax-payments", {
      date: "2026-02-21",
      taxKind: "PPH_21",
      period: "2026-01",
      paymentType: "SSP",
      amount: "10000",
      ntpn: "NTPN0004",
      bankAccountId: s.bankAccountId,
    });
    expect(over.status).toBe(201);
    const overRep = await api(s, "/reports/spt-1721?month=2026-01");
    expect(overRep.body.induk.totals.lebihBayar).toBe("10000.0000");
    expect(overRep.body.induk.totals.kurangBayar).toBe("0.0000");
    expect(overRep.body.induk.totals.status).toBe("LEBIH_BAYAR");

    // CSV 1721-IV: header 11 kolom, 4 baris data + 1 baris jumlah
    const csv = await api(s, "/reports/spt-1721-iv.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain('filename="form-1721-iv-2026-01.csv"');
    const lines = csvLines(csv.text);
    expect(lines.length).toBe(6);
    const header = csvCols(lines[0]);
    expect(header.length).toBe(11);
    expect(header[1]).toBe("Nomor SSP/PBK");
    expect(header[7]).toBe("Jumlah Bayar");
    const first = csvCols(lines[1]);
    expect(first.length).toBe(11);
    expect(first[1]).toBe("SSP-000001");
    expect(first[2]).toBe("SSP");
    expect(first[3]).toBe("NTPN0001");
    expect(first[4]).toBe("10/02/2026");
    expect(first[5]).toBe("2026-01");
    expect(first[6]).toBe("PPh 21");
    expect(header[7]).toBe("Jumlah Bayar");
    expect(first[7]).toBe("100000");
    const last = csvCols(lines[5]);
    expect(last[6]).toBe("Jumlah");
    expect(last[7]).toBe("1010000");
    expect(last[10]).toBe("4 bukti setoran");
  });
});
