import { Controller, Get, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { buildReportCsv, toCsv } from "./report-csv.js";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission } from "../auth/auth.service.js";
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
  grossProfitByCategory,
  profitAfterTax,
  purchasesBySupplier,
  projectProfitLoss,
  unprocessedDeliveryQty,
  unprocessedSalesOrders,
  balanceSheetMulti,
  chartReport,
  incomeStatementMulti,
  productionCost,
  productionSummary,
  salesByCustomer,
} from "./reports.service.js";
import { budgetVariance } from "./misc.service.js";
import { balanceByDimension, profitLossByDimension } from "./dimension-reports.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireModulePermission(db, ctx, "reports");
  return { db, ctx };
}

@Controller("api/v1")
export class ReportsController {
  @Get("reports/income-statement-multi")
  async incomeStatementMulti(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
    @Query("branchId") branchId?: string,
    @Query("departmentId") departmentId?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return incomeStatementMulti(db, ctx.companyId, from, to, granularity, {
      branchId,
      departmentId,
      projectId,
    });
  }

  @Get("reports/balance-sheet-multi")
  async balanceSheetMulti(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
    @Query("branchId") branchId?: string,
    @Query("departmentId") departmentId?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return balanceSheetMulti(db, ctx.companyId, from, to, granularity, {
      branchId,
      departmentId,
      projectId,
    });
  }

  @Get("reports/chart")
  async chart(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
    @Query("branchId") branchId?: string,
    @Query("departmentId") departmentId?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return chartReport(db, ctx.companyId, from, to, granularity, {
      branchId,
      departmentId,
      projectId,
    });
  }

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

  @Get("reports/export")
  async export(
    @Req() req: Request,
    @Res() res: Response,
    @Query("report") report?: string,
    @Query("asOf") asOf?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
    @Query("granularity") granularity?: string,
    @Query("branchId") branchId?: string,
    @Query("departmentId") departmentId?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await buildReportCsv(db, ctx.companyId, report, {
      asOf,
      from,
      to,
      itemId,
      granularity,
      branchId,
      departmentId,
      projectId,
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/budget-variance")
  async budgetVariance(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    return budgetVariance(db, ctx.companyId, period);
  }

  @Get("reports/profit-loss-by-dimension")
  async profitLossByDimension(
    @Req() req: Request,
    @Query("dimension") dimension?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return profitLossByDimension(db, ctx.companyId, dimension, from, to);
  }

  @Get("reports/balance-by-dimension")
  async balanceByDimension(
    @Req() req: Request,
    @Query("dimension") dimension?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("opening") opening?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return balanceByDimension(db, ctx.companyId, dimension, from, to, opening === "true" || opening === "1");
  }

  @Get("reports/purchases-by-supplier")
  async purchasesBySupplier(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchasesBySupplier(db, ctx.companyId, from, to);
  }

  @Get("reports/gross-profit-by-category")
  async grossProfitByCategory(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return grossProfitByCategory(db, ctx.companyId, from, to);
  }

  @Get("reports/profit-after-tax")
  async profitAfterTax(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return profitAfterTax(db, ctx.companyId, from, to);
  }

  @Get("reports/unprocessed-sales-orders")
  async unprocessedSalesOrders(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return unprocessedSalesOrders(db, ctx.companyId, from, to);
  }

  @Get("reports/unprocessed-delivery-qty")
  async unprocessedDeliveryQty(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return unprocessedDeliveryQty(db, ctx.companyId, from, to);
  }

  @Get("reports/project-profit-loss")
  async projectProfitLoss(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return projectProfitLoss(db, ctx.companyId, from, to);
  }
}
