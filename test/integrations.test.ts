import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { totpCode } from "../src/auth/totp.js";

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
  return { status: res.status, body, text, headers: res.headers };
}

interface Ctx {
  token: string;
  companyId: string;
  userId: string;
  email: string;
  acc: (code: string) => string;
  bankAccountId: string;
  bankGlAccountId: string;
  api: (path: string, opts?: { body?: unknown; method?: string }) => Promise<{ status: number; body: any; text: string; headers: Headers }>;
}

async function setup(): Promise<Ctx> {
  const email = `i${randomUUID()}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "Integrations Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const userId = reg.body.user.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string; account_id: string }[]).find(
    (b) => b.name === "Bank",
  )!;
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  return {
    token,
    companyId,
    userId,
    email,
    acc,
    bankAccountId: bank.id,
    bankGlAccountId: bank.account_id,
    api,
  };
}

async function createItem(s: Ctx, code?: string) {
  const itemCode = code ?? `SKU-${randomUUID().slice(0, 6)}`;
  const r = await s.api("/items", {
    body: { code: itemCode, name: "Barang Uji", unit: "PCS", sellingPrice: "100000" },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; code: string; name: string };
}

async function postJournal(
  s: Ctx,
  date: string,
  lines: { code: string; debit?: string; credit?: string }[],
  memo = "uji",
) {
  const r = await s.api("/journals", {
    body: {
      date,
      memo,
      lines: lines.map((l) => ({
        accountId: s.acc(l.code),
        debit: l.debit,
        credit: l.credit,
      })),
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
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

describe("C1 contacts", () => {
  it("lists with type/q and filters contacts", async () => {
    const s = await setup();
    const c1 = await s.api("/contacts", {
      body: { type: "CUSTOMER", code: "CUST-1", name: "Pelanggan Alpha", email: "alpha@example.com", phone: "0811" },
    });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    const c2 = await s.api("/contacts", {
      body: { type: "SUPPLIER", code: "SUP-1", name: "Supplier Beta", email: "beta@example.com" },
    });
    expect(c2.status).toBe(201);

    const all = await s.api("/contacts");
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBe(2);
    const customers = await s.api("/contacts?type=CUSTOMER");
    expect(customers.body.data.length).toBe(1);
    expect(customers.body.data[0]).toMatchObject({
      id: c1.body.id,
      name: "Pelanggan Alpha",
      code: "CUST-1",
      phone: "0811",
      email: "alpha@example.com",
    });
    const q = await s.api("/contacts?q=Beta");
    expect(q.body.data.length).toBe(1);
    expect(q.body.data[0].name).toBe("Supplier Beta");
    const badType = await s.api("/contacts?type=NOPE");
    expect(badType.status).toBe(400);
  });

  it("returns contact detail with sales and purchase totals", async () => {
    const s = await setup();
    const c = await s.api("/contacts", {
      body: { type: "BOTH", code: "C1", name: "PT Mitra", email: "mitra@example.com" },
    });
    expect(c.status).toBe(201);
    const inv = await s.api("/sales-invoices", {
      body: {
        date: "2026-01-10",
        customerName: "PT Mitra",
        lines: [{ description: "Barang", qty: "2", unitPrice: "500000" }],
      },
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    const detail = await s.api(`/contacts/${c.body.id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body).toMatchObject({
      id: c.body.id,
      name: "PT Mitra",
      type: "BOTH",
      email: "mitra@example.com",
    });
    expect(detail.body.asCustomer).toEqual({ invoices: 1, totalSales: "1000000.0000" });
    expect(detail.body.asSupplier).toEqual({ invoices: 0, totalPurchases: "0.0000" });

    const missing = await s.api(`/contacts/${randomUUID()}`);
    expect(missing.status).toBe(404);
  });
});

