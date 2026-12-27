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

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; userId: string }
let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f78-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F78 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id, userId: reg.body.user.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F78 preferensi pajak, umur, komisi, jam akses", () => {
  it("menyimpan dan memvalidasi data pajak perusahaan lengkap", async () => {
    const s = await setup();
    const r = await api(s, "/settings", {
      isPkp: true,
      pkpRegistrationDate: "2024-03-01",
      pkpNumber: "01.234.567.8-901.000",
      kluCode: "46592",
      nitku: "0000000000000000",
      taxAddress: "Jl. Pajak No. 1, Jakarta",
      dppFactor: "11/12",
    }, "PUT");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.isPkp).toBe(true);
    expect(r.body.pkpRegistrationDate).toBe("2024-03-01");
    expect(r.body.dppFactor).toBe("11/12");

    const saved = await api(s, "/settings");
    expect(saved.body.pkpNumber).toBe("01.234.567.8-901.000");
    expect(saved.body.kluCode).toBe("46592");
    expect(saved.body.nitku).toBe("0000000000000000");
    expect(saved.body.taxAddress).toBe("Jl. Pajak No. 1, Jakarta");

    const badFactor = await api(s, "/settings", { dppFactor: "13/14" }, "PUT");
    expect(badFactor.status).toBe(400);
    expect(badFactor.body.message).toBe("Invalid dppFactor");

    const badDate = await api(s, "/settings", { pkpRegistrationDate: "01-03-2024" }, "PUT");
    expect(badDate.status).toBe(400);
    expect(badDate.body.message).toBe("Invalid PKP registration date");

    const badAging = await api(s, "/settings", { defaultReceivableAgingDays: 0 }, "PUT");
    expect(badAging.status).toBe(400);
    expect(badAging.body.message).toBe("Invalid default receivable aging days");

    const badHours = await api(s, "/settings", { accessHoursEnd: "25:00" }, "PUT");
    expect(badHours.status).toBe(400);
    expect(badHours.body.message).toBe("Invalid accessHoursEnd");
  });

  it("menyimpan preferensi umur, komisi dan format desimal", async () => {
    const s = await setup();
    const r = await api(s, "/settings", {
      defaultReceivableAgingDays: 45,
      defaultInventoryAgingDays: 60,
      agingBase: "DUE_DATE",
      decimalFormat: "EN",
      commissionBase: "PAID",
    }, "PUT");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const saved = await api(s, "/settings");
    expect(saved.body.defaultReceivableAgingDays).toBe(45);
    expect(saved.body.defaultInventoryAgingDays).toBe(60);
    expect(saved.body.agingBase).toBe("DUE_DATE");
    expect(saved.body.decimalFormat).toBe("EN");
    expect(saved.body.commissionBase).toBe("PAID");

    const badBase = await api(s, "/settings", { commissionBase: "BARANG" }, "PUT");
    expect(badBase.status).toBe(400);
    expect(badBase.body.message).toBe("Invalid commissionBase");
  });

  it("mengekspos field preferensi modul baru (purchase, tax, general, reports)", async () => {
    const s = await setup();
    const list = await api(s, "/module-preferences");
    expect(list.status).toBe(200);
    const byMod = Object.fromEntries(list.body.data.map((m: any) => [m.module, m]));
    expect(byMod.general.values.defaultReceivableAgingDays).toBe(30);
    expect(byMod.general.values.commissionBase).toBe("INVOICE");
    expect(byMod.purchase.values.receiveUpdateMode).toBe("ALWAYS");
    expect(byMod.purchase.values.purchaseRoundingAccount).toBe("6900");
    expect(byMod.tax.values.dppFactor).toBe("1");

    const put = await api(s, "/module-preferences/tax", { dppFactor: "11/12" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.values.dppFactor).toBe("11/12");

    const bad = await api(s, "/module-preferences/tax", { dppFactor: "2/3" }, "PUT");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid Faktor DPP PPN 12%");
  });

  it("faktur pajak memakai DPP 11/12 saat preferensi aktif", async () => {
    const s = await setup();
    await api(s, "/module-preferences/tax", { dppFactor: "11/12" }, "PUT");

    const item = await api(s, "/items", { code: "ITM-F78", name: "Barang F78", unit: "PCS", sellingPrice: "123" });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const inv = await api(s, "/sales-invoices", {
      date: "2026-12-27",
      customerName: "Pelanggan F78",
      taxAmount: "12",
      lines: [{ description: "Barang", qty: "1", unitPrice: "123", itemId: item.body.id, warehouseId: null }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const serial = await api(s, "/tax-invoice-serials", { prefix: "FP", startNo: 1, endNo: 10, year: 2026 });
    expect(serial.status, JSON.stringify(serial.body)).toBe(201);

    const fp = await api(s, "/tax-invoices", {
      date: "2026-12-27",
      direction: "OUT",
      partnerName: "Pelanggan F78",
      salesInvoiceId: inv.body.id,
      prefix: "FP",
      transactionCode: "01",
    });
    expect(fp.status, JSON.stringify(fp.body)).toBe(201);
    // DPP = 11/12 x (123 - 12 = 111) = 101.75 ; PPN = 12% x 101.75 = 12.21
    expect(fp.body.dpp).toBe("101.7500");
    expect(fp.body.ppn).toBe("12.2100");
  });

  it("grup akses menyimpan batas jam dan menolak format jam salah", async () => {
    const s = await setup();
    const g = await api(s, "/access-groups", {
      name: "Grup Jam F78",
      allowOverBudget: false,
      accessHoursEnabled: true,
      accessHoursStart: "08:00",
      accessHoursEnd: "17:00",
    });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect(g.body.accessHoursEnabled).toBe(true);
    expect(g.body.accessHoursStart).toBe("08:00");
    expect(g.body.accessHoursEnd).toBe("17:00");

    const list = await api(s, "/access-groups");
    const row = list.body.data.find((x: any) => x.id === g.body.id);
    expect(row.accessHoursEnd).toBe("17:00");

    const bad = await api(s, "/access-groups", { name: "Grup Salah Jam", accessHoursStart: "8 pagi" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid accessHoursStart");

    const upd = await api(s, `/access-groups/${g.body.id}`, { accessHoursEnd: "18:30" }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.accessHoursEnd).toBe("18:30");
    expect(upd.body.accessHoursStart).toBe("08:00");
  });

  it("menolak akses OPERATOR di luar jam akses dan mengizinkan di dalam jam", async () => {
    const s = await setup();
    const wib = new Date(Date.now() + 7 * 3600_000);
    const cur = wib.getUTCHours() * 60 + wib.getUTCMinutes();
    const hhmm = (m: number) => `${String(Math.floor(((m % 1440) + 1440) % 1440 / 60)).padStart(2, "0")}:${String(((m % 1440) + 1440) % 1440 % 60).padStart(2, "0")}`;
    const outsideStart = hhmm(cur + 120);
    const outsideEnd = hhmm(cur + 180);

    const group = await api(s, "/access-groups", {
      name: `Grup Luar Jam ${randomUUID().slice(0, 6)}`,
      accessHoursEnabled: true,
      accessHoursStart: outsideStart,
      accessHoursEnd: outsideEnd,
    });
    expect(group.status, JSON.stringify(group.body)).toBe(201);

    const email = `op-${randomUUID().slice(0, 8)}@example.com`;
    const reg = await call("/api/v1/auth/register", {
      body: { email, password: "secret123", companyName: "Op Co" },
    });
    expect(reg.status).toBe(201);
    const invite = await api(s, `/companies/${s.companyId}/users`, {
      email, role: "OPERATOR", groupId: group.body.id, branchIds: [],
    });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    const login = await call("/api/v1/auth/login", {
      body: { email, password: "secret123", companyId: s.companyId },
    });
    expect(login.status).toBe(201);
    const denied = await call("/api/v1/auth/me", { token: login.body.token, companyId: s.companyId });
    expect(denied.status).toBe(403);
    expect(denied.body.message).toBe(`Access denied: outside allowed access hours (${outsideStart}-${outsideEnd} WIB)`);

    const inStart = hhmm(cur - 60);
    const inEnd = hhmm(cur + 60);
    const upd = await api(s, `/access-groups/${group.body.id}`, {
      accessHoursStart: inStart,
      accessHoursEnd: inEnd,
    }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    const allowed = await call("/api/v1/auth/me", { token: login.body.token, companyId: s.companyId });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
  });

  it("penerimaan barang memperbarui harga beli terakhir item sesuai preferensi receiveUpdateMode", async () => {
    const s = await setup();
    const item = await api(s, "/items", { code: "ITM-F78B", name: "Barang F78B", unit: "PCS", sellingPrice: "150" });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const wh = await api(s, "/warehouses", { name: "Gudang F78" });
    expect(wh.status, JSON.stringify(wh.body)).toBe(201);

    const po = await api(s, "/purchase-orders", {
      date: "2026-12-27",
      supplierName: "Supplier F78",
      lines: [{ description: "Barang F78B", qty: "5", unitPrice: "120", itemId: item.body.id }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const conf = await api(s, `/purchase-orders/${po.body.id}/confirm`, {}, "POST");
    expect(conf.status, JSON.stringify(conf.body)).toBe(201);
    const detail = await api(s, `/purchase-orders/${po.body.id}`);
    const poLineId = detail.body.lines[0].id;

    const gr = await api(s, "/goods-receipts", {
      poId: po.body.id,
      date: "2026-12-27",
      warehouseId: wh.body.id,
      lines: [{ poLineId, qty: "5" }],
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    const after = await api(s, "/items");
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    const row = after.body.data.find((x: any) => x.id === item.body.id);
    expect(row.lastPurchasePrice).toBe("120.0000");
  });
});
