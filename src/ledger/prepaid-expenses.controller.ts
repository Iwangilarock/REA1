import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { toCsv } from "./report-csv.js";
import {
  createPrepaidExpense,
  getPrepaidExpense,
  listPrepaidAmortizations,
  listPrepaidExpenses,
  prepaidExpensesReport,
  prepaidExpensesReportCsv,
  runPrepaidAmortization,
  voidPrepaidAmortization,
  voidPrepaidExpense,
} from "./prepaid-expenses.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class PrepaidExpensesController {
  @Get("prepaid-expenses")
  async list(@Req() req: Request, @Query("kind") kind?: string, @Query("status") status?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return listPrepaidExpenses(db, ctx.companyId, { kind, status });
  }

  @Get("prepaid-expenses/:id")
  async detail(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return getPrepaidExpense(db, ctx.companyId, id);
  }

  @Post("prepaid-expenses")
  async create(
    @Req() req: Request,
    @Body()
    body: {
      kind?: string;
      name?: string;
      startDate?: string;
      months?: string | number;
      total?: string | number;
      prepaidAccountId?: string;
      expenseAccountId?: string;
      bankAccountId?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return createPrepaidExpense(db, ctx, body);
  }

  @Post("prepaid-expenses/:id/void")
  @HttpCode(200)
  async voidExpense(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return voidPrepaidExpense(db, ctx, id);
  }

  @Post("prepaid-expenses/amortize")
  @HttpCode(200)
  async amortize(
    @Req() req: Request,
    @Body() body: { period?: string; date?: string; prepaidIds?: string[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return runPrepaidAmortization(db, ctx, body);
  }

  @Get("prepaid-amortizations")
  async amortizations(
    @Req() req: Request,
    @Query("period") period?: string,
    @Query("prepaidId") prepaidId?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return listPrepaidAmortizations(db, ctx.companyId, { period, prepaidId, status });
  }

  @Post("prepaid-amortizations/:id/void")
  @HttpCode(200)
  async voidAmortization(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return voidPrepaidAmortization(db, ctx, id);
  }

  @Get("reports/prepaid-expenses")
  async report(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return prepaidExpensesReport(db, ctx.companyId, period || "");
  }

  @Get("reports/prepaid-expenses.csv")
  async reportCsv(@Req() req: Request, @Res() res: Response, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    const table = await prepaidExpensesReportCsv(db, ctx.companyId, period || "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }
}