describe("C2 favorite transactions", () => {
  it("supports CRUD scoped to the current user", async () => {
    const s = await setup();
    const badName = await s.api("/favorite-transactions", {
      body: { name: " ", module: "sales", payload: {} },
    });
    expect(badName.status).toBe(400);
    const badPayload = await s.api("/favorite-transactions", {
      body: { name: "Fav", module: "sales", payload: [1, 2] },
    });
    expect(badPayload.status).toBe(400);

    const created = await s.api("/favorite-transactions", {
      body: { name: "Sales Order Rutin", module: "sales", payload: { customer: "A", qty: 2 } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      userId: s.userId,
      name: "Sales Order Rutin",
      module: "sales",
      payload: { customer: "A", qty: 2 },
    });

    const list = await s.api("/favorite-transactions");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);

    const got = await s.api(`/favorite-transactions/${created.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.name).toBe("Sales Order Rutin");

    const upd = await s.api(`/favorite-transactions/${created.body.id}`, {
      method: "PUT",
      body: { name: "Sales Order Baru", payload: { customer: "B" } },
    });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ name: "Sales Order Baru", payload: { customer: "B" } });

    const del = await s.api(`/favorite-transactions/${created.body.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true });
    const after = await s.api(`/favorite-transactions/${created.body.id}`);
    expect(after.status).toBe(404);
  });
});

describe("C3 calendar", () => {
  it("manages calendar events and returns calendar with journals", async () => {
    const s = await setup();
    const missing = await s.api("/calendar");
    expect(missing.status).toBe(400);

    const created = await s.api("/calendar-events", {
      body: {
        title: "Meeting Klien",
        date: "2026-01-15",
        startTime: "09:00",
        endTime: "10:00",
        description: "Diskusi",
        color: "#f00",
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      title: "Meeting Klien",
      date: "2026-01-15",
      startTime: "09:00",
      endTime: "10:00",
    });

    const list = await s.api("/calendar-events?from=2026-01-01&to=2026-01-31");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    const emptyRange = await s.api("/calendar-events?from=2026-02-01&to=2026-02-28");
    expect(emptyRange.body.data.length).toBe(0);

    const upd = await s.api(`/calendar-events/${created.body.id}`, {
      method: "PUT",
      body: { title: "Meeting Klien 2", color: "#0f0" },
    });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ title: "Meeting Klien 2", color: "#0f0" });

    const j = await postJournal(
      s,
      "2026-01-20",
      [
        { code: "1110", debit: "750" },
        { code: "4100", credit: "750" },
      ],
      "Penjualan",
    );
    const cal = await s.api("/calendar?from=2026-01-01&to=2026-01-31");
    expect(cal.status, JSON.stringify(cal.body)).toBe(200);
    expect(cal.body.events.length).toBe(1);
    expect(cal.body.events[0].title).toBe("Meeting Klien 2");
    expect(cal.body.transactions.length).toBe(1);
    expect(cal.body.transactions[0]).toMatchObject({
      date: "2026-01-20",
      journalId: j.id,
      number: j.number,
      memo: "Penjualan",
      total: "750.0000",
    });

    const badRange = await s.api("/calendar?from=2026-02-01&to=2026-01-01");
    expect(badRange.status).toBe(400);

    const del = await s.api(`/calendar-events/${created.body.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    const after = await s.api("/calendar-events");
    expect(after.body.data.length).toBe(0);
  });
});

describe("C4 proforma invoices", () => {
  it("creates, lists, voids, converts and deletes proformas", async () => {
    const s = await setup();
    const item = await createItem(s);
    const created = await s.api("/proforma-invoices", {
      body: {
        date: "2026-01-10",
        customerName: "PT Prospek",
        memo: "Penawaran",
        lines: [
          { description: "Barang A", qty: "2", unitPrice: "100000", itemId: item.id },
          { description: "Barang B", qty: "1", unitPrice: "50000", itemId: item.id },
        ],
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      number: "PF-000001",
      date: "2026-01-10",
      customerName: "PT Prospek",
      total: "250000.0000",
      status: "OPEN",
      salesInvoiceId: null,
    });
    expect(created.body.lines.length).toBe(2);

    const list = await s.api("/proforma-invoices");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    const got = await s.api(`/proforma-invoices/${created.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.total).toBe("250000.0000");

    const noItem = await s.api("/proforma-invoices", {
      body: {
        date: "2026-01-11",
        customerName: "PT Tanpa Item",
        lines: [{ description: "Barang", qty: "1", unitPrice: "1000" }],
      },
    });
    expect(noItem.status).toBe(201);
    const convertNoItem = await s.api(`/proforma-invoices/${noItem.body.id}/convert`, {
      body: {},
    });
    expect(convertNoItem.status).toBe(400);
    expect(convertNoItem.body.message).toBe("Proforma lines require itemId to convert");

    const toVoid = await s.api("/proforma-invoices", {
      body: {
        date: "2026-01-12",
        customerName: "PT Void",
        lines: [{ description: "Barang", qty: "1", unitPrice: "1000" }],
      },
    });
    const voided = await s.api(`/proforma-invoices/${toVoid.body.id}/void`, { body: {} });
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");
    const delVoided = await s.api(`/proforma-invoices/${toVoid.body.id}`, { method: "DELETE" });
    expect(delVoided.status).toBe(409);
    const delNoItem = await s.api(`/proforma-invoices/${noItem.body.id}`, { method: "DELETE" });
    expect(delNoItem.status).toBe(200);
    expect(delNoItem.body).toEqual({ deleted: true });

    const converted = await s.api(`/proforma-invoices/${created.body.id}/convert`, {
      body: {},
    });
    expect(converted.status, JSON.stringify(converted.body)).toBe(201);
    expect(converted.body.number).toMatch(/^SI-/);
    expect(converted.body.total).toBe("250000.0000");
    const afterConvert = await s.api(`/proforma-invoices/${created.body.id}`);
    expect(afterConvert.body.status).toBe("CONVERTED");
    expect(afterConvert.body.salesInvoiceId).toBe(converted.body.id);

    const reconvert = await s.api(`/proforma-invoices/${created.body.id}/convert`, { body: {} });
    expect(reconvert.status).toBe(409);
    expect(reconvert.body.message).toBe("Already converted");
    const voidConverted = await s.api(`/proforma-invoices/${created.body.id}/void`, { body: {} });
    expect(voidConverted.status).toBe(409);
  });
});

