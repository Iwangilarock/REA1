import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createAccrual,
  createCategory,
  createContact,
  expenseAccrualReport,
  listAccruals,
  listCategories,
  listContacts,
  settleAccrual,
  updateCategory,
  updateContact,
  voidAccrual,
} from "./master-data.service.js";
import {
  createAccrualSchedule,
  deleteAccrualSchedule,
  listAccrualSchedules,
  runAccrualSchedules,
  updateAccrualSchedule,
} from "./accrual-schedule.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class MasterDataController {
  @Get("categories")
  async listCategories(@Req() req: Request, @Query("kind") kind?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return listCategories(db, ctx.companyId, kind);
  }

  @Post("categories")
  async createCategory(
    @Req() req: Request,
    @Body() body: {
      kind?: string; name?: string; parentId?: string | null; isDefault?: boolean;
      salesAccountId?: string | null; purchaseAccountId?: string | null;
      inventoryAccountId?: string | null; cogsAccountId?: string | null;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return createCategory(db, ctx, body ?? {});
  }

  @Put("categories/:id")
  async updateCategory(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: {
      name?: string; isActive?: boolean; parentId?: string | null; isDefault?: boolean;
      salesAccountId?: string | null; purchaseAccountId?: string | null;
      inventoryAccountId?: string | null; cogsAccountId?: string | null;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return updateCategory(db, ctx, id, body ?? {});
  }

  @Get("contacts")
  async listContacts(
    @Req() req: Request,
    @Query("type") type?: string,
    @Query("q") q?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return listContacts(db, ctx.companyId, type, q);
  }

  @Post("contacts")
  async createContact(
    @Req() req: Request,
    @Body()
    body: {
      type?: string;
      code?: string;
      name?: string;
      categoryId?: string | null;
      npwp?: string;
      email?: string;
      phone?: string;
      address?: string;
      creditLimit?: string | number;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return createContact(db, ctx, body ?? {});
  }

  @Put("contacts/:id")
  async updateContact(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      type?: string;
      code?: string;
      name?: string;
      categoryId?: string | null;
      npwp?: string;
      email?: string;
      phone?: string;
      address?: string;
      creditLimit?: string | number;
      isActive?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return updateContact(db, ctx, id, body ?? {});
  }

  @Get("accruals")
  async listAccruals(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return listAccruals(db, ctx.companyId);
  }

  @Post("accruals")
  async createAccrual(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      expenseAccountId?: string;
      payableAccountId?: string;
      amount?: string | number;
      dueDate?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return createAccrual(db, ctx, body ?? {});
  }

  @Post("accruals/:id/settle")
  @HttpCode(200)
  async settleAccrual(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string; bankAccountId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return settleAccrual(db, ctx, id, body ?? {});
  }

  @Post("accruals/:id/void")
  @HttpCode(200)
  async voidAccrual(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return voidAccrual(db, ctx, id);
  }

  @Get("accrual-schedules")
  async listAccrualSchedules(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return listAccrualSchedules(db, ctx.companyId);
  }

  @Post("accrual-schedules")
  async createAccrualSchedule(
    @Req() req: Request,
    @Body()
    body: {
      expenseAccountId?: string;
      payableAccountId?: string;
      amount?: string | number;
      memo?: string;
      dayOfMonth?: number | string;
      startPeriod?: string;
      endPeriod?: string | null;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return createAccrualSchedule(db, ctx, body ?? {});
  }

  @Put("accrual-schedules/:id")
  async updateAccrualSchedule(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      isActive?: boolean;
      amount?: string | number;
      dayOfMonth?: number | string;
      endPeriod?: string | null;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return updateAccrualSchedule(db, ctx, id, body ?? {});
  }

  @Delete("accrual-schedules/:id")
  async deleteAccrualSchedule(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return deleteAccrualSchedule(db, ctx, id);
  }

  @Post("accruals/run-due")
  @HttpCode(200)
  async runAccrualSchedules(@Req() req: Request, @Body() body: { through?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    requireWrite(ctx);
    return runAccrualSchedules(db, ctx, body ?? {});
  }

  @Get("reports/expense-accruals")
  async expenseAccrualsReport(
    @Req() req: Request,
    @Query("status") status?: string,
    @Query("asOf") asOf?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    return expenseAccrualReport(db, ctx.companyId, { status, asOf });
  }
}
