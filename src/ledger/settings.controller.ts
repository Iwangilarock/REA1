import { Body, Controller, Get, Param, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { getSettings, getTaxProfileCompleteness, updateSettings, type SettingsInput } from "./settings.service.js";
import {
  getModulePreferences,
  listModulePreferences,
  updateModulePreferences,
} from "./module-preferences.service.js";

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

  @Get("settings/tax-profile-completeness")
  async taxProfileCompleteness(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return getTaxProfileCompleteness(db, ctx.companyId);
  }

  @Put("settings")
  async put(@Req() req: Request, @Body() body: SettingsInput) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updateSettings(db, ctx, body);
  }

  @Get("module-preferences")
  async listModulePrefs(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return listModulePreferences(db, ctx.companyId);
  }

  @Get("module-preferences/:module")
  async getModulePref(@Req() req: Request, @Param("module") module: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return getModulePreferences(db, ctx.companyId, module);
  }

  @Put("module-preferences/:module")
  async putModulePref(@Req() req: Request, @Param("module") module: string, @Body() body: Record<string, unknown>) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updateModulePreferences(db, ctx, module, body);
  }
}