describe("C5 PSAK 118", () => {
  it("manages categories, account assignment, flag and report", async () => {
    const s = await setup();
    const flag0 = await s.api("/settings/psak118");
    expect(flag0.status).toBe(200);
    expect(flag0.body).toEqual({ enabled: false });
    const flag1 = await s.api("/settings/psak118", { method: "PUT", body: { enabled: true } });
    expect(flag1.status).toBe(200);
    expect(flag1.body).toEqual({ enabled: true });
    const flagGet = await s.api("/settings/psak118");
    expect(flagGet.body).toEqual({ enabled: true });

    const revCat = await s.api("/financial-categories", {
      body: { code: "REV1", name: "Pendapatan Usaha", classification: "REVENUE", sortOrder: 1 },
    });
    expect(revCat.status, JSON.stringify(revCat.body)).toBe(201);
    const expCat = await s.api("/financial-categories", {
      body: { code: "EXP1", name: "Beban Usaha", classification: "EXPENSE", sortOrder: 2 },
    });
    expect(expCat.status).toBe(201);
    const dup = await s.api("/financial-categories", {
      body: { code: "REV1", name: "Dup", classification: "REVENUE" },
    });
    expect(dup.status).toBe(409);
    const badClass = await s.api("/financial-categories", {
      body: { code: "X1", name: "X", classification: "BAD" },
    });
    expect(badClass.status).toBe(400);

    const listCats = await s.api("/financial-categories");
    expect(listCats.status).toBe(200);
    expect(listCats.body.data.length).toBe(2);

    const updCat = await s.api(`/financial-categories/${expCat.body.id}`, {
      method: "PUT",
      body: { name: "Beban Operasional" },
    });
    expect(updCat.status).toBe(200);
    expect(updCat.body.name).toBe("Beban Operasional");

    const assignRev = await s.api(`/accounts/${s.acc("4100")}/financial-category`, {
      method: "PUT",
      body: { financialCategoryId: revCat.body.id },
    });
    expect(assignRev.status).toBe(200);
    expect(assignRev.body).toEqual({
      accountId: s.acc("4100"),
      financialCategoryId: revCat.body.id,
    });
    const getAssign = await s.api(`/accounts/${s.acc("4100")}/financial-category`);
    expect(getAssign.status).toBe(200);
    expect(getAssign.body.financialCategoryId).toBe(revCat.body.id);
    expect(getAssign.body.category.code).toBe("REV1");
    const assignExp = await s.api(`/accounts/${s.acc("5100")}/financial-category`, {
      method: "PUT",
      body: { financialCategoryId: expCat.body.id },
    });
    expect(assignExp.status).toBe(200);
    const badAcc = await s.api(`/accounts/${randomUUID()}/financial-category`, {
      method: "PUT",
      body: { financialCategoryId: revCat.body.id },
    });
    expect(badAcc.status).toBe(404);
    const badCat = await s.api(`/accounts/${s.acc("4100")}/financial-category`, {
      method: "PUT",
      body: { financialCategoryId: randomUUID() },
    });
    expect(badCat.status).toBe(404);

    await postJournal(
      s,
      "2026-01-10",
      [
        { code: "1110", debit: "1000" },
        { code: "4100", credit: "1000" },
      ],
      "Penjualan",
    );
    await postJournal(
      s,
      "2026-01-11",
      [
        { code: "1110", debit: "200" },
        { code: "4200", credit: "200" },
      ],
      "Pendapatan lain",
    );
    await postJournal(
      s,
      "2026-01-12",
      [
        { code: "5100", debit: "300" },
        { code: "1110", credit: "300" },
      ],
      "Beban",
    );

    const report = await s.api(
      "/reports/income-statement-psak118?from=2026-01-01&to=2026-01-31",
    );
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body).toMatchObject({
      from: "2026-01-01",
      to: "2026-01-31",
      enabled: true,
      totalRevenue: "1200.0000",
      totalExpense: "300.0000",
      netIncome: "900.0000",
    });
    const revGroup = report.body.categories.find((c: any) => c.code === "REV1");
    expect(revGroup).toMatchObject({
      id: revCat.body.id,
      name: "Pendapatan Usaha",
      classification: "REVENUE",
      amount: "1000.0000",
    });
    expect(revGroup.lines).toEqual([
      {
        accountId: s.acc("4100"),
        code: "4100",
        name: "Pendapatan Penjualan",
        amount: "1000.0000",
      },
    ]);
    const expGroup = report.body.categories.find((c: any) => c.code === "EXP1");
    expect(expGroup.amount).toBe("300.0000");
    const other = report.body.categories.find((c: any) => c.code === "OTHER");
    expect(other).toMatchObject({
      id: null,
      code: "OTHER",
      name: "Lain-lain",
      classification: "OTHER",
      amount: "200.0000",
    });

    const delUsed = await s.api(`/financial-categories/${revCat.body.id}`, { method: "DELETE" });
    expect(delUsed.status).toBe(409);
    const temp = await s.api("/financial-categories", {
      body: { code: "TMP", name: "Temp", classification: "OTHER" },
    });
    const delTemp = await s.api(`/financial-categories/${temp.body.id}`, { method: "DELETE" });
    expect(delTemp.status).toBe(200);
  });
});

