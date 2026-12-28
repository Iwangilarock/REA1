import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import type { AddressInfo } from "node:net";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
let app: INestApplication; let base: string;
async function call(path: string, opts: any = {}) { const h: any={"Content-Type":"application/json"}; if(opts.token)h.Authorization=`Bearer ${opts.token}`; if(opts.companyId)h["X-Company-Id"]=opts.companyId; const r=await fetch(base+path,{method:opts.method??(opts.body?"POST":"GET"),headers:h,body:opts.body?JSON.stringify(opts.body):undefined}); const text=await r.text(); let body:any=text; try{body=JSON.parse(text)}catch{} return {status:r.status,body,text}; }
async function setup(){const r=await call('/api/v1/auth/register',{body:{email:`f102${randomUUID()}@example.com`,password:'secret123',companyName:'PT DPP'}}); expect(r.status).toBe(201); return {token:r.body.token,companyId:r.body.company.id};}
async function api(s:any,p:string,b?:any,m?:string){return call('/api/v1'+p,{token:s.token,companyId:s.companyId,body:b,method:m});}
beforeAll(async()=>{await getDb();app=await NestFactory.create(AppModule,{logger:false});app.useGlobalFilters(new DomainErrorFilter());await app.listen(0);base=`http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`}); afterAll(async()=>{await app?.close()});
describe('F102 faktor DPP pada desain cetakan',()=>{it('merender faktor DPP aktif dari preferensi pajak',async()=>{const s=await setup(); const inv=await api(s,'/sales-invoices',{date:'2026-12-05',customerName:'Pelanggan',lines:[{description:'Barang',qty:'1',unitPrice:'100'}]}); expect(inv.status).toBe(201); const t=await api(s,'/print-templates',{docType:'SALES_INVOICE',name:'DPP',layout:[{type:'TEXT',text:'{{tax_dpp_factor}}',placement:'HEADER'}]}); expect(t.status).toBe(201); expect((await api(s,'/settings',{dppFactor:'11/12'},'PUT')).status).toBe(200); const out=await call(`/api/v1/print/SALES_INVOICE/${inv.body.id}?templateId=${t.body.id}`,{token:s.token,companyId:s.companyId}); expect(out.text).toContain('11/12');});});
