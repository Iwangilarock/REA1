import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";

let app: INestApplication; let base: string;
async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, { method: opts.method ?? (opts.body ? "POST" : "GET"), headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text(); let body: any = text; try { body = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, body, text };
}
async function setup() {
  const r = await call("/api/v1/auth/register", { body: { email: `f212${randomUUID()}@example.com`, password: "secret123", companyName: "PT Pihak Berwenang" } });
  expect(r.status).toBe(201); return { token: r.body.token as string, companyId: r.body.company.id as string };
}
async function api(s: any, path: string, body?: unknown, method?: string) { return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method }); }
beforeAll(async () => { await getDb(); app = await NestFactory.create(AppModule, { logger: false }); app.useGlobalFilters(new DomainErrorFilter()); await app.listen(0); base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`; });
afterAll(async () => { await app?.close(); });

async function makeInvoice(s: any, extra: Record<string, unknown> = {}) {
  const r = await api(s, "/tax-invoices", { date: "2026-12-05", direction: "OUT", partnerName: "PT Pembeli", partnerNpwp: "012345678901234", transactionCode: "04", dpp: "100000", ppn: "11000", taxInvoiceNo: `04000000000${String(Math.floor(Math.random() * 900000) + 100000)}`, ...extra });
  expect(r.status).toBe(201); return r.body;
}

describe("F212 pihak berwenang e-Faktur & pengajuan Coretax", () => {
  it("CRUD pihak berwenang + validasi role & NPWP/NIK", async () => {
    const s = await setup();
    const bad = await api(s, "/efaktur-authorities", { role: "BOSS", name: "X", idType: "NPWP", idNumber: "012345678901234" });
    expect(bad.status).toBe(400);
    const badNik = await api(s, "/efaktur-authorities", { role: "SIGNER", name: "Budi", idType: "NIK", idNumber: "12345" });
    expect(badNik.status).toBe(400);
    const signer = await api(s, "/efaktur-authorities", { role: "SIGNER", name: "Budi", idType: "NPWP", idNumber: "01.234.567.8-901.234", position: "Direktur" });
    expect(signer.status).toBe(201);
    expect(signer.body.idNumber).toBe("012345678901234");
    expect(signer.body.role).toBe("SIGNER");
    const creator = await api(s, "/efaktur-authorities", { role: "CREATOR", name: "Sari", idType: "NIK", idNumber: "3173000000000001", position: "Staf Pajak" });
    expect(creator.status).toBe(201);
    const list = await api(s, "/efaktur-authorities");
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);
    const onlyCreator = await api(s, "/efaktur-authorities?role=CREATOR");
    expect(onlyCreator.body.total).toBe(1);
    const upd = await api(s, `/efaktur-authorities/${signer.body.id}`, { position: "Dirut" }, "PUT");
    expect(upd.status).toBe(200);
    expect(upd.body.position).toBe("Dirut");
    const del = await api(s, `/efaktur-authorities/${creator.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    const after = await api(s, "/efaktur-authorities");
    expect(after.body.total).toBe(1);
  });

  it("pengajuan Coretax wajib penandatangan + pembuat, lalu SUBMITTED/APPROVED/REJECTED", async () => {
    const s = await setup();
    await makeInvoice(s);
    const noAuth = await api(s, "/tax-invoices/coretax-submit", {});
    expect(noAuth.status).toBe(400);
    expect(noAuth.body.message).toContain("Penandatangan");
    await api(s, "/efaktur-authorities", { role: "SIGNER", name: "Budi", idType: "NPWP", idNumber: "012345678901234" });
    const stillMissing = await api(s, "/tax-invoices/coretax-submit", {});
    expect(stillMissing.status).toBe(400);
    expect(stillMissing.body.message).toContain("Pembuat");
    await api(s, "/efaktur-authorities", { role: "CREATOR", name: "Sari", idType: "NIK", idNumber: "3173000000000001" });
    const sub = await api(s, "/tax-invoices/coretax-submit", { month: "2026-12" });
    expect(sub.status).toBe(201);
    expect(sub.body.count).toBe(1);
    expect(sub.body.status).toBe("SUBMITTED");
    expect(sub.body.items[0].reference).toMatch(/^CT-/);
    const st = await api(s, "/tax-invoices/coretax-status?month=2026-12");
    expect(st.status).toBe(200);
    expect(st.body.summary.SUBMITTED).toBe(1);
    expect(st.body.data[0].coretaxStatus).toBe("SUBMITTED");
    const again = await api(s, "/tax-invoices/coretax-submit", { month: "2026-12" });
    expect(again.status).toBe(400);
    const inv2 = await makeInvoice(s, { date: "2026-12-06" });
    const rej = await api(s, "/tax-invoices/coretax-submit", { month: "2026-12", simulate: "REJECT" });
    expect(rej.status).toBe(201);
    expect(rej.body.status).toBe("REJECTED");
    const resub = await api(s, "/tax-invoices/coretax-submit", { ids: [inv2.id], simulate: "APPROVE" });
    expect(resub.status).toBe(201);
    expect(resub.body.status).toBe("APPROVED");
    const st2 = await api(s, "/tax-invoices/coretax-status?month=2026-12");
    expect(st2.body.summary.SUBMITTED).toBe(1);
    expect(st2.body.summary.APPROVED).toBe(1);
    expect(st2.body.summary.REJECTED).toBe(0);
  });

  it("validasi bulan dan simulasi", async () => {
    const s = await setup();
    await api(s, "/efaktur-authorities", { role: "SIGNER", name: "Budi", idType: "NPWP", idNumber: "012345678901234" });
    await api(s, "/efaktur-authorities", { role: "CREATOR", name: "Sari", idType: "NPWP", idNumber: "012345678901235" });
    const badMonth = await api(s, "/tax-invoices/coretax-submit", { month: "2026/12" });
    expect(badMonth.status).toBe(400);
    const badSim = await api(s, "/tax-invoices/coretax-submit", { simulate: "MAYBE" });
    expect(badSim.status).toBe(400);
    const stBudget = await api(s, "/tax-invoices/coretax-status?month=13");
    expect(stBudget.status).toBe(400);
    const none = await api(s, "/tax-invoices/coretax-submit", {});
    expect(none.status).toBe(400);
  });
});