describe("C6 two-factor authentication", () => {
  it("runs setup, enable, login gating and disable", async () => {
    const s = await setup();
    const status0 = await s.api("/auth/2fa");
    expect(status0.status).toBe(200);
    expect(status0.body).toEqual({ enabled: false });

    const setupRes = await s.api("/auth/2fa/setup", { body: {} });
    expect(setupRes.status, JSON.stringify(setupRes.body)).toBe(201);
    expect(setupRes.body.secret).toMatch(/^[A-Z2-7]+$/);
    expect(setupRes.body.otpauthUri).toContain(`secret=${setupRes.body.secret}`);
    expect(setupRes.body.otpauthUri).toContain(encodeURIComponent(s.email));
    const secret = setupRes.body.secret as string;

    const wrong = await s.api("/auth/2fa/enable", { body: { code: "000000" } });
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toBe("Invalid 2FA code");

    const code = totpCode(secret);
    const enabled = await s.api("/auth/2fa/enable", { body: { code } });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(201);
    expect(enabled.body).toEqual({ enabled: true });

    const status1 = await s.api("/auth/2fa");
    expect(status1.body).toEqual({ enabled: true });
    expect(status1.body.secret).toBeUndefined();

    const loginMissing = await call("/api/v1/auth/login", {
      body: { email: s.email, password: "secret123", companyId: s.companyId },
    });
    expect(loginMissing.status).toBe(401);
    expect(loginMissing.body.message).toBe("2FA code required");

    const badCode = totpCode(secret) === "000000" ? "111111" : "000000";
    const loginWrong = await call("/api/v1/auth/login", {
      body: { email: s.email, password: "secret123", companyId: s.companyId, code: badCode },
    });
    expect(loginWrong.status).toBe(401);
    expect(loginWrong.body.message).toBe("Invalid 2FA code");

    const loginOk = await call("/api/v1/auth/login", {
      body: { email: s.email, password: "secret123", companyId: s.companyId, code: totpCode(secret) },
    });
    expect(loginOk.status, JSON.stringify(loginOk.body)).toBe(201);
    expect(loginOk.body.token).toBeTruthy();

    const disabled = await s.api("/auth/2fa/disable", { body: { code: totpCode(secret) } });
    expect(disabled.status).toBe(201);
    expect(disabled.body).toEqual({ enabled: false });
    const loginAfterDisable = await call("/api/v1/auth/login", {
      body: { email: s.email, password: "secret123", companyId: s.companyId },
    });
    expect(loginAfterDisable.status).toBe(201);
  });
});

