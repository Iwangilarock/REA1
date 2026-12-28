import { Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { LedgerError } from "../ledger.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
import {
  applyPurchaseDownPayment,
  applySalesDownPayment,
  createPurchaseDownPayment,
  createPurchaseReturn,
  createSalesDownPayment,
  createSalesReturn,
  getPurchaseDownPayment,
  getPurchaseReturn,
  getSalesDownPayment,
  getSalesReturn,
  listDownPaymentsByOrder,
  listPurchaseDownPayments,
  listPurchaseReturns,
  listSalesDownPayments,
  listSalesReturns,
  refundPurchaseDownPayment,
  refundSalesDownPayment,
  voidPurchaseDownPayment,
  voidPurchaseReturn,
  voidSalesDownPayment,
  voidSalesReturn,
} from "./down-payments.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

interface ReturnLineBody {
  description?: string;
  qty: string | number;
  unitPrice: string | number;
  accountId?: string;
}

interface ReturnBody {
  invoiceId: string;
  date: string;
  lines: ReturnLineBody[];
  taxAmount?: string | number;
  refundBankAccountId?: string;
  memo?: string;
  refNo?: string;
  exchangeLines?: ReturnLineBody[];
  exchangeTaxAmount?: string | number;
  applyToInvoiceId?: string;
  applyAmount?: string | number;
}

@Controller("api/v1")
export class DownPaymentsController {
  @Get("sales-down-payments")
  async listSalesDps(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listSalesDownPayments(db, ctx.companyId);
  }

  @Post("sales-down-payments")
  async createSalesDp(
    @Req() req: Request,
    @Body()
    body: { date: string; customerName: string; amount?: string | number; bankAccountId?: string; memo?: string; opening?: boolean; soId?: string; items?: { itemId?: string; description?: string; qty: string | number; unitPrice: string | number }[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createSalesDownPayment(db, ctx, body);
  }

  @Get("sales-down-payments/:id")
  async getSalesDp(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getSalesDownPayment(db, ctx.companyId, id);
  }

  @Get("sales-down-payments/by-so/:soId")
  async listSalesDpsBySo(@Req() req: Request, @Param("soId") soId: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listDownPaymentsByOrder(db, ctx.companyId, "SALES", soId);
  }

  @Post("sales-down-payments/:id/void")
  async voidSalesDp(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidSalesDownPayment(db, ctx, id);
  }

  @Post("sales-down-payments/:id/apply")
  async applySalesDp(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { invoiceId: string; date?: string; amount?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return applySalesDownPayment(db, ctx, id, body);
  }

  @Post("sales-down-payments/:id/refund")
  async refundSalesDp(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string; amount?: string | number; bankAccountId?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return refundSalesDownPayment(db, ctx, id, body ?? {});
  }

  @Get("purchase-down-payments")
  async listPurchaseDps(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return listPurchaseDownPayments(db, ctx.companyId);
  }

  @Post("purchase-down-payments")
  async createPurchaseDp(
    @Req() req: Request,
    @Body()
    body: { date: string; supplierName: string; amount?: string | number; bankAccountId?: string; memo?: string; opening?: boolean; poId?: string; items?: { itemId?: string; description?: string; qty: string | number; unitPrice: string | number }[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return createPurchaseDownPayment(db, ctx, body);
  }

  @Get("purchase-down-payments/:id")
  async getPurchaseDp(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return getPurchaseDownPayment(db, ctx.companyId, id);
  }

  @Get("purchase-down-payments/by-po/:poId")
  async listPurchaseDpsByPo(@Req() req: Request, @Param("poId") poId: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return listDownPaymentsByOrder(db, ctx.companyId, "PURCHASE", poId);
  }

  @Post("purchase-down-payments/:id/void")
  async voidPurchaseDp(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return voidPurchaseDownPayment(db, ctx, id);
  }

  @Post("purchase-down-payments/:id/apply")
  async applyPurchaseDp(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { invoiceId: string; date?: string; amount?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return applyPurchaseDownPayment(db, ctx, id, body);
  }

  @Post("purchase-down-payments/:id/refund")
  async refundPurchaseDp(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string; amount?: string | number; bankAccountId?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return refundPurchaseDownPayment(db, ctx, id, body ?? {});
  }

  @Get("sales-returns")
  async listSalesReturns(@Req() req: Request, @Query("invoiceId") invoiceId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listSalesReturns(db, ctx.companyId, invoiceId);
  }

  @Post("sales-returns")
  async createSalesReturn(@Req() req: Request, @Body() body: ReturnBody) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    if (!body?.invoiceId || !body.date || !body.lines?.length) {
      throw new LedgerError("invoiceId, date and lines required", 400);
    }
    if (await needsApproval(db, ctx, "sales_return")) {
      return createApprovalRequest(db, ctx, body, "sales_return");
    }
    return createSalesReturn(db, ctx, body);
  }

  @Get("sales-returns/:id")
  async getSalesReturn(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getSalesReturn(db, ctx.companyId, id);
  }

  @Post("sales-returns/:id/void")
  async voidSalesReturn(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidSalesReturn(db, ctx, id);
  }

  @Get("purchase-returns")
  async listPurchaseReturns(@Req() req: Request, @Query("invoiceId") invoiceId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return listPurchaseReturns(db, ctx.companyId, invoiceId);
  }

  @Post("purchase-returns")
  async createPurchaseReturn(@Req() req: Request, @Body() body: ReturnBody) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    if (!body?.invoiceId || !body.date || !body.lines?.length) {
      throw new LedgerError("invoiceId, date and lines required", 400);
    }
    if (await needsApproval(db, ctx, "purchase_return")) {
      return createApprovalRequest(db, ctx, body, "purchase_return");
    }
    return createPurchaseReturn(db, ctx, body);
  }

  @Get("purchase-returns/:id")
  async getPurchaseReturn(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return getPurchaseReturn(db, ctx.companyId, id);
  }

  @Post("purchase-returns/:id/void")
  async voidPurchaseReturn(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return voidPurchaseReturn(db, ctx, id);
  }
}
