import { Body, Controller, Get, Param, Patch, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
import { LedgerError } from "../ledger.js";
import {
  confirmPurchaseRequisition,
  convertPurchaseRequisition,
  createPurchaseRequisition,
  getPurchaseRequisition,
  listPurchaseRequisitions,
  updatePurchaseRequisition,
  voidPurchaseRequisition,
  type RequisitionLineInput,
} from "./purchase-requisition.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireModulePermission(db, ctx, "purchasing");
  return { db, ctx };
}

@Controller("api/v1")
export class PurchaseRequisitionController {
  @Post("purchase-requisitions")
  async create(
    @Req() req: Request,
    @Body()
    body: {
      date: string;
      requestor?: string;
      neededDate?: string;
      memo?: string;
      lines: RequisitionLineInput[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    if (!body?.date || !Array.isArray(body?.lines) || body.lines.length === 0) {
      throw new LedgerError("date and lines required", 400);
    }
    if (await needsApproval(db, ctx, "purchase_requisition")) {
      return createApprovalRequest(db, ctx, body, "purchase_requisition");
    }
    return createPurchaseRequisition(db, ctx, body);
  }

  @Get("purchase-requisitions")
  async list(@Req() req: Request, @Query("status") status?: string) {
    const { db, ctx } = await ctxOf(req);
    return listPurchaseRequisitions(db, ctx.companyId, status);
  }

  @Get("purchase-requisitions/:id")
  async detail(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getPurchaseRequisition(db, ctx.companyId, id);
  }

  @Patch("purchase-requisitions/:id")
  async update(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      date?: string;
      requestor?: string;
      neededDate?: string | null;
      memo?: string;
      lines?: RequisitionLineInput[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updatePurchaseRequisition(db, ctx, id, body);
  }

  @Post("purchase-requisitions/:id/confirm")
  async confirm(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return confirmPurchaseRequisition(db, ctx, id);
  }

  @Post("purchase-requisitions/:id/void")
  async void(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return voidPurchaseRequisition(db, ctx, id);
  }

  @Post("purchase-requisitions/:id/convert")
  async convert(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string; supplierName?: string; contactId?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return convertPurchaseRequisition(db, ctx, id, body);
  }
}
