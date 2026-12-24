import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createBranch,
  createDepartment,
  createProject,
  deleteBranch,
  deleteDepartment,
  deleteProject,
  listBranches,
  listDepartments,
  listProjects,
  updateBranch,
  updateDepartment,
  updateProject,
  type ProjectInput,
} from "./dimensions.service.js";
import {
  deleteDimensionOpening,
  listDimensionOpenings,
  saveDimensionOpening,
} from "./dimension-opening.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class DimensionsController {
  // ---------------------------------------------------------- Branches

  @Get("branches")
  async listBranches(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return listBranches(db, ctx.companyId);
  }

  @Post("branches")
  async createBranch(
    @Req() req: Request,
    @Body() body: { name?: string; phone?: string; address?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return createBranch(db, ctx, body ?? {});
  }

  @Put("branches/:id")
  async updateBranch(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; phone?: string; address?: string; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return updateBranch(db, ctx, id, body ?? {});
  }

  @Delete("branches/:id")
  async deleteBranch(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return deleteBranch(db, ctx, id);
  }

  // ---------------------------------------------------------- Departments

  @Get("departments")
  async listDepartments(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return listDepartments(db, ctx.companyId);
  }

  @Post("departments")
  async createDepartment(
    @Req() req: Request,
    @Body()
    body: { name?: string; description?: string; parentId?: string | null; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return createDepartment(db, ctx, body ?? {});
  }

  @Put("departments/:id")
  async updateDepartment(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: { name?: string; description?: string; parentId?: string | null; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return updateDepartment(db, ctx, id, body ?? {});
  }

  @Delete("departments/:id")
  async deleteDepartment(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return deleteDepartment(db, ctx, id);
  }

  // ---------------------------------------------------------- Projects

  @Get("projects")
  async listProjects(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return listProjects(db, ctx.companyId);
  }

  @Post("projects")
  async createProject(@Req() req: Request, @Body() body: ProjectInput) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return createProject(db, ctx, body ?? {});
  }

  @Put("projects/:id")
  async updateProject(@Req() req: Request, @Param("id") id: string, @Body() body: ProjectInput) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return updateProject(db, ctx, id, body ?? {});
  }

  @Delete("projects/:id")
  async deleteProject(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return deleteProject(db, ctx, id);
  }

  // ---------------------------------------------------------- Opening balances per dimension

  @Get("dimension-opening-balances")
  async listDimensionOpenings(@Req() req: Request, @Query("dimension") dimension?: string, @Query("dimensionId") dimensionId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return listDimensionOpenings(db, ctx.companyId, dimension, dimensionId);
  }

  @Post("dimension-opening-balances")
  async saveDimensionOpening(
    @Req() req: Request,
    @Body()
    body: {
      dimension?: string;
      dimensionId?: string;
      accountId?: string;
      debit?: string | number;
      credit?: string | number;
      asOfDate?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return saveDimensionOpening(db, ctx, body ?? {});
  }

  @Delete("dimension-opening-balances/:id")
  async deleteDimensionOpening(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    return deleteDimensionOpening(db, ctx, id);
  }
}
