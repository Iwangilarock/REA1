import { Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  addBankLoanPayment,
  bankLoanReport,
  createBankLoan,
  getBankLoan,
  listBankLoans,
  voidBankLoan,
  type CreateBankLoanInput,
} from "./bank-loan.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class BankLoanController {
  @Get("bank-loans")
  async list(@Req() req: Request, @Query("status") status?: string, @Query("bankName") bankName?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    return listBankLoans(db, ctx.companyId, { status, bankName });
  }

  @Get("reports/bank-loans")
  async report(
    @Req() req: Request,
    @Query("bankName") bankName?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return bankLoanReport(db, ctx.companyId, { bankName, from, to });
  }

  @Get("bank-loans/:id")
  async detail(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    return getBankLoan(db, ctx.companyId, id);
  }

  @Post("bank-loans")
  async create(@Req() req: Request, @Body() body: CreateBankLoanInput) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return createBankLoan(db, ctx, body);
  }

  @Post("bank-loans/:id/payments")
  async addPayment(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date: string; amount: string | number; bankAccountId?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return addBankLoanPayment(db, ctx, id, body);
  }

  @Post("bank-loans/:id/void")
  async void(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return voidBankLoan(db, ctx, id);
  }
}
