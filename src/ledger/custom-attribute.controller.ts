import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createCustomAttribute,
  deleteCustomAttribute,
  getFormLayout,
  listCustomAttributes,
  updateCustomAttribute,
  updateFormLayout,
  type CustomAttributeInput,
} from "./custom-attribute.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class CustomAttributeController {
  @Get("custom-attributes")
  async list(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return listCustomAttributes(db, ctx.companyId);
  }

  @Post("custom-attributes")
  async create(@Req() req: Request, @Body() body: CustomAttributeInput) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return createCustomAttribute(db, ctx, body);
  }

  @Patch("custom-attributes/:id")
  async update(@Req() req: Request, @Param("id") id: string, @Body() body: CustomAttributeInput) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updateCustomAttribute(db, ctx, id, body);
  }

  @Delete("custom-attributes/:id")
  async remove(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return deleteCustomAttribute(db, ctx, id);
  }

  @Get("form-layouts/:docType")
  async layout(@Req() req: Request, @Param("docType") docType: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return getFormLayout(db, ctx.companyId, docType);
  }

  @Put("form-layouts/:docType")
  async saveLayout(
    @Req() req: Request,
    @Param("docType") docType: string,
    @Body() body: { attributeIds?: unknown },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updateFormLayout(db, ctx, docType, body);
  }
}
