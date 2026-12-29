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
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text };
}

interface Ctx { token: string; companyId: string; acc: (code: string) => string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f195-${randomUUID()}@example.com`, password: "secret123", companyName: "F195 Co" },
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
  return { token, companyId, acc };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app?.close(); });

describe("F195 laporan jurnal & ringkasan proyek", () => {
  it("mengumpulkan jurnal ber-project_id, filter proyek/periode, ringkasan laba per proyek, CSV, dan isolasi perusahaan", async () => {
    const s = await setup();
    const proj = await api(s, "/projects", { name: "Proyek F195", customerName: "PT Pelanggan F195" });
    expect(proj.status, JSON.stringify(proj.body)).toBe(201);
    const projectId = proj.body.id as string;

    // Jurnal 1 (Feb): pendapatan 10.000.000 (K 4100) vs kas 1110, ber-project_id di kedua baris.
    const j1 = await api(s, "/journals", {
      date: "2026-02-05", memo: "Pendapatan proyek F195",
      lines: [
        { accountId: s.acc("1110"), debit: "10000000", projectId },
        { accountId: s.acc("4100"), credit: "10000000", projectId },
      ],
    });
    expect(j1.status, JSON.stringify(j1.body)).toBe(201);
    // Jurnal 2 (Feb): HPP 5100 debit 4.000.000 vs persediaan 14xx kredit, ber-project_id.
    const j2 = await api(s, "/journals", {
      date: "2026-02-06", memo: "HPP proyek F195",
      lines: [
        { accountId: s.acc("5100"), debit: "4000000", projectId },
        { accountId: s.acc("1300"), credit: "4000000", projectId },
      ],
    });
    expect(j2.status, JSON.stringify(j2.body)).toBe(201);
    // Jurnal 3 (Mar): beban operasional 6100 debit 1.500.000 vs kas kredit, ber-project_id.
    const j3 = await api(s, "/journals", {
      date: "2026-03-03", memo: "Beban proyek F195",
      lines: [
        { accountId: s.acc("6100"), debit: "1500000", projectId },
        { accountId: s.acc("1110"), credit: "1500000", projectId },
      ],
    });
    expect(j3.status, JSON.stringify(j3.body)).toBe(201);
    // Jurnal tanpa proyek (Feb) — harus tidak muncul di laporan proyek.
    const j0 = await api(s, "/journals", {
      date: "2026-02-07", memo: "Tanpa proyek",
      lines: [
        { accountId: s.acc("1110"), debit: "500000" },
        { accountId: s.acc("4100"), credit: "500000" },
      ],
    });
    expect(j0.status, JSON.stringify(j0.body)).toBe(201);

    const journals = await api(s, "/reports/project-journals?project=Proyek%20F195");
    expect(journals.status, JSON.stringify(journals.body)).toBe(200);
    expect(journals.body.rows.length).toBe(6);
    expect(journals.body.totals).toMatchObject({ lines: 6, journals: 3, projects: 1 });
    expect(journals.body.totals.debit).toBe("15500000.0000");
    expect(journals.body.totals.credit).toBe("15500000.0000");
    expect(journals.body.byProject[0]).toMatchObject({ projectName: "Proyek F195", debit: "15500000.0000", credit: "15500000.0000", lines: 6, journals: 3 });
    expect(journals.body.rows.every((x: any) => x.projectName === "Proyek F195")).toBe(true);

    const feb = await api(s, "/reports/project-journals?from=2026-02-01&to=2026-02-28");
    expect(feb.status).toBe(200);
    expect(feb.body.totals.lines).toBe(4);

    const byId = await api(s, `/reports/project-journals?projectId=${projectId}`);
    expect(byId.status).toBe(200);
    expect(byId.body.totals.lines).toBe(6);

    const summary = await api(s, "/reports/project-summary?project=Proyek%20F195");
    expect(summary.status, JSON.stringify(summary.body)).toBe(200);
    expect(summary.body.rows.length).toBe(1);
    expect(summary.body.rows[0]).toMatchObject({
      projectName: "Proyek F195", customerName: "PT Pelanggan F195",
      revenue: "10000000.0000", cogs: "4000000.0000", grossProfit: "6000000.0000",
      expenses: "1500000.0000", profit: "4500000.0000", marginPct: "45.00",
    });
    expect(summary.body.totals).toMatchObject({ projects: 1, revenue: "10000000.0000", profit: "4500000.0000", marginPct: "45.00" });

    const febSummary = await api(s, "/reports/project-summary?from=2026-02-01&to=2026-02-28");
    expect(febSummary.body.rows[0].expenses).toBe("0.0000");
    expect(febSummary.body.rows[0].profit).toBe("6000000.0000");

    const csvJ = await api(s, "/reports/export?report=project-journals&project=Proyek%20F195");
    expect(csvJ.status).toBe(200);
    expect(csvJ.text).toContain("Proyek,Tanggal,No. Jurnal");
    expect(csvJ.text).toContain("Proyek F195");
    expect(csvJ.text).toContain("TOTAL");

    const csvS = await api(s, "/reports/export?report=project-summary&project=Proyek%20F195");
    expect(csvS.status).toBe(200);
    expect(csvS.text).toContain("Proyek,Pelanggan,Pendapatan,HPP");
    expect(csvS.text).toContain("4500000.0000");

    const other = await setup();
    const isolated = await api(other, "/reports/project-journals");
    expect(isolated.status).toBe(200);
    expect(isolated.body.rows.length).toBe(0);
    const isolatedSummary = await api(other, "/reports/project-summary");
    expect(isolatedSummary.body.rows.length).toBe(0);
  });
});
