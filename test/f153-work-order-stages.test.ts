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

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f153-${randomUUID()}@example.com`, password: "secret123", companyName: "F153 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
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

describe("F153 tahapan per perintah kerja", () => {
  it("mencatat tahapan WO (internal/subkon), memperbarui status, laporan rekap & CSV", async () => {
    const s = await setup();
    const c1 = await api(s, "/items", { code: "C1", name: "Bahan C1", unit: "PCS", sellingPrice: "100" });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    const fg = await api(s, "/items", { code: "FG1", name: "Barang Jadi FG1", unit: "PCS", sellingPrice: "500" });
    expect(fg.status).toBe(201);
    const bom = await api(s, "/boms", { itemId: fg.body.id, qty: "1", lines: [{ itemId: c1.body.id, qty: "2" }] });
    expect(bom.status).toBe(201);
    const mo = await api(s, "/manufacturing-orders", { date: "2026-03-05", bomId: bom.body.id, qty: "10" });
    expect(mo.status).toBe(201);
    await api(s, `/manufacturing-orders/${mo.body.id}/confirm`, {});
    const wo = await api(s, "/work-orders", { moId: mo.body.id, date: "2026-03-06", qty: "10" });
    expect(wo.status, JSON.stringify(wo.body)).toBe(201);

    // tahap 1 internal, tahap 2 subkon
    const st1 = await api(s, `/work-orders/${wo.body.id}/stages`, {
      name: "Pemotongan", startDate: "2026-03-06", cost: "100",
    });
    expect(st1.status, JSON.stringify(st1.body)).toBe(201);
    expect(st1.body.sequence).toBe(1);
    expect(st1.body.processType).toBe("INTERNAL");
    expect(st1.body.status).toBe("PENDING");
    const st2 = await api(s, `/work-orders/${wo.body.id}/stages`, {
      name: "Pelapisan", processType: "SUBCON", supplierName: "Subkon A", cost: "250",
    });
    expect(st2.status, JSON.stringify(st2.body)).toBe(201);
    expect(st2.body.sequence).toBe(2);

    // validasi
    const bad = await api(s, `/work-orders/${wo.body.id}/stages`, { name: "X", processType: "XX" });
    expect(bad.status).toBe(400);
    const dupSeq = await api(s, `/work-orders/${wo.body.id}/stages`, { name: "X", sequence: 1 });
    expect(dupSeq.status).toBe(400);
    const noName = await api(s, `/work-orders/${wo.body.id}/stages`, {});
    expect(noName.status).toBe(400);
    const noWo = await api(s, `/work-orders/${randomUUID()}/stages`, { name: "X" });
    expect(noWo.status).toBe(404);

    // update status jadi DONE (endDate default diisi), tahap 2 IN_PROGRESS
    const u1 = await api(s, `/work-order-stages/${st1.body.id}`, { status: "DONE" }, "PUT");
    expect(u1.status, JSON.stringify(u1.body)).toBe(200);
    expect(u1.body.status).toBe("DONE");
    expect(u1.body.endDate).toBeTruthy();
    const u2 = await api(s, `/work-order-stages/${st2.body.id}`, { status: "IN_PROGRESS", startDate: "2026-03-08" }, "PUT");
    expect(u2.status).toBe(200);
    expect(u2.body.status).toBe("IN_PROGRESS");

    // tahap 3 lalu di-void
    const st3 = await api(s, `/work-orders/${wo.body.id}/stages`, { name: "Pengepakan", cost: "50" });
    expect(st3.status).toBe(201);
    const del = await api(s, `/work-order-stages/${st3.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect(del.body.status).toBe("VOID");
    const delAgain = await api(s, `/work-order-stages/${st3.body.id}`, undefined, "DELETE");
    expect(delAgain.status).toBe(400);

    const list = await api(s, `/work-order-stages?woId=${wo.body.id}`);
    expect(list.status).toBe(200);
    expect(list.body.rows.length).toBe(2);

    const r = await api(s, "/reports/work-order-stages");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(2);
    expect(r.body.rows[0]).toMatchObject({
      woNumber: wo.body.number, itemCode: "FG1", sequence: 1, name: "Pemotongan",
      processType: "INTERNAL", status: "DONE", cost: "100.0000",
    });
    expect(r.body.byWorkOrder.length).toBe(1);
    expect(r.body.byWorkOrder[0]).toMatchObject({
      woNumber: wo.body.number, stages: 2, pending: 0, inProgress: 1, done: 1,
      progress: "50.0000", cost: "350.0000", subcontractCost: "250.0000",
    });
    expect(r.body.totals).toMatchObject({
      workOrders: 1, stages: 2, pending: 0, inProgress: 1, done: 1,
      cost: "350.0000", subcontractCost: "250.0000",
    });

    // filter
    const fSub = await api(s, "/reports/work-order-stages?processType=SUBCON");
    expect(fSub.status).toBe(200);
    expect(fSub.body.rows.length).toBe(1);
    expect(fSub.body.rows[0].supplierName).toBe("Subkon A");
    const fDone = await api(s, "/reports/work-order-stages?status=DONE");
    expect(fDone.body.rows.length).toBe(1);
    expect(fDone.body.totals.cost).toBe("100.0000");
    const fDate = await api(s, "/reports/work-order-stages?from=2026-04-01");
    expect(fDate.body.rows.length).toBe(0);
    const badStatus = await api(s, "/reports/work-order-stages?status=XX");
    expect(badStatus.status).toBe(400);
    const badType = await api(s, "/reports/work-order-stages?processType=XX");
    expect(badType.status).toBe(400);
    const badDate = await api(s, "/reports/work-order-stages?from=2026-05-01&to=2026-04-01");
    expect(badDate.status).toBe(400);

    const csv = await api(s, "/reports/export?report=work-order-stages");
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("No Perintah Kerja,Tanggal WO,Kode Barang Jadi,Nama Barang Jadi,Urutan,Tahap,Jenis,Pemasok Subkon,Status,Mulai,Selesai,Biaya,Memo");
    expect(csv.text).toContain("Subkon A");
  });
});
