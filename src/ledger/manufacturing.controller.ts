import { Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  closeWorkOrder,
  confirmManufacturingOrder,
  createBom,
  createCostAllocation,
  createFinishedGoodsReceipt,
  createManufacturingOrder,
  createMaterialIssue,
  createWorkOrder,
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
  voidCostAllocation,
  voidFinishedGoodsReceipt,
  voidManufacturingOrder,
  voidMaterialIssue,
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
    @Body() body: { moId: string; date: string; qty: string | number; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    requireWrite(ctx);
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
  async listCostAllocations(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "manufacturing");
    return listCostAllocations(db, ctx.companyId);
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
}
