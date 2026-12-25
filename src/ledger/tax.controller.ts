import { Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, Res, Body } from "@nestjs/common";
import type { Request, Response } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { toCsv } from "./report-csv.js";
import { efakturCsv, efakturXml, emailTaxInvoice, vatReturnCsv } from "./tax.service.js";
import {
  createSerial,
  createTax,
  createTaxInvoice,
  deleteTax,
  listSerials,
  listTaxInvoices,
  listTaxes,
  updateTax,
  vatReturn,
  voidTaxInvoice,
} from "./tax.service.js";
import {
  createEmployee,
  createPayroll,
  listEmployees,
  listPayrolls,
  payrollSummary,
  updateEmployee,
  voidPayroll,
} from "./payroll.service.js";
import {
  createPph23Withholding,
  getPph23Withholding,
  listPph23Withholdings,
  pph211721a1,
  pph211721a1Csv,
  pph21Form1721,
  pph21Form1721Csv,
  pph21Spt,
  pph21SptCsv,
  pph21Summary,
  pph21SummaryCsv,
  pph23Bupot,
  pph23BupotCsv,
  pph23Return,
  pph23ReturnCsv,
  voidPph23Withholding,
} from "./pph23.service.js";
import {
  createPphFinalWithholding,
  getPphFinalWithholding,
  listPphFinalWithholdings,
  pphFinalBupot,
  pphFinalReturn,
  pphFinalReturnCsv,
  voidPphFinalWithholding,
} from "./pph-final.service.js";
import { spt1771Return, spt1771ReturnCsv } from "./spt1771.service.js";
import {
  pphUnifikasiBupot,
  pphUnifikasiBupotCsv,
  pphUnifikasiReturn,
  pphUnifikasiReturnCsv,
} from "./unifikasi.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class TaxController {
  @Get("taxes")
  async list(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listTaxes(db, ctx.companyId);
  }

  @Post("taxes")
  async create(
    @Req() req: Request,
    @Body() body: { code: string; name: string; kind: string; rate?: string | number; accountId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createTax(db, ctx, body);
  }

  @Put("taxes/:id")
  async update(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; rate?: string | number; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return updateTax(db, ctx, id, body);
  }

  @Delete("taxes/:id")
  async remove(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return deleteTax(db, ctx, id);
  }

  @Get("tax-invoice-serials")
  async serials(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listSerials(db, ctx.companyId);
  }

  @Post("tax-invoice-serials")
  async createSerial(
    @Req() req: Request,
    @Body() body: { prefix: string; year: number; startNo: number; endNo: number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createSerial(db, ctx, body);
  }

  @Post("tax-invoices")
  async createInvoice(
    @Req() req: Request,
    @Body()
    body: {
      date: string; direction: string; partnerName: string; dpp?: string | number; ppn?: string | number;
      ppnbm?: string | number; description?: string; salesInvoiceId?: string; prefix?: string;
      partnerNpwp?: string; transactionCode?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createTaxInvoice(db, ctx, body);
  }

  @Get("tax-invoices")
  async listInvoices(@Req() req: Request, @Query("direction") direction?: string, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listTaxInvoices(db, ctx.companyId, direction, month);
  }

  @Post("tax-invoices/:id/email")
  async emailInvoice(@Req() req: Request, @Param("id") id: string, @Body() body: { to?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return emailTaxInvoice(db, ctx, id, body ?? {});
  }

  @Post("tax-invoices/:id/void")
  async voidInvoice(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return voidTaxInvoice(db, ctx, id);
  }

  @Get("reports/vat-return")
  async vat(@Req() req: Request, @Query("month") month?: string, @Query("priorCredit") priorCredit?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return vatReturn(db, ctx.companyId, month, priorCredit);
  }

  @Get("reports/vat-return.csv")
  async vatCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await vatReturnCsv(db, ctx.companyId, month, priorCredit);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/efaktur.xml")
  async efakturReportXml(
    @Req() req: Request,
    @Res() res: Response,
    @Query("direction") direction?: string,
    @Query("month") month?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const out = await efakturXml(db, ctx.companyId, direction, month);
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${out.filename}"`);
    res.status(200).send(out.xml);
  }

  @Get("reports/pph21-spt")
  async pph21SptReport(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return pph21Spt(db, ctx.companyId, month);
  }

  @Get("reports/pph21-spt.csv")
  async pph21SptReportCsv(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    const table = await pph21SptCsv(db, ctx.companyId, month);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph23-bupot")
  async pph23BupotReport(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph23Bupot(db, ctx.companyId, month);
  }

  @Get("reports/pph23-bupot.csv")
  async pph23BupotReportCsv(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph23BupotCsv(db, ctx.companyId, month);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("employees")
  async employees(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return listEmployees(db, ctx.companyId);
  }

  @Post("employees")
  async createEmployee(
    @Req() req: Request,
    @Body()
    body: {
      name: string; npwp?: string; position?: string; ptkpStatus?: string;
      baseSalary?: string | number; allowance?: string | number;
      pensionContribution?: string | number; bpjsHealth?: string | number;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return createEmployee(db, ctx, body);
  }

  @Put("employees/:id")
  async updateEmployee(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      name?: string; npwp?: string; position?: string; ptkpStatus?: string;
      baseSalary?: string | number; allowance?: string | number; isActive?: boolean;
      pensionContribution?: string | number; bpjsHealth?: string | number;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return updateEmployee(db, ctx, id, body);
  }

  @Post("payrolls")
  async createPayroll(
    @Req() req: Request,
    @Body()
    body: {
      employeeId: string; date: string; period: string; bankAccountId: string;
      gross?: string | number; pph21Rate?: string | number; calculation?: string;
      pensionContribution?: string | number; bpjsHealth?: string | number; kind?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return createPayroll(db, ctx, body);
  }

  @Get("payrolls")
  async payrolls(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return listPayrolls(db, ctx.companyId, period);
  }

  @Post("payrolls/:id/void")
  async voidPayroll(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return voidPayroll(db, ctx, id);
  }

  @Get("reports/payroll-summary")
  async summary(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return payrollSummary(db, ctx.companyId, period);
  }

  @Get("pph23-withholdings")
  async pph23List(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("type") type?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listPph23Withholdings(db, ctx.companyId, { month, type });
  }

  @Get("pph23-withholdings/:id")
  async pph23Get(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return getPph23Withholding(db, ctx.companyId, id);
  }

  @Post("pph23-withholdings")
  async pph23Create(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      type?: string;
      counterpartName?: string;
      contactId?: string | null;
      taxObject?: string;
      baseAmount?: string | number;
      rate?: string | number;
      expenseAccountId?: string | null;
      revenueAccountId?: string | null;
      bankAccountId?: string;
      note?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createPph23Withholding(db, ctx, body);
  }

  @Post("pph23-withholdings/:id/void")
  @HttpCode(200)
  async pph23Void(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return voidPph23Withholding(db, ctx, id);
  }

  @Get("reports/pph23-return")
  async pph23Report(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph23Return(db, ctx.companyId, month);
  }

  @Get("reports/pph23-return.csv")
  async pph23ReportCsv(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph23ReturnCsv(db, ctx.companyId, month);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph21-summary")
  async pph21Report(@Req() req: Request, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return pph21Summary(db, ctx.companyId, year);
  }

  @Get("reports/pph21-summary.csv")
  async pph21ReportCsv(@Req() req: Request, @Res() res: Response, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    const table = await pph21SummaryCsv(db, ctx.companyId, year);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph21-1721-a1")
  async pph211721a1Report(@Req() req: Request, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return pph211721a1(db, ctx.companyId, year);
  }

  @Get("reports/pph21-1721-a1.csv")
  async pph211721a1ReportCsv(@Req() req: Request, @Res() res: Response, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    const table = await pph211721a1Csv(db, ctx.companyId, year);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph21-1721")
  async pph21Form1721Report(@Req() req: Request, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return pph21Form1721(db, ctx.companyId, year);
  }

  @Get("reports/pph21-1721.csv")
  async pph21Form1721ReportCsv(@Req() req: Request, @Res() res: Response, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    const table = await pph21Form1721Csv(db, ctx.companyId, year);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/efaktur.csv")
  async efakturReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("direction") direction?: string,
    @Query("month") month?: string,
    @Query("format") format?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await efakturCsv(db, ctx.companyId, direction, month, format);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("pph-final-withholdings")
  async pphFinalList(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("type") type?: string,
    @Query("kind") kind?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listPphFinalWithholdings(db, ctx.companyId, { month, type, kind });
  }

  @Get("pph-final-withholdings/:id")
  async pphFinalGet(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return getPphFinalWithholding(db, ctx.companyId, id);
  }

  @Post("pph-final-withholdings")
  async pphFinalCreate(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      taxKind?: string;
      type?: string;
      counterpartName?: string;
      contactId?: string | null;
      taxObject?: string;
      baseAmount?: string | number;
      rate?: string | number;
      expenseAccountId?: string | null;
      revenueAccountId?: string | null;
      bankAccountId?: string;
      note?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createPphFinalWithholding(db, ctx, body);
  }

  @Post("pph-final-withholdings/:id/void")
  @HttpCode(200)
  async pphFinalVoid(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return voidPphFinalWithholding(db, ctx, id);
  }

  @Get("reports/pph-final-return")
  async pphFinalReport(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pphFinalReturn(db, ctx.companyId, month);
  }

  @Get("reports/pph-final-return.csv")
  async pphFinalReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pphFinalReturnCsv(db, ctx.companyId, month);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph-final-bupot")
  async pphFinalBupotReport(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pphFinalBupot(db, ctx.companyId, month);
  }

  @Get("reports/pph-body-return")
  async pphBodyReturn(
    @Req() req: Request,
    @Query("year") year?: string,
    @Query("fiscalCorrectionPositive") fiscalCorrectionPositive?: string,
    @Query("fiscalCorrectionNegative") fiscalCorrectionNegative?: string,
    @Query("compensationLoss") compensationLoss?: string,
    @Query("pph25Paid") pph25Paid?: string,
    @Query("facility") facility?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return spt1771Return(db, ctx.companyId, {
      year,
      fiscalCorrectionPositive,
      fiscalCorrectionNegative,
      compensationLoss,
      pph25Paid,
      facility,
    });
  }

  @Get("reports/pph-body-return.csv")
  async pphBodyReturnCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("year") year?: string,
    @Query("fiscalCorrectionPositive") fiscalCorrectionPositive?: string,
    @Query("fiscalCorrectionNegative") fiscalCorrectionNegative?: string,
    @Query("compensationLoss") compensationLoss?: string,
    @Query("pph25Paid") pph25Paid?: string,
    @Query("facility") facility?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await spt1771ReturnCsv(db, ctx.companyId, {
      year,
      fiscalCorrectionPositive,
      fiscalCorrectionNegative,
      compensationLoss,
      pph25Paid,
      facility,
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }
  @Get("reports/pph-unifikasi")
  async pphUnifikasiReport(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pphUnifikasiReturn(db, ctx.companyId, month);
  }

  @Get("reports/pph-unifikasi.csv")
  async pphUnifikasiReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pphUnifikasiReturnCsv(db, ctx.companyId, month);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph-unifikasi-bupot")
  async pphUnifikasiBupotReport(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pphUnifikasiBupot(db, ctx.companyId, month);
  }

  @Get("reports/pph-unifikasi-bupot.csv")
  async pphUnifikasiBupotReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pphUnifikasiBupotCsv(db, ctx.companyId, month);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }
}
