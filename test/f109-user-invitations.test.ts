import "reflect-metadata";
import { randomUUID } from "node:crypto";
import net, { type AddressInfo } from "node:net";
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

interface Ctx { token: string; companyId: string; email: string; userId: string }
let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const email = `f109-${seq}-${randomUUID().slice(0, 8)}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: `F109 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id, email, userId: reg.body.user.id };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

// ---- Fake SMTP server ----
interface ReceivedMail { from: string; to: string; data: string }
const received: ReceivedMail[] = [];
let smtpServer: net.Server;
let smtpPort = 0;

function startSmtp(): Promise<number> {
  return new Promise((resolve) => {
    smtpServer = net.createServer((socket) => {
      let buf = "";
      let dataMode = false;
      let msg = "";
      let from = "";
      let to = "";
      socket.write("220 localhost ESMTP test\r\n");
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (dataMode) {
            if (line === ".") {
              received.push({ from, to, data: msg });
              msg = "";
              dataMode = false;
              socket.write("250 OK queued\r\n");
            } else {
              msg += (msg ? "\r\n" : "") + line;
            }
            continue;
          }
          const up = line.toUpperCase();
          if (up.startsWith("EHLO") || up.startsWith("HELO")) socket.write("250 localhost\r\n250 OK\r\n");
          else if (up.startsWith("MAIL FROM:")) { from = line.slice(10).trim(); socket.write("250 OK\r\n"); }
          else if (up.startsWith("RCPT TO:")) { to = line.slice(8).trim(); socket.write("250 OK\r\n"); }
          else if (up === "DATA") { dataMode = true; socket.write("354 End data with <CR><LF>.<CR><LF>\r\n"); }
          else if (up === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
          else socket.write("250 OK\r\n");
        }
      });
    });
    smtpServer.listen(0, "127.0.0.1", () => {
      smtpPort = (smtpServer.address() as AddressInfo).port;
      resolve(smtpPort);
    });
  });
}

async function configureSmtp(s: Ctx) {
  const cfg = await api(s, "/settings", {
    smtpHost: "127.0.0.1", smtpPort, smtpSecure: false, smtpUser: "", smtpFrom: "noreply@example.com",
  }, "PUT");
  expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
}

function tokenFromMail(data: string): string {
  const m = data.match(/\?invite=([a-f0-9]{64})/);
  return m ? m[1] : "";
}

beforeAll(async () => {
  await startSmtp();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => smtpServer?.close(() => resolve()));
});