describe("C7 add-ons", () => {
  it("returns catalog merged with company addon state and toggles enabled", async () => {
    const s = await setup();
    const list = await s.api("/addons");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(8);
    expect(list.body.data.map((a: any) => a.code)).toContain("contractor");
    expect(list.body.data.find((a: any) => a.code === "contractor")).toMatchObject({
      name: "Proyek Kontraktor",
      enabled: true,
    });
    expect(list.body.data.find((a: any) => a.code === "contractor").installedAt).toBeTruthy();
    const store = await s.api("/addons/store");
    expect(store.status).toBe(200);
    expect(store.body).toMatchObject({ data: [], placeholder: true });

    const offContractor = await s.api("/addons/contractor", { method: "PUT", body: { enabled: false } });
    expect(offContractor.status).toBe(200);
    expect(offContractor.body.enabled).toBe(false);
    const blocked = await s.api("/contractor/projects");
    expect(blocked.status).toBe(403);
    expect(blocked.body.message).toContain("Proyek Kontraktor");

    const offPsak = await s.api("/addons/psak118", { method: "PUT", body: { enabled: false } });
    expect(offPsak.body.enabled).toBe(false);
    const psakBlocked = await s.api("/settings/psak118");
    expect(psakBlocked.status).toBe(403);

    const on = await s.api("/addons/contractor", { method: "PUT", body: { enabled: true } });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ code: "contractor", name: "Proyek Kontraktor", enabled: true });
    expect(on.body.installedAt).toBeTruthy();
    const list2 = await s.api("/addons");
    expect(list2.body.data.find((a: any) => a.code === "contractor").enabled).toBe(true);
    const allowed = await s.api("/contractor/projects");
    expect(allowed.status).toBe(200);

    const unknown = await s.api("/addons/nope", { method: "PUT", body: { enabled: true } });
    expect(unknown.status).toBe(404);
  });
});

describe("C10 API tokens", () => {
  it("creates tokens that authenticate requests and can be revoked", async () => {
    const s = await setup();
    const noName = await s.api("/api-tokens", { body: {} });
    expect(noName.status).toBe(400);
    const created = await s.api("/api-tokens", { body: { name: "CI Token", scopes: "read" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.token).toMatch(/^acr_[0-9a-f]{48}$/);
    expect(created.body.tokenPrefix).toBe((created.body.token as string).slice(0, 12));
    expect(created.body).toMatchObject({ name: "CI Token", scopes: "read", isActive: true });

    const list = await s.api("/api-tokens");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].token).toBeUndefined();
    expect(list.body.data[0].tokenHash).toBeUndefined();

    const authed = await call("/api/v1/accounts", {
      token: created.body.token,
      companyId: s.companyId,
    });
    expect(authed.status, JSON.stringify(authed.body)).toBe(200);
    expect(authed.body.data.length).toBeGreaterThan(0);

    const wrongCompany = await call("/api/v1/accounts", {
      token: created.body.token,
      companyId: randomUUID(),
    });
    expect(wrongCompany.status).toBe(403);
    expect(wrongCompany.body.message).toBe("Token not valid for company");

    const revoke = await s.api(`/api-tokens/${created.body.id}`, { method: "DELETE" });
    expect(revoke.status).toBe(200);
    expect(revoke.body).toEqual({ revoked: true });
    const after = await call("/api/v1/accounts", {
      token: created.body.token,
      companyId: s.companyId,
    });
    expect(after.status).toBe(401);
    expect(after.body.message).toBe("Invalid token");
  });
});

