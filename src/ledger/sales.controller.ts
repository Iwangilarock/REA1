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
  confirmSalesOrder,
  createDelivery,
  createSalesInvoice,
  createSalesOrder,
  createSalesReceipt,
  getDelivery,
  getSalesInvoice,
  getSalesOrder,
  getSalesReceipt,
  listDeliveries,
  listSalesInvoices,
  listSalesOrders,
  listSalesReceipts,
  sendSalesInvoiceEmail,
  updateSalesOrder,
  voidDelivery,
  voidSalesInvoice,
  voidSalesOrder,
  voidSalesReceipt,
  type SalesLineInput,
} from "./sales.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class SalesController {
  @Post("sales-orders")
  async createSo(
    @Req() req: Request,
    @Body() body: { date: string; customerName?: string; contactId?: string; memo?: string; deliveryTermId?: string; fob?: string; lines: SalesLineInput[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    if (!body?.date || !body.lines || (!body.customerName && !body.contactId)) {
      throw new LedgerError("date and customerName required", 400);
    }
    if (await needsApproval(db, ctx, "sales_order")) {
      return createApprovalRequest(db, ctx, body, "sales_order");
    }
    return createSalesOrder(db, ctx, body);
  }

  @Get("sales-orders")
  async listSos(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listSalesOrders(db, ctx.companyId);
  }

  @Get("sales-orders/:id")
  async getSo(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getSalesOrder(db, ctx.companyId, id);
  }

  @Patch("sales-orders/:id")
  async updateSo(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string; customerName?: string; contactId?: string; memo?: string; deliveryTermId?: string; fob?: string; lines?: SalesLineInput[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return updateSalesOrder(db, ctx, id, body);
  }

  @Post("sales-orders/:id/email")
  async emailSo(@Req() req: Request, @Param("id") id: string, @Body() body: { to?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return sendTransactionEmail(db, ctx, "sales-order", id, body ?? {});
  }

  @Post("sales-orders/:id/confirm")
  async confirmSo(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return confirmSalesOrder(db, ctx, id);
  }

  @Post("sales-orders/:id/void")
  async voidSo(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidSalesOrder(db, ctx, id);
  }

  @Post("deliveries")
  async createDo(
    @Req() req: Request,
    @Body()
    body: { soId: string; date: string; memo?: string; lines: { soLineId: string; qty: string | number }[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    await requireWrite(ctx);
    await assertModuleEnabled(db, ctx.companyId, "sales");
    if (!body?.soId || !body.date || !body.lines?.length) {
      throw new LedgerError("soId, date and lines required", 400);
    }
    if (await needsApproval(db, ctx, "sales_delivery")) {
      return createApprovalRequest(db, ctx, body, "sales_delivery");
    }
    return createDelivery(db, ctx, body);
  }

  @Get("deliveries")
  async listDos(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listDeliveries(db, ctx.companyId);
  }

  @Get("deliveries/:id")
  async getDo(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getDelivery(db, ctx.companyId, id);
  }

  @Post("deliveries/:id/void")
  async voidDo(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidDelivery(db, ctx, id);
  }

  @Post("sales-invoices")
  async createSi(
    @Req() req: Request,
    @Body()
    body: {
      date: string;
      customerName?: string;
      contactId?: string;
      soId?: string;
      projectId?: string;
      taxAmount?: string | number;
      memo?: string;
      paymentTermId?: string;
      dueDate?: string;
      deliveryTermId?: string;
      fob?: string;
      discountAmount?: string | number;
      discountTiers?: (string | number)[];
      withholdingAmount?: string | number;
      withholdingNumber?: string;
      currencyCode?: string;
      exchangeRate?: string | number;
      salespersonId?: string;
      salesCategoryId?: string;
      giftVoucherCodes?: string[];
      giftVoucherCode?: string;
      taxId?: string;
      lines: SalesLineInput[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    if (!body?.date || !body.lines || (!body.customerName && !body.contactId)) {
      throw new LedgerError("date and customerName required", 400);
    }
    if (await needsApproval(db, ctx, "sales_invoice")) {
      return createApprovalRequest(db, ctx, body, "sales_invoice");
    }
    return createSalesInvoice(db, ctx, body);
  }

  @Get("sales-invoices")
  async listSis(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listSalesInvoices(db, ctx.companyId);
  }

  @Get("sales-invoices/:id")
  async getSi(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getSalesInvoice(db, ctx.companyId, id);
  }

  @Post("sales-invoices/:id/email")
  async emailSi(@Req() req: Request, @Param("id") id: string, @Body() body: { to?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return sendSalesInvoiceEmail(db, ctx, id, body ?? {});
  }

  @Post("sales-invoices/:id/void")
  async voidSi(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidSalesInvoice(db, ctx, id);
  }

  @Post("sales-receipts")
  async createSr(
    @Req() req: Request,
    @Body()
    body: {
      invoiceId: string; bankAccountId: string; date: string; amount: string | number; memo?: string;
      currencyCode?: string; exchangeRate?: string | number;
      withholdingAmount?: string | number; withholdingNumber?: string;
      taxObject?: string; taxObjectCode?: string; withholdingRate?: string | number; withholdingKind?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    await requireWrite(ctx);
    await assertModuleEnabled(db, ctx.companyId, "sales");
    if (!body?.invoiceId || !body.bankAccountId || !body.date || body.amount === undefined) {
      throw new LedgerError("invoiceId, bankAccountId, date and amount required", 400);
    }
    if (await needsApproval(db, ctx, "sales_receipt")) {
      return createApprovalRequest(db, ctx, body, "sales_receipt");
    }
    return createSalesReceipt(db, ctx, body);
  }

  @Get("sales-receipts")
  async listSrs(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listSalesReceipts(db, ctx.companyId);
  }

  @Get("sales-receipts/:id")
  async getSr(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getSalesReceipt(db, ctx.companyId, id);
  }

  @Post("sales-receipts/:id/void")
  async voidSr(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidSalesReceipt(db, ctx, id);
  }
}
