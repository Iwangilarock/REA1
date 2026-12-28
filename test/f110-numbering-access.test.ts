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
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface UserCtx { token: string; companyId: string; userId: string; email: string }
let seq = 0;

async function register(prefix: string): Promise<UserCtx> {
  seq += 1;
  const email = `${prefix}-${seq}-${randomUUID().slice(0, 8)}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: `${prefix} ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id, userId: reg.body.user.id, email };
}

async function addMember(companyId: string, email: string): Promise<{ token: string; userId: string }> {
  const u = await register("member");
  const db = await getDb();
  await db.query(
    `INSERT INTO memberships (company_id, user_id, role) VALUES ($1, $2, 'OPERATOR')`,
    [companyId, u.userId],
  );
  const groupId = randomUUID();
  await db.query(
    `INSERT INTO access_groups (id, company_id, name) VALUES ($1, $2, $3)`,
    [groupId, companyId, `ops-${u.userId.slice(0, 8)}`],
  );
  for (const perm of ["journals", "numbering", "settings", "sales", "purchasing", "reports"]) {
    await db.query(
      `INSERT INTO group_permissions (id, company_id, group_id, permission, allowed) VALUES ($1,$2,$3,$4,true)`,
      [randomUUID(), companyId, groupId, perm],
    );
  }
  await db.query(
    `INSERT INTO user_groups (company_id, user_id, group_id) VALUES ($1, $2, $3)`,
    [companyId, u.userId, groupId],
  );
  return { token: u.token, userId: u.userId };
}

function api(u: { token: string }, companyId: string, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: u.token, companyId, body, method });
}

async function accountCodes(owner: UserCtx): Promise<[string, string]> {
  const r = await api(owner, owner.companyId, "/accounts");
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const accounts = r.body.data || r.body;
  return [String(accounts[0].code), String(accounts[1].code)];
}

async function postJournal(user: { token: string }, companyId: string, codes: [string, string], source: string) {
  return api(user, companyId, "/journals", {
    date: "2026-01-15",
    memo: "F110 test",
    source,
    lines: [
      { code: codes[0], debit: "1000", credit: "0" },
      { code: codes[1], debit: "0", credit: "1000" },
    ],
  });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app.close();
});

describe("F110: akses pengguna per format penomoran", () => {
  it("format dengan allowedUserIds tersimpan & terbaca, validasi user id", async () => {
    const owner = await register("f110");
    const allowed = await addMember(owner.companyId, owner.email);

    const bad = await api(owner, owner.companyId, "/numbering-formats", {
      prefix: "ACC1", name: "Bad", pattern: "ACC1/{YYYY}/{SEQ:4}", resetPeriod: "YEARLY",
      allowedUserIds: ["00000000-0000-0000-0000-000000000000"],
    });
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);

    const created = await api(owner, owner.companyId, "/numbering-formats", {
      prefix: "JVA", name: "Akses Terbatas", pattern: "JVA/{YYYY}/{SEQ:4}", resetPeriod: "YEARLY",
      allowedUserIds: [allowed.userId],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.allowedUserIds).toEqual([allowed.userId]);

    const list = await api(owner, owner.companyId, "/numbering-formats");
    expect(list.status).toBe(200);
    expect(list.body.data.find((f: any) => f.prefix === "JVA").allowedUserIds).toEqual([allowed.userId]);
  });

  it("hanya pengguna terdaftar (dan OWNER/ADMIN) yang bisa memakai format", async () => {
    const owner = await register("f110");
    const allowed = await addMember(owner.companyId, owner.email);
    const blocked = await addMember(owner.companyId, owner.email);
    const codes = await accountCodes(owner);

    const created = await api(owner, owner.companyId, "/numbering-formats", {
      prefix: "JVA", name: "Akses Terbatas", pattern: "JVA/{YYYY}/{SEQ:4}", resetPeriod: "YEARLY",
      allowedUserIds: [allowed.userId],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const denied = await postJournal(blocked, owner.companyId, codes, "JVA");
    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    expect(String(denied.body.message || denied.body)).toContain("not allowed to use this numbering format");

    const ok = await postJournal(allowed, owner.companyId, codes, "JVA");
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.number).toMatch(/^JVA\/2026\/0001$/);

    const ownerOk = await postJournal(owner, owner.companyId, codes, "JVA");
    expect(ownerOk.status, JSON.stringify(ownerOk.body)).toBe(201);
    expect(ownerOk.body.number).toMatch(/^JVA\/2026\/0002$/);
  });

  it("allowedUserIds kosong = semua pengguna boleh", async () => {
    const owner = await register("f110");
    const other = await addMember(owner.companyId, owner.email);
    const codes = await accountCodes(owner);

    const created = await api(owner, owner.companyId, "/numbering-formats", {
      prefix: "JVB", name: "Semua", pattern: "JVB/{YYYY}/{SEQ:4}", resetPeriod: "YEARLY",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.allowedUserIds).toEqual([]);

    const ok = await postJournal(other, owner.companyId, codes, "JVB");
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.number).toMatch(/^JVB\/2026\/0001$/);
  });

  it("update allowedUserIds mengubah hak akses", async () => {
    const owner = await register("f110");
    const allowed = await addMember(owner.companyId, owner.email);
    const blocked = await addMember(owner.companyId, owner.email);
    const codes = await accountCodes(owner);

    const created = await api(owner, owner.companyId, "/numbering-formats", {
      prefix: "JVC", name: "Ubah Akses", pattern: "JVC/{YYYY}/{SEQ:4}", resetPeriod: "YEARLY",
      allowedUserIds: [allowed.userId],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const before = await postJournal(blocked, owner.companyId, codes, "JVC");
    expect(before.status).toBe(403);

    const updated = await api(owner, owner.companyId, `/numbering-formats/${created.body.id}`, {
      allowedUserIds: [blocked.userId],
    }, "PUT");
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.allowedUserIds).toEqual([blocked.userId]);

    const afterAllowed = await postJournal(blocked, owner.companyId, codes, "JVC");
    expect(afterAllowed.status, JSON.stringify(afterAllowed.body)).toBe(201);
    const afterDenied = await postJournal(allowed, owner.companyId, codes, "JVC");
    expect(afterDenied.status).toBe(403);
  });
});
