import { Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  addEmployeeLoanPayment,
  createEmployeeLoan,
  employeeLoanReport,
  getEmployeeLoan,
  listEmployeeLoans,
  voidEmployeeLoan,
  type CreateLoanInput,
} from "./employee-loan.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class EmployeeLoanController {
  @Get("employee-loans")
  async list(@Req() req: Request, @Query("employeeId") employeeId?: string, @Query("status") status?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return listEmployeeLoans(db, ctx.companyId, { employeeId, status });
  }

  @Get("reports/employee-loans")
  async report(
    @Req() req: Request,
    @Query("employeeId") employeeId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return employeeLoanReport(db, ctx.companyId, { employeeId, from, to });
  }

  @Get("employee-loans/:id")
  async detail(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return getEmployeeLoan(db, ctx.companyId, id);
  }

  @Post("employee-loans")
  async create(@Req() req: Request, @Body() body: CreateLoanInput) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return createEmployeeLoan(db, ctx, body);
  }

  @Post("employee-loans/:id/payments")
  async addPayment(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date: string; amount: string | number; bankAccountId?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return addEmployeeLoanPayment(db, ctx, id, body);
  }

  @Post("employee-loans/:id/void")
  async void(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return voidEmployeeLoan(db, ctx, id);
  }
}
