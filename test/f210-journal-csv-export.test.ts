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
  return { status: res.status, body, headers: res.headers, text };
}

interface Ctx {
  token: string;
  companyId: string;
  acc: (code: string) => string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
  raw: (path: string) => Promise<Response>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f210${randomUUID()}@example.com`, password: "secret123", companyName: "F210 Jurnal CSV" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => list.find((a) => a.code === code)!.id;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const raw = (path: string) =>
    fetch(base + `/api/v1${path}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId },
    });
  return { token, companyId, acc, api, raw };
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

describe("F210 ekspor CSV jurnal umum (semua baris jurnal kronologis)", () => {
  it("ekspor semua baris jurnal dengan dimensi + filter tanggal/sumber/akun/status", async () => {
    const s = await setup();
    const cash = s.acc("1110");
    const equity = s.acc("3100");
    const j1 = await s.api("/journals", {
      date: "2026-01-10",
      memo: "Setoran modal",
      source: "JV",
      lines: [
        { accountId: cash, debit: "5000000", credit: "0" },
        { accountId: equity, debit: "0", credit: "5000000" },
      ],
    });
    expect(j1.status, JSON.stringify(j1.body)).toBe(201);
    const j2 = await s.api("/journals", {
      date: "2026-02-05",
      memo: "Penyesuaian, dengan koma",
      source: "ADJ",
      lines: [
        { accountId: cash, debit: "1000", credit: "0" },
        { accountId: equity, debit: "0", credit: "1000" },
      ],
    });
    expect(j2.status, JSON.stringify(j2.body)).toBe(201);
    const rev = await s.api(`/journals/${j2.body.id}/reverse`, {});
    expect(rev.status, JSON.stringify(rev.body)).toBe(201);

    // Full export
    const all = await s.raw("/journals.csv");
    expect(all.status).toBe(200);
    expect(all.headers.get("content-type")).toContain("text/csv");
    expect(all.headers.get("content-disposition")).toContain('filename="journal-lines.csv"');
    const lines = (await all.text()).trim().split("\r\n");
    expect(lines[0]).toBe(
      "Tanggal,Nomor Jurnal,Sumber,Status,Memo,Kode Akun,Nama Akun,Cabang,Departemen,Proyek,Debit,Kredit",
    );
    // j1 = 2 lines POSTED, j2 = 2 lines POSTED + 2 lines reversal VOID
    const rows = lines.slice(1).map((l) => l.split(","));
    expect(rows.filter((r) => r[1] === j1.body.number && r[3] === "POSTED")).toHaveLength(2);
    expect(rows.filter((r) => r[1] === j2.body.number && r[3] === "VOID")).toHaveLength(2);
    const setoran = rows.find((r) => r[1] === j1.body.number && r[5] === "1110")!;
    expect(setoran[0]).toBe("2026-01-10");
    expect(setoran[2]).toBe("JV");
    expect(setoran[3]).toBe("POSTED");
    expect(setoran[4]).toBe("Setoran modal");
    expect(Number(setoran[10])).toBe(5000000);
    // quotable memo with comma keeps its quotes in raw CSV
    expect(lines.some((l) => l.includes('"Penyesuaian, dengan koma"'))).toBe(true);

    // Date range filter
    const feb = await (await s.raw("/journals.csv?from=2026-02-01&to=2026-02-28")).text();
    expect(feb).not.toContain(j1.body.number);
    expect(feb).toContain(j2.body.number);

    // Status filter
    const posted = await (await s.raw("/journals.csv?status=POSTED")).text();
    expect(posted).not.toContain("VOID");
    const voids = await (await s.raw("/journals.csv?status=VOID")).text();
    expect(voids).toContain(j2.body.number);
    expect(voids).not.toContain(j1.body.number);

    // Source filter
    const adj = await (await s.raw("/journals.csv?source=ADJ")).text();
    expect(adj).toContain(j2.body.number);
    expect(adj).not.toContain(j1.body.number);

    // Account filter
    const cashOnly = await (await s.raw(`/journals.csv?accountId=${cash}`)).text();
    expect(cashOnly).toContain("1110");
    expect(cashOnly).not.toContain("3100");
  });

  it("validasi status dan accountId tidak valid → 400", async () => {
    const s = await setup();
    const badStatus = await s.api("/journals.csv?status=NOPE");
    expect(badStatus.status).toBe(400);
    const badAcc = await s.api("/journals.csv?accountId=bukan-uuid");
    expect(badAcc.status).toBe(400);
  });

  it("ekspor kosong tetap CSV dengan header saja", async () => {
    const s = await setup();
    const res = await s.raw("/journals.csv?from=2020-01-01&to=2020-01-31");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.trim().split("\r\n")).toHaveLength(1);
    expect(text).toContain("Tanggal,Nomor Jurnal");
  });
});
