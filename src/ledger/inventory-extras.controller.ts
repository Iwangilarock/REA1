// F40: controller Persediaan sisa — Pekerjaan Pesanan / Penyelesaian Pesanan,
// Penambahan Bahan Baku, Pemenuhan Pesanan, alert stok minimum.
// language: TypeScript, file: src/ledger/inventory-extras.controller.ts
import { Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  addOrderWorkMaterials,
  completeOrderWork,
  createOrderWork,
  getOrderWork,
  listOrderWorks,
  salesOrderFulfillment,
  stockAlertReport,
  voidOrderWork,
  orderWorkReport,
  orderWorkMaterialsReport,
  orderWorkCompletionReport,
} from "./inventory-extras.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireModulePermission(db, ctx, "inventory");
  return { db, ctx };
}

@Controller("api/v1")
export class InventoryExtrasController {
  @Get("order-works")
  async listOrderWorks(@Req() req: Request, @Query("status") status?: string) {
    const { db, ctx } = await ctxOf(req);
    return listOrderWorks(db, ctx.companyId, { status });
  }

  @Get("order-works/:id")
  async getOrderWork(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getOrderWork(db, ctx.companyId, id);
  }

  @Post("order-works")
  async createOrderWork(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      itemId?: string;
      qty?: string | number;
      soId?: string;
      warehouseId?: string;
      description?: string;
      memo?: string;
      lines?: { itemId?: string; description?: string; qty?: string | number }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createOrderWork(db, ctx, body as Parameters<typeof createOrderWork>[2]);
  }

  @Post("order-works/:id/materials")
  async addMaterials(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { lines?: { itemId?: string; description?: string; qty?: string | number }[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return addOrderWorkMaterials(db, ctx, id, { lines: body?.lines ?? [] });
  }

  @Post("order-works/:id/complete")
  async completeOrderWork(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return completeOrderWork(db, ctx, id, body ?? {});
  }

  @Post("order-works/:id/void")
  async voidOrderWork(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return voidOrderWork(db, ctx, id);
  }

  @Get("sales-orders/:id/fulfillment")
  async fulfillment(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return salesOrderFulfillment(db, ctx.companyId, id);
  }

  @Get("reports/stock-alerts")
  async stockAlerts(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return stockAlertReport(db, ctx.companyId);
  }

  @Get("reports/order-works")
  async orderWorksReport(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return orderWorkReport(db, ctx.companyId, from, to, status);
  }

  @Get("reports/order-work-materials")
  async orderWorkMaterials(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("woId") woId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return orderWorkMaterialsReport(db, ctx.companyId, from, to, woId);
  }

  @Get("reports/order-work-completions")
  async orderWorkCompletions(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("woId") woId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return orderWorkCompletionReport(db, ctx.companyId, from, to, woId);
  }
}