describe("F109 undangan pengguna via email", () => {
  it("admin mengundang pengguna baru, email terkirim, pengguna menerima undangan dan bisa login", async () => {
    const s = await setup();
    await configureSmtp(s);

    const grp = await api(s, "/access-groups", { name: "Operator Gudang" });
    expect(grp.status, JSON.stringify(grp.body)).toBe(201);
    const br = await api(s, "/branches", { name: "Cabang Jakarta" });
    expect(br.status, JSON.stringify(br.body)).toBe(201);

    received.length = 0;
    const inviteEmail = `baru.f109-${randomUUID().slice(0, 8)}@example.com`;
    const inv = await api(s, `/companies/${s.companyId}/user-invitations`, {
      email: inviteEmail, role: "OPERATOR", groupId: grp.body.id, branchIds: [br.body.id],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.email).toBe(inviteEmail);
    expect(inv.body.role).toBe("OPERATOR");
    expect(inv.body.status).toBe("PENDING");
    expect(inv.body.groupId).toBe(grp.body.id);
    expect(inv.body.branchIds).toEqual([br.body.id]);
    expect(inv.body.token).toBeTruthy();
    expect(inv.body.inviteUrl).toContain(`?invite=${inv.body.token}`);

    expect(received.length).toBe(1);
    expect(received[0].to).toContain(inviteEmail);
    expect(received[0].from).toContain("noreply@example.com");
    expect(received[0].data).toContain("Undangan Bergabung dengan F109");
    expect(tokenFromMail(received[0].data)).toBe(inv.body.token);

    const list = await api(s, `/companies/${s.companyId}/user-invitations`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].status).toBe("PENDING");
    expect(list.body.data[0].token).toBeUndefined();

    const noPwd = await call("/api/v1/auth/accept-invitation", { body: { token: inv.body.token } });
    expect(noPwd.status).toBe(400);
    expect(noPwd.body.message).toBe("Password required");

    const acc = await call("/api/v1/auth/accept-invitation", {
      body: { token: inv.body.token, password: "rahasia123" },
    });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    expect(acc.body.token).toBeTruthy();
    expect(acc.body.user.email).toBe(inviteEmail);
    expect(acc.body.company.id).toBe(s.companyId);
    expect(acc.body.role).toBe("OPERATOR");

    const login = await call("/api/v1/auth/login", { body: { email: inviteEmail, password: "rahasia123" } });
    expect(login.status, JSON.stringify(login.body)).toBe(201);
    expect(login.body.role).toBe("OPERATOR");

    const users = await api(s, `/companies/${s.companyId}/users`);
    expect(users.status).toBe(200);
    const joined = users.body.data.find((u: any) => u.email === inviteEmail);
    expect(joined).toBeTruthy();
    expect(joined.role).toBe("OPERATOR");
    expect(joined.groupId).toBe(grp.body.id);
    expect(joined.branchIds).toEqual([br.body.id]);

    const list2 = await api(s, `/companies/${s.companyId}/user-invitations`);
    expect(list2.body.data[0].status).toBe("ACCEPTED");
    expect(list2.body.data[0].acceptedAt).toBeTruthy();

    const db = await getDb();
    const audit = await db.query(
      `SELECT action FROM audit_log WHERE company_id = $1 AND entity = 'user_invitation' ORDER BY action`,
      [s.companyId],
    );
    expect(audit.rows.map((r: any) => r.action)).toEqual(["ACCEPT", "INVITE"]);

    const reuse = await call("/api/v1/auth/accept-invitation", {
      body: { token: inv.body.token, password: "rahasia123" },
    });
    expect(reuse.status).toBe(409);
    expect(reuse.body.message).toBe("Invitation is no longer valid");
  });

  it("pengguna yang sudah terdaftar dapat diundang ke perusahaan lain tanpa password baru", async () => {
    const a = await setup();
    const b = await setup();
    await configureSmtp(a);

    received.length = 0;
    const inv = await api(a, `/companies/${a.companyId}/user-invitations`, { email: b.email, role: "ADMIN" });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(received.length).toBe(1);

    const acc = await call("/api/v1/auth/accept-invitation", { body: { token: inv.body.token } });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    expect(acc.body.user.id).toBe(b.userId);
    expect(acc.body.company.id).toBe(a.companyId);
    expect(acc.body.role).toBe("ADMIN");

    const login = await call("/api/v1/auth/login", { body: { email: b.email, password: "secret123" } });
    expect(login.status, JSON.stringify(login.body)).toBe(201);
  });

  it("memvalidasi input, menolak non-admin, duplikat, dan SMTP belum dikonfigurasi", async () => {
    const s = await setup();
    await configureSmtp(s);

    const noEmail = await api(s, `/companies/${s.companyId}/user-invitations`, { role: "VIEWER" });
    expect(noEmail.status).toBe(400);
    expect(noEmail.body.message).toBe("email required");

    const badEmail = await api(s, `/companies/${s.companyId}/user-invitations`, { email: "bukan-email", role: "VIEWER" });
    expect(badEmail.status).toBe(400);
    expect(badEmail.body.message).toBe("Invalid email");

    const badRole = await api(s, `/companies/${s.companyId}/user-invitations`, { email: "x@example.com", role: "OWNER" });
    expect(badRole.status).toBe(400);
    expect(badRole.body.message).toBe("Invalid role");

    const alreadyMember = await api(s, `/companies/${s.companyId}/user-invitations`, { email: s.email, role: "VIEWER" });
    expect(alreadyMember.status).toBe(409);
    expect(alreadyMember.body.message).toBe("User is already a member");

    const dupEmail = `dup.f109-${randomUUID().slice(0, 8)}@example.com`;
    const first = await api(s, `/companies/${s.companyId}/user-invitations`, { email: dupEmail, role: "VIEWER" });
    expect(first.status).toBe(201);
    const second = await api(s, `/companies/${s.companyId}/user-invitations`, { email: dupEmail, role: "VIEWER" });
    expect(second.status).toBe(409);
    expect(second.body.message).toBe("Invitation already pending");

    const noSmtp = await setup();
    const fail = await api(noSmtp, `/companies/${noSmtp.companyId}/user-invitations`, { email: "a@example.com", role: "VIEWER" });
    expect(fail.status).toBe(400);
    expect(fail.body.message).toBe("SMTP not configured");

    // undangan gagal kirim tidak tertinggal di daftar
    const list = await api(noSmtp, `/companies/${noSmtp.companyId}/user-invitations`);
    expect(list.body.data.length).toBe(0);

    // non-admin ditolak
    const viewerEmail = `viewer.f109-${randomUUID().slice(0, 8)}@example.com`;
    const inv = await api(s, `/companies/${s.companyId}/user-invitations`, { email: viewerEmail, role: "VIEWER" });
    expect(inv.status).toBe(201);
    const acc = await call("/api/v1/auth/accept-invitation", { body: { token: inv.body.token, password: "secret123" } });
    expect(acc.status).toBe(201);
    const viewerCtx: Ctx = { token: acc.body.token, companyId: s.companyId, email: viewerEmail, userId: acc.body.user.id };
    const forbidden = await api(viewerCtx, `/companies/${s.companyId}/user-invitations`, { email: "z@example.com", role: "VIEWER" });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.message).toBe("Viewer cannot write");
    const forbiddenList = await api(viewerCtx, `/companies/${s.companyId}/user-invitations`);
    expect(forbiddenList.status).toBe(403);
    expect(forbiddenList.body.message).toBe("Forbidden: admin access required");
  });

  it("membatalkan undangan dan menolak token dicabut, kedaluwarsa, atau tidak dikenal", async () => {
    const s = await setup();
    await configureSmtp(s);

    const email1 = `revoke.f109-${randomUUID().slice(0, 8)}@example.com`;
    const inv = await api(s, `/companies/${s.companyId}/user-invitations`, { email: email1, role: "VIEWER" });
    expect(inv.status).toBe(201);
    const rev = await api(s, `/companies/${s.companyId}/user-invitations/${inv.body.id}`, undefined, "DELETE");
    expect(rev.status, JSON.stringify(rev.body)).toBe(200);
    expect(rev.body.status).toBe("REVOKED");

    const revAgain = await api(s, `/companies/${s.companyId}/user-invitations/${inv.body.id}`, undefined, "DELETE");
    expect(revAgain.status).toBe(409);
    expect(revAgain.body.message).toBe("Invitation is not pending");

    const accRevoked = await call("/api/v1/auth/accept-invitation", { body: { token: inv.body.token, password: "x" } });
    expect(accRevoked.status).toBe(409);
    expect(accRevoked.body.message).toBe("Invitation is no longer valid");

    const notFound = await api(s, `/companies/${s.companyId}/user-invitations/${randomUUID()}`, undefined, "DELETE");
    expect(notFound.status).toBe(404);
    expect(notFound.body.message).toBe("Invitation not found");

    const unknownAccept = await call("/api/v1/auth/accept-invitation", { body: { token: "abcdef", password: "x" } });
    expect(unknownAccept.status).toBe(404);
    expect(unknownAccept.body.message).toBe("Invitation not found");

    const noToken = await call("/api/v1/auth/accept-invitation", { body: {} });
    expect(noToken.status).toBe(400);
    expect(noToken.body.message).toBe("token required");

    const email2 = `expired.f109-${randomUUID().slice(0, 8)}@example.com`;
    const inv2 = await api(s, `/companies/${s.companyId}/user-invitations`, { email: email2, role: "VIEWER" });
    expect(inv2.status).toBe(201);
    const db = await getDb();
    await db.query(`UPDATE user_invitations SET expires_at = now() - interval '1 day' WHERE id = $1`, [inv2.body.id]);
    const accExpired = await call("/api/v1/auth/accept-invitation", { body: { token: inv2.body.token, password: "x" } });
    expect(accExpired.status).toBe(410);
    expect(accExpired.body.message).toBe("Invitation expired");
  });
});
