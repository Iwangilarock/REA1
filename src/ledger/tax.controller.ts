import { Controller, Get, Param, Post, Put, Query, Req, Body } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createSerial,
  createTax,
  createTaxInvoice,
  listSerials,
  listTaxInvoices,
  listTaxes,
  updateTax,
  vatReturn,
  voidTaxInvoice,
} from "./tax.service.js";
import {
  createEmployee,
  createPayroll,
  listEmployees,
  listPayrolls,
  payrollSummary,
  updateEmployee,
  voidPayroll,
} from "./payroll.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class TaxController {
  @Get("taxes")
  async list(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listTaxes(db, ctx.companyId);
  }

  @Post("taxes")
  async create(
    @Req() req: Request,
    @Body() body: { code: string; name: string; kind: string; rate?: string | number; accountId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createTax(db, ctx, body);
  }

  @Put("taxes/:id")
  async update(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; rate?: string | number; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateTax(db, ctx, id, body);
  }

  @Get("tax-invoice-serials")
  async serials(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listSerials(db, ctx.companyId);
  }

  @Post("tax-invoice-serials")
  async createSerial(
    @Req() req: Request,
    @Body() body: { prefix: string; year: number; startNo: number; endNo: number },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createSerial(db, ctx, body);
  }

  @Post("tax-invoices")
  async createInvoice(
    @Req() req: Request,
    @Body()
    body: {
      date: string; direction: string; partnerName: string; dpp?: string | number; ppn?: string | number;
      description?: string; salesInvoiceId?: string; prefix?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createTaxInvoice(db, ctx, body);
  }

  @Get("tax-invoices")
  async listInvoices(@Req() req: Request, @Query("direction") direction?: string, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    return listTaxInvoices(db, ctx.companyId, direction, month);
  }

  @Post("tax-invoices/:id/void")
  async voidInvoice(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return voidTaxInvoice(db, ctx, id);
  }

  @Get("reports/vat-return")
  async vat(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    return vatReturn(db, ctx.companyId, month);
  }

  @Get("employees")
  async employees(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listEmployees(db, ctx.companyId);
  }

  @Post("employees")
  async createEmployee(
    @Req() req: Request,
    @Body()
    body: {
      name: string; npwp?: string; position?: string; ptkpStatus?: string;
      baseSalary?: string | number; allowance?: string | number;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createEmployee(db, ctx, body);
  }

  @Put("employees/:id")
  async updateEmployee(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      name?: string; npwp?: string; position?: string; ptkpStatus?: string;
      baseSalary?: string | number; allowance?: string | number; isActive?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateEmployee(db, ctx, id, body);
  }

  @Post("payrolls")
  async createPayroll(
    @Req() req: Request,
    @Body()
    body: {
      employeeId: string; date: string; period: string; bankAccountId: string;
      gross?: string | number; pph21Rate?: string | number;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createPayroll(db, ctx, body);
  }

  @Get("payrolls")
  async payrolls(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    return listPayrolls(db, ctx.companyId, period);
  }

  @Post("payrolls/:id/void")
  async voidPayroll(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return voidPayroll(db, ctx, id);
  }

  @Get("reports/payroll-summary")
  async summary(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    return payrollSummary(db, ctx.companyId, period);
  }
}
