// F65: controller upload otomatis e-Faktur / e-Bupot ke DJP.
// language: TypeScript, file: src/ledger/djp.controller.ts
import { Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { requireAddon } from "./addons.js";
import {
  getDjpUpload,
  listDjpUploads,
  retryDjpUpload,
  submitDjpUpload,
} from "./djp.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireAddon(db, ctx.companyId, "smartlink-tax");
  await requireModulePermission(db, ctx, "tax");
  return { db, ctx };
}

@Controller("api/v1/djp")
export class DjpController {
  @Post("upload")
  async upload(
    @Req() req: Request,
    @Body() body: { docType?: string; kind?: string; month?: string; dryRun?: boolean; connectorId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return submitDjpUpload(db, ctx, body ?? {});
  }

  @Get("uploads")
  async uploads(
    @Req() req: Request,
    @Query("docType") docType?: string,
    @Query("period") period?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return listDjpUploads(db, ctx.companyId, { docType, period, status });
  }

  @Get("uploads/:id")
  async uploadDetail(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getDjpUpload(db, ctx.companyId, id);
  }

  @Post("uploads/:id/retry")
  async retry(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return retryDjpUpload(db, ctx, id);
  }
}
