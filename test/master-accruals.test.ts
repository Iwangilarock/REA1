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
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  userId: string;
  bankAccountId: string;
  acc: (code: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `ma${randomUUID()}@example.com`, password: "secret123", companyName: "Master Accrual Co" },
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
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  return { token, companyId, userId, bankAccountId: bank.id, acc };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function createCategory(s: Ctx, kind: string, name: string) {
  const r = await api(s, "/categories", { kind, name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; kind: string; name: string; isActive: boolean };
}

async function createItem(s: Ctx, extra: Record<string, unknown> = {}) {
  const r = await api(s, "/items", {
    code: `IT-${randomUUID().slice(0, 8)}`,
    name: "Barang",
    unit: "PCS",
    sellingPrice: "10000",
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

async function createAccrual(s: Ctx, extra: Record<string, unknown> = {}) {
  const r = await api(s, "/accruals", {
    date: "2026-01-10",
    expenseAccountId: s.acc("6100"),
    amount: "500000",
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

async function getJournal(s: Ctx, id: string) {
  const r = await api(s, `/journals/${id}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as {
    status: string;
    source: string;
    memo: string;
    lines: { accountId: string; code: string; debit: string; credit: string }[];
  };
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

describe("master categories", () => {
  it("POST /categories creates a category with 201", async () => {
    const s = await setup();
    const r = await api(s, "/categories", { kind: "CUSTOMER", name: "VIP" });
    expect(r.status).toBe(201);
    expect(r.body.kind).toBe("CUSTOMER");
    expect(r.body.name).toBe("VIP");
    expect(r.body.isActive).toBe(true);
    expect(r.body.id).toBeTruthy();
  });

  it("duplicate (company, kind, name) returns 409 Category already exists", async () => {
    const s = await setup();
    await createCategory(s, "CUSTOMER", "VIP");
    const dup = await api(s, "/categories", { kind: "CUSTOMER", name: "VIP" });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Category already exists");
  });

  it("invalid kind and empty name return 400", async () => {
    const s = await setup();
    const badKind = await api(s, "/categories", { kind: "BOGUS", name: "X" });
    expect(badKind.status).toBe(400);
    const empty = await api(s, "/categories", { kind: "ITEM", name: "   " });
    expect(empty.status).toBe(400);
  });

  it("GET /categories?kind= filters and orders by kind, name, including isActive", async () => {
    const s = await setup();
    await createCategory(s, "ITEM", "Elektronik");
    await createCategory(s, "ITEM", "ATK");
    await createCategory(s, "SUPPLIER", "Lokal");
    const r = await api(s, "/categories?kind=ITEM");
    expect(r.status).toBe(200);
    expect(r.body.data.map((c: any) => c.name)).toEqual(["ATK", "Elektronik"]);
    expect(r.body.data.every((c: any) => c.kind === "ITEM" && c.isActive === true)).toBe(true);
    const all = await api(s, "/categories");
    expect(all.body.data.length).toBe(3);
  });

  it("PUT /categories/:id updates name/isActive and 404 for unknown id", async () => {
    const s = await setup();
    const cat = await createCategory(s, "SALES", "Grosir");
    const upd = await api(s, `/categories/${cat.id}`, { name: "Grosir Besar", isActive: false }, "PUT");
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Grosir Besar");
    expect(upd.body.isActive).toBe(false);
    const missing = await api(s, `/categories/${randomUUID()}`, { name: "Nope" }, "PUT");
    expect(missing.status).toBe(404);
  });

  it("PUT /categories/:id duplicate name returns 409", async () => {
    const s = await setup();
    await createCategory(s, "ITEM", "A");
    const b = await createCategory(s, "ITEM", "B");
    const dup = await api(s, `/categories/${b.id}`, { name: "A" }, "PUT");
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Category already exists");
  });
});

describe("contacts", () => {
  it("POST /contacts creates contact with 201 and GET lists it", async () => {
    const s = await setup();
    const cat = await createCategory(s, "CUSTOMER", "VIP");
    const r = await api(s, "/contacts", {
      type: "CUSTOMER",
      code: "C-001",
      name: "PT Pelanggan",
      categoryId: cat.id,
      npwp: "123",
      email: "a@b.c",
      phone: "08123",
      address: "Jakarta",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.code).toBe("C-001");
    expect(r.body.categoryId).toBe(cat.id);
    expect(r.body.categoryName).toBe("VIP");
    expect(r.body.isActive).toBe(true);
    const list = await api(s, "/contacts");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].email).toBe("a@b.c");
  });

  it("duplicate contact code returns 409 Contact code already exists", async () => {
    const s = await setup();
    const body = { type: "SUPPLIER", code: "S-001", name: "Supplier A" };
    const first = await api(s, "/contacts", body);
    expect(first.status).toBe(201);
    const dup = await api(s, "/contacts", body);
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Contact code already exists");
  });

  it("invalid contact type and invalid category return 400", async () => {
    const s = await setup();
    const badType = await api(s, "/contacts", { type: "OTHER", code: "X-1", name: "X" });
    expect(badType.status).toBe(400);
    const itemCat = await createCategory(s, "ITEM", "Barang");
    const badCat = await api(s, "/contacts", {
      type: "CUSTOMER",
      code: "C-2",
      name: "Y",
      categoryId: itemCat.id,
    });
    expect(badCat.status).toBe(400);
    expect(badCat.body.message).toBe("Invalid category");
  });

  it("GET /contacts?type matches requested type and BOTH", async () => {
    const s = await setup();
    await api(s, "/contacts", { type: "CUSTOMER", code: "C-1", name: "Cust" });
    await api(s, "/contacts", { type: "SUPPLIER", code: "S-1", name: "Supp" });
    await api(s, "/contacts", { type: "BOTH", code: "B-1", name: "Both" });
    const cust = await api(s, "/contacts?type=CUSTOMER");
    expect(cust.status).toBe(200);
    expect(cust.body.data.map((c: any) => c.code)).toEqual(["B-1", "C-1"]);
    const supp = await api(s, "/contacts?type=SUPPLIER");
    expect(supp.body.data.map((c: any) => c.code)).toEqual(["B-1", "S-1"]);
    const invalid = await api(s, "/contacts?type=BOGUS");
    expect(invalid.status).toBe(400);
  });

  it("PUT /contacts/:id updates fields and 404 for unknown id", async () => {
    const s = await setup();
    const c = await api(s, "/contacts", { type: "CUSTOMER", code: "C-9", name: "Lama" });
    expect(c.status).toBe(201);
    const upd = await api(
      s,
      `/contacts/${c.body.id}`,
      { name: "Baru", type: "BOTH", phone: "0899", categoryId: null },
      "PUT",
    );
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Baru");
    expect(upd.body.type).toBe("BOTH");
    expect(upd.body.phone).toBe("0899");
    const missing = await api(s, `/contacts/${randomUUID()}`, { name: "Nope" }, "PUT");
    expect(missing.status).toBe(404);
  });
});

describe("items with category and brand", () => {
  it("POST /items accepts categoryId and brand; list includes categoryName", async () => {
    const s = await setup();
    const cat = await createCategory(s, "ITEM", "Minuman");
    const item = await createItem(s, { code: "IT-001", name: "Kopi", categoryId: cat.id, brand: "Kapal Api" });
    expect(item.categoryId).toBe(cat.id);
    expect(item.categoryName).toBe("Minuman");
    expect(item.brand).toBe("Kapal Api");
    const list = await api(s, "/items");
    expect(list.status).toBe(200);
    const row = list.body.data.find((x: any) => x.id === item.id);
    expect(row.categoryName).toBe("Minuman");
    expect(row.brand).toBe("Kapal Api");
    expect(row.category_id).toBe(cat.id);
  });

  it("POST /items with invalid categoryId returns 400 Invalid category", async () => {
    const s = await setup();
    const cat = await createCategory(s, "CUSTOMER", "Bukan Item");
    const r = await api(s, "/items", {
      code: "IT-BAD",
      name: "Barang",
      categoryId: cat.id,
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Invalid category");
  });

  it("PUT /items/:id updates categoryId and brand; invalid category 400", async () => {
    const s = await setup();
    const catA = await createCategory(s, "ITEM", "A");
    const catB = await createCategory(s, "ITEM", "B");
    const item = await createItem(s, { categoryId: catA.id, brand: "X" });
    const upd = await api(s, `/items/${item.id}`, { categoryId: catB.id, brand: "Y" }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.categoryId).toBe(catB.id);
    expect(upd.body.categoryName).toBe("B");
    expect(upd.body.brand).toBe("Y");
    const custCat = await createCategory(s, "CUSTOMER", "Cust");
    const bad = await api(s, `/items/${item.id}`, { categoryId: custCat.id }, "PUT");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid category");
  });
});

describe("expense accruals", () => {
  it("POST /accruals posts Dr expense / Cr 2160 with ACC-000001 and OPEN status", async () => {
    const s = await setup();
    const r = await createAccrual(s, { date: "2026-01-10", amount: "250000", dueDate: "2026-01-25" });
    expect(r.number).toBe("ACC-000001");
    expect(r.status).toBe("OPEN");
    expect(r.amount).toBe("250000.0000");
    expect(r.payableAccountId).toBe(s.acc("2160"));
    expect(r.dueDate).toBe("2026-01-25");
    const j = await getJournal(s, r.journalId);
    expect(j.source).toBe("ACCR");
    expect(j.memo).toBe("Beban akrual ACC-000001");
    const dr = j.lines.find((l) => l.code === "6100")!;
    const cr = j.lines.find((l) => l.code === "2160")!;
    expect(dr.debit).toBe("250000.0000");
    expect(cr.credit).toBe("250000.0000");
    const audit = await api(s, "/audit-logs?entity=expense_accrual");
    expect(audit.status).toBe(200);
    expect(audit.body.data.some((a: any) => a.entityId === r.id && a.action === "POST")).toBe(true);
  });

  it("accrual numbers increment ACC-000002 and custom memo is used", async () => {
    const s = await setup();
    const a = await createAccrual(s);
    const b = await createAccrual(s, { memo: "Sewa gudang" });
    expect(a.number).toBe("ACC-000001");
    expect(b.number).toBe("ACC-000002");
    const j = await getJournal(s, b.journalId);
    expect(j.memo).toBe("Sewa gudang");
  });

  it("amount <= 0 and invalid date return 400", async () => {
    const s = await setup();
    const zero = await api(s, "/accruals", {
      date: "2026-01-10",
      expenseAccountId: s.acc("6100"),
      amount: "0",
    });
    expect(zero.status).toBe(400);
    const neg = await api(s, "/accruals", {
      date: "2026-01-10",
      expenseAccountId: s.acc("6100"),
      amount: "-100",
    });
    expect(neg.status).toBe(400);
    const badDate = await api(s, "/accruals", {
      date: "2026-13-40",
      expenseAccountId: s.acc("6100"),
      amount: "100",
    });
    expect(badDate.status).toBe(400);
    const badDue = await api(s, "/accruals", {
      date: "2026-01-10",
      expenseAccountId: s.acc("6100"),
      amount: "100",
      dueDate: "nope",
    });
    expect(badDue.status).toBe(400);
  });

  it("expense account must be EXPENSE and payable must be LIABILITY", async () => {
    const s = await setup();
    const notExpense = await api(s, "/accruals", {
      date: "2026-01-10",
      expenseAccountId: s.acc("2100"),
      amount: "100",
    });
    expect(notExpense.status).toBe(400);
    expect(notExpense.body.message).toBe("Expense account must be an EXPENSE account");
    const notPayable = await api(s, "/accruals", {
      date: "2026-01-10",
      expenseAccountId: s.acc("6100"),
      payableAccountId: s.acc("1200"),
      amount: "100",
    });
    expect(notPayable.status).toBe(400);
    expect(notPayable.body.message).toBe("Payable account must be a LIABILITY account");
    const missingPayable = await api(s, "/accruals", {
      date: "2026-01-10",
      expenseAccountId: s.acc("6100"),
      payableAccountId: randomUUID(),
      amount: "100",
    });
    expect(missingPayable.status).toBe(400);
    expect(missingPayable.body.message).toBe("Payable account not found");
  });

  it("GET /accruals lists accruals", async () => {
    const s = await setup();
    const a = await createAccrual(s);
    const list = await api(s, "/accruals");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].id).toBe(a.id);
    expect(list.body.data[0].expenseAccount).toBe("Beban Gaji");
    expect(list.body.data[0].payableAccount).toBe("Utang Beban");
  });

  it("settle posts Dr 2160 / Cr bank, sets SETTLED, second settle 409", async () => {
    const s = await setup();
    const a = await createAccrual(s, { amount: "300000" });
    const st = await api(
      s,
      `/accruals/${a.id}/settle`,
      { date: "2026-01-15", bankAccountId: s.bankAccountId },
    );
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect(st.body.status).toBe("SETTLED");
    expect(st.body.settleDate).toBe("2026-01-15");
    expect(st.body.settleBankAccountId).toBe(s.bankAccountId);
    expect(st.body.settleJournalId).toBeTruthy();
    const j = await getJournal(s, st.body.settleJournalId);
    expect(j.source).toBe("ACCR");
    expect(j.memo).toBe("Pelunasan beban akrual ACC-000001");
    const dr = j.lines.find((l) => l.code === "2160")!;
    const cr = j.lines.find((l) => l.code === "1110")!;
    expect(dr.debit).toBe("300000.0000");
    expect(cr.credit).toBe("300000.0000");

    const second = await api(
      s,
      `/accruals/${a.id}/settle`,
      { date: "2026-01-16", bankAccountId: s.bankAccountId },
    );
    expect(second.status).toBe(409);
    expect(second.body.message).toBe("Accrual is not open");
  });

  it("settle rejects missing bank account or invalid date with 400", async () => {
    const s = await setup();
    const a = await createAccrual(s);
    const noBank = await api(s, `/accruals/${a.id}/settle`, { date: "2026-01-15" });
    expect(noBank.status).toBe(400);
    const badBank = await api(s, `/accruals/${a.id}/settle`, {
      date: "2026-01-15",
      bankAccountId: randomUUID(),
    });
    expect(badBank.status).toBe(400);
    const badDate = await api(s, `/accruals/${a.id}/settle`, {
      date: "bad",
      bankAccountId: s.bankAccountId,
    });
    expect(badDate.status).toBe(400);
  });

  it("void OPEN reverses journal, sets VOID; void again 409 Already voided", async () => {
    const s = await setup();
    const a = await createAccrual(s);
    const v = await api(s, `/accruals/${a.id}/void`, {}, "POST");
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.status).toBe("VOID");
    const j = await getJournal(s, a.journalId);
    expect(j.status).toBe("VOID");
    const audit = await api(s, "/audit-logs?entity=expense_accrual&action=VOID");
    expect(audit.body.data.some((x: any) => x.entityId === a.id)).toBe(true);
    const again = await api(s, `/accruals/${a.id}/void`, {}, "POST");
    expect(again.status).toBe(409);
    expect(again.body.message).toBe("Already voided");
  });

  it("void SETTLED returns 409 Settled accrual cannot be voided", async () => {
    const s = await setup();
    const a = await createAccrual(s);
    const st = await api(s, `/accruals/${a.id}/settle`, {
      date: "2026-01-15",
      bankAccountId: s.bankAccountId,
    });
    expect(st.status).toBe(200);
    const v = await api(s, `/accruals/${a.id}/void`, {}, "POST");
    expect(v.status).toBe(409);
    expect(v.body.message).toBe("Settled accrual cannot be voided");
  });

  it("void unknown accrual returns 404", async () => {
    const s = await setup();
    const v = await api(s, `/accruals/${randomUUID()}/void`);
    expect(v.status).toBe(404);
  });
});

describe("expense accrual reports", () => {
  it("GET /reports/expense-accruals filters by status, totals, and computes age for OPEN", async () => {
    const s = await setup();
    const open = await createAccrual(s, { date: "2026-01-05", amount: "100000", memo: "Listrik" });
    const settled = await createAccrual(s, { date: "2026-01-06", amount: "200000" });
    await api(s, `/accruals/${settled.id}/settle`, {
      date: "2026-01-08",
      bankAccountId: s.bankAccountId,
    });
    const all = await api(s, "/reports/expense-accruals?asOf=2026-01-10");
    expect(all.status).toBe(200);
    expect(all.body.total).toBe("300000.0000");
    expect(all.body.rows.length).toBe(2);
    const openRow = all.body.rows.find((r: any) => r.id === open.id);
    expect(openRow.status).toBe("OPEN");
    expect(openRow.ageDays).toBe(5);
    expect(openRow.memo).toBe("Listrik");
    expect(openRow.expenseAccount).toBe("Beban Gaji");
    expect(openRow.payableAccount).toBe("Utang Beban");
    const settledRow = all.body.rows.find((r: any) => r.id === settled.id);
    expect(settledRow.status).toBe("SETTLED");
    expect(settledRow.settleDate).toBe("2026-01-08");
    expect(settledRow.ageDays).toBeNull();

    const onlyOpen = await api(s, "/reports/expense-accruals?status=OPEN&asOf=2026-01-10");
    expect(onlyOpen.body.rows.length).toBe(1);
    expect(onlyOpen.body.total).toBe("100000.0000");
    const onlySettled = await api(s, "/reports/expense-accruals?status=SETTLED");
    expect(onlySettled.body.rows.length).toBe(1);
    expect(onlySettled.body.total).toBe("200000.0000");
  });

  it("GET /reports/expense-accruals rejects invalid status/asOf with 400", async () => {
    const s = await setup();
    const badStatus = await api(s, "/reports/expense-accruals?status=BOGUS");
    expect(badStatus.status).toBe(400);
    const badDate = await api(s, "/reports/expense-accruals?asOf=2026-99-99");
    expect(badDate.status).toBe(400);
  });

  it("voided accrual appears in VOID filter", async () => {
    const s = await setup();
    const a = await createAccrual(s, { amount: "75000" });
    await api(s, `/accruals/${a.id}/void`, {}, "POST");
    const r = await api(s, "/reports/expense-accruals?status=VOID&asOf=2026-01-20");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].status).toBe("VOID");
    expect(r.body.total).toBe("75000.0000");
  });
});

describe("period closing interaction", () => {
  async function closeJanuary(s: Ctx) {
    const j = await api(s, "/journals", {
      date: "2026-01-10",
      memo: "penjualan",
      lines: [
        { code: "1100", debit: "100000" },
        { code: "4100", credit: "100000" },
      ],
    });
    expect(j.status, JSON.stringify(j.body)).toBe(201);
    const c = await api(s, "/period-closings", { period: "2026-01" });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
  }

  it("create accrual in closed period returns 409 Period is closed", async () => {
    const s = await setup();
    await closeJanuary(s);
    const r = await api(s, "/accruals", {
      date: "2026-01-15",
      expenseAccountId: s.acc("6100"),
      amount: "100000",
    });
    expect(r.status).toBe(409);
    expect(r.body.message).toBe("Period is closed");
    const list = await api(s, "/accruals");
    expect(list.body.data.length).toBe(0);
  });

  it("settle with date in closed period returns 409 Period is closed and keeps OPEN", async () => {
    const s = await setup();
    const a = await createAccrual(s, { date: "2026-02-05", amount: "100000" });
    await closeJanuary(s);
    const st = await api(s, `/accruals/${a.id}/settle`, {
      date: "2026-01-20",
      bankAccountId: s.bankAccountId,
    });
    expect(st.status).toBe(409);
    expect(st.body.message).toBe("Period is closed");
    const list = await api(s, "/accruals");
    expect(list.body.data[0].status).toBe("OPEN");
  });

  it("void accrual in closed period returns 409 Period is closed and keeps OPEN", async () => {
    const s = await setup();
    const a = await createAccrual(s, { date: "2026-01-08", amount: "100000" });
    await closeJanuary(s);
    const v = await api(s, `/accruals/${a.id}/void`, {}, "POST");
    expect(v.status).toBe(409);
    expect(v.body.message).toBe("Period is closed");
    const list = await api(s, "/accruals");
    expect(list.body.data[0].status).toBe("OPEN");
  });
});
