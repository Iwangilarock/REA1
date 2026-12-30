import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createDeliveryTerm,
  createFobTerm,
  listDeliveryTerms,
  listFobTerms,
  updateDeliveryTerm,
  updateFobTerm,
} from "./shipping.service.js";
import {
  createPrintTemplate,
  deletePrintTemplate,
  listPrintTemplates,
  previewPrintTemplate as previewPrintTemplateSvc,
  renderDocument,
  setDefaultPrintTemplate,
  updatePrintTemplate,
  type PrintTemplateInput,
} from "./print-template.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class PrintController {
  @Get("delivery-terms")
  async listDeliveryTerms(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return listDeliveryTerms(db, ctx.companyId);
  }

  @Post("delivery-terms")
  async createDeliveryTerm(
    @Req() req: Request,
    @Body() body: { code?: string; name?: string; description?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return createDeliveryTerm(db, ctx, body);
  }

  @Patch("delivery-terms/:id")
  async updateDeliveryTerm(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { code?: string; name?: string; description?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updateDeliveryTerm(db, ctx, id, body);
  }

  @Get("fob-terms")
  async listFobTerms(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return listFobTerms(db, ctx.companyId);
  }

  @Post("fob-terms")
  async createFobTerm(
    @Req() req: Request,
    @Body() body: { code?: string; name?: string; description?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return createFobTerm(db, ctx, body);
  }

  @Patch("fob-terms/:id")
  async updateFobTerm(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { code?: string; name?: string; description?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updateFobTerm(db, ctx, id, body);
  }

  @Get("print-templates")
  async listPrintTemplates(@Req() req: Request, @Query("docType") docType?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    return listPrintTemplates(db, ctx.companyId, docType, { userId: ctx.userId, role: ctx.role });
  }

  @Post("print-templates/preview")
  async previewPrintTemplate(
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: { docType?: string; layout?: unknown },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    const result = await previewPrintTemplateSvc(db, ctx.companyId, String(body?.docType ?? ""), body?.layout, {
      userId: ctx.userId,
      role: ctx.role,
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(result.html);
  }

  @Post("print-templates")
  async createPrintTemplate(@Req() req: Request, @Body() body: PrintTemplateInput) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return createPrintTemplate(db, ctx, body);
  }

  @Patch("print-templates/:id")
  async updatePrintTemplate(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: PrintTemplateInput,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return updatePrintTemplate(db, ctx, id, body);
  }

  @Post("print-templates/:id/default")
  async setDefaultPrintTemplate(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return setDefaultPrintTemplate(db, ctx, id);
  }

  @Delete("print-templates/:id")
  async deletePrintTemplate(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return deletePrintTemplate(db, ctx, id);
  }

  @Get("print/:docType/:id")
  async print(
    @Req() req: Request,
    @Res() res: Response,
    @Param("docType") docType: string,
    @Param("id") id: string,
    @Query("templateId") templateId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    const isPurchase = String(docType ?? "").toUpperCase().startsWith("PURCHASE");
    const upper = String(docType ?? "").toUpperCase();
    const module = upper === "TAX_INVOICE" || upper === "PPH23_BUPOT" ? "tax" : upper === "PPH21_BUPOT" ? "payroll" : isPurchase ? "purchasing" : "sales";
    await requireModulePermission(db, ctx, module);
    const result = await renderDocument(db, ctx.companyId, docType, id, templateId, { userId: ctx.userId, role: ctx.role });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(result.html);
  }
}
