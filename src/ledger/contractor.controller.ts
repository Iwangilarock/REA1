import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createAllocation,
  createClosing,
  createContractorMaterial,
  createContractorProject,
  createRabGroup,
  createRabItem,
  createSurvey,
  contractorProfitLoss,
  contractorProjectSummary,
  deleteAllocation,
  deleteContractorProject,
  deleteRabGroup,
  deleteRabItem,
  getContractorMaterial,
  getContractorProjectDetail,
  getMonitoring,
  getRab,
  getSurvey,
  getTimeline,
  listAllocations,
  listClosings,
  listContractorMaterials,
  listContractorProjects,
  listSurveys,
  materialsSummary,
  rabExportTable,
  rabPrintHtml,
  rabVsActual,
  setRabStatus,
  updateContractorProject,
  updateRabGroup,
  updateRabItem,
  updateRabSettings,
} from "./contractor.service.js";
import { requireAddon } from "./addons.js";
import { toCsv } from "./report-csv.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireAddon(db, ctx.companyId, "contractor");
  await requireModulePermission(db, ctx, "inventory");
  return { db, ctx };
}

@Controller("api/v1")
export class ContractorController {
  @Get("contractor/projects")
  async listProjects(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listContractorProjects(db, ctx.companyId);
  }

  @Post("contractor/projects")
  async createProject(
    @Req() req: Request,
    @Body()
    body: {
      name?: string;
      description?: string;
      customerName?: string;
      contractNo?: string;
      contactName?: string;
      managerName?: string;
      startDate?: string | null;
      endDate?: string | null;
      address?: string;
      warehouseId?: string | null;
      accountId?: string | null;
      parentId?: string | null;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createContractorProject(db, ctx, body ?? {});
  }

  @Get("contractor/projects/:id")
  async getProject(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getContractorProjectDetail(db, ctx.companyId, id);
  }

  @Put("contractor/projects/:id")
  async updateProject(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      name?: string;
      description?: string;
      customerName?: string;
      contractNo?: string;
      contactName?: string;
      managerName?: string;
      startDate?: string | null;
      endDate?: string | null;
      address?: string;
      warehouseId?: string | null;
      accountId?: string | null;
      parentId?: string | null;
      contractorStatus?: string;
      isContractor?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateContractorProject(db, ctx, id, body ?? {});
  }

  @Delete("contractor/projects/:id")
  async deleteProject(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return deleteContractorProject(db, ctx, id);
  }

  @Get("contractor/projects/:id/rab")
  async getRab(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getRab(db, ctx.companyId, id);
  }

  @Put("contractor/projects/:id/rab-settings")
  async updateRabSettings(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Body() body: { discountPct?: string | number; taxPct?: string | number; contractorFeePct?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateRabSettings(db, ctx, projectId, body ?? {});
  }

  @Patch("contractor/projects/:id/rab-status")
  async setRabStatus(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Body() body: { status?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return setRabStatus(db, ctx, projectId, body ?? {});
  }

  @Post("contractor/projects/:id/rab-groups")
  async createRabGroup(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Body() body: { code?: string; name?: string; description?: string; sortOrder?: number | string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createRabGroup(db, ctx, projectId, body ?? {});
  }

  @Put("contractor/rab-groups/:id")
  async updateRabGroup(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { code?: string; name?: string; description?: string; sortOrder?: number | string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateRabGroup(db, ctx, id, body ?? {});
  }

  @Delete("contractor/rab-groups/:id")
  async deleteRabGroup(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return deleteRabGroup(db, ctx, id);
  }

  @Post("contractor/projects/:id/rab-items")
  async createRabItem(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Body()
    body: {
      groupId?: string | null;
      name?: string;
      description?: string;
      unit?: string;
      volume?: string | number;
      unitCost?: string | number;
      unitPrice?: string | number;
      formula?: string;
      materialCost?: string | number;
      laborCost?: string | number;
      overheadCost?: string | number;
      billable?: boolean;
      billingType?: string;
      thirdParty?: string;
      sortOrder?: number | string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createRabItem(db, ctx, projectId, body ?? {});
  }

  @Put("contractor/rab-items/:id")
  async updateRabItem(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      groupId?: string | null;
      name?: string;
      description?: string;
      unit?: string;
      volume?: string | number;
      unitCost?: string | number;
      unitPrice?: string | number;
      formula?: string;
      materialCost?: string | number;
      laborCost?: string | number;
      overheadCost?: string | number;
      billable?: boolean;
      billingType?: string;
      thirdParty?: string;
      sortOrder?: number | string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateRabItem(db, ctx, id, body ?? {});
  }

  @Delete("contractor/rab-items/:id")
  async deleteRabItem(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return deleteRabItem(db, ctx, id);
  }

  @Get("contractor/projects/:id/allocations")
  async listAllocations(@Req() req: Request, @Param("id") projectId: string) {
    const { db, ctx } = await ctxOf(req);
    return listAllocations(db, ctx.companyId, projectId);
  }

  @Post("contractor/projects/:id/allocations")
  async createAllocation(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Body() body: { itemId?: string; warehouseId?: string | null; qty?: string | number; note?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createAllocation(db, ctx, projectId, body ?? {});
  }

  @Delete("contractor/allocations/:id")
  async deleteAllocation(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return deleteAllocation(db, ctx, id);
  }

  @Post("contractor/projects/:id/materials")
  async createMaterial(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Body()
    body: {
      date?: string;
      type?: string;
      warehouseId?: string;
      memo?: string;
      lines?: {
        itemId?: string;
        qty?: string | number;
        unitCost?: string | number;
        rabItemId?: string | null;
        description?: string;
      }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createContractorMaterial(db, ctx, projectId, body ?? {});
  }

  @Get("contractor/projects/:id/materials")
  async listMaterials(@Req() req: Request, @Param("id") projectId: string) {
    const { db, ctx } = await ctxOf(req);
    return listContractorMaterials(db, ctx.companyId, projectId);
  }

  @Get("contractor/projects/:id/materials/:materialId")
  async getMaterial(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Param("materialId") materialId: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return getContractorMaterial(db, ctx.companyId, projectId, materialId);
  }

  @Get("contractor/projects/:id/materials-summary")
  async materialsSummary(@Req() req: Request, @Param("id") projectId: string) {
    const { db, ctx } = await ctxOf(req);
    return materialsSummary(db, ctx.companyId, projectId);
  }

  @Post("contractor/projects/:id/surveys")
  async createSurvey(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Body()
    body: {
      date?: string;
      surveyor?: string;
      memo?: string;
      lines?: { rabItemId?: string; progressPct?: string | number; progressVolume?: string | number; note?: string }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createSurvey(db, ctx, projectId, body ?? {});
  }

  @Get("contractor/projects/:id/surveys")
  async listSurveys(@Req() req: Request, @Param("id") projectId: string) {
    const { db, ctx } = await ctxOf(req);
    return listSurveys(db, ctx.companyId, projectId);
  }

  @Get("contractor/surveys/:id")
  async getSurvey(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getSurvey(db, ctx.companyId, id);
  }

  @Post("contractor/projects/:id/closings")
  async createClosing(
    @Req() req: Request,
    @Param("id") projectId: string,
    @Body()
    body: {
      date?: string;
      memo?: string;
      lines?: { itemId?: string; warehouseId?: string | null; qty?: string | number; unitCost?: string | number }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createClosing(db, ctx, projectId, body ?? {});
  }

  @Get("contractor/projects/:id/closings")
  async listClosings(@Req() req: Request, @Param("id") projectId: string) {
    const { db, ctx } = await ctxOf(req);
    return listClosings(db, ctx.companyId, projectId);
  }

  @Get("contractor/projects/:id/monitoring")
  async monitoring(@Req() req: Request, @Param("id") projectId: string) {
    const { db, ctx } = await ctxOf(req);
    return getMonitoring(db, ctx.companyId, projectId);
  }

  @Get("contractor/projects/:id/timeline")
  async timeline(@Req() req: Request, @Param("id") projectId: string) {
    const { db, ctx } = await ctxOf(req);
    return getTimeline(db, ctx.companyId, projectId);
  }

  @Get("contractor/reports/rab-vs-actual")
  async rabVsActual(@Req() req: Request, @Query("projectId") projectId?: string) {
    const { db, ctx } = await ctxOf(req);
    return rabVsActual(db, ctx.companyId, projectId);
  }

  @Get("contractor/reports/profit-loss")
  async profitLoss(
    @Req() req: Request,
    @Query("projectId") projectId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    return contractorProfitLoss(db, ctx.companyId, projectId, from, to);
  }

  @Get("contractor/reports/project-summary")
  async projectSummary(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return contractorProjectSummary(db, ctx.companyId);
  }

  @Get("contractor/projects/:id/rab/print")
  async rabPrint(@Req() req: Request, @Param("id") id: string, @Res() res: Response) {
    const { db, ctx } = await ctxOf(req);
    const html = await rabPrintHtml(db, ctx.companyId, id);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  }

  @Get("contractor/projects/:id/rab/export")
  async rabExport(@Req() req: Request, @Param("id") id: string, @Res() res: Response) {
    const { db, ctx } = await ctxOf(req);
    const table = await rabExportTable(db, ctx.companyId, id);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }
}
