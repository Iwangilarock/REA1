import { Body, Controller, Get, Param, Patch, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createItem,
  createItemAdjustment,
  createWarehouse,
  getItemRow,
  listItems,
  listWarehouses,
  stockReport,
  updateItem,
  updateWarehouse,
} from "./inventory.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class InventoryController {
  @Post("items")
  async createItem(
    @Req() req: Request,
    @Body()
    body: { code: string; name: string; unit?: string; sellingPrice?: string | number; costMethod?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createItem(db, ctx, body);
  }

  @Get("items")
  async listItems(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listItems(db, ctx.companyId);
  }

  @Get("items/:id")
  async getItem(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getItemRow(db, ctx.companyId, id);
  }

  @Patch("items/:id")
  async updateItem(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: { code?: string; name?: string; unit?: string; sellingPrice?: string | number; costMethod?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateItem(db, ctx, id, body);
  }

  @Post("warehouses")
  async createWarehouse(@Req() req: Request, @Body() body: { name: string }) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createWarehouse(db, ctx, body);
  }

  @Get("warehouses")
  async listWarehouses(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listWarehouses(db, ctx.companyId);
  }

  @Patch("warehouses/:id")
  async updateWarehouse(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateWarehouse(db, ctx, id, body);
  }

  @Post("item-adjustments")
  async createItemAdjustment(
    @Req() req: Request,
    @Body()
    body: {
      itemId: string;
      warehouseId: string;
      date: string;
      qty: string | number;
      unitCost?: string | number;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createItemAdjustment(db, ctx, body);
  }

  @Get("reports/stock")
  async stockReport(
    @Req() req: Request,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("date") date?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return stockReport(db, ctx.companyId, { itemId, warehouseId, date });
  }
}
