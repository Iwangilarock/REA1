import { Body, Controller, Get, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { getSettings, updateSettings, type SettingsInput } from "./settings.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class SettingsController {
  @Get("settings")
  async get(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return getSettings(db, ctx.companyId);
  }

  @Put("settings")
  async put(@Req() req: Request, @Body() body: SettingsInput) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updateSettings(db, ctx, body);
  }
}
