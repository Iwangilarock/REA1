import { Controller, Get, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  agingPayable,
  agingReceivable,
  assetsByLocation,
  cashFlow,
  cashFlowDetail,
  cashFlowIndirect,
  cogsReport,
  grossProfitByItem,
  productionCost,
  productionSummary,
  salesByCustomer,
} from "./reports.service.js";
import { budgetVariance } from "./misc.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class ReportsController {
  @Get("reports/aging-receivable")
  async agingReceivable(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    return agingReceivable(db, ctx.companyId, asOf);
  }

  @Get("reports/aging-payable")
  async agingPayable(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    return agingPayable(db, ctx.companyId, asOf);
  }

  @Get("reports/cash-flow")
  async cashFlow(@Req() req: Request, @Query("from") from?: string, @Query("to") to?: string) {
    const { db, ctx } = await ctxOf(req);
    return cashFlow(db, ctx.companyId, from, to);
  }

  @Get("reports/cash-flow-detail")
  async cashFlowDetail(@Req() req: Request, @Query("from") from?: string, @Query("to") to?: string) {
    const { db, ctx } = await ctxOf(req);
    return cashFlowDetail(db, ctx.companyId, from, to);
  }

  @Get("reports/cash-flow-indirect")
  async cashFlowIndirect(@Req() req: Request, @Query("from") from?: string, @Query("to") to?: string) {
    const { db, ctx } = await ctxOf(req);
    return cashFlowIndirect(db, ctx.companyId, from, to);
  }

  @Get("reports/cogs")
  async cogs(@Req() req: Request, @Query("from") from?: string, @Query("to") to?: string) {
    const { db, ctx } = await ctxOf(req);
    return cogsReport(db, ctx.companyId, from, to);
  }

  @Get("reports/gross-profit-by-item")
  async grossProfitByItem(@Req() req: Request, @Query("from") from?: string, @Query("to") to?: string) {
    const { db, ctx } = await ctxOf(req);
    return grossProfitByItem(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-by-customer")
  async salesByCustomer(@Req() req: Request, @Query("from") from?: string, @Query("to") to?: string) {
    const { db, ctx } = await ctxOf(req);
    return salesByCustomer(db, ctx.companyId, from, to);
  }

  @Get("reports/production-cost")
  async productionCost(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return productionCost(db, ctx.companyId, from, to, itemId);
  }

  @Get("reports/production-summary")
  async productionSummary(@Req() req: Request, @Query("from") from?: string, @Query("to") to?: string) {
    const { db, ctx } = await ctxOf(req);
    return productionSummary(db, ctx.companyId, from, to);
  }

  @Get("reports/assets-by-location")
  async assetsByLocation(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return assetsByLocation(db, ctx.companyId);
  }

  @Get("reports/budget-variance")
  async budgetVariance(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    return budgetVariance(db, ctx.companyId, period);
  }
}
