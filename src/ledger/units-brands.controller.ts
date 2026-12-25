// F35: endpoint master satuan & merek.
// language: TypeScript, file: src/ledger/units-brands.controller.ts
import { Body, Controller, Delete, Get, Param, Patch, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createBrand,
  createUnit,
  deleteBrand,
  deleteUnit,
  listBrands,
  listUnits,
  updateBrand,
  updateUnit,
} from "./units-brands.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class UnitsBrandsController {
  @Get("units")
  async listUnits(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listUnits(db, ctx.companyId);
  }

  @Post("units")
  async createUnit(@Req() req: Request, @Body() body: { code?: string; name?: string; description?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return createUnit(db, ctx, body);
  }

  @Patch("units/:id")
  async updateUnit(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { code?: string; name?: string; description?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return updateUnit(db, ctx, id, body);
  }

  @Delete("units/:id")
  async deleteUnit(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return deleteUnit(db, ctx, id);
  }

  @Get("brands")
  async listBrands(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listBrands(db, ctx.companyId);
  }

  @Post("brands")
  async createBrand(@Req() req: Request, @Body() body: { name?: string; description?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return createBrand(db, ctx, body);
  }

  @Patch("brands/:id")
  async updateBrand(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; description?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return updateBrand(db, ctx, id, body);
  }

  @Delete("brands/:id")
  async deleteBrand(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return deleteBrand(db, ctx, id);
  }
}