describe("C8 SmartLink e-commerce", () => {
  it("imports orders, rejects duplicates/unknown sku and optionally creates sales orders", async () => {
    const s = await setup();
    const item = await createItem(s, "SKU-1");
    const imp = await s.api("/integrations/ecommerce/import", {
      body: {
        orders: [
          {
            externalId: "EXT-001",
            date: "2026-01-10",
            customerName: "Pembeli 1",
            items: [{ sku: item.code, qty: "2", unitPrice: "50000" }],
          },
        ],
      },
    });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body.imported).toBe(1);
    expect(imp.body.orders[0]).toMatchObject({
      externalId: "EXT-001",
      orderDate: "2026-01-10",
      customerName: "Pembeli 1",
      total: "100000.0000",
      status: "IMPORTED",
      salesOrderId: null,
    });

    const dup = await s.api("/integrations/ecommerce/import", {
      body: {
        orders: [
          {
            externalId: "EXT-001",
            date: "2026-01-11",
            items: [{ sku: item.code, qty: "1", unitPrice: "50000" }],
          },
        ],
      },
    });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Order already imported");

    const unknownSku = await s.api("/integrations/ecommerce/import", {
      body: {
        orders: [
          {
            externalId: "EXT-002",
            date: "2026-01-11",
            items: [{ sku: "NOPE", qty: "1", unitPrice: "1000" }],
          },
        ],
      },
    });
    expect(unknownSku.status).toBe(400);

    const withSo = await s.api("/integrations/ecommerce/import", {
      body: {
        createSalesOrder: true,
        orders: [
          {
            externalId: "EXT-003",
            date: "2026-01-12",
            customerName: "Pembeli 2",
            items: [{ sku: item.code, qty: "3", unitPrice: "40000" }],
          },
        ],
      },
    });
    expect(withSo.status, JSON.stringify(withSo.body)).toBe(201);
    expect(withSo.body.orders[0].status).toBe("ORDERED");
    expect(withSo.body.orders[0].salesOrderId).toBeTruthy();
    const so = await s.api(`/sales-orders/${withSo.body.orders[0].salesOrderId}`);
    expect(so.status).toBe(200);
    expect(so.body.total).toBe("120000.0000");

    const list = await s.api("/integrations/ecommerce/orders");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(2);
  });
});

