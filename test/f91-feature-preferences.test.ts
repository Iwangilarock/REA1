import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication; let base: string; let seq = 0;
async function call(path: string, body?: unknown, method?: string) {
  const reg = await fetch(base + path, { method: method ?? (body === undefined ? "GET" : "POST"), headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await reg.text(); let parsed: any = text; try { parsed = JSON.parse(text); } catch {}
  return { status: reg.status, body: parsed };
}
async function setup() { seq++; const r = await call("/api/v1/auth/register", { email: `f91-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F91 ${seq}` }); expect(r.status).toBe(201); return { token: r.body.token as string, companyId: r.body.company.id as string }; }
async function api(s: { token: string; companyId: string }, path: string, body?: unknown, method?: string) { const r = await fetch(base + "/api/v1" + path, { method: method ?? (body === undefined ? "GET" : "POST"), headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId }, body: body === undefined ? undefined : JSON.stringify(body) }); const text = await r.text(); let parsed: any = text; try { parsed = JSON.parse(text); } catch {} return { status: r.status, body: parsed }; }

beforeAll(async () => { app = await NestFactory.create(AppModule, { logger: false }); app.useGlobalFilters(new DomainErrorFilter()); await app.listen(0); base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`; });
afterAll(async () => { await app?.close(); });

describe("F91 preferensi fitur bisnis", () => {
  it("menyediakan toggle fitur dengan default aktif dan dapat disimpan", async () => {
    const token = await setup();
    const initial = await api(token, "/module-preferences/general");
    expect(initial.status).toBe(200);
    expect(initial.body.values.salesEnabled).toBe(true);
    expect(initial.body.values.purchaseEnabled).toBe(true);
    const saved = await api(token, "/module-preferences/general", { salesEnabled: false, payrollEnabled: false }, "PUT");
    expect(saved.status).toBe(200);
    expect(saved.body.values.salesEnabled).toBe(false);
    expect(saved.body.values.payrollEnabled).toBe(false);
    const reread = await api(token, "/module-preferences/general");
    expect(reread.body.values.salesEnabled).toBe(false);
    expect(reread.body.values.inventoryEnabled).toBe(true);
  });
});
