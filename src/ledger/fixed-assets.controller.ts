import { Body, Controller, Delete, Get, Param, Patch, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createAssetAdjustment,
  createAssetCategory,
  createDepreciationRun,
  createFixedAsset,
  deleteAssetCategory,
  disposeFixedAsset,
  fixedAssetsSummaryReport,
  getFixedAsset,
  listAssetAdjustments,
  listAssetCategories,
  listAssetMovements,
  listDepreciationRuns,
  listFixedAssets,
  moveFixedAsset,
  updateAssetCategory,
  voidDepreciationRun,
  voidFixedAsset,
} from "./fixed-assets.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class FixedAssetsController {
  @Post("fixed-assets")
  async createFixedAsset(
    @Req() req: Request,
    @Body()
    body: {
      name: string;
      acquisitionDate: string;
      cost: string | number;
      salvageValue?: string | number;
      usefulLifeMonths: number;
      method: string;
      assetAccountId?: string;
      accumAccountId?: string;
      deprAccountId?: string;
      creditAccountId?: string;
      location?: string;
      memo?: string;
      categoryId?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return createFixedAsset(db, ctx, body);
  }

  @Get("fixed-assets")
  async listFixedAssets(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return listFixedAssets(db, ctx.companyId);
  }

  @Get("fixed-assets/:id")
  async getFixedAsset(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return getFixedAsset(db, ctx.companyId, id);
  }

  @Post("fixed-assets/:id/move")
  async moveFixedAsset(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date: string; toLocation: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return moveFixedAsset(db, ctx, id, body);
  }

  @Get("fixed-assets/:id/movements")
  async listAssetMovements(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return listAssetMovements(db, ctx.companyId, id);
  }

  @Post("fixed-assets/:id/dispose")
  async disposeFixedAsset(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date: string; proceeds: string | number; proceedsAccountId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return disposeFixedAsset(db, ctx, id, body);
  }

  @Post("fixed-assets/:id/void")
  async voidFixedAsset(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return voidFixedAsset(db, ctx, id);
  }

  @Get("asset-categories")
  async listAssetCategories(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return listAssetCategories(db, ctx.companyId);
  }

  @Post("asset-categories")
  async createAssetCategory(
    @Req() req: Request,
    @Body()
    body: {
      name: string;
      assetType?: string;
      method?: string;
      usefulLifeMonths: number;
      assetAccountId?: string;
      accumAccountId?: string;
      deprAccountId?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return createAssetCategory(db, ctx, body);
  }

  @Patch("asset-categories/:id")
  async updateAssetCategory(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      name?: string;
      assetType?: string;
      method?: string;
      usefulLifeMonths?: number;
      assetAccountId?: string | null;
      accumAccountId?: string | null;
      deprAccountId?: string | null;
      isActive?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return updateAssetCategory(db, ctx, id, body);
  }

  @Delete("asset-categories/:id")
  async deleteAssetCategory(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return deleteAssetCategory(db, ctx, id);
  }

  @Post("fixed-assets/:id/adjustments")
  async createAssetAdjustment(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date: string; amount: string | number; accountId?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return createAssetAdjustment(db, ctx, id, body);
  }

  @Get("fixed-assets/:id/adjustments")
  async listAssetAdjustments(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return listAssetAdjustments(db, ctx.companyId, id);
  }

  @Get("reports/fixed-assets-summary")
  async fixedAssetsSummaryReport(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return fixedAssetsSummaryReport(db, ctx.companyId);
  }

  @Post("depreciation-runs")
  async createDepreciationRun(
    @Req() req: Request,
    @Body() body: { date: string; memo?: string; assetIds?: string[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return createDepreciationRun(db, ctx, body);
  }

  @Get("depreciation-runs")
  async listDepreciationRuns(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    return listDepreciationRuns(db, ctx.companyId);
  }

  @Post("depreciation-runs/:id/void")
  async voidDepreciationRun(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fixed-assets");
    requireWrite(ctx);
    return voidDepreciationRun(db, ctx, id);
  }
}
