import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createNumberingFormat,
  deleteNumberingFormat,
  listNumberingCounters,
  listNumberingFormats,
  previewNumberingFormat,
  setNumberingCounter,
  updateNumberingFormat,
} from "./numbering.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class NumberingController {
  @Get("numbering-formats")
  async list(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "numbering");
    return listNumberingFormats(db, ctx.companyId);
  }

  @Post("numbering-formats")
  async create(
    @Req() req: Request,
    @Body() body: { prefix?: string; name?: string; pattern?: string; resetPeriod?: string; allowedUserIds?: string[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "numbering");
    requireWrite(ctx);
    return createNumberingFormat(db, ctx, body ?? {});
  }

  @Put("numbering-formats/:id")
  async update(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; pattern?: string; resetPeriod?: string; isActive?: boolean; allowedUserIds?: string[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "numbering");
    requireWrite(ctx);
    return updateNumberingFormat(db, ctx, id, body ?? {});
  }

  @Delete("numbering-formats/:id")
  async remove(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "numbering");
    requireWrite(ctx);
    return deleteNumberingFormat(db, ctx, id);
  }

  @Get("numbering-formats/:id/preview")
  async preview(@Req() req: Request, @Param("id") id: string, @Query("date") date?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "numbering");
    return previewNumberingFormat(db, ctx.companyId, id, date);
  }

  @Get("numbering-formats/:id/counters")
  async counters(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "numbering");
    return listNumberingCounters(db, ctx.companyId, id);
  }

  @Put("numbering-formats/:id/counters")
  async setCounter(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { periodKey?: string; date?: string; lastNumber?: number | string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "numbering");
    requireWrite(ctx);
    return setNumberingCounter(db, ctx, id, body ?? {});
  }
}
