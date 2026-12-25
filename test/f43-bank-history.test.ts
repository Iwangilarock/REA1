import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base: string;

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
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
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; bank: string; cash: string; }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Bank Hist Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const list = banks.body.data as { id: string; name: string }[];
  return {
    token,
    companyId,
    bank: list.find((b) => b.name === "Bank")!.id,
    cash: list.find((b) => b.name === "Cash" || b.name === "Kas")?.id ?? list.find((b) => b.name === "Bank")!.id,
  };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function journal(s: Ctx, date: string, lines: { code: string; debit?: string; credit?: string }[], memo = "jurnal") {
  const r = await api(s, "/journals", { date, memo, lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

describe("F43 bank history", () => {
  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalFilters(new DomainErrorFilter());
    await app.listen(0, "127.0.0.1");
    const addr = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => { await app.close(); });

  it("computes opening, running balance, filters and CSV export", async () => {
    const s = await setup();

    // Sebelum periode (opening): 1110 debit 1.000.000
    await journal(s, "2026-01-10", [
      { code: "1110", debit: "1000000.0000" },
      { code: "4100", credit: "1000000.0000" },
    ], "modal awal");

    // Masuk periode: penerimaan kas 250.000 via cash-receipts
    const rec = await api(s, "/cash-receipts", {
      bankAccountId: s.bank, date: "2026-02-15", amount: "250000", contraAccountCode: "4100", memo: "terima tagihan",
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);

    // Keluar periode: jurnal bank kredit 100.000 dengan dua lawan akun
    await journal(s, "2026-03-05", [
      { code: "6200", debit: "60000.0000" },
      { code: "6900", debit: "40000.0000" },
      { code: "1110", credit: "100000.0000" },
    ], "bayar biaya");

    // Jurnal setelah periode: tidak boleh ikut
    await journal(s, "2026-04-01", [
      { code: "1110", debit: "999000.0000" },
      { code: "4100", credit: "999000.0000" },
    ], "setelah periode");

    const r = await api(s, "/reports/bank-history?from=2026-02-01&to=2026-03-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.from).toBe("2026-02-01");
    expect(r.body.to).toBe("2026-03-31");
    expect(r.body.opening).toBe("1000000.0000");
    expect(r.body.in).toBe("250000.0000");
    expect(r.body.out).toBe("100000.0000");
    expect(r.body.net).toBe("150000.0000");
    expect(r.body.closing).toBe("1150000.0000");
    expect(r.body.entries.length).toBe(2);
    expect(r.body.entries[0].date).toBe("2026-02-15");
    expect(r.body.entries[0].debit).toBe("250000.0000");
    expect(r.body.entries[0].balance).toBe("1250000.0000");
    expect(r.body.entries[0].journalNumber).toBeTruthy();
    expect(r.body.entries[1].date).toBe("2026-03-05");
    expect(r.body.entries[1].credit).toBe("100000.0000");
    expect(r.body.entries[1].balance).toBe("1150000.0000");
    expect(r.body.entries[1].description).toContain("6200");
    expect(r.body.entries[1].description).toContain("6900");

    const acc = (r.body.accounts as any[]).find((a) => a.bankAccountId === s.bank);
    expect(acc).toBeTruthy();
    expect(acc.opening).toBe("1000000.0000");
    expect(acc.in).toBe("250000.0000");
    expect(acc.out).toBe("100000.0000");
    expect(acc.closing).toBe("1150000.0000");
    expect(acc.entryCount).toBe(2);

    // Filter bank account benar → sama; bank tak dikenal → 404
    const f = await api(s, `/reports/bank-history?bankAccountId=${s.bank}&from=2026-02-01&to=2026-03-31`);
    expect(f.status).toBe(200);
    expect(f.body.entries.length).toBe(2);
    const nf = await api(s, `/reports/bank-history?bankAccountId=${randomUUID()}&from=2026-02-01&to=2026-03-31`);
    expect(nf.status).toBe(404);

    // from > to → 400; tanggal buruk → 400
    const bad = await api(s, "/reports/bank-history?from=2026-04-01&to=2026-02-01");
    expect(bad.status).toBe(400);
    const badDate = await api(s, "/reports/bank-history?from=2026-13-01");
    expect(badDate.status).toBe(400);

    // Tanpa parameter → default from 1970-01-01, to hari ini
    const def = await api(s, "/reports/bank-history");
    expect(def.status).toBe(200);
    expect(def.body.from).toBe("1970-01-01");
    expect(def.body.entries.length).toBe(4);

    // CSV export
    const csv = await api(s, "/reports/export?report=bank-history&from=2026-02-01&to=2026-03-31");
    expect(csv.status, JSON.stringify(csv.body)).toBe(200);
    expect(String(csv.body)).toContain("Tanggal,No Jurnal,Sumber,Rekening,Keterangan,Lawan,Memo,Masuk,Keluar,Saldo");
    expect(String(csv.body)).toContain("1250000.0000");
  });
});
