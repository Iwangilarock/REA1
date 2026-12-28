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
async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) { const headers: Record<string,string>={"Content-Type":"application/json"}; if(opts.token)headers.Authorization=`Bearer ${opts.token}`; if(opts.companyId)headers["X-Company-Id"]=opts.companyId; const res=await fetch(base+path,{method:opts.method??"GET",headers,body:opts.body?JSON.stringify(opts.body):undefined}); const text=await res.text(); let body:any=text; try{body=JSON.parse(text);}catch{} return {status:res.status,body,text}; }
async function setup(){const r=await call("/api/v1/auth/register",{method:"POST",body:{email:`f97${randomUUID()}@example.com`,password:"secret123",companyName:"PT Profil Pajak"}}); expect(r.status).toBe(201); return {token:r.body.token,companyId:r.body.company.id};}
beforeAll(async()=>{await getDb();app=await NestFactory.create(AppModule,{logger:false});app.useGlobalFilters(new DomainErrorFilter());await app.listen(0);base=`http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;}); afterAll(async()=>{await app?.close();});
describe("F97 kelengkapan profil pajak",()=>{it("mengembalikan field wajib yang kosong lalu lengkap setelah diisi",async()=>{const s=await setup();const first=await call("/api/v1/settings/tax-profile-completeness",s);expect(first.status).toBe(200);expect(first.body.complete).toBe(false);expect(first.body.missing).toContain("npwp");const upd=await call("/api/v1/settings",{...s,method:"PUT",body:{npwp:"01.234.567.8-999.000",isPkp:true,pkpNumber:"PKP-1",pkpRegistrationDate:"2026-01-15",kluCode:"62010",nitku:"NITKU-1",taxAddress:"Jl. Pajak 1"}});expect(upd.status).toBe(200);const done=await call("/api/v1/settings/tax-profile-completeness",s);expect(done.status).toBe(200);expect(done.body.complete).toBe(true);expect(done.body.missing).toEqual([]);});});
