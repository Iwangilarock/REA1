import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
import { LedgerError } from "../ledger.js";
import {
  closeWorkOrder,
  confirmManufacturingOrder,
  createBom,
  createCostAllocation,
  createFinishedGoodsReceipt,
  createManufacturingOrder,
  createMaterialIssue,
  createSubcontractCost,
  createWorkOrder,
  createWorkOrderStage,
  listWorkOrderStages,
  updateWorkOrderStage,
  voidWorkOrderStage,
  workOrderStagesReport,
  getBom,
  getManufacturingOrder,
  getWorkOrder,
  getWorkOrderHistory,
  listBoms,
  listCostAllocations,
  listFinishedGoodsReceipts,
  listMaterialIssues,
  listManufacturingOrders,
  listWorkOrders,
  materialFulfillment,
  materialIssueReport,
  materialIssueDetailReport,
  finishedGoodsReport,
  finishedGoodsDetailReport,
  overheadAllocationReport,
  standardCostReport,
  productionScheduleReport,
  productionVarianceReport,
  setBomStandardCost,
  voidCostAllocation,
  voidFinishedGoodsReceipt,
  voidManufacturingOrder,
  voidMaterialIssue,
  workOrderMonitorReport,
  workOrderJournalsReport,
  wipMaterialReport,
} from "./manufacturing.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class ManufacturingController {
  // ------------------------------------------------------------------ BOM

  @Post("boms")
  async createBom(
    @Req() req: Request,
    @Body() body: { itemId: string; qty: string | number; lines: { itemId: string; qty: string | number }[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return createBom(db, ctx, body);
  }

  @Get("boms")
  async listBoms(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listBoms(db, ctx.companyId);
  }

  @Get("boms/:id")
  async getBom(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return getBom(db, ctx.companyId, id);
  }

  @Put("boms/:id/standard-cost")
  async setBomStandardCost(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { standardCost: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return setBomStandardCost(db, ctx, id, body);
  }

  // ------------------------------------------------------------------ MO

  @Post("manufacturing-orders")
  async createManufacturingOrder(
    @Req() req: Request,
    @Body() body: { date: string; bomId: string; qty: string | number; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return createManufacturingOrder(db, ctx, body);
  }

  @Get("manufacturing-orders")
  async listManufacturingOrders(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listManufacturingOrders(db, ctx.companyId);
  }

  @Get("manufacturing-orders/:id")
  async getManufacturingOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return getManufacturingOrder(db, ctx.companyId, id);
  }

  @Post("manufacturing-orders/:id/confirm")
  async confirmManufacturingOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return confirmManufacturingOrder(db, ctx, id);
  }

  @Post("manufacturing-orders/:id/void")
  async voidManufacturingOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return voidManufacturingOrder(db, ctx, id);
  }

  // ------------------------------------------------------------------ WO

  @Post("work-orders")
  async createWorkOrder(
    @Req() req: Request,
    @Body() body: { moId: string; date: string; qty: string | number; dueDate?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    if (!body?.moId || !body?.date) throw new LedgerError("moId and date required", 400);
    if (await needsApproval(db, ctx, "work_order")) {
      return createApprovalRequest(db, ctx, body, "work_order");
    }
    return createWorkOrder(db, ctx, body);
  }

  @Get("work-orders")
  async listWorkOrders(
    @Req() req: Request,
    @Query("status") status?: string,
    @Query("itemId") itemId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listWorkOrders(db, ctx.companyId, { status, itemId, from, to });
  }

  @Get("work-orders/:id")
  async getWorkOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return getWorkOrder(db, ctx.companyId, id);
  }

  @Get("work-orders/:id/history")
  async getWorkOrderHistory(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return getWorkOrderHistory(db, ctx.companyId, id);
  }

  @Get("work-orders/:id/material-fulfillment")
  async materialFulfillment(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return materialFulfillment(db, ctx.companyId, id);
  }

  @Post("work-orders/:id/close")
  async closeWorkOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return closeWorkOrder(db, ctx, id);
  }

  // ---------------------------------------------------- Material issue (MS)

  @Post("material-issues")
  async createMaterialIssue(
    @Req() req: Request,
    @Body()
    body: {
      woId: string;
      date: string;
      warehouseId: string;
      memo?: string;
      lines: { itemId: string; qty: string | number }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    if (!body?.woId || !body?.date || !body?.warehouseId || !Array.isArray(body?.lines) || body.lines.length === 0) {
      throw new LedgerError("woId, date, warehouseId and lines required", 400);
    }
    if (await needsApproval(db, ctx, "material_issue")) {
      return createApprovalRequest(db, ctx, body, "material_issue");
    }
    return createMaterialIssue(db, ctx, body);
  }

  @Get("material-issues")
  async listMaterialIssues(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listMaterialIssues(db, ctx.companyId);
  }

  @Post("material-issues/:id/void")
  async voidMaterialIssue(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return voidMaterialIssue(db, ctx, id);
  }

  // --------------------------------------------- Cost allocation (CDT)

  @Post("cost-allocations")
  async createCostAllocation(
    @Req() req: Request,
    @Body()
    body: { woId: string; date: string; amount: string | number; creditAccountId?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return createCostAllocation(db, ctx, body);
  }

  @Get("cost-allocations")
  async listCostAllocations(@Req() req: Request, @Query("kind") kind?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listCostAllocations(db, ctx.companyId, { kind });
  }

  @Post("subcontract-costs")
  async createSubcontractCost(
    @Req() req: Request,
    @Body()
    body: {
      woId: string;
      date: string;
      amount: string | number;
      vendorName: string;
      creditAccountId?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return createSubcontractCost(db, ctx, body);
  }

  @Get("subcontract-costs")
  async listSubcontractCosts(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listCostAllocations(db, ctx.companyId, { kind: "SUBCON" });
  }

  @Post("cost-allocations/:id/void")
  async voidCostAllocation(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return voidCostAllocation(db, ctx, id);
  }

  // ----------------------------------- Finished goods receipt (FGS)

  @Post("finished-goods-receipts")
  async createFinishedGoodsReceipt(
    @Req() req: Request,
    @Body() body: { woId: string; warehouseId: string; date: string; qty: string | number; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    if (!body?.woId || !body?.warehouseId || !body?.date) {
      throw new LedgerError("woId, warehouseId and date required", 400);
    }
    if (await needsApproval(db, ctx, "finished_goods_receipt")) {
      return createApprovalRequest(db, ctx, body, "finished_goods_receipt");
    }
    return createFinishedGoodsReceipt(db, ctx, body);
  }

  @Get("finished-goods-receipts")
  async listFinishedGoodsReceipts(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listFinishedGoodsReceipts(db, ctx.companyId);
  }

  @Post("finished-goods-receipts/:id/void")
  async voidFinishedGoodsReceipt(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return voidFinishedGoodsReceipt(db, ctx, id);
  }

  // ------------------------------------------------------------ F31 reports

  @Get("reports/production-variance")
  async productionVariance(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return productionVarianceReport(db, ctx.companyId, from, to);
  }

  @Get("reports/production-schedule")
  async productionSchedule(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return productionScheduleReport(db, ctx.companyId, from, to);
  }

  @Get("reports/work-order-monitor")
  async workOrderMonitor(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return workOrderMonitorReport(db, ctx.companyId, from, to);
  }

  @Get("reports/manufacturing-overhead")
  async manufacturingOverhead(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("woId") woId?: string,
    @Query("kind") kind?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return overheadAllocationReport(db, ctx.companyId, from, to, woId, kind);
  }

  @Get("reports/wip-materials")
  async wipMaterials(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("woId") woId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return wipMaterialReport(db, ctx.companyId, from, to, woId);
  }

  @Get("reports/material-issues")
  async materialIssues(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("woId") woId?: string,
    @Query("item") item?: string,
    @Query("warehouse") warehouse?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return materialIssueReport(db, ctx.companyId, from, to, woId, item, warehouse);
  }

  @Get("reports/material-issues-detail")
  async materialIssuesDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("item") item?: string,
    @Query("warehouse") warehouse?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return materialIssueDetailReport(db, ctx.companyId, from, to, item, warehouse);
  }

  @Get("reports/finished-goods")
  async finishedGoods(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("woId") woId?: string,
    @Query("item") item?: string,
    @Query("warehouse") warehouse?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return finishedGoodsReport(db, ctx.companyId, from, to, woId, item, warehouse);
  }

  @Get("reports/finished-goods-detail")
  async finishedGoodsDetail(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("item") item?: string,
    @Query("warehouse") warehouse?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return finishedGoodsDetailReport(db, ctx.companyId, from, to, item, warehouse);
  }

  @Get("reports/work-order-journals")
  async workOrderJournals(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("woId") woId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return workOrderJournalsReport(db, ctx.companyId, from, to, woId);
  }

  @Get("reports/standard-cost")
  async standardCost(
    @Req() req: Request,
    @Query("bomId") bomId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return standardCostReport(db, ctx.companyId, bomId);
  }

  // ------------------------------------------------------------------ tahapan WO (F153)

  @Post("work-orders/:id/stages")
  async createWorkOrderStage(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: {
      sequence?: number | string; name?: string; processType?: string; supplierName?: string;
      status?: string; startDate?: string; endDate?: string; cost?: string | number; memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return createWorkOrderStage(db, ctx, id, body ?? {});
  }

  @Get("work-order-stages")
  async listWorkOrderStages(@Req() req: Request, @Query("woId") woId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listWorkOrderStages(db, ctx.companyId, woId);
  }

  @Put("work-order-stages/:id")
  async updateWorkOrderStage(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: {
      sequence?: number | string; name?: string; processType?: string; supplierName?: string;
      status?: string; startDate?: string | null; endDate?: string | null; cost?: string | number; memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return updateWorkOrderStage(db, ctx, id, body ?? {});
  }

  @Delete("work-order-stages/:id")
  async voidWorkOrderStage(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
    return voidWorkOrderStage(db, ctx, id);
  }

  @Get("reports/work-order-stages")
  async workOrderStages(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("woId") woId?: string,
    @Query("status") status?: string,
    @Query("processType") processType?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return workOrderStagesReport(db, ctx.companyId, from, to, woId, status, processType);
  }
}
