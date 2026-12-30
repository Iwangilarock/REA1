// F39: controller Pembelian sisa — Perintah Pembayaran, Transfer Pemasok, Klaim Pemasok,
// dilunasi pihak ketiga, PPN impor valas.
// language: TypeScript, file: src/ledger/purchasing-extras.controller.ts
import { Body, Controller, Get, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  approvePaymentOrder,
  createImportVat,
  createPaymentOrder,
  generatePurchaseOrdersFromMinimum,
  createSupplierClaim,
  createSupplierTransfer,
  createThirdPartyPayment,
  getPaymentOrder,
  getSupplierClaim,
  listImportVats,
  listPaymentOrders,
  listSupplierClaims,
  listSupplierTransfers,
  listThirdPartyPayments,
  voidImportVat,
  voidPaymentOrder,
  voidSupplierClaim,
  voidThirdPartyPayment,
} from "./purchasing-extras.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireModulePermission(db, ctx, "purchasing");
  return { db, ctx };
}

@Controller("api/v1")
export class PurchasingExtrasController {
  // ---------- Perintah Pembayaran
  @Get("payment-orders")
  async listPaymentOrders(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listPaymentOrders(db, ctx.companyId);
  }

  @Get("payment-orders/:id")
  async getPaymentOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getPaymentOrder(db, ctx.companyId, id);
  }

  @Post("payment-orders")
  async createPaymentOrder(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      supplierName?: string;
      bankAccountId?: string;
      memo?: string;
      lines?: { purchaseInvoiceId?: string; amount?: string | number }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createPaymentOrder(db, ctx, body ?? {});
  }

  @Post("payment-orders/:id/approve")
  async approvePaymentOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return approvePaymentOrder(db, ctx, id);
  }

  @Post("payment-orders/:id/void")
  async voidPaymentOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return voidPaymentOrder(db, ctx, id);
  }

  // ---------- Transfer Pemasok
  @Get("supplier-transfers")
  async listTransfers(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listSupplierTransfers(db, ctx.companyId);
  }

  @Post("supplier-transfers")
  async createTransfer(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      paymentOrderId?: string;
      purchaseInvoiceId?: string;
      bankAccountId?: string;
      amount?: string | number;
      reference?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createSupplierTransfer(db, ctx, body ?? {});
  }

  // ---------- Klaim Pemasok
  @Get("supplier-claims")
  async listClaims(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listSupplierClaims(db, ctx.companyId);
  }

  @Get("supplier-claims/:id")
  async getClaim(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getSupplierClaim(db, ctx.companyId, id);
  }

  @Post("supplier-claims")
  async createClaim(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      supplierName?: string;
      purchaseInvoiceId?: string;
      itemId?: string;
      description?: string;
      qty?: string | number;
      amount?: string | number;
      settlement?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createSupplierClaim(db, ctx, body ?? {});
  }

  @Post("supplier-claims/:id/void")
  async voidClaim(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return voidSupplierClaim(db, ctx, id);
  }

  // ---------- Dilunasi Pihak Ketiga
  @Get("third-party-payments")
  async listThirdParty(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listThirdPartyPayments(db, ctx.companyId);
  }

  @Post("third-party-payments")
  async createThirdParty(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      purchaseInvoiceId?: string;
      partyName?: string;
      amount?: string | number;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createThirdPartyPayment(db, ctx, body ?? {});
  }

  @Post("third-party-payments/:id/void")
  async voidThirdParty(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return voidThirdPartyPayment(db, ctx, id);
  }

  // ---------- PPN Impor Valas
  @Get("purchase-import-vats")
  async listImportVats(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listImportVats(db, ctx.companyId);
  }

  @Post("purchase-import-vats")
  async createImportVat(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      purchaseInvoiceId?: string;
      currencyCode?: string;
      foreignAmount?: string | number;
      exchangeRate?: string | number;
      taxExchangeRate?: string | number;
      vatRate?: string | number;
      bankAccountId?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createImportVat(db, ctx, body ?? {});
  }

  @Post("purchase-import-vats/:id/void")
  async voidImportVat(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return voidImportVat(db, ctx, id);
  }


  @Post("purchase-orders/from-minimum")
  async purchaseOrdersFromMinimum(
    @Req() req: Request,
    @Body() body: { date?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return generatePurchaseOrdersFromMinimum(db, ctx, body ?? {});
  }
}
