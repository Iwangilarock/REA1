import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { toCsv } from "./report-csv.js";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { LedgerError } from "../ledger.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
import {
  createPaymentTerm,
  listPaymentTerms,
  updatePaymentTerm,
} from "./settings.service.js";
import {
  createShippingMethod,
  listShippingMethods,
  updateShippingMethod,
} from "./shipping.service.js";
import { sendTransactionEmail } from "./doc-email.service.js";
import {
  autoReconcileManual,
  createManualReconciliation,
  listManualReconciliations,
  manualReconciliationsCsv,
  reconcileCandidates,
  voidManualReconciliation,
} from "./reconciliation.service.js";
import {
  acceptQuotation,
  convertQuotation,
  createQuotation,
  deleteBudget,
  getDashboard,
  listBudgetTransfers,
  transferBudget,
  getQuotation,
  listAuditLogs,
  listBudgets,
  listQuotations,
  updateQuotation,
  upsertBudget,
  voidQuotation,
} from "./misc.service.js";
import {
  getDashboardBranchProfit,
  getDashboardChart,
  getDashboardUpcomingEvents,
  getDashboardWidgets,
  setDashboardWidgets,
} from "./dashboard.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class MiscController {
  @Post("payment-terms")
  async createPaymentTerm(@Req() req: Request, @Body() body: { name?: string; days?: number | string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return createPaymentTerm(db, ctx, body);
  }

  @Get("payment-terms")
  async listPaymentTerms(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return listPaymentTerms(db, ctx.companyId);
  }

  @Patch("payment-terms/:id")
  async updatePaymentTerm(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; days?: number | string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updatePaymentTerm(db, ctx, id, body);
  }

  @Post("shipping-methods")
  async createShippingMethod(@Req() req: Request, @Body() body: { code?: string; name?: string; description?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return createShippingMethod(db, ctx, body);
  }

  @Get("shipping-methods")
  async listShippingMethods(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return listShippingMethods(db, ctx.companyId);
  }

  @Patch("shipping-methods/:id")
  async updateShippingMethod(@Req() req: Request, @Param("id") id: string, @Body() body: { code?: string; name?: string; description?: string; isActive?: boolean }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updateShippingMethod(db, ctx, id, body);
  }

  @Post("quotations")
  async createQuotation(
    @Req() req: Request,
    @Body()
    body: {
      date: string;
      validUntil?: string;
      customerId?: string;
      customerName?: string;
      memo?: string;
      taxAmount?: string | number;
      lines: { description?: string; qty: string | number; unitPrice: string | number; itemId?: string }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    if (!body?.date || !Array.isArray(body?.lines) || body.lines.length === 0) {
      throw new LedgerError("date and lines required", 400);
    }
    if (await needsApproval(db, ctx, "sales_quote")) {
      return createApprovalRequest(db, ctx, body, "sales_quote");
    }
    return createQuotation(db, ctx, body);
  }

  @Get("quotations")
  async listQuotations(@Req() req: Request, @Query("status") status?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listQuotations(db, ctx.companyId, status);
  }

  @Get("quotations/:id")
  async getQuotation(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getQuotation(db, ctx.companyId, id);
  }

  @Patch("quotations/:id")
  async updateQuotation(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      date?: string;
      validUntil?: string | null;
      customerId?: string | null;
      customerName?: string;
      memo?: string;
      taxAmount?: string | number;
      lines?: { description?: string; qty: string | number; unitPrice: string | number; itemId?: string }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return updateQuotation(db, ctx, id, body);
  }

  @Post("quotations/:id/email")
  async emailQuotation(@Req() req: Request, @Param("id") id: string, @Body() body: { to?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return sendTransactionEmail(db, ctx, "quotation", id, body ?? {});
  }

  @Post("quotations/:id/accept")
  async acceptQuotation(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return acceptQuotation(db, ctx, id);
  }

  @Post("quotations/:id/void")
  async voidQuotation(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidQuotation(db, ctx, id);
  }

  @Post("quotations/:id/convert")
  async convertQuotation(@Req() req: Request, @Param("id") id: string, @Body() body: { date?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return convertQuotation(db, ctx, id, body);
  }

  @Post("budgets")
  async upsertBudget(
    @Req() req: Request,
    @Body() body: {
      accountId?: string; period?: string; amount?: string | number; memo?: string;
      dimensionType?: string | null; dimensionId?: string | null;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "budgets");
    requireWrite(ctx);
    return upsertBudget(db, ctx, body);
  }

  @Get("budgets")
  async listBudgets(@Req() req: Request, @Query("period") period?: string, @Query("dimensionType") dimensionType?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "budgets");
    return listBudgets(db, ctx.companyId, period, dimensionType);
  }

  @Delete("budgets/:id")
  async deleteBudget(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "budgets");
    requireWrite(ctx);
    return deleteBudget(db, ctx, id);
  }

  @Post("budget-transfers")
  async createBudgetTransfer(
    @Req() req: Request,
    @Body() body: { period?: string; fromAccountId?: string; toAccountId?: string; amount?: string | number; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "budgets");
    requireWrite(ctx);
    return transferBudget(db, ctx, body);
  }

  @Get("budget-transfers")
  async budgetTransfers(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "budgets");
    return listBudgetTransfers(db, ctx.companyId, period);
  }

  @Get("dashboard")
  async dashboard(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return getDashboard(db, ctx.companyId, asOf);
  }

  @Get("dashboard/widgets")
  async dashboardWidgets(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return getDashboardWidgets(db, ctx.companyId);
  }

  @Put("dashboard/widgets")
  async updateDashboardWidgets(@Req() req: Request, @Body() body: { widgets?: unknown }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    requireWrite(ctx);
    return setDashboardWidgets(db, ctx, body ?? {});
  }

  @Get("dashboard/chart")
  async dashboardChart(@Req() req: Request, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return getDashboardChart(db, ctx.companyId, year);
  }

  @Get("dashboard/upcoming-events")
  async dashboardUpcomingEvents(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("days") days?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return getDashboardUpcomingEvents(db, ctx.companyId, asOf, days);
  }

  @Get("dashboard/branch-profit")
  async dashboardBranchProfit(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return getDashboardBranchProfit(db, ctx.companyId, from, to);
  }

  @Get("audit-logs")
  async auditLogs(
    @Req() req: Request,
    @Query("entity") entity?: string,
    @Query("action") action?: string,
    @Query("userId") userId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return listAuditLogs(db, ctx.companyId, { entity, action, userId, from, to, limit, offset });
  }

  @Get("audit-logs/export")
  async exportAuditLogs(
    @Req() req: Request,
    @Res() res: Response,
    @Query("entity") entity?: string,
    @Query("action") action?: string,
    @Query("userId") userId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    const logs = await listAuditLogs(db, ctx.companyId, {
      entity,
      action,
      userId,
      from,
      to,
      limit: "500",
      offset: "0",
    });
    const rows = logs.data.map((l) => [
      l.createdAt === null || l.createdAt === undefined ? "" : String(l.createdAt),
      l.userEmail ?? "",
      l.entity,
      l.action,
      l.entityId ?? "",
      JSON.stringify(l.detail ?? {}),
    ]);
    const filename = `audit-logs-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.status(200).send(toCsv(["Waktu", "Pengguna", "Modul/Entity", "Aksi", "Entity ID", "Detail"], rows));
  }

  @Post("manual-reconciliations")
  async createManualReconciliation(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      moduleA?: string;
      refA?: string;
      amountA?: string | number;
      moduleB?: string;
      refB?: string;
      amountB?: string | number;
      note?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    requireWrite(ctx);
    return createManualReconciliation(db, ctx, body);
  }

  @Get("manual-reconciliations")
  async listManualReconciliations(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("moduleA") moduleA?: string,
    @Query("moduleB") moduleB?: string,
    @Query("status") status?: string,
    @Query("ref") ref?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return listManualReconciliations(db, ctx.companyId, { from, to, moduleA, moduleB, status, ref });
  }

  @Get("manual-reconciliations/candidates")
  async manualReconciliationCandidates(
    @Req() req: Request,
    @Query("moduleA") moduleA?: string,
    @Query("moduleB") moduleB?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("tolerance") tolerance?: string,
    @Query("days") days?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return reconcileCandidates(db, ctx.companyId, { moduleA, moduleB, from, to, tolerance, days });
  }

  @Post("manual-reconciliations/auto-match")
  async autoReconcileManual(
    @Req() req: Request,
    @Body()
    body: {
      moduleA?: string;
      moduleB?: string;
      from?: string;
      to?: string;
      tolerance?: string | number;
      days?: string | number;
      note?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    requireWrite(ctx);
    return autoReconcileManual(db, ctx, body ?? {});
  }

  @Post("manual-reconciliations/:id/void")
  async voidManualReconciliation(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    requireWrite(ctx);
    return voidManualReconciliation(db, ctx, id);
  }

  @Get("reports/manual-reconciliations")
  async manualReconciliationsReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("moduleA") moduleA?: string,
    @Query("moduleB") moduleB?: string,
    @Query("status") status?: string,
    @Query("ref") ref?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    return listManualReconciliations(db, ctx.companyId, { from, to, moduleA, moduleB, status, ref });
  }

  @Get("reports/manual-reconciliations/export")
  async exportManualReconciliations(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("moduleA") moduleA?: string,
    @Query("moduleB") moduleB?: string,
    @Query("status") status?: string,
    @Query("ref") ref?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    const result = await listManualReconciliations(db, ctx.companyId, {
      from, to, moduleA, moduleB, status, ref,
    });
    const table = manualReconciliationsCsv(result);
    const filename = `rekonsiliasi-manual-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }
}