describe("C8 SmartLink e-banking", () => {
  it("imports statement lines, auto-matches and supports manual matching", async () => {
    const s = await setup();
    const receipt = await s.api("/cash-receipts", {
      body: {
        bankAccountId: s.bankAccountId,
        date: "2026-01-10",
        amount: "500000",
        contraAccountCode: "4100",
        memo: "Setoran",
      },
    });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(201);

    const imp = await s.api("/integrations/ebanking/import", {
      body: {
        bankAccountId: s.bankAccountId,
        lines: [
          { date: "2026-01-12", description: "Setoran 1", reference: "R1", amount: "500000" },
        ],
      },
    });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body).toEqual({ imported: 1, matched: 1 });

    const matched = await s.api(
      `/integrations/ebanking/statements?bankAccountId=${s.bankAccountId}&status=MATCHED`,
    );
    expect(matched.status).toBe(200);
    expect(matched.body.data.length).toBe(1);
    expect(matched.body.data[0]).toMatchObject({
      amount: "500000.0000",
      status: "MATCHED",
      matchedTransactionId: receipt.body.id,
    });

    const receipt2 = await s.api("/cash-receipts", {
      body: {
        bankAccountId: s.bankAccountId,
        date: "2026-02-01",
        amount: "100000",
        contraAccountCode: "4100",
      },
    });
    expect(receipt2.status).toBe(201);
    const imp2 = await s.api("/integrations/ebanking/import", {
      body: {
        bankAccountId: s.bankAccountId,
        lines: [{ date: "2026-02-06", description: "Terlambat", amount: "100000" }],
      },
    });
    expect(imp2.body).toEqual({ imported: 1, matched: 0 });

    const unmatched = await s.api(
      `/integrations/ebanking/statements?bankAccountId=${s.bankAccountId}&status=UNMATCHED`,
    );
    expect(unmatched.body.data.length).toBe(1);
    const lineId = unmatched.body.data[0].id as string;
    const manual = await s.api(`/integrations/ebanking/statements/${lineId}/match`, {
      body: { cashTransactionId: receipt2.body.id },
    });
    expect(manual.status, JSON.stringify(manual.body)).toBe(201);
    expect(manual.body).toMatchObject({
      status: "MATCHED",
      matchedTransactionId: receipt2.body.id,
    });
    const again = await s.api(`/integrations/ebanking/statements/${lineId}/match`, {
      body: { cashTransactionId: receipt2.body.id },
    });
    expect(again.status).toBe(409);
    expect(again.body.message).toBe("Statement already matched");

    const badBank = await s.api("/integrations/ebanking/import", {
      body: { bankAccountId: randomUUID(), lines: [{ date: "2026-01-01", amount: "1" }] },
    });
    expect(badBank.status).toBe(404);
  });
});

describe("C8 SmartLink virtual account", () => {
  it("creates VA bills and pays via notify with journal", async () => {
    const s = await setup();
    const badAmount = await s.api("/integrations/va/bills", {
      body: { customerName: "X", amount: "0" },
    });
    expect(badAmount.status).toBe(400);
    const bill = await s.api("/integrations/va/bills", {
      body: { customerName: "PT Buyer", description: "Tagihan", amount: "250000" },
    });
    expect(bill.status, JSON.stringify(bill.body)).toBe(201);
    expect(bill.body.vaNumber).toMatch(/^8808\d{8}$/);
    expect(bill.body.vaNumber.length).toBe(12);
    expect(bill.body).toMatchObject({
      customerName: "PT Buyer",
      amount: "250000.0000",
      status: "OPEN",
      journalId: null,
    });

    const mismatch = await s.api("/integrations/va/notify", {
      body: { vaNumber: bill.body.vaNumber, amount: "100" },
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.message).toBe("Amount mismatch");

    const notify = await s.api("/integrations/va/notify", {
      body: { vaNumber: bill.body.vaNumber, amount: "250000", reference: "REF-1" },
    });
    expect(notify.status, JSON.stringify(notify.body)).toBe(201);
    expect(notify.body).toMatchObject({
      status: "PAID",
      paymentRef: "REF-1",
    });
    expect(notify.body.journalId).toBeTruthy();
    expect(notify.body.paidAt).toBeTruthy();

    const db = await getDb();
    const rows = await db.query<{ code: string; debit: string; credit: string }>(
      `SELECT a.code, jl.debit, jl.credit
         FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.journal_id = $1 ORDER BY a.code`,
      [notify.body.journalId],
    );
    const credit = rows.rows.find((r) => r.code === "4100")!;
    expect(credit.credit).toBe("250000.0000");
    expect(rows.rows.some((r) => r.debit === "250000.0000")).toBe(true);

    const again = await s.api("/integrations/va/notify", {
      body: { vaNumber: bill.body.vaNumber, amount: "250000" },
    });
    expect(again.status).toBe(409);
    expect(again.body.message).toBe("Bill already paid");

    const list = await s.api("/integrations/va/bills");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);

    const missing = await s.api("/integrations/va/notify", {
      body: { vaNumber: "999999999999", amount: "1" },
    });
    expect(missing.status).toBe(404);
  });
});

