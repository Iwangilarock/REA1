import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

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

interface Ctx { token: string; companyId: string; email: string; userId: string }
let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const email = `f138-${seq}-${randomUUID().slice(0, 8)}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: `F138 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id, email, userId: reg.body.user.id };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F138 undangan pengguna via nomor HP (WhatsApp)", () => {
  it("undangan via No. HP tanpa SMTP, tautan wa.me, terima dengan email + password", async () => {
    const s = await setup();

    const neither = await api(s, `/companies/${s.companyId}/user-invitations`, { role: "OPERATOR" });
    expect(neither.status).toBe(400);
    expect(neither.body.message).toBe("email required");

    const badPhone = await api(s, `/companies/${s.companyId}/user-invitations`, { phone: "12ab", role: "OPERATOR" });
    expect(badPhone.status).toBe(400);
    expect(badPhone.body.message).toBe("Invalid phone number");

    // No SMTP configured: phone-only invitation must work without email setup.
    const inv = await api(s, `/companies/${s.companyId}/user-invitations`, { phone: "0812-3456-7890", role: "OPERATOR" });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.email).toBe("");
    expect(inv.body.phone).toBe("6281234567890");
    expect(inv.body.channel).toBe("WHATSAPP");
    expect(inv.body.token).toBeTruthy();
    expect(inv.body.inviteUrl).toContain(`?invite=${inv.body.token}`);
    expect(inv.body.whatsappUrl).toContain("https://wa.me/6281234567890?text=");
    expect(decodeURIComponent(inv.body.whatsappUrl)).toContain(inv.body.token);

    const dup = await api(s, `/companies/${s.companyId}/user-invitations`, { phone: "6281234567890", role: "VIEWER" });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Invitation already pending");

    const list = await api(s, `/companies/${s.companyId}/user-invitations`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].channel).toBe("WHATSAPP");
    expect(list.body.data[0].phone).toBe("6281234567890");

    const noEmail = await call("/api/v1/auth/accept-invitation", { body: { token: inv.body.token, password: "rahasia123" } });
    expect(noEmail.status).toBe(400);
    expect(noEmail.body.message).toBe("Email required");

    const invalidEmail = await call("/api/v1/auth/accept-invitation", {
      body: { token: inv.body.token, password: "rahasia123", email: "bukan-email" },
    });
    expect(invalidEmail.status).toBe(400);
    expect(invalidEmail.body.message).toBe("Invalid email");

    const inviteeEmail = `wa-${randomUUID().slice(0, 8)}@example.com`;
    const acc = await call("/api/v1/auth/accept-invitation", {
      body: { token: inv.body.token, password: "rahasia123", email: inviteeEmail },
    });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    expect(acc.body.user.email).toBe(inviteeEmail);
    expect(acc.body.role).toBe("OPERATOR");

    const login = await call("/api/v1/auth/login", { body: { email: inviteeEmail, password: "rahasia123" } });
    expect(login.status).toBe(201);

    const list2 = await api(s, `/companies/${s.companyId}/user-invitations`);
    expect(list2.body.data[0].status).toBe("ACCEPTED");
    expect(list2.body.data[0].email).toBe(inviteeEmail);
  });

  it("undangan dengan email tetap butuh SMTP walau No. HP diisi", async () => {
    const s = await setup();
    const phone = `08${String(Math.floor(100000000 + Math.random() * 899999999))}`;
    const inv = await api(s, `/companies/${s.companyId}/user-invitations`, { email: "belum@contoh.id", phone, role: "ADMIN" });
    expect(inv.status).toBe(400);
    expect(inv.body.message).toBe("SMTP not configured");
  });
});
