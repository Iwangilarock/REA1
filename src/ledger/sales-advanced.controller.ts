// F29: endpoint diskon/harga bertingkat/salesman & komisi.
// language: TypeScript, file: src/ledger/sales-advanced.controller.ts
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createPriceTier,
  createSalesperson,
  deletePriceTier,
  deleteSalesperson,
  listPriceTiers,
  listSalespersons,
  resolveItemPrice,
  salesCommissionReport,
  updateSalesperson,
} from "./sales-advanced.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class SalesAdvancedController {
  @Get("salespersons")
  async listSalespersons(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listSalespersons(db, ctx.companyId);
  }

  @Post("salespersons")
  async createSalesperson(
    @Req() req: Request,
    @Body() body: { code?: string; name?: string; commissionPercent?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createSalesperson(db, ctx, body);
  }

  @Patch("salespersons/:id")
  async updateSalesperson(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { code?: string; name?: string; commissionPercent?: string | number; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return updateSalesperson(db, ctx, id, body);
  }

  @Delete("salespersons/:id")
  async deleteSalesperson(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return deleteSalesperson(db, ctx, id);
  }

  @Get("price-tiers")
  async listPriceTiers(
    @Req() req: Request,
    @Query("itemId") itemId?: string,
    @Query("tierType") tierType?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listPriceTiers(db, ctx.companyId, { itemId, tierType });
  }

  @Post("price-tiers")
  async createPriceTier(
    @Req() req: Request,
    @Body() body: { itemId?: string; tierType?: string; minQty?: string | number; unitPrice?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return createPriceTier(db, ctx, body);
  }

  @Delete("price-tiers/:id")
  async deletePriceTier(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return deletePriceTier(db, ctx, id);
  }

  @Get("items/:id/price")
  async itemPrice(
    @Req() req: Request,
    @Param("id") id: string,
    @Query("qty") qty?: string,
    @Query("tierType") tierType?: string,
    @Query("type") type?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return resolveItemPrice(db, ctx.companyId, { itemId: id, tierType: tierType ?? type, qty });
  }

  @Get("reports/sales-commission")
  async salesCommission(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return salesCommissionReport(db, ctx.companyId, { from, to });
  }
}