describe("C8 SmartLink e-payment", () => {
  it("creates payment links, exposes public link and pays with journal", async () => {
    const s = await setup();
    const badAmount = await s.api("/integrations/epayment/links", {
      body: { amount: "0" },
    });
    expect(badAmount.status).toBe(400);
    const badInvoice = await s.api("/integrations/epayment/links", {
      body: { amount: "1000", invoiceId: randomUUID() },
    });
    expect(badInvoice.status).toBe(400);

    const created = await s.api("/integrations/epayment/links", {
      body: { amount: "150000", description: "Pembayaran online" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.token).toMatch(/^[0-9a-f]{32}$/);
    expect(created.body.url).toBe(`/pay/${created.body.token}`);
    expect(created.body).toMatchObject({
      amount: "150000.0000",
      status: "OPEN",
      invoiceType: "SALES_INVOICE",
    });

    const list = await s.api("/integrations/epayment/links");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    const byToken = await s.api(`/integrations/epayment/links/${created.body.token}`);
    expect(byToken.status).toBe(200);
    expect(byToken.body.id).toBe(created.body.id);

    const pub = await call(`/api/v1/epayment/public/${created.body.token}`);
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(pub.body.status).toBe("OPEN");

    const pay = await s.api(`/integrations/epayment/links/${created.body.id}/pay`, {
      body: { reference: "EP-1" },
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.status).toBe("PAID");
    expect(pay.body.journalId).toBeTruthy();
    expect(pay.body.paidAt).toBeTruthy();

    const db = await getDb();
    const rows = await db.query<{ code: string; debit: string; credit: string }>(
      `SELECT a.code, jl.debit, jl.credit
         FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.journal_id = $1 ORDER BY a.code`,
      [pay.body.journalId],
    );
    expect(rows.rows.find((r) => r.code === "1200")!.credit).toBe("150000.0000");
    expect(rows.rows.some((r) => r.debit === "150000.0000")).toBe(true);

    const payAgain = await s.api(`/integrations/epayment/links/${created.body.id}/pay`, {
      body: {},
    });
    expect(payAgain.status).toBe(409);
  });
});

describe("C9 audit logs", () => {
  it("filters, paginates and exports audit logs as CSV", async () => {
    const s = await setup();
    const fav = await s.api("/favorite-transactions", {
      body: { name: "Audit Fav", module: "sales", payload: {} },
    });
    expect(fav.status).toBe(201);
    const today = new Date().toISOString().slice(0, 10);

    const r = await s.api(
      `/audit-logs?entity=favorite_transaction&action=CREATE&userId=${s.userId}&from=${today}&to=${today}&limit=10&offset=0`,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.total).toBe(1);
    expect(r.body.limit).toBe(10);
    expect(r.body.offset).toBe(0);
    expect(r.body.data.length).toBe(1);
    expect(r.body.data[0]).toMatchObject({
      entity: "favorite_transaction",
      action: "CREATE",
      userId: s.userId,
      entityId: fav.body.id,
    });
    expect(r.body.data[0].userName).toBe(s.email);
    expect(r.body.data[0].userEmail).toBe(s.email);
    expect(Array.isArray(r.body.entities)).toBe(true);
    expect(r.body.entities).toContain("favorite_transaction");
    expect(r.body.actions).toContain("CREATE");

    const future = await s.api("/audit-logs?from=2099-01-01&to=2099-12-31");
    expect(future.status).toBe(200);
    expect(future.body.total).toBe(0);
    const badDate = await s.api("/audit-logs?from=not-a-date");
    expect(badDate.status).toBe(400);
    const huge = await s.api("/audit-logs?limit=1000");
    expect(huge.body.limit).toBe(500);
    const zero = await s.api("/audit-logs?limit=0");
    expect(zero.status).toBe(400);
    const page = await s.api("/audit-logs?limit=1&offset=1");
    expect(page.status).toBe(200);
    expect(page.body.data.length).toBeLessThanOrEqual(1);

    const exp = await s.api("/audit-logs/export?entity=favorite_transaction&action=CREATE");
    expect(exp.status, exp.text).toBe(200);
    expect(exp.headers.get("content-disposition")).toContain("attachment");
    expect(exp.headers.get("content-disposition")).toContain(".csv");
    const lines = exp.text.trim().split("\r\n");
    expect(lines[0]).toBe("Waktu,Pengguna,Modul/Entity,Aksi,Entity ID,Detail");
    expect(lines[1]).toContain(s.email);
    expect(lines[1]).toContain("favorite_transaction");
    expect(lines[1]).toContain("CREATE");
  });
});
