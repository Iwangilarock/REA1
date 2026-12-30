import { Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, Res, Body } from "@nestjs/common";
import type { Request, Response } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { toCsv } from "./report-csv.js";
import { efakturCsv, efakturXml, emailTaxInvoice, emailTaxInvoiceBatch, taxInvoiceEmailQueue, vatReturnCsv } from "./tax.service.js";
import { listVatReconciliations, postVatReconciliation, vatReconciliation, vatReconciliationCsv, voidVatReconciliation } from "./vat-reconciliation.service.js";
import {
  coretaxSubmissionStatus,
  createEfakturAuthority,
  deleteEfakturAuthority,
  listEfakturAuthorities,
  submitTaxInvoicesCoretax,
  updateEfakturAuthority,
} from "./efaktur-authority.service.js";
import { getSptPpn1111, sptPpn1111CoretaxCsv, sptPpn1111IndukCsv, sptPpn1111LampiranCsv } from "./spt-ppn.service.js";
import { vatInvoiceList as vatInvoiceListSvc, vatInvoiceListCsv as vatInvoiceListCsvSvc } from "./vat-list.service.js";
import { pph22ImportReport as pph22ImportSvc, pph22ImportCsv as pph22ImportCsvSvc } from "./purchasing-extras.service.js";
import { nonCreditableVatReport as nonCreditableVatSvc, nonCreditableVatCsv as nonCreditableVatCsvSvc } from "./vat-noncreditable.service.js";
import {
  withholdingRecap as withholdingRecapSvc,
  withholdingRecapCsv as withholdingRecapCsvSvc,
} from "./withholding-recap.service.js";
import {
  pph21Recap1721 as pph21Recap1721Svc,
  pph21Recap1721Csv as pph21Recap1721CsvSvc,
} from "./pph21-recap.service.js";
import {
  createSerial,
  createTax,
  createTaxInvoice,
  importInputTaxInvoices,
  importPjapOutTaxInvoices,
  deleteTax,
  deleteTaxRate,
  listSerials,
  listTaxInvoices,
  listTaxRates,
  listUnusedSerialNumbers,
  listTaxes,
  replaceTaxInvoice,
  updateTax,
  upsertTaxRate,
  vatReturn,
  voidTaxInvoice,
} from "./tax.service.js";
import {
  createEmployee,
  createPayroll,
  createSalaryComponent,
  deleteSalaryComponent,
  listEmployees,
  listPayrolls,
  listSalaryComponents,
  payPayroll,
  payrollProportion,
  payrollProportionCsv,
  payrollSlip,
  payrollSlipCsv,
  payrollSummary,
  payrollYearly,
  payrollYearlyCsv,
  updateEmployee,
  updateSalaryComponent,
  voidPayroll,
} from "./payroll.service.js";
import {
  createPph23Withholding,
  getPph23Withholding,
  listPph23Withholdings,
  pph211721a1,
  pph211721a1Csv,
  pph211721a1Detail,
  pph211721a1DetailCsv,
  pph21Form1721,
  pph21Form1721Csv,
  pph21Spt,
  pph21SptCsv,
  pph21Summary,
  pph21SummaryCsv,
  PPH23_OBJECT_CODES,
  pph23Bupot,
  pph23BupotCsv,
  pph23ItemLines,
  pph23ItemLinesCsv,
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
  pph15Bupot,
  pph15Return,
  pph15ReturnCsv,
  voidPphFinalWithholding,
} from "./pph-final.service.js";
import { accrueUmkmFinalTax, listUmkmFinalEntries, payUmkmFinalTax } from "./umkm-final.service.js";
import { spt1771Return, spt1771ReturnCsv } from "./spt1771.service.js";
import {
  pphUnifikasiBupot,
  pphUnifikasiBupotCsv,
  pphUnifikasiReturn,
  pphUnifikasiReturnCsv,
} from "./unifikasi.service.js";
import {
  createPph21Withholding,
  getPph21Withholding,
  listPph21Withholdings,
  pph21NonemployeeReturn,
  pph21NonemployeeReturnCsv,
  voidPph21Withholding,
} from "./pph21-nonemployee.service.js";
import {
  epph1771,
  epph1771Csv,
  epph2326,
  epph2326Csv,
} from "./epph.service.js";
import {
  epph2126,
  epph2126Csv,
  form1721vi,
  form1721viCsv,
} from "./epph2126.service.js";
import {
  spt1721,
  spt1721IndukCsv,
  spt1721LampiranICsv,
  spt1721LampiranIICsv,
  spt1721LampiranIIICsv,
  spt1721LampiranIVCsv,
} from "./spt1721.service.js";
import {
  createTaxPayment,
  getTaxPayment,
  listTaxPayments,
  voidTaxPayment,
} from "./tax-payments.service.js";
import {
  buildCoretaxXml,
  generateCoretaxExport,
  getCoretaxExportXml,
  listCoretaxExports,
  markCoretaxUploaded,
  parseCoretaxXml,
} from "./coretax.service.js";
import {
  createTaxReturnNote,
  getTaxReturnNote,
  listTaxReturnNotes,
  taxReturnNoteCsv,
  voidTaxReturnNote,
} from "./tax-return-note.service.js";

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
    @Body() body: {
      code: string;
      name: string;
      kind: string;
      rate?: string | number;
      accountId?: string;
      salesAccountId?: string | null;
      purchaseAccountId?: string | null;
    },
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
    @Body() body: {
      name?: string;
      rate?: string | number;
      isActive?: boolean;
      salesAccountId?: string | null;
      purchaseAccountId?: string | null;
    },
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

  @Get("taxes/:id/rates")
  async rates(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listTaxRates(db, ctx.companyId, id);
  }

  @Post("taxes/:id/rates")
  async addRate(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { effectiveFrom?: string; rate?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return upsertTaxRate(db, ctx, id, body);
  }

  @Delete("taxes/:id/rates/:rateId")
  async removeRate(@Req() req: Request, @Param("id") id: string, @Param("rateId") rateId: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return deleteTaxRate(db, ctx, id, rateId);
  }

  @Get("tax-invoice-serials")
  async serials(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listSerials(db, ctx.companyId);
  }

  @Get("tax-invoice-serials/unused")
  async unusedSerials(
    @Req() req: Request,
    @Query("year") year?: string,
    @Query("prefix") prefix?: string,
    @Query("format") format?: string,
    @Query("limit") limit?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listUnusedSerialNumbers(db, ctx.companyId, { year, prefix, format, limit });
  }

  @Post("tax-invoice-serials")
  async createSerial(
    @Req() req: Request,
    @Body() body: { prefix: string; year: number; startNo: number; endNo: number; kind?: string; format?: string },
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
      partnerNpwp?: string; transactionCode?: string; format?: string;
      purchaseInvoiceId?: string; taxInvoiceNo?: string; branchId?: string | null;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createTaxInvoice(db, ctx, body);
  }

  // F207: impor massal faktur pajak masukan (CSV/JSON) + tautan opsional ke faktur pembelian.
  @Post("tax-invoices/import")
  async importInvoices(@Req() req: Request, @Body() body: { csv?: string; rows?: Record<string, unknown>[] }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return importInputTaxInvoices(db, ctx, body ?? {});
  }

  // F209: impor faktur pajak keluaran dari file PJAP/e-Faktur (CSV/XML/JSON), idempoten per NSFP.
  @Post("tax-invoices/pjap-import")
  async importPjap(@Req() req: Request, @Body() body: { csv?: string; xml?: string; rows?: Record<string, unknown>[] }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return importPjapOutTaxInvoices(db, ctx, body ?? {});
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

  @Get("tax-invoices/email-queue")
  async emailQueue(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return taxInvoiceEmailQueue(db, ctx.companyId, month || undefined);
  }

  @Post("tax-invoices/email-batch")
  async emailBatch(@Req() req: Request, @Body() body: { month?: string; ids?: string[] }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return emailTaxInvoiceBatch(db, ctx, body ?? {});
  }

  // F212: Pihak Berwenang e-Faktur + pengajuan/status Coretax faktur pajak keluaran.
  @Get("efaktur-authorities")
  async listAuthorities(@Req() req: Request, @Query("role") role?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listEfakturAuthorities(db, ctx.companyId, role);
  }

  @Post("efaktur-authorities")
  async createAuthority(@Req() req: Request, @Body() body: Record<string, unknown>) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createEfakturAuthority(db, ctx, body ?? {});
  }

  @Put("efaktur-authorities/:id")
  async updateAuthority(@Req() req: Request, @Param("id") id: string, @Body() body: Record<string, unknown>) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return updateEfakturAuthority(db, ctx, id, body ?? {});
  }

  @Delete("efaktur-authorities/:id")
  async deleteAuthority(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return deleteEfakturAuthority(db, ctx, id);
  }

  @Post("tax-invoices/coretax-submit")
  async coretaxSubmit(@Req() req: Request, @Body() body: { month?: string; ids?: string[]; simulate?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return submitTaxInvoicesCoretax(db, ctx, body ?? {});
  }

  @Get("tax-invoices/coretax-status")
  async coretaxStatus(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return coretaxSubmissionStatus(db, ctx.companyId, month || undefined);
  }

  @Post("tax-invoices/:id/replace")
  async replaceInvoice(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      date?: string; partnerName?: string; partnerNpwp?: string; dpp?: string | number; ppn?: string | number;
      ppnbm?: string | number; description?: string; transactionCode?: string; creditable?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return replaceTaxInvoice(db, ctx, id, body ?? {});
  }

  @Post("tax-invoices/:id/void")
  async voidInvoice(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return voidTaxInvoice(db, ctx, id);
  }

  // F202: Nota Retur Pajak PPN (dokumen + penomoran + tautan ke retur penjualan/pembelian).
  @Get("tax-return-notes")
  async listReturnNotes(
    @Req() req: Request,
    @Query("direction") direction?: string,
    @Query("returnType") returnType?: string,
    @Query("returnId") returnId?: string,
    @Query("status") status?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listTaxReturnNotes(db, ctx.companyId, { direction, returnType, returnId, status, from, to });
  }

  @Get("tax-return-notes.csv")
  async returnNotesCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("direction") direction?: string,
    @Query("returnType") returnType?: string,
    @Query("returnId") returnId?: string,
    @Query("status") status?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await taxReturnNoteCsv(db, ctx.companyId, { direction, returnType, returnId, status, from, to });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Post("tax-return-notes")
  async createReturnNote(
    @Req() req: Request,
    @Body() body: { returnType?: string; returnId?: string; date?: string; number?: string; counterpartNpwp?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createTaxReturnNote(db, ctx, body ?? {});
  }

  @Get("tax-return-notes/:id")
  async getReturnNote(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return getTaxReturnNote(db, ctx.companyId, id);
  }

  @Post("tax-return-notes/:id/void")
  async voidReturnNote(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return voidTaxReturnNote(db, ctx, id);
  }

  @Get("reports/vat-return")
  async vat(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
    @Query("type") type?: string,
    @Query("creditable") creditable?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return vatReturn(db, ctx.companyId, month, priorCredit, { type, creditable, branchId });
  }

  @Get("reports/vat-return.csv")
  async vatCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
    @Query("type") type?: string,
    @Query("creditable") creditable?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await vatReturnCsv(db, ctx.companyId, month, priorCredit, { type, creditable, branchId });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F213: Daftar PPN Keluaran & Masukan per faktur (status kredit + rentang tanggal) + CSV.
  @Get("reports/vat-invoice-list")
  async vatInvoiceList(
    @Req() req: Request,
    @Query("type") type?: string,
    @Query("month") month?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("creditable") creditable?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return vatInvoiceListSvc(db, ctx.companyId, { type, month, from, to, creditable, branchId });
  }

  @Get("reports/vat-invoice-list.csv")
  async vatInvoiceListCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("type") type?: string,
    @Query("month") month?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("creditable") creditable?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await vatInvoiceListCsvSvc(db, ctx.companyId, { type, month, from, to, creditable, branchId });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F214: Rekap PPh potong/pungut lintas jenis per masa (21/23/15/4(2)/22/24/26/Final) + CSV.
  @Get("reports/withholding-recap")
  async withholdingRecap(
    @Req() req: Request,
    @Query("year") year?: string,
    @Query("month") month?: string,
    @Query("kind") kind?: string,
    @Query("type") type?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return withholdingRecapSvc(db, ctx.companyId, { year, month, kind, type, branchId });
  }

  @Get("reports/withholding-recap.csv")
  async withholdingRecapCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("year") year?: string,
    @Query("month") month?: string,
    @Query("kind") kind?: string,
    @Query("type") type?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await withholdingRecapCsvSvc(db, ctx.companyId, { year, month, kind, type, branchId });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F219: Rekap tahunan bukti potong PPh 21 (Formulir 1721-A1/A2/II/III) + CSV.
  @Get("reports/pph21-1721-recap")
  async pph21Recap1721(@Req() req: Request, @Query("year") year?: string, @Query("branchId") branchId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph21Recap1721Svc(db, ctx.companyId, year, branchId);
  }

  @Get("reports/pph21-1721-recap.csv")
  async pph21Recap1721Csv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("year") year?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph21Recap1721CsvSvc(db, ctx.companyId, year, branchId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F216: Laporan PPh 22 Impor (dari dokumen PPN Impor Valas) + CSV.
  @Get("reports/pph22-import")
  async pph22Import(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph22ImportSvc(db, ctx.companyId, { from, to });
  }

  @Get("reports/pph22-import.csv")
  async pph22ImportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph22ImportCsvSvc(db, ctx.companyId, { from, to });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F218: Laporan PPN Masukan tidak dapat dikreditkan (faktur pembelian vat_creditable=false) + CSV.
  @Get("reports/vat-noncreditable")
  async vatNonCreditable(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return nonCreditableVatSvc(db, ctx.companyId, { from, to });
  }

  @Get("reports/vat-noncreditable.csv")
  async vatNonCreditableCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await nonCreditableVatCsvSvc(db, ctx.companyId, { from, to });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F203: Rekonsiliasi PPN Lebih/Kurang Bayar + jurnal koreksi otomatis per masa.
  @Get("reports/vat-reconciliation")
  async vatRecon(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return vatReconciliation(db, ctx.companyId, month, priorCredit);
  }

  @Get("reports/vat-reconciliation.csv")
  async vatReconCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await vatReconciliationCsv(db, ctx.companyId, month, priorCredit);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("vat-reconciliations")
  async listVatRecon(
    @Req() req: Request,
    @Query("period") period?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listVatReconciliations(db, ctx.companyId, period, status);
  }

  @Post("vat-reconciliations")
  async postVatRecon(
    @Req() req: Request,
    @Body() body: { month?: string; date?: string; priorCredit?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return postVatReconciliation(db, ctx, body ?? {});
  }

  @Post("vat-reconciliations/:id/void")
  @HttpCode(200)
  async voidVatRecon(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return voidVatReconciliation(db, ctx, id);
  }

  // F66: SPT Masa PPN Formulir 1111 (Induk + Lampiran A1/A2/B1/B2 + CSV Coretax).
  @Get("reports/spt-ppn-1111")
  async sptPpn1111(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
    @Query("advancePaid") advancePaid?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return getSptPpn1111(db, ctx.companyId, month, priorCredit, advancePaid, branchId);
  }

  @Get("reports/spt-ppn-1111/induk.csv")
  async sptPpn1111IndukCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
    @Query("advancePaid") advancePaid?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await sptPpn1111IndukCsv(db, ctx.companyId, month, priorCredit, advancePaid, branchId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/spt-ppn-1111/:section.csv")
  async sptPpn1111LampiranCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Param("section") section: string,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
    @Query("advancePaid") advancePaid?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await sptPpn1111LampiranCsv(db, ctx.companyId, month, section, priorCredit, advancePaid, branchId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/spt-ppn-1111/:section/coretax.csv")
  async sptPpn1111CoretaxCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Param("section") section: string,
    @Query("month") month?: string,
    @Query("priorCredit") priorCredit?: string,
    @Query("advancePaid") advancePaid?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await sptPpn1111CoretaxCsv(db, ctx.companyId, month, section, priorCredit, advancePaid, branchId);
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
  async pph23BupotReport(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph23Bupot(db, ctx.companyId, month, branchId);
  }

  @Get("reports/pph23-bupot.csv")
  async pph23BupotReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph23BupotCsv(db, ctx.companyId, month, branchId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/epph-2326")
  async epph2326Report(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return epph2326(db, ctx.companyId, month || "");
  }

  @Get("reports/epph-2326.csv")
  async epph2326ReportCsv(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await epph2326Csv(db, ctx.companyId, month || "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/epph-1771")
  async epph1771Report(@Req() req: Request, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return epph1771(db, ctx.companyId, year || "");
  }

  @Get("reports/epph-1771.csv")
  async epph1771ReportCsv(@Req() req: Request, @Res() res: Response, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await epph1771Csv(db, ctx.companyId, year || "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/epph-2126")
  async epph2126Report(@Req() req: Request, @Query("month") month?: string, @Query("sheet") sheet?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return epph2126(db, ctx.companyId, month || "", sheet);
  }

  @Get("reports/epph-2126.csv")
  async epph2126ReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("sheet") sheet?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await epph2126Csv(db, ctx.companyId, month || "", sheet);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/form-1721-vi")
  async form1721viReport(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return form1721vi(db, ctx.companyId, month || "");
  }

  @Get("reports/form-1721-vi.csv")
  async form1721viReportCsv(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await form1721viCsv(db, ctx.companyId, month || "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/spt-1721")
  async spt1721Report(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return spt1721(db, ctx.companyId, month || "");
  }

  @Get("reports/spt-1721-induk.csv")
  async spt1721IndukCsvReport(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await spt1721IndukCsv(db, ctx.companyId, month || "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/spt-1721-i.csv")
  async spt1721LampiranICsvReport(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await spt1721LampiranICsv(db, ctx.companyId, month || "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/spt-1721-ii.csv")
  async spt1721LampiranIICsvReport(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await spt1721LampiranIICsv(db, ctx.companyId, month || "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/spt-1721-iii.csv")
  async spt1721LampiranIIICsvReport(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await spt1721LampiranIIICsv(db, ctx.companyId, month || "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // ---- Setoran pajak (Formulir 1721-IV) ----

  @Get("tax-payments")
  async taxPayments(
    @Req() req: Request,
    @Query("period") period?: string,
    @Query("kind") kind?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listTaxPayments(db, ctx.companyId, { period, kind, status });
  }

  @Get("tax-payments/:id")
  async taxPayment(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return getTaxPayment(db, ctx.companyId, id);
  }

  @Post("tax-payments")
  async createTaxPaymentRoute(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      taxKind?: string;
      period?: string;
      paymentType?: string;
      amount?: string | number;
      ntpn?: string;
      reference?: string;
      bankAccountId?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createTaxPayment(db, ctx, body);
  }

  @Post("tax-payments/:id/void")
  @HttpCode(200)
  async voidTaxPaymentRoute(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return voidTaxPayment(db, ctx, id);
  }

  @Get("reports/spt-1721-iv.csv")
  async spt1721LampiranIVCsvReport(@Req() req: Request, @Res() res: Response, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await spt1721LampiranIVCsv(db, ctx.companyId, month || "");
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
      taxable?: boolean; pphStartDate?: string | null;
      priorGross?: string | number; priorPph21?: string | number;
      address?: string; idNumber?: string; employmentStatus?: string;
      isSalesperson?: boolean; loginEnabled?: boolean;
      bankName?: string; bankAccountNumber?: string; bankAccountName?: string;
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
      taxable?: boolean; pphStartDate?: string | null;
      priorGross?: string | number; priorPph21?: string | number;
      address?: string; idNumber?: string; employmentStatus?: string;
      isSalesperson?: boolean; loginEnabled?: boolean;
      bankName?: string; bankAccountNumber?: string; bankAccountName?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return updateEmployee(db, ctx, id, body);
  }

  @Get("salary-components")
  async salaryComponents(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return listSalaryComponents(db, ctx.companyId);
  }

  @Post("salary-components")
  async createSalaryComponent(
    @Req() req: Request,
    @Body() body: {
      code: string; name: string; type?: string; accountId?: string | null;
      isTaxable?: boolean; isActive?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return createSalaryComponent(db, ctx, body);
  }

  @Put("salary-components/:id")
  async updateSalaryComponent(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: {
      code?: string; name?: string; type?: string; accountId?: string | null;
      isTaxable?: boolean; isActive?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return updateSalaryComponent(db, ctx, id, body);
  }

  @Delete("salary-components/:id")
  async deleteSalaryComponent(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return deleteSalaryComponent(db, ctx, id);
  }

  @Post("payrolls")
  async createPayroll(
    @Req() req: Request,
    @Body()
    body: {
      employeeId: string; date: string; period: string; bankAccountId?: string;
      gross?: string | number; pph21Rate?: string | number; calculation?: string;
      pensionContribution?: string | number; bpjsHealth?: string | number; kind?: string;
      salaryAccountId?: string; pph21AccountId?: string; pph21DueDate?: string;
      paymentMethod?: string; components?: { componentId?: string; amount?: string | number }[];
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

  @Post("payrolls/:id/pay")
  async payPayroll(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string; bankAccountId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    requireWrite(ctx);
    return payPayroll(db, ctx, id, body);
  }

  @Get("reports/payroll-summary")
  async summary(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return payrollSummary(db, ctx.companyId, period);
  }

  // F72: Rincian Gaji per Tahun.
  @Get("reports/payroll-yearly")
  async yearly(@Req() req: Request, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return payrollYearly(db, ctx.companyId, year);
  }

  @Get("reports/payroll-yearly.csv")
  async yearlyCsv(@Req() req: Request, @Res() res: Response, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    const table = await payrollYearlyCsv(db, ctx.companyId, year);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F72: Porsi Gaji Karyawan per periode.
  @Get("reports/payroll-proportion")
  async proportion(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return payrollProportion(db, ctx.companyId, period);
  }

  @Get("reports/payroll-proportion.csv")
  async proportionCsv(@Req() req: Request, @Res() res: Response, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    const table = await payrollProportionCsv(db, ctx.companyId, period);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // F72: Slip gaji satu payroll.
  @Get("payrolls/:id/slip")
  async slip(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return payrollSlip(db, ctx.companyId, id);
  }

  @Get("payrolls/:id/slip.csv")
  async slipCsv(@Req() req: Request, @Res() res: Response, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    const table = await payrollSlipCsv(db, ctx.companyId, id);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("pph23-object-codes")
  pph23ObjectCodes() {
    return { rows: PPH23_OBJECT_CODES };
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
      taxObjectCode?: string;
      baseAmount?: string | number;
      rate?: string | number;
      expenseAccountId?: string | null;
      revenueAccountId?: string | null;
      bankAccountId?: string;
      note?: string;
      branchId?: string | null;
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
  async pph23Report(@Req() req: Request, @Query("month") month?: string, @Query("branchId") branchId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph23Return(db, ctx.companyId, month, branchId);
  }

  @Get("reports/pph23-item-lines")
  async pph23ItemLinesReport(@Req() req: Request, @Query("month") month?: string, @Query("direction") direction?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph23ItemLines(db, ctx.companyId, month, direction);
  }

  @Get("reports/pph23-item-lines.csv")
  async pph23ItemLinesReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("direction") direction?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph23ItemLinesCsv(db, ctx.companyId, month, direction);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph23-return.csv")
  async pph23ReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph23ReturnCsv(db, ctx.companyId, month, branchId);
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

  // F233: Rincian Formulir 1721-A1 per pegawai (bukti potong pegawai tetap tahunan) + CSV.
  @Get("reports/pph21-1721-a1/:employeeId")
  async pph211721a1DetailReport(
    @Req() req: Request,
    @Param("employeeId") employeeId: string,
    @Query("year") year?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    return pph211721a1Detail(db, ctx.companyId, year, employeeId);
  }

  @Get("reports/pph21-1721-a1/:employeeId/csv")
  async pph211721a1DetailReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Param("employeeId") employeeId: string,
    @Query("year") year?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "payroll");
    const table = await pph211721a1DetailCsv(db, ctx.companyId, year, employeeId);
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
      branchId?: string | null;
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

  @Get("umkm-final-tax/entries")
  async umkmFinalEntries(@Req() req: Request, @Query("year") year?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listUmkmFinalEntries(db, ctx.companyId, year);
  }

  @Post("umkm-final-tax/accrual")
  async umkmFinalAccrual(
    @Req() req: Request,
    @Body()
    body: {
      period?: string;
      date?: string;
      expenseAccountId?: string | null;
      payableAccountId?: string | null;
      note?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return accrueUmkmFinalTax(db, ctx, body ?? {});
  }

  @Post("umkm-final-tax/payment")
  async umkmFinalPayment(
    @Req() req: Request,
    @Body() body: { period?: string; date?: string; bankAccountId?: string; note?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return payUmkmFinalTax(db, ctx, body ?? {});
  }

  @Get("reports/pph-final-return")
  async pphFinalReport(@Req() req: Request, @Query("month") month?: string, @Query("branchId") branchId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pphFinalReturn(db, ctx.companyId, month, branchId);
  }

  @Get("reports/pph-final-return.csv")
  async pphFinalReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pphFinalReturnCsv(db, ctx.companyId, month, branchId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph-final-bupot")
  async pphFinalBupotReport(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pphFinalBupot(db, ctx.companyId, month, branchId);
  }

  @Get("reports/pph15-return")
  async pph15ReturnReport(@Req() req: Request, @Query("month") month?: string, @Query("branchId") branchId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph15Return(db, ctx.companyId, month, branchId);
  }

  @Get("reports/pph15-return.csv")
  async pph15ReturnReportCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
    @Query("branchId") branchId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph15ReturnCsv(db, ctx.companyId, month, branchId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  @Get("reports/pph15-bupot")
  async pph15BupotReport(@Req() req: Request, @Query("month") month?: string, @Query("branchId") branchId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph15Bupot(db, ctx.companyId, month, branchId);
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

  // ---- PPh 21/26 non-pegawai (e-Bupot selain payroll) ----

  @Get("pph21-withholdings")
  async listPph21(
    @Req() req: Request,
    @Query("month") month?: string,
    @Query("type") type?: string,
    @Query("kind") kind?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listPph21Withholdings(db, ctx.companyId, { month, type, kind });
  }

  @Get("pph21-withholdings/:id")
  async getPph21(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return getPph21Withholding(db, ctx.companyId, id);
  }

  @Post("pph21-withholdings")
  async createPph21(
    @Req() req: Request,
    @Body()
    body: {
      date?: string; taxKind?: string; type?: string; counterpartName?: string; counterpartTin?: string;
      counterpartCountry?: string; counterpartAddress?: string; counterpartDob?: string | null;
      counterpartBirthCity?: string; counterpartPassport?: string; counterpartKitas?: string;
      counterpartReceiptNumber?: string; statusTaxExemption?: string; taxCertificate?: string;
      taxObjectCode?: string; taxObject?: string; grossAmount?: string | number;
      deemed?: string | number; rate?: string | number; documentType?: string;
      documentNumber?: string; documentDate?: string | null; contactId?: string | null;
      expenseAccountId?: string | null; revenueAccountId?: string | null;
      bankAccountId?: string; note?: string; branchId?: string | null;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return createPph21Withholding(db, ctx, body);
  }

  @Post("pph21-withholdings/:id/void")
  @HttpCode(200)
  async voidPph21(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return voidPph21Withholding(db, ctx, id);
  }

  @Get("reports/pph21-26-nonpegawai")
  async pph21Nonemployee(@Req() req: Request, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return pph21NonemployeeReturn(db, ctx.companyId, month);
  }

  @Get("reports/pph21-26-nonpegawai.csv")
  async pph21NonemployeeCsv(
    @Req() req: Request,
    @Res() res: Response,
    @Query("month") month?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const table = await pph21NonemployeeReturnCsv(db, ctx.companyId, month);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${table.filename}"`);
    res.status(200).send(toCsv(table.header, table.rows));
  }

  // ---- Coretax XML (BPPUXML/BPNRXML + ePPh 23/26) ----

  @Get("coretax-xml")
  async listCoretax(@Req() req: Request, @Query("kind") kind?: string, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    return listCoretaxExports(db, ctx.companyId, kind, month);
  }

  @Get("coretax-xml/preview")
  async previewCoretax(@Req() req: Request, @Query("kind") kind?: string, @Query("month") month?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    if (!kind || !month) throw new Error("kind and month required");
    const built = await buildCoretaxXml(db, ctx.companyId, kind, month);
    return { kind, month, xml: built.xml, recordCount: built.count };
  }

  @Post("coretax-xml/generate")
  async generateCoretax(
    @Req() req: Request,
    @Body() body: { kind?: string; month?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    if (!body?.kind || !body?.month) return { error: "kind and month required" };
    return generateCoretaxExport(db, ctx, body.kind, body.month);
  }

  @Post("coretax-xml/import")
  async importCoretax(
    @Req() req: Request,
    @Body() body: { xml?: string; filename?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return parseCoretaxXml(db, ctx, body ?? {});
  }

  @Get("coretax-xml/:id/download")
  async downloadCoretax(@Req() req: Request, @Param("id") id: string, @Res() res: Response) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    const row = await getCoretaxExportXml(db, ctx.companyId, id);
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${row.filename}"`);
    res.status(200).send(row.xml);
  }

  @Post("coretax-xml/:id/uploaded")
  @HttpCode(200)
  async markUploaded(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "tax");
    requireWrite(ctx);
    return markCoretaxUploaded(db, ctx, id);
  }
}
