import { Body, Controller, Get, Param, Patch, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { LedgerError } from "../ledger.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
import { assertModuleEnabled } from "./module-preferences.service.js";
import { sendTransactionEmail } from "./doc-email.service.js";
import {
  confirmPurchaseOrder,
  createGoodsReceipt,
  createPurchaseInvoice,
  createPurchaseOrder,
  createPurchasePayment,
  getGoodsReceipt,
  getPurchaseInvoice,
  getPurchaseOrder,
  getPurchasePayment,
  listGoodsReceipts,
  listPurchaseInvoices,
  listPurchaseOrders,
  listPurchasePayments,
  updatePurchaseOrder,
  voidGoodsReceipt,
  voidPurchaseInvoice,
  voidPurchaseOrder,
  voidPurchasePayment,
  type PurchaseLineInput,
} from "./purchasing.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class PurchasingController {
  @Post("purchase-orders")
  async createPo(
    @Req() req: Request,
    @Body() body: { date: string; supplierName?: string; contactId?: string; memo?: string; lines: PurchaseLineInput[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    if (!body?.date || !body.lines || (!body.supplierName && !body.contactId)) {
      throw new LedgerError("date and supplierName required", 400);
    }
    if (await needsApproval(db, ctx, "purchase_order")) {
      return createApprovalRequest(db, ctx, body, "purchase_order");
    }
    return createPurchaseOrder(db, ctx, body);
  }

  @Get("purchase-orders")
  async listPos(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return listPurchaseOrders(db, ctx.companyId);
  }

  @Get("purchase-orders/:id")
  async getPo(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return getPurchaseOrder(db, ctx.companyId, id);
  }

  @Patch("purchase-orders/:id")
  async updatePo(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string; supplierName?: string; contactId?: string; memo?: string; lines?: PurchaseLineInput[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return updatePurchaseOrder(db, ctx, id, body);
  }

  @Post("purchase-orders/:id/email")
  async emailPo(@Req() req: Request, @Param("id") id: string, @Body() body: { to?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return sendTransactionEmail(db, ctx, "purchase-order", id, body ?? {});
  }

  @Post("purchase-orders/:id/confirm")
  async confirmPo(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return confirmPurchaseOrder(db, ctx, id);
  }

  @Post("purchase-orders/:id/void")
  async voidPo(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return voidPurchaseOrder(db, ctx, id);
  }

  @Post("goods-receipts")
  async createGr(
    @Req() req: Request,
    @Body()
    body: { poId: string; date: string; memo?: string; lines: { poLineId: string; qty: string | number }[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    await requireWrite(ctx);
    await assertModuleEnabled(db, ctx.companyId, "purchase");
    if (!body?.poId || !body.date || !body.lines?.length) {
      throw new LedgerError("poId, date and lines required", 400);
    }
    if (await needsApproval(db, ctx, "purchase_receipt")) {
      return createApprovalRequest(db, ctx, body, "purchase_receipt");
    }
    return createGoodsReceipt(db, ctx, body);
  }

  @Get("goods-receipts")
  async listGrs(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return listGoodsReceipts(db, ctx.companyId);
  }

  @Get("goods-receipts/:id")
  async getGr(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return getGoodsReceipt(db, ctx.companyId, id);
  }

  @Post("goods-receipts/:id/void")
  async voidGr(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return voidGoodsReceipt(db, ctx, id);
  }

  @Post("purchase-invoices")
  async createPi(
    @Req() req: Request,
    @Body()
    body: {
      date: string;
      supplierName?: string;
      contactId?: string;
      poId?: string;
      taxAmount?: string | number;
      memo?: string;
      taxId?: string;
      vatCreditable?: boolean | string;
      lines: PurchaseLineInput[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    if (!body?.date || !body.lines || (!body.supplierName && !body.contactId)) {
      throw new LedgerError("date and supplierName required", 400);
    }
    if (await needsApproval(db, ctx, "purchase_invoice")) {
      return createApprovalRequest(db, ctx, body, "purchase_invoice");
    }
    return createPurchaseInvoice(db, ctx, body);
  }

  @Get("purchase-invoices")
  async listPis(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return listPurchaseInvoices(db, ctx.companyId);
  }

  @Get("purchase-invoices/:id")
  async getPi(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return getPurchaseInvoice(db, ctx.companyId, id);
  }

  @Post("purchase-invoices/:id/void")
  async voidPi(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return voidPurchaseInvoice(db, ctx, id);
  }

  @Post("purchase-payments")
  async createPp(
    @Req() req: Request,
    @Body()
    body: {
      invoiceId: string; bankAccountId: string; date: string; amount: string | number;
      memo?: string; debitAccountId?: string;
      withholdingAmount?: string | number; withholdingNumber?: string;
      taxObject?: string; taxObjectCode?: string; withholdingRate?: string | number;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    await requireWrite(ctx);
    await assertModuleEnabled(db, ctx.companyId, "purchase");
    if (!body?.invoiceId || !body.bankAccountId || !body.date || body.amount === undefined) {
      throw new LedgerError("invoiceId, bankAccountId, date and amount required", 400);
    }
    if (await needsApproval(db, ctx, "purchase_payment")) {
      return createApprovalRequest(db, ctx, body, "purchase_payment");
    }
    return createPurchasePayment(db, ctx, body);
  }

  @Get("purchase-payments")
  async listPps(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return listPurchasePayments(db, ctx.companyId);
  }

  @Get("purchase-payments/:id")
  async getPp(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    return getPurchasePayment(db, ctx.companyId, id);
  }

  @Post("purchase-payments/:id/void")
  async voidPp(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "purchasing");
    requireWrite(ctx);
    return voidPurchasePayment(db, ctx, id);
  }
}
