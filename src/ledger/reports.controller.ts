import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { buildReportCsv, toCsv } from "./report-csv.js";
import { getDb } from "../db.js";
import { LedgerError } from "../ledger.js";
import { authenticate, requireModulePermission } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  agingPayable,
  agingReceivable,
  agingChart,
  assetsByLocation,
  assetsByCategoryReport,
  fixedAssetChangesReport,
  fixedAssetJournalReport,
  fixedAssetDetailReport,
  fxGainLossReport,
  salesCheckinsReport,
  deliveryOrdersReport,
  deliveryOrdersDetailReport,
  deliveryStatusReport,
  itemTransfersReport,
  itemTransfersDetailReport,
  stockAdjustmentsReport,
  stockAdjustmentsDetailReport,
  salesBySalespersonReport,
  receivableBySalespersonReport,
  inventoryAccountCheck,
  unbilledPurchaseCheck,
  itemTransferCheck,
  installmentScheduleReport,
  pph23PaymentReport,
  cashFlow,
  cashFlowDetail,
  cashFlowIndirect,
  cogsReport,
  grossProfitByItem,
  grossProfitByCategory,
  salesByBrand,
  salesMatrix,
  umkmFinalTaxReport,
  expenseDetailReport,
  projectJournalsReport,
  projectSummaryReport,
  priceAdjustmentReport,
  profitAfterTax,
  netWorthChart,
  salesVsProfit,
  purchasesBySupplier,
  purchasesBySupplierDetail,
  purchasesByItem,
  purchasePriceHistory,
  purchasesByExpense,
  projectProfitLoss,
  unprocessedDeliveryQty,
  unprocessedSalesOrders,
  unprocessedPurchaseOrders,
  unprocessedPurchaseQty,
  goodsReceiptsReport,
  goodsReceiptsDetail,
  salesInvoicesReport,
  salesInvoicesDetail,
  purchaseInvoicesReport,
  purchaseInvoicesDetail,
  paymentOrdersReport,
  paymentOrdersDetail,
  salesOrdersReport,
  salesOrdersDetail,
  purchaseReturnsReport,
  purchaseReturnsDetail,
  purchaseReturnsByItem,
  purchaseRequisitionsReport,
  purchaseRequisitionsDetail,
  purchaseRequisitionsUnprocessed,
  salesUnprocessedDocuments,
  salesUnprocessedByCustomer,
  salesUnprocessedByItem,
  salesProcessHistory,
  purchaseProcessHistory,
  itemBundlesReport,
  balanceSheetMulti,
  chartReport,
  incomeStatementMulti,
  productionCost,
  productionSummary,
  salesByCustomer,
  salesDetailByCustomer,
  salesDetailByItem,
  salesShare,
  salesMonthlyChart,
  stockCountSheetReport,
  bestSellingItemsReport,
} from "./reports.service.js";
import {
  apLedger,
  arLedger,
  balanceSheetSkontro,
  balanceSheetSkontroCsv,
  bankHistory,
  cashFlowMulti,
  cashProjection,
  cashProjectionCsv,
  downPaymentCard,
  equityChanges,
  financialCharts,
  financialChartsCsv,
  financialFocus,
  financialFocusCsv,
  financialRatios,
  financialRatiosCsv,
  incomeStatementBudget,
  incomeStatementBudgetCsv,
  paymentsReceipts,
  periodComparison,
  retainedEarnings,
  returnsByItem,
  unpaidInvoices,
  unpaidInvoicesCsv,
  customerStatement,
  customerStatementCsv,
  supplierStatement,
  supplierStatementCsv,
  customerDso,
  customerDsoCsv,
  receivableCreditLimits,
  receivableCreditLimitsCsv,
  payablesByMonth,
  payablesByMonthCsv,
  invoicePayments,
  invoicePaymentsCsv,
  withholdingTaxReport,
  withholdingTaxReportCsv,
} from "./finance-reports.service.js";
import {
  cashList,
  cashListCsv,
  bankStatement,
  bankStatementCsv,
  cashFlowByAccount,
  cashFlowByAccountCsv,
  bankReconciliation,
  bankReconciliationCsv,
  postdatedCheques,
  postdatedChequesCsv,
  bankTransactionStatus,
  bankTransactionStatusCsv,
  cashSummaryByBank,
  cashSummaryByBankCsv,
  cashActivityDetail,
  cashActivityDetailCsv,
  stockCard,
  stockCardCsv,
  inventoryValue,
  inventoryValueCsv,
  inventoryValueDetail,
  inventoryValueDetailCsv,
  inventoryAging,
  inventoryAgingCsv,
  inventoryAgingDetail,
  inventoryAgingDetailCsv,
  stockAvailability,
  stockAvailabilityCsv,
} from "./cash-inventory-reports.service.js";
import { budgetVariance } from "./misc.service.js";
import {
  balanceByDimension,
  budgetVsActualByDimension,
  profitLossByDimension,
  profitLossByDimensionComparison,
  profitLossByDimensionTrend,
} from "./dimension-reports.service.js";
import {
  projectProgressReport,
  projectSurveysReport,
  projectSurveyDetailReport,
  projectMaterialsReport,
  projectMaterialsDetailReport,
} from "./contractor.service.js";
import {
  createReportFormat,
  deleteReportFormat,
  getReportFormat,
  listReportFormats,
  updateReportFormat,
} from "./report-format.service.js";
import {
  applyReportViewRules,
  createReportView,
  deleteReportView,
  getReportView,
  listReportViews,
  updateReportView,
} from "./report-view.service.js";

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

  @Get("reports/aging-receivable-chart")
  async agingReceivableChart(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    return agingChart(db, ctx.companyId, "RECEIVABLE", asOf);
  }

  @Get("reports/aging-payable-chart")
  async agingPayableChart(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    return agingChart(db, ctx.companyId, "PAYABLE", asOf);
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

  @Get("reports/sales-detail-by-customer")
  async salesDetailByCustomer(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("customer") customer?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesDetailByCustomer(db, ctx.companyId, from, to, customer);
  }

  @Get("reports/sales-detail-by-item")
  async salesDetailByItem(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesDetailByItem(db, ctx.companyId, from, to, itemId);
  }

  @Get("reports/sales-share")
  async salesShare(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("groupBy") groupBy?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesShare(db, ctx.companyId, from, to, groupBy);
  }

  @Get("reports/sales-chart")
  async salesChart(
    @Req() req: Request,
    @Query("year") year?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesMonthlyChart(db, ctx.companyId, year, from, to);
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

  @Get("reports/assets-by-category")
  async assetsByCategory(@Req() req: Request, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    return assetsByCategoryReport(db, ctx.companyId, year);
  }

  @Get("reports/fixed-asset-changes")
  async fixedAssetChanges(
    @Req() req: Request,
    @Query("assetId") assetId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return fixedAssetChangesReport(db, ctx.companyId, assetId, from, to);
  }

  @Get("reports/sales-checkins")
  async salesCheckins(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("sales") sales?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesCheckinsReport(db, ctx.companyId, from, to, sales);
  }

  @Get("reports/fx-gain-loss")
  async fxGainLoss(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("asOf") asOf?: string,
    @Query("currency") currency?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return fxGainLossReport(db, ctx.companyId, from, to, asOf, currency);
  }

  @Get("reports/fixed-asset-journal")
  async fixedAssetJournal(
    @Req() req: Request,
    @Query("assetId") assetId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return fixedAssetJournalReport(db, ctx.companyId, assetId, from, to);
  }

  @Get("reports/fixed-asset-detail")
  async fixedAssetDetail(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    return fixedAssetDetailReport(db, ctx.companyId, asOf);
  }

  @Get("reports/installment-schedule")
  async installmentSchedule(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("customer") customer?: string,
    @Query("party") party?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return installmentScheduleReport(db, ctx.companyId, asOf, customer || party);
  }

  @Get("reports/pph23-payments")
  async pph23Payments(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("from") from?: string,
    @Query("type") type?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return pph23PaymentReport(db, ctx.companyId, month || (from ? from.slice(0, 7) : undefined), type);
  }

  @Get("report-views")
  async listReportViews(@Req() req: Request, @Query("report") report?: string) {
    const { db, ctx } = await ctxOf(req);
    return listReportViews(db, ctx.companyId, report);
  }

  @Get("report-views/:id")
  async getReportView(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getReportView(db, ctx.companyId, id);
  }

  @Post("report-views")
  async createReportView(
    @Req() req: Request,
    @Body() body: { name?: unknown; report?: unknown; columns?: unknown; sortColumn?: unknown; sortDir?: unknown; filters?: unknown; filtersMatch?: unknown; computedColumns?: unknown },
  ) {
    const { db, ctx } = await ctxOf(req);
    return createReportView(db, ctx, body ?? {});
  }

  @Patch("report-views/:id")
  async updateReportView(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: unknown; report?: unknown; columns?: unknown; sortColumn?: unknown; sortDir?: unknown; filters?: unknown; filtersMatch?: unknown; computedColumns?: unknown },
  ) {
    const { db, ctx } = await ctxOf(req);
    return updateReportView(db, ctx, id, body ?? {});
  }

  @Delete("report-views/:id")
  async deleteReportView(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return deleteReportView(db, ctx, id);
  }

  @Get("report-formats")
  async listReportFormats(@Req() req: Request, @Query("report") report?: string) {
    const { db, ctx } = await ctxOf(req);
    return listReportFormats(db, ctx.companyId, report);
  }

  @Get("report-formats/:id")
  async getReportFormat(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getReportFormat(db, ctx.companyId, id);
  }

  @Post("report-formats")
  async createReportFormat(@Req() req: Request, @Body() body: { name?: string; report?: string; config?: Record<string, string> }) {
    const { db, ctx } = await ctxOf(req);
    return createReportFormat(db, ctx, body ?? {});
  }

  @Patch("report-formats/:id")
  async updateReportFormat(@Req() req: Request, @Param("id") id: string, @Body() body: { name?: string; report?: string; config?: Record<string, string> }) {
    const { db, ctx } = await ctxOf(req);
    return updateReportFormat(db, ctx, id, body ?? {});
  }

  @Delete("report-formats/:id")
  async deleteReportFormat(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return deleteReportFormat(db, ctx, id);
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
    @Query("rows") rows?: string,
    @Query("customer") customer?: string,
    @Query("supplier") supplier?: string,
    @Query("kind") kind?: string,
    @Query("type") type?: string,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("accountId") accountId?: string,
    @Query("branchId") branchId?: string,
    @Query("departmentId") departmentId?: string,
    @Query("projectId") projectId?: string,
    @Query("month") month?: string,
    @Query("salesCategoryId") salesCategoryId?: string,
    @Query("status") status?: string,
    @Query("year") year?: string,
    @Query("groupBy") groupBy?: string,
    @Query("assetId") assetId?: string,
    @Query("woId") woId?: string,
    @Query("bomId") bomId?: string,
    @Query("processType") processType?: string,
    @Query("currency") currency?: string,
    @Query("sales") sales?: string,
    @Query("salesperson") salesperson?: string,
    @Query("surveyId") surveyId?: string,
    @Query("warehouse") warehouse?: string,
    @Query("item") item?: string,
    @Query("category") category?: string,
    @Query("includeZero") includeZero?: string,
    @Query("account") account?: string,
    @Query("source") source?: string,
    @Query("dimension") dimension?: string,
    @Query("period") period?: string,
    @Query("dimensionId") dimensionId?: string,
    @Query("compareFrom") compareFrom?: string,
    @Query("compareTo") compareTo?: string,
    @Query("view") view?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    let table = await buildReportCsv(db, ctx.companyId, report, {
      account,
      source,
      dimension,
      period,
      dimensionId,
      compareFrom,
      compareTo,
      assetId,
      warehouse,
      item,
      category,
      includeZero,
      woId,
      bomId,
      processType,
      currency,
      sales,
      salesperson,
      surveyId,
      asOf,
      from,
      to,
      month,
      itemId,
      granularity,
      rows,
      customer,
      supplier,
      kind,
      type,
      status,
      bankAccountId,
      accountId,
      branchId,
      departmentId,
      projectId,
      salesCategoryId,
      year,
      groupBy,
    });
    if (view) {
      const v = await getReportView(db, ctx.companyId, view);
      if (report && v.report !== report) throw new LedgerError(`View "${v.name}" is for report ${v.report}`, 400);
      table = {
        ...table,
        ...applyReportViewRules(table.header, table.rows as (string | number | null)[][], {
          columns: v.columns,
          sortColumn: v.sortColumn,
          sortDir: v.sortDir,
          filters: v.filters,
          filtersMatch: v.filtersMatch,
          computed: v.computedColumns,
        }),
      };
    }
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

  @Get("reports/profit-loss-by-dimension-trend")
  async profitLossByDimensionTrend(
    @Req() req: Request,
    @Query("dimension") dimension?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("dimensionId") dimensionId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return profitLossByDimensionTrend(db, ctx.companyId, dimension, from, to, dimensionId);
  }

  @Get("reports/profit-loss-by-dimension-comparison")
  async profitLossByDimensionComparison(
    @Req() req: Request,
    @Query("dimension") dimension?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("compareFrom") compareFrom?: string,
    @Query("compareTo") compareTo?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return profitLossByDimensionComparison(db, ctx.companyId, dimension, from, to, compareFrom, compareTo);
  }

  @Get("reports/budget-vs-actual-by-dimension")
  async budgetVsActualByDimension(
    @Req() req: Request,
    @Query("dimension") dimension?: string,
    @Query("period") period?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return budgetVsActualByDimension(db, ctx.companyId, dimension, period);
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

  @Get("reports/sales-by-brand")
  async salesByBrand(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesByBrand(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-matrix")
  async salesMatrix(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("rows") rows?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesMatrix(db, ctx.companyId, from, to, rows);
  }

  @Get("reports/umkm-final-tax")
  async umkmFinalTax(
    @Req() req: Request,
    @Query("year") year?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return umkmFinalTaxReport(db, ctx.companyId, year);
  }

  @Get("reports/expense-detail")
  async expenseDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("account") account?: string,
    @Query("source") source?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return expenseDetailReport(db, ctx.companyId, from, to, account, source);
  }

  @Get("reports/project-journals")
  async projectJournals(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("project") project?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return projectJournalsReport(db, ctx.companyId, from, to, project, projectId);
  }

  @Get("reports/project-summary")
  async projectSummary(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("project") project?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return projectSummaryReport(db, ctx.companyId, from, to, project, projectId);
  }

  @Get("reports/price-adjustments")
  async priceAdjustmentReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
    @Query("salesCategoryId") salesCategoryId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return priceAdjustmentReport(db, ctx.companyId, from, to, itemId, salesCategoryId);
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

  @Get("reports/net-worth-chart")
  async netWorthChart(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return netWorthChart(db, ctx.companyId, from, to, granularity);
  }

  @Get("reports/sales-vs-profit")
  async salesVsProfit(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesVsProfit(db, ctx.companyId, from, to);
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

  @Get("reports/unprocessed-purchase-orders")
  async unprocessedPurchaseOrders(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return unprocessedPurchaseOrders(db, ctx.companyId, from, to);
  }

  @Get("reports/unprocessed-purchase-qty")
  async unprocessedPurchaseQty(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return unprocessedPurchaseQty(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-invoices")
  async salesInvoices(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesInvoicesReport(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-invoices-detail")
  async salesInvoicesDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesInvoicesDetail(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-by-salesperson")
  async salesBySalesperson(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("salesperson") salesperson?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesBySalespersonReport(db, ctx.companyId, from, to, salesperson);
  }

  @Get("reports/inventory-account-check")
  async inventoryAccountCheckRoute(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return inventoryAccountCheck(db, ctx.companyId, asOf);
  }

  @Get("reports/unbilled-purchase-check")
  async unbilledPurchaseCheckRoute(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return unbilledPurchaseCheck(db, ctx.companyId, asOf);
  }

  @Get("reports/unpaid-invoices-by-salesperson")
  async unpaidInvoicesBySalesperson(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("salesperson") salesperson?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return receivableBySalespersonReport(db, ctx.companyId, asOf, salesperson);
  }

  @Get("reports/receivable-aging-by-salesperson")
  async receivableAgingBySalesperson(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("salesperson") salesperson?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return receivableBySalespersonReport(db, ctx.companyId, asOf, salesperson);
  }

  @Get("reports/receivable-aging-by-salesperson-detail")
  async receivableAgingBySalespersonDetail(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("salesperson") salesperson?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return receivableBySalespersonReport(db, ctx.companyId, asOf, salesperson);
  }

  @Get("reports/in-transit-transfer-check")
  async itemTransferCheckRoute(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return itemTransferCheck(db, ctx.companyId, asOf);
  }

  @Get("reports/purchase-invoices")
  async purchaseInvoices(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseInvoicesReport(db, ctx.companyId, from, to);
  }

  @Get("reports/purchase-invoices-detail")
  async purchaseInvoicesDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseInvoicesDetail(db, ctx.companyId, from, to);
  }

  @Get("reports/goods-receipts")
  async goodsReceipts(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return goodsReceiptsReport(db, ctx.companyId, from, to);
  }

  @Get("reports/goods-receipts-detail")
  async goodsReceiptsDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return goodsReceiptsDetail(db, ctx.companyId, from, to);
  }

  @Get("reports/purchase-requisitions")
  async purchaseRequisitions(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseRequisitionsReport(db, ctx.companyId, from, to, status);
  }

  @Get("reports/purchase-requisitions-detail")
  async purchaseRequisitionsDetailReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseRequisitionsDetail(db, ctx.companyId, from, to, status);
  }

  @Get("reports/purchase-requisition-unprocessed")
  async purchaseRequisitionsUnprocessedReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseRequisitionsUnprocessed(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-unprocessed-documents")
  async salesUnprocessedDocumentsReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("customer") customer?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesUnprocessedDocuments(db, ctx.companyId, from, to, customer);
  }

  @Get("reports/sales-unprocessed-by-customer")
  async salesUnprocessedByCustomerReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesUnprocessedByCustomer(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-unprocessed-by-item")
  async salesUnprocessedByItemReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesUnprocessedByItem(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-process-history")
  async salesProcessHistoryReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("customer") customer?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesProcessHistory(db, ctx.companyId, from, to, customer);
  }

  @Get("reports/purchase-process-history")
  async purchaseProcessHistoryReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("supplier") supplier?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseProcessHistory(db, ctx.companyId, from, to, supplier);
  }

  @Get("reports/item-bundles")
  async itemBundles(
    @Req() req: Request,
    @Query("itemId") itemId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return itemBundlesReport(db, ctx.companyId, itemId);
  }

  @Get("reports/purchases-by-supplier-detail")
  async purchasesBySupplierDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("supplier") supplier?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchasesBySupplierDetail(db, ctx.companyId, from, to, supplier);
  }

  @Get("reports/purchases-by-item")
  async purchasesByItem(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchasesByItem(db, ctx.companyId, from, to, itemId);
  }

  @Get("reports/purchase-price-history")
  async purchasePriceHistory(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchasePriceHistory(db, ctx.companyId, from, to, itemId);
  }

  @Get("reports/purchases-by-expense")
  async purchasesByExpense(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchasesByExpense(db, ctx.companyId, from, to);
  }

  @Get("reports/payment-orders")
  async paymentOrders(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return paymentOrdersReport(db, ctx.companyId, from, to);
  }

  @Get("reports/payment-orders-detail")
  async paymentOrdersDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return paymentOrdersDetail(db, ctx.companyId, from, to);
  }

  @Get("reports/delivery-orders")
  async deliveryOrders(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("customer") customer?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return deliveryOrdersReport(db, ctx.companyId, from, to, customer);
  }

  @Get("reports/delivery-orders-detail")
  async deliveryOrdersDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("customer") customer?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return deliveryOrdersDetailReport(db, ctx.companyId, from, to, customer);
  }

  @Get("reports/delivery-status")
  async deliveryStatus(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("customer") customer?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return deliveryStatusReport(db, ctx.companyId, from, to, customer);
  }

  @Get("reports/item-transfers")
  async itemTransfers(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("warehouse") warehouse?: string,
    @Query("item") item?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return itemTransfersReport(db, ctx.companyId, from, to, warehouse, item, status);
  }

  @Get("reports/item-transfers-detail")
  async itemTransfersDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("item") item?: string,
    @Query("warehouse") warehouse?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return itemTransfersDetailReport(db, ctx.companyId, from, to, item, warehouse);
  }

  @Get("reports/best-selling-items")
  async bestSellingItems(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("item") item?: string,
    @Query("category") category?: string,
    @Query("limit") limit?: string,
    @Query("sort") sort?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return bestSellingItemsReport(db, ctx.companyId, from, to, item, category, limit, sort);
  }

  @Get("reports/stock-count-sheet")
  async stockCountSheet(
    @Req() req: Request,
    @Query("warehouse") warehouse?: string,
    @Query("item") item?: string,
    @Query("category") category?: string,
    @Query("asOf") asOf?: string,
    @Query("includeZero") includeZero?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return stockCountSheetReport(db, ctx.companyId, warehouse, item, category, asOf, includeZero);
  }

  @Get("reports/stock-adjustments")
  async stockAdjustments(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("warehouse") warehouse?: string,
    @Query("item") item?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return stockAdjustmentsReport(db, ctx.companyId, from, to, warehouse, item);
  }

  @Get("reports/stock-adjustments-detail")
  async stockAdjustmentsDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("item") item?: string,
    @Query("warehouse") warehouse?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return stockAdjustmentsDetailReport(db, ctx.companyId, from, to, item, warehouse);
  }

  @Get("reports/sales-orders")
  async salesOrders(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesOrdersReport(db, ctx.companyId, from, to);
  }

  @Get("reports/sales-orders-detail")
  async salesOrdersDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return salesOrdersDetail(db, ctx.companyId, from, to);
  }

  @Get("reports/purchase-returns")
  async purchaseReturns(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseReturnsReport(db, ctx.companyId, from, to);
  }

  @Get("reports/purchase-returns-detail")
  async purchaseReturnsDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseReturnsDetail(db, ctx.companyId, from, to);
  }

  @Get("reports/purchase-returns-by-item")
  async purchaseReturnsByItem(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return purchaseReturnsByItem(db, ctx.companyId, from, to);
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

  @Get("reports/project-progress")
  async projectProgress(@Req() req: Request, @Query("projectId") projectId?: string) {
    const { db, ctx } = await ctxOf(req);
    return projectProgressReport(db, ctx.companyId, projectId);
  }

  @Get("reports/project-surveys")
  async projectSurveys(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return projectSurveysReport(db, ctx.companyId, from, to, projectId);
  }

  @Get("reports/project-survey-detail")
  async projectSurveyDetail(@Req() req: Request, @Query("surveyId") surveyId?: string) {
    const { db, ctx } = await ctxOf(req);
    return projectSurveyDetailReport(db, ctx.companyId, surveyId ?? "");
  }

  @Get("reports/project-materials")
  async projectMaterials(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("projectId") projectId?: string,
    @Query("item") item?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return projectMaterialsReport(db, ctx.companyId, from, to, projectId, item);
  }

  @Get("reports/project-materials-detail")
  async projectMaterialsDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("projectId") projectId?: string,
    @Query("item") item?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return projectMaterialsDetailReport(db, ctx.companyId, from, to, projectId, item);
  }

  @Get("reports/ar-ledger")
  async arLedger(
    @Req() req: Request,
    @Query("customer") customer?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return arLedger(db, ctx.companyId, customer, from, to);
  }

  @Get("reports/ap-ledger")
  async apLedger(
    @Req() req: Request,
    @Query("supplier") supplier?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return apLedger(db, ctx.companyId, supplier, from, to);
  }

  @Get("reports/payments-receipts")
  async paymentsReceipts(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("type") type?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return paymentsReceipts(db, ctx.companyId, from, to, type);
  }

  @Get("reports/down-payment-card")
  async downPaymentCard(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("kind") kind?: string,
    @Query("party") party?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return downPaymentCard(db, ctx.companyId, from, to, kind, party);
  }

  @Get("reports/returns-by-item")
  async returnsByItem(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("type") type?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return returnsByItem(db, ctx.companyId, from, to, type);
  }

  @Get("reports/retained-earnings")
  async retainedEarnings(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    return retainedEarnings(db, ctx.companyId, asOf);
  }

  @Get("reports/equity-changes")
  async equityChanges(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return equityChanges(db, ctx.companyId, from, to);
  }

  @Get("reports/cash-flow-multi")
  async cashFlowMulti(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return cashFlowMulti(db, ctx.companyId, from, to, granularity);
  }

  @Get("reports/period-comparison")
  async periodComparison(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("compareFrom") compareFrom?: string,
    @Query("compareTo") compareTo?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return periodComparison(db, ctx.companyId, from, to, compareFrom, compareTo);
  }

  @Get("reports/bank-history")
  async bankHistory(
    @Req() req: Request,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return bankHistory(db, ctx.companyId, bankAccountId, from, to);
  }

  // F74: Neraca bentuk skontro (Aset kiri, Liabilitas & Ekuitas kanan).
  @Get("reports/balance-sheet-skontro")
  async balanceSheetSkontro(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    return balanceSheetSkontro(db, ctx.companyId, asOf);
  }

  @Get("reports/balance-sheet-skontro.csv")
  async balanceSheetSkontroCsv(@Req() req: Request, @Res() res: Response, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    const table = await balanceSheetSkontroCsv(db, ctx.companyId, asOf);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F74: Rasio keuangan (likuiditas, solvabilitas, aktivitas, profitabilitas).
  @Get("reports/financial-ratios")
  async financialRatios(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return financialRatios(db, ctx.companyId, from, to, granularity);
  }

  @Get("reports/financial-ratios.csv")
  async financialRatiosCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await financialRatiosCsv(db, ctx.companyId, from, to, granularity);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F74: Proyeksi kas dari saldo kas/bank + piutang & utang jatuh tempo.
  @Get("reports/cash-projection")
  async cashProjection(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("months") months?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return cashProjection(db, ctx.companyId, asOf, months);
  }

  @Get("reports/cash-projection.csv")
  async cashProjectionCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("asOf") asOf?: string,
    @Query("months") months?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await cashProjectionCsv(db, ctx.companyId, asOf, months);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F74: Fokus keuangan — ringkasan kondisi keuangan pada satu tanggal.
  @Get("reports/financial-focus")
  async financialFocus(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    return financialFocus(db, ctx.companyId, asOf);
  }

  @Get("reports/financial-focus.csv")
  async financialFocusCsv(@Req() req: Request, @Res() res: Response, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    const table = await financialFocusCsv(db, ctx.companyId, asOf);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F74: Laba/rugi perbandingan anggaran (realisasi beban vs anggaran per akun).
  @Get("reports/income-statement-budget")
  async incomeStatementBudget(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    return incomeStatementBudget(db, ctx.companyId, period);
  }

  @Get("reports/income-statement-budget.csv")
  async incomeStatementBudgetCsv(@Req() req: Request, @Res() res: Response, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    const table = await incomeStatementBudgetCsv(db, ctx.companyId, period);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F74: Data grafik keuangan (aset, liabilitas, kekayaan bersih, laba, rasio).
  @Get("reports/financial-charts")
  async financialCharts(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return financialCharts(db, ctx.companyId, from, to, granularity);
  }

  @Get("reports/financial-charts.csv")
  async financialChartsCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("granularity") granularity?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await financialChartsCsv(db, ctx.companyId, from, to, granularity);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/unpaid-invoices")
  async unpaidInvoices(
    @Req() req: Request,
    @Query("kind") kind?: string,
    @Query("asOf") asOf?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return unpaidInvoices(db, ctx.companyId, kind, asOf);
  }

  @Get("reports/unpaid-invoices.csv")
  async unpaidInvoicesCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("kind") kind?: string,
    @Query("asOf") asOf?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await unpaidInvoicesCsv(db, ctx.companyId, kind, asOf);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/customer-statement")
  async customerStatement(
    @Req() req: Request,
    @Query("customer") customer?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return customerStatement(db, ctx.companyId, customer, from, to);
  }

  @Get("reports/customer-statement.csv")
  async customerStatementCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("customer") customer?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await customerStatementCsv(db, ctx.companyId, customer, from, to);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/supplier-statement")
  async supplierStatement(
    @Req() req: Request,
    @Query("supplier") supplier?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return supplierStatement(db, ctx.companyId, supplier, from, to);
  }

  @Get("reports/supplier-statement.csv")
  async supplierStatementCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("supplier") supplier?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await supplierStatementCsv(db, ctx.companyId, supplier, from, to);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/customer-dso")
  async customerDso(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return customerDso(db, ctx.companyId, from, to);
  }

  @Get("reports/customer-dso.csv")
  async customerDsoCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await customerDsoCsv(db, ctx.companyId, from, to);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/receivable-credit-limits")
  async receivableCreditLimits(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return receivableCreditLimits(db, ctx.companyId, asOf);
  }

  @Get("reports/receivable-credit-limits.csv")
  async receivableCreditLimitsCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("asOf") asOf?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await receivableCreditLimitsCsv(db, ctx.companyId, asOf);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/payables-by-month")
  async payablesByMonth(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("supplier") supplier?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return payablesByMonth(db, ctx.companyId, from, to, supplier);
  }

  @Get("reports/payables-by-month.csv")
  async payablesByMonthCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("supplier") supplier?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await payablesByMonthCsv(db, ctx.companyId, from, to, supplier);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/invoice-payments")
  async invoicePayments(
    @Req() req: Request,
    @Query("kind") kind?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return invoicePayments(db, ctx.companyId, kind, from, to);
  }

  @Get("reports/invoice-payments.csv")
  async invoicePaymentsCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("kind") kind?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await invoicePaymentsCsv(db, ctx.companyId, kind, from, to);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/withholding-tax")
  async withholdingTaxReport(
    @Req() req: Request,
    @Query("kind") kind?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return withholdingTaxReport(db, ctx.companyId, kind, from, to);
  }

  @Get("reports/withholding-tax.csv")
  async withholdingTaxReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("kind") kind?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await withholdingTaxReportCsv(db, ctx.companyId, kind, from, to);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/cash-list")
  async cashList(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return cashList(db, ctx.companyId, from, to, bankAccountId);
  }

  @Get("reports/cash-list.csv")
  async cashListCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await cashListCsv(db, ctx.companyId, from, to, bankAccountId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/bank-statement")
  async bankStatement(
    @Req() req: Request,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return bankStatement(db, ctx.companyId, bankAccountId, from, to);
  }

  @Get("reports/bank-statement.csv")
  async bankStatementCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await bankStatementCsv(db, ctx.companyId, bankAccountId, from, to);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/cash-flow-by-account")
  async cashFlowByAccount(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return cashFlowByAccount(db, ctx.companyId, from, to, bankAccountId);
  }

  @Get("reports/cash-flow-by-account.csv")
  async cashFlowByAccountCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await cashFlowByAccountCsv(db, ctx.companyId, from, to, bankAccountId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/bank-reconciliation")
  async bankReconciliation(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return bankReconciliation(db, ctx.companyId, from, to, bankAccountId);
  }

  @Get("reports/bank-reconciliation.csv")
  async bankReconciliationCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await bankReconciliationCsv(db, ctx.companyId, from, to, bankAccountId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/postdated-cheques")
  async postdatedCheques(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("days") days?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return postdatedCheques(db, ctx.companyId, asOf, days, bankAccountId);
  }

  @Get("reports/postdated-cheques.csv")
  async postdatedChequesCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("asOf") asOf?: string,
    @Query("days") days?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await postdatedChequesCsv(db, ctx.companyId, asOf, days, bankAccountId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/bank-transaction-status")
  async bankTransactionStatus(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return bankTransactionStatus(db, ctx.companyId, from, to, bankAccountId, status);
  }

  @Get("reports/bank-transaction-status.csv")
  async bankTransactionStatusCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await bankTransactionStatusCsv(db, ctx.companyId, from, to, bankAccountId, status);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/cash-summary")
  async cashSummaryByBank(
    @Req() req: Request,
    @Query("kind") kind?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return cashSummaryByBank(db, ctx.companyId, kind, from, to, bankAccountId);
  }

  @Get("reports/cash-summary.csv")
  async cashSummaryByBankCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("kind") kind?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await cashSummaryByBankCsv(db, ctx.companyId, kind, from, to, bankAccountId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/cash-activity")
  async cashActivityDetail(
    @Req() req: Request,
    @Query("kind") kind?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return cashActivityDetail(db, ctx.companyId, kind, from, to, bankAccountId);
  }

  @Get("reports/cash-activity.csv")
  async cashActivityDetailCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("kind") kind?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankAccountId") bankAccountId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await cashActivityDetailCsv(db, ctx.companyId, kind, from, to, bankAccountId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/stock-card")
  async stockCard(
    @Req() req: Request,
    @Query("itemId") itemId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return stockCard(db, ctx.companyId, itemId, from, to, warehouseId);
  }

  @Get("reports/stock-card.csv")
  async stockCardCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("itemId") itemId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await stockCardCsv(db, ctx.companyId, itemId, from, to, warehouseId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/inventory-value")
  async inventoryValue(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return inventoryValue(db, ctx.companyId, from, to, itemId, warehouseId);
  }

  @Get("reports/inventory-value.csv")
  async inventoryValueCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await inventoryValueCsv(db, ctx.companyId, from, to, itemId, warehouseId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/inventory-value-detail")
  async inventoryValueDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return inventoryValueDetail(db, ctx.companyId, from, to, itemId, warehouseId);
  }

  @Get("reports/inventory-value-detail.csv")
  async inventoryValueDetailCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await inventoryValueDetailCsv(db, ctx.companyId, from, to, itemId, warehouseId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/inventory-aging")
  async inventoryAging(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("bucket") bucket?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return inventoryAging(db, ctx.companyId, asOf, itemId, warehouseId, bucket);
  }

  @Get("reports/inventory-aging.csv")
  async inventoryAgingCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("asOf") asOf?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("bucket") bucket?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await inventoryAgingCsv(db, ctx.companyId, asOf, itemId, warehouseId, bucket);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/inventory-aging-detail")
  async inventoryAgingDetail(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("bucket") bucket?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return inventoryAgingDetail(db, ctx.companyId, asOf, itemId, warehouseId, bucket);
  }

  @Get("reports/inventory-aging-detail.csv")
  async inventoryAgingDetailCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("asOf") asOf?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("bucket") bucket?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await inventoryAgingDetailCsv(db, ctx.companyId, asOf, itemId, warehouseId, bucket);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/stock-availability")
  async stockAvailability(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return stockAvailability(db, ctx.companyId, asOf, itemId, warehouseId);
  }

  @Get("reports/stock-availability.csv")
  async stockAvailabilityCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("asOf") asOf?: string,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const table = await stockAvailabilityCsv(db, ctx.companyId, asOf, itemId, warehouseId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }
}
