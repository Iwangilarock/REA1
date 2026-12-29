// F37: endpoint gift voucher, kategori penjualan, target penjualan.
// language: TypeScript, file: src/ledger/sales-remaining.controller.ts
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
import { LedgerError } from "../ledger.js";
import {
  createGiftVoucher,
  createSalesCategory,
  createSalesTarget,
  deleteSalesCategory,
  deleteSalesTarget,
  getGiftVoucher,
  getSalesCategory,
  listGiftVouchers,
  listSalesCategories,
  listSalesTargets,
  salesByCategory,
  salesTargetReport,
  updateSalesCategory,
  updateSalesTarget,
  voidGiftVoucher,
} from "./sales-remaining.service.js";
import {
  createPriceAdjustment,
  deletePriceAdjustment,
  effectivePriceAdjustment,
  getPriceAdjustment,
  listPriceAdjustments,
  type PriceAdjustmentInput,
} from "./price-adjustment.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class SalesRemainingController {
  // -------------------------------------------------- Gift vouchers

  @Get("gift-vouchers")
  async listGiftVouchers(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listGiftVouchers(db, ctx.companyId);
  }

  @Post("gift-vouchers")
  async createGiftVoucher(
    @Req() req: Request,
    @Body() body: {
      code?: string; name?: string; amount?: string | number;
      issuedDate?: string; expiryDate?: string | null; memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createGiftVoucher(db, ctx, body ?? {});
  }

  @Get("gift-vouchers/:id")
  async getGiftVoucher(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getGiftVoucher(db, ctx.companyId, id);
  }

  @Post("gift-vouchers/:id/void")
  async voidGiftVoucher(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidGiftVoucher(db, ctx, id);
  }

  // -------------------------------------------------- Sales categories

  @Get("sales-categories")
  async listSalesCategories(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listSalesCategories(db, ctx.companyId);
  }

  @Post("sales-categories")
  async createSalesCategory(
    @Req() req: Request,
    @Body() body: { code?: string; name?: string; description?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createSalesCategory(db, ctx, body ?? {});
  }

  @Get("sales-categories/:id")
  async getSalesCategory(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getSalesCategory(db, ctx.companyId, id);
  }

  @Put("sales-categories/:id")
  async updateSalesCategory(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { code?: string; name?: string; description?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return updateSalesCategory(db, ctx, id, body ?? {});
  }

  @Delete("sales-categories/:id")
  async deleteSalesCategory(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return deleteSalesCategory(db, ctx, id);
  }

  // -------------------------------------------------- Sales targets

  @Get("sales-targets")
  async listSalesTargets(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listSalesTargets(db, ctx.companyId);
  }

  @Post("sales-targets")
  async createSalesTarget(
    @Req() req: Request,
    @Body() body: {
      periodFrom?: string; periodTo?: string; salespersonId?: string | null;
      amount?: string | number; memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createSalesTarget(db, ctx, body ?? {});
  }

  @Put("sales-targets/:id")
  async updateSalesTarget(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: {
      periodFrom?: string; periodTo?: string; salespersonId?: string | null;
      amount?: string | number; memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return updateSalesTarget(db, ctx, id, body ?? {});
  }

  @Delete("sales-targets/:id")
  async deleteSalesTarget(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return deleteSalesTarget(db, ctx, id);
  }

  @Get("reports/sales-targets")
  async salesTargetReport(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return salesTargetReport(db, ctx.companyId);
  }

  @Get("reports/sales-by-category")
  async salesByCategory(@Req() req: Request, @Query() query: { from?: string; to?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return salesByCategory(db, ctx.companyId, query ?? {});
  }

  // -------------------------------------------------- Price adjustments (F70)

  @Get("price-adjustments")
  async listPriceAdjustments(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listPriceAdjustments(db, ctx.companyId);
  }

  @Get("price-adjustments/effective")
  async effectivePriceAdjustment(
    @Req() req: Request,
    @Query() query: { salesCategoryId?: string; itemId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return effectivePriceAdjustment(db, ctx.companyId, query?.salesCategoryId ?? "", query?.itemId ?? "");
  }

  @Get("price-adjustments/:id")
  async getPriceAdjustment(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getPriceAdjustment(db, ctx.companyId, id);
  }

  @Post("price-adjustments")
  async createPriceAdjustment(@Req() req: Request, @Body() body: PriceAdjustmentInput) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    if (!body?.date || !Array.isArray(body?.lines) || body.lines.length === 0) {
      throw new LedgerError("date and lines required", 400);
    }
    if (await needsApproval(db, ctx, "price_adjustment")) {
      return createApprovalRequest(db, ctx, body ?? {}, "price_adjustment");
    }
    return createPriceAdjustment(db, ctx, body ?? {});
  }

  @Delete("price-adjustments/:id")
  async deletePriceAdjustment(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return deletePriceAdjustment(db, ctx, id);
  }
}
