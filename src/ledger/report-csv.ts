import type { Queryable } from "../db.js";
import { LedgerError } from "../ledger.js";
import {
  agingReceivable,
  agingChart,
  assetsByLocation,
  assetsByCategoryReport,
  fixedAssetChangesReport,
  fixedAssetJournalReport,
  fixedAssetDetailReport,
  fxGainLossReport,
  salesCheckinsReport,
  deliveryOrdersReport,
  deliveryOrdersDetailReport,
  deliveryStatusReport,
  itemTransfersReport,
  itemTransfersDetailReport,
  stockAdjustmentsReport,
  stockAdjustmentsDetailReport,
  stockCountSheetReport,
  bestSellingItemsReport,
  salesBySalespersonReport,
  receivableBySalespersonReport,
  inventoryAccountCheck,
  unbilledPurchaseCheck,
  itemTransferCheck,
  installmentScheduleReport,
  balanceSheet,
  balanceSheetMulti,
  cashFlow,
  cashFlowDetail,
  chartReport,
  cashFlowIndirect,
  cogsReport,
  grossProfitByItem,
  grossProfitByCategory,
  salesByBrand,
  salesMatrix,
  umkmFinalTaxReport,
  expenseDetailReport,
  projectJournalsReport,
  projectSummaryReport,
  priceAdjustmentReport,
  netWorthChart,
  salesVsProfit,
  incomeStatement,
  profitAfterTax,
  projectProfitLoss,
  purchasesBySupplier,
  unprocessedDeliveryQty,
  unprocessedSalesOrders,
  unprocessedPurchaseOrders,
  unprocessedPurchaseQty,
  goodsReceiptsReport,
  goodsReceiptsDetail,
  salesInvoicesReport,
  salesInvoicesDetail,
  purchaseInvoicesReport,
  purchaseInvoicesDetail,
  paymentOrdersReport,
  paymentOrdersDetail,
  salesOrdersReport,
  salesOrdersDetail,
  purchaseReturnsReport,
  purchaseReturnsDetail,
  purchaseReturnsByItem,
  purchaseRequisitionsReport,
  purchaseRequisitionsDetail,
  purchaseRequisitionsUnprocessed,
  salesUnprocessedDocuments,
  salesUnprocessedByCustomer,
  salesUnprocessedByItem,
  salesProcessHistory,
  purchaseProcessHistory,
  itemBundlesReport,
  purchasesBySupplierDetail,
  purchasesByItem,
  purchasePriceHistory,
  purchasesByExpense,
  incomeStatementMulti,
  optDate,
  productionCost,
  productionSummary,
  pph23PaymentReport,
  salesByCustomer,
  salesDetailByCustomer,
  salesDetailByItem,
  salesShare,
  salesMonthlyChart,
  trialBalance,
} from "./reports.service.js";
import { finishedGoodsDetailReport, finishedGoodsReport, materialIssueDetailReport, materialIssueReport, overheadAllocationReport, standardCostReport, wipMaterialReport, workOrderJournalsReport, workOrderStagesReport } from "./manufacturing.service.js";
import {
  accountLedger,
  apLedger,
  arLedger,
  bankHistory,
  cashFlowMulti,
  downPaymentCard,
  equityChanges,
  paymentsReceipts,
  periodComparison,
  retainedEarnings,
  returnsByItem,
} from "./finance-reports.service.js";
import { bankLoanReport } from "./bank-loan.service.js";
import {
  projectProgressReport,
  projectSurveysReport,
  projectSurveyDetailReport,
  projectMaterialsReport,
  projectMaterialsDetailReport,
} from "./contractor.service.js";
import { orderWorkReport, orderWorkMaterialsReport, orderWorkCompletionReport } from "./inventory-extras.service.js";
import { budgetVsActualByDimension, profitLossByDimensionComparison, profitLossByDimensionTrend } from "./dimension-reports.service.js";

type Cell = string | number | null | undefined;
type Table = { filename: string; header: string[]; rows: Cell[][] };

function esc(v: Cell): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: Cell[][]): string {
  return [header, ...rows].map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n";
}

function suffix(parts: (string | null | undefined)[]): string {
  return parts.filter(Boolean).map((p) => `-${p}`).join("");
}

export async function buildReportCsv(
  db: Queryable,
  companyId: string,
  report: string | undefined,
  q: {
    asOf?: string;
    from?: string;
    to?: string;
    itemId?: string;
    granularity?: string;
    rows?: string;
    customer?: string;
    supplier?: string;
    kind?: string;
    type?: string;
    status?: string;
    bankAccountId?: string;
    month?: string;
    accountId?: string;
    branchId?: string;
    departmentId?: string;
    projectId?: string;
    project?: string;
    salesCategoryId?: string;
    year?: string;
    groupBy?: string;
    woId?: string;
    bomId?: string;
    assetId?: string;
    processType?: string;
    currency?: string;
    sales?: string;
    salesperson?: string;
    surveyId?: string;
    warehouse?: string;
    item?: string;
    category?: string;
    includeZero?: string;
    limit?: string;
    sort?: string;
    account?: string;
    source?: string;
    dimension?: string;
    period?: string;
    dimensionId?: string;
    compareFrom?: string;
    compareTo?: string;
  },
): Promise<Table> {
  const asOf = optDate(q.asOf);
  const from = optDate(q.from);
  const to = optDate(q.to);
  const period = { from, to };
  const filters = {
    branchId: q.branchId,
    departmentId: q.departmentId,
    projectId: q.projectId,
  };
  const rangeTag = `${(q.from ?? "").replace(/-/g, "")}-${(q.to ?? "").replace(/-/g, "")}`;

  switch (report) {
    case "trial-balance": {
      const r = await trialBalance(db, companyId, q.asOf);
      return {
        filename: `trial-balance${suffix([asOf])}.csv`,
        header: ["Kode Akun", "Nama Akun", "Tipe", "Debit", "Kredit", "Saldo"],
        rows: r.lines.map((l) => [l.code, l.name, l.type, l.debit, l.credit, l.balance]),
      };
    }
    case "balance-sheet": {
      const r = await balanceSheet(db, companyId, q.asOf);
      const rows: Cell[][] = [];
      for (const [type, lines] of Object.entries(r.lines)) {
        for (const l of lines) rows.push([type, l.code, l.name, l.balance]);
      }
      rows.push(["TOTAL", "", "Aset", r.assets]);
      rows.push(["TOTAL", "", "Liabilitas", r.liabilities]);
      rows.push(["TOTAL", "", "Ekuitas", r.equity]);
      rows.push(["TOTAL", "", "Laba Ditahan", r.retainedEarnings]);
      rows.push(["TOTAL", "", "Total Liabilitas dan Ekuitas", r.totalLiabilitiesEquity]);
      return {
        filename: `balance-sheet${suffix([asOf])}.csv`,
        header: ["Kelompok", "Kode Akun", "Nama Akun", "Saldo"],
        rows,
      };
    }
    case "income-statement": {
      const r = await incomeStatement(db, companyId, q.from, q.to);
      const rows: Cell[][] = [];
      for (const [type, lines] of Object.entries(r.lines)) {
        for (const l of lines) rows.push([type, l.code, l.name, l.balance]);
      }
      rows.push(["TOTAL", "", "Pendapatan", r.revenue]);
      rows.push(["TOTAL", "", "Beban", r.expense]);
      rows.push(["TOTAL", "", "Laba Bersih", r.netIncome]);
      return {
        filename: `income-statement${suffix([from, to])}.csv`,
        header: ["Kelompok", "Kode Akun", "Nama Akun", "Saldo"],
        rows,
      };
    }
    case "income-statement-multi": {
      const r = await incomeStatementMulti(db, companyId, q.from, q.to, q.granularity, filters);
      const labels = r.columns.map((c) => c.label);
      const rows: Cell[][] = r.lines.map((l) => [
        l.type,
        l.code,
        l.name,
        ...r.columns.map((c) => l.values[c.key]),
        l.total,
      ]);
      const totalRow = (label: string, t: { values: Record<string, string>; total: string }) => [
        "TOTAL",
        "",
        label,
        ...r.columns.map((c) => t.values[c.key]),
        t.total,
      ];
      rows.push(totalRow("Pendapatan", r.totals.revenue));
      rows.push(totalRow("Beban", r.totals.expense));
      rows.push(totalRow("Laba Bersih", r.totals.netIncome));
      return {
        filename: `income-statement-multi-${rangeTag}.csv`,
        header: ["Tipe", "Kode Akun", "Nama Akun", ...labels, "Total"],
        rows,
      };
    }
    case "balance-sheet-multi": {
      const r = await balanceSheetMulti(db, companyId, q.from, q.to, q.granularity, filters);
      const labels = r.columns.map((c) => c.label);
      const rows: Cell[][] = [];
      for (const type of ["ASSET", "LIABILITY", "EQUITY"] as const) {
        for (const l of r.sections[type].lines) {
          rows.push([type, l.code, l.name, ...r.columns.map((c) => l.values[c.key])]);
        }
      }
      const totalRow = (label: string, t: { values: Record<string, string> }) => [
        "TOTAL",
        "",
        label,
        ...r.columns.map((c) => t.values[c.key]),
      ];
      rows.push(totalRow("Aset", r.totals.assets));
      rows.push(totalRow("Liabilitas", r.totals.liabilities));
      rows.push(totalRow("Ekuitas", r.totals.equity));
      rows.push(totalRow("Laba Ditahan", r.totals.retainedEarnings));
      rows.push(totalRow("Total Liabilitas & Ekuitas", r.totals.totalLiabilitiesEquity));
      rows.push(totalRow("Harta Bersih", r.totals.netWorth));
      return {
        filename: `balance-sheet-multi-${rangeTag}.csv`,
        header: ["Kelompok", "Kode Akun", "Nama Akun", ...labels],
        rows,
      };
    }
    case "chart": {
      const r = await chartReport(db, companyId, q.from, q.to, q.granularity, filters);
      return {
        filename: `chart-${rangeTag}.csv`,
        header: ["Periode", "Pendapatan", "Beban", "Laba Bersih", "Harta Bersih"],
        rows: r.labels.map((label, i) => [
          label,
          r.series.revenue[i],
          r.series.expense[i],
          r.series.netIncome[i],
          r.series.netWorth[i],
        ]),
      };
    }
    case "net-worth-chart": {
      const r = await netWorthChart(db, companyId, q.from, q.to, q.granularity);
      return {
        filename: `net-worth-chart-${rangeTag}.csv`,
        header: ["Periode", "Aset", "Liabilitas", "Harta Bersih", "Perubahan"],
        rows: r.points.map((x) => [x.label, x.assets, x.liabilities, x.netWorth, x.delta]),
      };
    }
    case "sales-vs-profit": {
      const r = await salesVsProfit(db, companyId, q.from, q.to);
      const rows: Cell[][] = [
        ["Faktur Penjualan (subtotal)", r.invoices.subtotal],
        ["Retur Penjualan (subtotal)", r.returns.subtotal],
        ["Penjualan Bersih", r.netSales],
        ["Pendapatan di Laba Rugi", r.revenue],
        ["Selisih Penjualan vs Laba Rugi", r.salesVsProfit],
        ["Total Beban", r.expense],
        ["Laba Bersih", r.netIncome],
      ];
      return {
        filename: `sales-vs-profit-${rangeTag}.csv`,
        header: ["Komponen", "Jumlah"],
        rows,
      };
    }
    case "sales-detail-by-customer": {
      const r = await salesDetailByCustomer(db, companyId, q.from, q.to, q.customer);
      return {
        filename: `rincian-penjualan-pelanggan${suffix([from, to, q.customer])}.csv`,
        header: ["Pelanggan", "No Faktur", "Tanggal", "Kode Barang", "Nama Barang", "Deskripsi", "Qty", "Harga Satuan", "Diskon", "Jumlah"],
        rows: r.rows.map((x) => [x.customer, x.invoiceNumber, x.date, x.itemCode, x.itemName, x.description, x.qty, x.unitPrice, x.discount, x.amount]),
      };
    }
    case "sales-detail-by-item": {
      const r = await salesDetailByItem(db, companyId, q.from, q.to, q.itemId);
      return {
        filename: `rincian-penjualan-barang${suffix([from, to])}.csv`,
        header: ["Kode Barang", "Nama Barang", "No Faktur", "Tanggal", "Pelanggan", "Deskripsi", "Qty", "Harga Satuan", "Diskon", "Jumlah"],
        rows: r.rows.map((x) => [x.itemCode, x.itemName, x.invoiceNumber, x.date, x.customer, x.description, x.qty, x.unitPrice, x.discount, x.amount]),
      };
    }
    case "sales-share": {
      const groupBy = (q.groupBy ?? "customer").trim().toLowerCase();
      const r = await salesShare(db, companyId, q.from, q.to, groupBy);
      return {
        filename: `porsi-penjualan-${groupBy === "item" ? "barang" : "pelanggan"}${suffix([from, to])}.csv`,
        header: ["Peringkat", "Kode", "Nama", "Faktur", "Qty", "Nilai", "Persen", "Kumulatif"],
        rows: r.rows.map((x) => [x.rank, x.itemCode, x.name, x.invoices, x.qty, x.amount, x.percent ?? "", x.cumulative ?? ""]),
      };
    }
    case "sales-chart": {
      const r = await salesMonthlyChart(db, companyId, q.year, q.from, q.to);
      return {
        filename: `grafik-penjualan-bulanan-${r.year}.csv`,
        header: ["Bulan", "Faktur", "Qty", "Nilai", "Persen"],
        rows: r.months.map((m) => [m.label, m.invoices, m.qty, m.amount, m.percent ?? ""]),
      };
    }
    case "aging-receivable-chart":
    case "aging-payable-chart": {
      if (!q.asOf) throw new LedgerError("asOf required", 400);
      const kind = report === "aging-payable-chart" ? "PAYABLE" : "RECEIVABLE";
      const r = await agingChart(db, companyId, kind, q.asOf);
      const rows: Cell[][] = [];
      for (const b of r.buckets) rows.push(["BUCKET", r.kind, b.label, b.amount, b.percent, b.invoices, ""]);
      for (const p of r.parties) rows.push(["PARTY", r.kind, p.name, p.total, p.percent, p.invoices, ""]);
      return {
        filename: `aging-${kind.toLowerCase()}${suffix([asOf])}.csv`,
        header: ["Jenis", "Arah", "Label", "Nilai", "Persen", "Jumlah Faktur", ""],
        rows,
      };
    }
    case "aging-receivable": {
      if (!q.asOf) throw new LedgerError("asOf required", 400);
      const r = await agingReceivable(db, companyId, q.asOf);
      return {
        filename: `aging-receivable${suffix([asOf])}.csv`,
        header: ["Nomor Invoice", "Pelanggan", "Tanggal", "Jatuh Tempo", "Piutang", "Dibayar", "Sisa", "Hari", "Bucket"],
        rows: r.rows.map((x) => [x.number, x.customer_name, x.date, x.due_date, x.receivable, x.paid, x.outstanding, x.days, x.bucket]),
      };
    }
    case "cash-flow": {
      const r = await cashFlow(db, companyId, q.from, q.to);
      if (!from || !to) throw new LedgerError("from required", 400);
      const rows: Cell[][] = [
        ["Saldo Awal", r.opening],
        ["Arus Kas Operasi Masuk", r.operating.in],
        ["Arus Kas Operasi Keluar", r.operating.out],
        ["Arus Kas Operasi Bersih", r.operating.net],
        ["Arus Kas Investasi Masuk", r.investing.in],
        ["Arus Kas Investasi Keluar", r.investing.out],
        ["Arus Kas Investasi Bersih", r.investing.net],
        ["Arus Kas Pendanaan Masuk", r.financing.in],
        ["Arus Kas Pendanaan Keluar", r.financing.out],
        ["Arus Kas Pendanaan Bersih", r.financing.net],
        ["Perubahan Bersih", r.net_change],
        ["Saldo Akhir", r.closing],
      ];
      return {
        filename: `cash-flow${suffix([from, to])}.csv`,
        header: ["Komponen", "Jumlah"],
        rows,
      };
    }
    case "cash-flow-detail": {
      const r = await cashFlowDetail(db, companyId, q.from, q.to);
      const rows: Cell[][] = [];
      for (const cat of ["operating", "investing", "financing"] as const) {
        const c = r.categories[cat];
        rows.push([cat, "TOTAL", c.in, c.out, c.net, ""]);
        for (const i of c.items) rows.push([cat, `${i.accountCode} ${i.accountName}`.trim(), i.in, i.out, i.net, i.journals]);
      }
      return {
        filename: `cash-flow-detail${suffix([from, to])}.csv`,
        header: ["Kategori", "Akun", "Masuk", "Keluar", "Bersih", "Jumlah Transaksi"],
        rows,
      };
    }
    case "cash-flow-indirect": {
      const r = await cashFlowIndirect(db, companyId, q.from, q.to);
      const rows: Cell[][] = [
        ["Saldo Awal", r.opening],
        ["Laba Bersih", r.netProfit],
        ...r.adjustments.map((a) => [`Penyesuaian: ${a.accountCode} ${a.accountName}`.trim(), a.amount]),
        ["Total Penyesuaian", r.totalAdjustments],
        ...r.workingCapital.map((w) => [`Perubahan Modal Kerja: ${w.accountCode} ${w.accountName}`.trim(), w.amount]),
        ["Total Perubahan Modal Kerja", r.totalWorkingCapital],
        ["Arus Kas Operasi", r.operatingCash],
        ["Arus Kas Investasi", r.investing.net],
        ["Arus Kas Pendanaan", r.financing.net],
        ["Perubahan Bersih", r.netChange],
        ["Saldo Akhir", r.closing],
      ];
      return {
        filename: `cash-flow-indirect${suffix([from, to])}.csv`,
        header: ["Komponen", "Jumlah"],
        rows,
      };
    }
    case "cogs": {
      const r = await cogsReport(db, companyId, q.from, q.to);
      return {
        filename: `cogs${suffix([from, to])}.csv`,
        header: ["Komponen", "Jumlah"],
        rows: [
          ["Persediaan Awal", r.openingInventory],
          ["Pembelian", r.purchases],
          ["Persediaan Akhir", r.closingInventory],
          ["Harga Pokok Penjualan", r.cogs],
          ["HPP Formula", r.cogsFormula],
          ["Penyesuaian", r.adjustments],
          ["Pendapatan", r.revenue],
          ["Laba Kotor", r.grossProfit],
          ["Margin Kotor (%)", r.grossMarginPct],
          ["Pemakaian Aktual", r.actualUsage],
        ],
      };
    }
    case "gross-profit-by-item": {
      const r = await grossProfitByItem(db, companyId, q.from, q.to);
      return {
        filename: `gross-profit-by-item${suffix([from, to])}.csv`,
        header: ["Kode Item", "Nama Item", "Qty Terjual", "Pendapatan", "HPP", "Laba Kotor", "Margin (%)"],
        rows: r.rows.map((x) => [x.code, x.name, x.qtySold, x.revenue, x.cogs, x.grossProfit, x.grossMarginPct]),
      };
    }
    case "sales-by-customer": {
      const r = await salesByCustomer(db, companyId, q.from, q.to);
      return {
        filename: `sales-by-customer${suffix([from, to])}.csv`,
        header: ["Pelanggan", "Jumlah Invoice", "Bruto", "Pajak", "Total"],
        rows: r.rows.map((x) => [x.customer_name, x.invoices, x.gross, x.tax, x.total]),
      };
    }
    case "assets-by-location": {
      const r = await assetsByLocation(db, companyId);
      return {
        filename: `assets-by-location.csv`,
        header: ["Lokasi", "Jumlah Aset", "Harga Perolehan", "Akumulasi Penyusutan", "Nilai Buku"],
        rows: r.rows.map((x) => [x.location, x.count, x.cost, x.accumulatedDepreciation, x.bookValue]),
      };
    }
    case "assets-by-category": {
      const r = await assetsByCategoryReport(db, companyId, q.year);
      const rows: Cell[][] = r.rows.map((x) => [
        x.categoryName, x.assetType, String(x.assetCount), x.cost, x.percent,
        x.accumulatedDepreciation, x.bookValue, x.yearDepreciation,
      ]);
      rows.push([
        "Jumlah", "", String(r.totals.assets), r.totals.cost, "",
        r.totals.accumulatedDepreciation, r.totals.bookValue, r.totals.yearDepreciation,
      ]);
      return {
        filename: `assets-by-category-${r.year}.csv`,
        header: ["Kategori", "Tipe", "Jumlah Aset", "Harga Perolehan", "Persen", "Akumulasi Penyusutan", "Nilai Buku", `Penyusutan ${r.year}`],
        rows,
      };
    }
    case "installment-schedule": {
      const r = await installmentScheduleReport(db, companyId, asOf, q.customer);
      return {
        filename: `installment-schedule${suffix([asOf, q.customer])}.csv`,
        header: ["Nomor Faktur", "Tanggal Faktur", "Pelanggan", "Syarat Pembayaran", "Termin", "Persen", "Hari", "Jatuh Tempo", "Nilai", "Terbayar", "Sisa", "Status"],
        rows: r.rows.map((x) => [
          x.number, x.invoiceDate, x.customer, x.term, String(x.installmentNo), x.percent, String(x.days),
          x.dueDate, x.amount, x.paid, x.outstanding, x.status,
        ]),
      };
    }
    case "fixed-asset-changes": {
      const r = await fixedAssetChangesReport(db, companyId, q.assetId, q.from, q.to);
      const rows: Cell[][] = r.rows.map((x) => [
        String(x.assetNumber), String(x.assetName), String(x.categoryName), String(x.date),
        String(x.type), String(x.description), String(x.amount), String(x.bookValue),
      ]);
      rows.push(["Jumlah", "", "", "", "", String(r.totals.events), "", r.totals.closingBookValue]);
      return {
        filename: `fixed-asset-changes${suffix([q.from, q.to])}.csv`,
        header: ["Nomor Aset", "Nama Aset", "Kategori", "Tanggal", "Jenis", "Keterangan", "Nilai", "Nilai Buku"],
        rows,
      };
    }
    case "fixed-asset-journal": {
      const r = await fixedAssetJournalReport(db, companyId, q.assetId, q.from, q.to);
      const rows: Cell[][] = r.rows.map((x) => [
        x.journalNumber, x.date, x.kind, x.assetNumber, x.assets.map((a) => a.name).join(", "),
        x.memo, x.debit, x.credit, String(x.lines), x.status,
      ]);
      rows.push(["Jumlah", "", "", "", "", String(r.totals.journals), r.totals.debit, r.totals.credit, String(r.totals.lines), ""]);
      return {
        filename: `fixed-asset-journal${suffix([q.from, q.to])}.csv`,
        header: ["Nomor Jurnal", "Tanggal", "Jenis", "Nomor Aset", "Nama Aset", "Keterangan", "Debit", "Kredit", "Baris", "Status"],
        rows,
      };
    }
    case "fixed-asset-detail": {
      const r = await fixedAssetDetailReport(db, companyId, asOf);
      const rows: Cell[][] = r.rows.map((x) => [
        x.number, x.name, x.categoryName, x.location, x.acquisitionDate, x.method,
        String(x.usefulLifeMonths), String(x.monthsDepreciated),
        x.initialCost, x.adjustmentTotal, x.totalCost, x.salvageValue,
        x.accumulatedDepreciation, x.bookValue, x.status,
      ]);
      rows.push([
        "", "Jumlah", "", "", "", "", "", "",
        r.totals.initialCost, r.totals.adjustmentTotal, r.totals.totalCost, "",
        r.totals.accumulatedDepreciation, r.totals.bookValue, "",
      ]);
      return {
        filename: `fixed-asset-detail${suffix([asOf])}.csv`,
        header: ["Nomor", "Nama", "Kategori", "Lokasi", "Tanggal Perolehan", "Metode", "Umur (Bulan)", "Bulan Disusutkan", "Harga Perolehan", "Penyesuaian Biaya", "Total Biaya", "Nilai Residu", "Akumulasi Penyusutan", "Nilai Buku", "Status"],
        rows,
      };
    }
    case "pph23-payments": {
      const r = await pph23PaymentReport(db, companyId, q.month || (q.from ? q.from.slice(0, 7) : undefined), q.type);
      const rows: Cell[][] = r.rows.map((x) => [
        r.month, x.number, x.date, x.counterpartName, x.npwp, x.taxObject, x.baseAmount, x.rate, x.amount,
      ]);
      rows.push(["Jumlah", "", "", "", "", "", r.totals.baseAmount, "", r.totals.amount]);
      return {
        filename: `pph23-${r.type === "SALES" ? "penjualan" : "pembelian"}-${r.month}.csv`,
        header: ["Masa Pajak", "Nomor", "Tanggal", "Lawan", "NPWP", "Objek Pajak", "Dasar Pemotongan", "Tarif %", "PPh 23"],
        rows,
      };
    }
    case "manufacturing-overhead": {
      const r = await overheadAllocationReport(db, companyId, q.from, q.to, q.woId, q.kind);
      return {
        filename: `alokasi-overhead-manufaktur${suffix([from, to])}.csv`,
        header: ["No Alokasi", "Tanggal", "No Perintah Kerja", "Kode Barang", "Nama Barang", "Jenis", "Pemasok", "Akun Kredit", "Nilai", "Memo"],
        rows: r.rows.map((x) => [x.number, x.date, x.woNumber, x.itemCode, x.itemName, x.kind, x.vendorName, `${x.accountCode} ${x.accountName}`.trim(), x.amount, x.memo]),
      };
    }
    case "sales-checkins": {
      const r = await salesCheckinsReport(db, companyId, q.from, q.to, q.sales);
      const rows: Cell[][] = r.rows.map((x) => [
        x.salesName, x.checkedAt, x.customerName, x.branch, x.contactName,
        x.transactions, x.amount, x.note,
      ]);
      rows.push(["Jumlah", "", "", "", "", r.totals.transactions, r.totals.amount, `${r.totals.checkins} check-in`]);
      return {
        filename: `check-in-per-karyawan${suffix([from, to])}.csv`,
        header: ["Karyawan", "Waktu Check In", "Pelanggan", "Cabang", "Kontak", "Jumlah Transaksi", "Nilai Transaksi", "Catatan"],
        rows,
      };
    }
    case "fx-gain-loss": {
      const r = await fxGainLossReport(db, companyId, q.from, q.to, q.asOf, q.currency);
      const rows: Cell[][] = r.rows.map((x) => [
        x.kind, x.date, x.document, x.reference, x.currency, x.foreignAmount,
        x.initialRate, x.finalRate, x.baseAmount, x.revaluedAmount, x.gainLoss,
      ]);
      rows.push(["Jumlah", "", "", "Terealisasi", "", "", "", "", "", "", r.realized.totals.net]);
      rows.push(["Jumlah", "", "", "Tidak Terealisasi", "", "", "", "", "", "", r.unrealized.totals.net]);
      return {
        filename: `laba-rugi-selisih-kurs${suffix([from, to])}.csv`,
        header: ["Jenis", "Tanggal", "Nomor", "Referensi", "Mata Uang", "Nilai Valas", "Kurs Awal", "Kurs Akhir", "Nilai Dasar", "Nilai Revaluasi", "Laba/Rugi"],
        rows,
      };
    }
    case "work-order-stages": {
      const r = await workOrderStagesReport(db, companyId, q.from, q.to, q.woId, q.status, q.processType);
      return {
        filename: `tahapan-perintah-kerja${suffix([from, to])}.csv`,
        header: ["No Perintah Kerja", "Tanggal WO", "Kode Barang Jadi", "Nama Barang Jadi", "Urutan", "Tahap", "Jenis", "Pemasok Subkon", "Status", "Mulai", "Selesai", "Biaya", "Memo"],
        rows: r.rows.map((x) => [x.woNumber, x.woDate, x.itemCode, x.itemName, String(x.sequence), x.name, x.processType, x.supplierName, x.status, x.startDate ?? "", x.endDate ?? "", x.cost, x.memo]),
      };
    }
    case "work-order-journals": {
      const r = await workOrderJournalsReport(db, companyId, q.from, q.to, q.woId);
      const rows: Cell[][] = r.rows.map((x) => [
        x.woNumber, x.fgCode, x.fgName, x.docType, x.docNumber, x.docDate,
        x.journalNumber, x.journalDate, x.accountCode, x.accountName, x.memo, x.debit, x.credit,
      ]);
      rows.push(["TOTAL", "", "", "", "", "", "", "", "", "", "", r.totals.debit, r.totals.credit]);
      return {
        filename: `jurnal-perintah-kerja${suffix([q.from?.replace(/-/g, ""), q.to?.replace(/-/g, "")])}.csv`,
        header: ["No. WO", "Kode Item", "Nama Item", "Jenis Dokumen", "No. Dokumen", "Tgl Dokumen", "No. Jurnal", "Tgl Jurnal", "Kode Akun", "Nama Akun", "Memo", "Debit", "Kredit"],
        rows,
      };
    }
    case "standard-cost": {
      const r = await standardCostReport(db, companyId, q.bomId);
      return {
        filename: "standar-biaya-produksi.csv",
        header: ["No BOM", "Kode Barang Jadi", "Nama Barang Jadi", "Kode Bahan", "Nama Bahan", "Satuan", "Qty BOM", "Qty per Unit", "Harga Satuan", "Nilai Standar"],
        rows: r.rows.map((x) => [x.bomNumber, x.itemCode, x.itemName, x.materialCode, x.materialName, x.unit, x.qty, x.qtyPerUnit, x.unitPrice, x.amount]),
      };
    }
    case "material-issues": {
      const r = await materialIssueReport(db, companyId, q.from, q.to, q.woId, q.item, q.warehouse);
      return {
        filename: `daftar-pengambilan-bahan${suffix([from, to, q.warehouse, q.item])}.csv`,
        header: ["Nomor", "Tanggal", "No Perintah Kerja", "Kode Barang Jadi", "Nama Barang Jadi", "Gudang", "Baris", "Qty", "Nilai", "Memo"],
        rows: r.rows.map((x) => [x.number, x.date, x.woNumber, x.fgCode, x.fgName, x.warehouse, x.lines, x.qty, x.amount, x.memo]),
      };
    }
    case "material-issues-detail": {
      const r = await materialIssueDetailReport(db, companyId, q.from, q.to, q.item, q.warehouse);
      return {
        filename: `rincian-pengambilan-bahan${suffix([from, to, q.warehouse, q.item])}.csv`,
        header: ["Bulan", "Kode Bahan", "Nama Bahan", "Jumlah Pengambilan", "Qty", "Nilai"],
        rows: r.rows.map((x) => [x.month, x.itemCode, x.itemName, x.issues, x.qty, x.amount]),
      };
    }
    case "finished-goods": {
      const r = await finishedGoodsReport(db, companyId, q.from, q.to, q.woId, q.item, q.warehouse);
      return {
        filename: `daftar-penyelesaian-barang-jadi${suffix([from, to, q.warehouse, q.item])}.csv`,
        header: ["Nomor", "Tanggal", "No Perintah Kerja", "Kode Barang Jadi", "Nama Barang Jadi", "Gudang", "Qty", "HPP Satuan", "Nilai", "Memo"],
        rows: r.rows.map((x) => [x.number, x.date, x.woNumber, x.fgCode, x.fgName, x.warehouse, x.qty, x.unitCost, x.amount, x.memo]),
      };
    }
    case "finished-goods-detail": {
      const r = await finishedGoodsDetailReport(db, companyId, q.from, q.to, q.item, q.warehouse);
      return {
        filename: `rincian-penyelesaian-barang-jadi${suffix([from, to, q.warehouse, q.item])}.csv`,
        header: ["Bulan", "Kode Barang Jadi", "Nama Barang Jadi", "Jumlah Penyelesaian", "Qty", "Nilai"],
        rows: r.rows.map((x) => [x.month, x.itemCode, x.itemName, x.receipts, x.qty, x.amount]),
      };
    }
    case "wip-materials": {
      const r = await wipMaterialReport(db, companyId, q.from, q.to, q.woId);
      return {
        filename: `bahan-dalam-proses${suffix([from, to])}.csv`,
        header: ["No Perintah Kerja", "Tanggal WO", "Kode Barang Jadi", "Nama Barang Jadi", "No Pengambilan", "Tanggal Ambil", "Kode Bahan", "Nama Bahan", "Qty", "Nilai"],
        rows: r.rows.map((x) => [x.woNumber, x.woDate, x.itemCode, x.itemName, x.issueNumber, x.issueDate, x.materialCode, x.materialName, x.qty, x.amount]),
      };
    }
    case "production-cost": {
      const r = await productionCost(db, companyId, q.from, q.to, q.itemId);
      return {
        filename: `production-cost${suffix([from, to])}.csv`,
        header: ["Nomor WO", "Tanggal", "Status", "Kode Item", "Nama Item", "Qty", "Qty Diterima", "Biaya Material", "Biaya Alokasi", "Total Biaya", "Biaya Satuan", "Qty Jadi", "Selisih"],
        rows: r.rows.map((x) => [x.number, x.date, x.status, x.itemCode, x.itemName, x.qty, x.receivedQty, x.materialCost, x.allocatedCost, x.totalCost, x.unitCost, x.finishedQty, x.varianceAmount]),
      };
    }
    case "production-summary": {
      const r = await productionSummary(db, companyId, q.from, q.to);
      return {
        filename: `production-summary${suffix([from, to])}.csv`,
        header: ["Kode Item", "Nama Item", "Jumlah WO", "Qty Rencana", "Qty Produksi", "Total Biaya", "Biaya Satuan"],
        rows: r.rows.map((x) => [x.code, x.name, x.woCount, x.qtyPlanned, x.qtyProduced, x.totalCost, x.unitCost]),
      };
    }
    case "purchases-by-supplier": {
      const r = await purchasesBySupplier(db, companyId, q.from, q.to);
      return {
        filename: `purchases-by-supplier${suffix([from, to])}.csv`,
        header: ["Pemasok", "Jumlah Faktur", "Total", "Pajak", "Grand Total"],
        rows: r.rows.map((x) => [x.supplier, x.invoices, x.total, x.tax, x.grandTotal]),
      };
    }
    case "purchases-by-supplier-detail": {
      const r = await purchasesBySupplierDetail(db, companyId, q.from, q.to, q.supplier);
      return {
        filename: `purchases-by-supplier-detail${suffix([from, to])}.csv`,
        header: ["Pemasok", "Nomor Faktur", "Tanggal", "Status", "No PO", "Kode Item", "Nama Item", "Akun", "Qty", "Harga Satuan", "Jumlah"],
        rows: r.rows.map((x) => [x.supplier, x.invoiceNumber, x.dateDisplay, x.status, x.poNumber, x.itemCode, x.itemName, x.accountName, x.qty, x.unitPrice, x.amount]),
      };
    }
    case "purchases-by-item": {
      const r = await purchasesByItem(db, companyId, q.from, q.to, q.itemId);
      return {
        filename: `purchases-by-item${suffix([from, to])}.csv`,
        header: ["Kode Item", "Nama Item", "Jumlah Faktur", "Jumlah Baris", "Qty", "Harga Rata-rata", "Total"],
        rows: r.rows.map((x) => [x.itemCode, x.itemName, x.invoices, x.lines, x.qty, x.unitPrice, x.amount]),
      };
    }
    case "purchase-price-history": {
      const r = await purchasePriceHistory(db, companyId, q.from, q.to, q.itemId);
      return {
        filename: `purchase-price-history${suffix([from, to])}.csv`,
        header: ["Kode Item", "Nama Item", "Tanggal", "Nomor Faktur", "Pemasok", "Qty", "Harga Satuan", "Harga Sebelumnya", "Selisih Harga", "Perubahan (%)", "Status"],
        rows: r.rows.map((x) => [
          x.itemCode, x.itemName, x.dateDisplay, x.invoiceNumber, x.supplier, x.qty,
          x.unitPrice, x.previousPrice ?? "", x.priceChange ?? "", x.changePercent ?? "",
          x.isChanged ? "BERUBAH" : "TETAP",
        ]),
      };
    }
    case "purchases-by-expense": {
      const r = await purchasesByExpense(db, companyId, q.from, q.to);
      return {
        filename: `purchases-by-expense${suffix([from, to])}.csv`,
        header: ["Kode Akun", "Nama Akun", "Jumlah Faktur", "Jumlah Baris", "Qty", "Total"],
        rows: r.rows.map((x) => [x.accountCode, x.accountName, x.invoices, x.lines, x.qty, x.amount]),
      };
    }
    case "gross-profit-by-category": {
      const r = await grossProfitByCategory(db, companyId, q.from, q.to);
      return {
        filename: `gross-profit-by-category${suffix([from, to])}.csv`,
        header: ["Kategori", "Qty Terjual", "Pendapatan", "HPP", "Laba Kotor", "Margin (%)"],
        rows: r.rows.map((x) => [x.categoryName, x.qtySold, x.revenue, x.cogs, x.grossProfit, x.grossMarginPct]),
      };
    }
    case "sales-by-brand": {
      const r = await salesByBrand(db, companyId, q.from, q.to);
      return {
        filename: `sales-by-brand${suffix([from, to])}.csv`,
        header: ["Merek", "Qty Terjual", "Pendapatan", "HPP", "Laba Kotor", "Margin (%)", "Porsi (%)"],
        rows: r.rows.map((x) => [x.brandName, x.qtySold, x.revenue, x.cogs, x.grossProfit, x.grossMarginPct, x.sharePct]),
      };
    }
    case "sales-matrix": {
      const r = await salesMatrix(db, companyId, q.from, q.to, q.rows);
      return {
        filename: `sales-matrix-${r.rowDimension}${suffix([from, to])}.csv`,
        header: [
          r.rowDimension === "customer" ? "Pelanggan" : "Barang",
          ...r.columns.map((c) => c.label),
          "Total Qty",
          "Total Nilai",
        ],
        rows: r.rows.map((x) => [
          x.label,
          ...r.columns.map((c) => x.cells[c.key]?.amount ?? "0.0000"),
          x.qty,
          x.amount,
        ]),
      };
    }
    case "expense-detail": {
      const r = await expenseDetailReport(db, companyId, q.from, q.to, q.account, q.source);
      return {
        filename: `rincian-beban${suffix([from, to, r.account, r.source])}.csv`,
        header: ["Tanggal", "No. Jurnal", "Sumber", "Kode Akun", "Nama Akun", "Memo", "Debit", "Kredit", "Beban"],
        rows: [
          ...r.rows.map((x: any) => [x.date, x.journalNumber, x.source, x.accountCode, x.accountName, x.memo, x.debit, x.credit, x.amount]),
          ["TOTAL", "", "", "", "", "", r.totals.debit, r.totals.credit, r.totals.amount],
        ],
      };
    }
    case "project-journals": {
      const r = await projectJournalsReport(db, companyId, q.from, q.to, q.project, q.projectId);
      return {
        filename: `jurnal-proyek${suffix([from, to, r.project])}.csv`,
        header: ["Proyek", "Tanggal", "No. Jurnal", "Sumber", "Kode Akun", "Nama Akun", "Jenis Akun", "Memo", "Debit", "Kredit"],
        rows: [
          ...r.rows.map((x: any) => [x.projectName, x.date, x.journalNumber, x.source, x.accountCode, x.accountName, x.accountType, x.memo, x.debit, x.credit]),
          ["TOTAL", "", "", "", "", "", "", "", r.totals.debit, r.totals.credit],
        ],
      };
    }
    case "project-summary": {
      const r = await projectSummaryReport(db, companyId, q.from, q.to, q.project, q.projectId);
      return {
        filename: `ringkasan-proyek${suffix([from, to, r.project])}.csv`,
        header: ["Proyek", "Pelanggan", "Pendapatan", "HPP", "Laba Kotor", "Beban", "Laba", "Margin (%)"],
        rows: [
          ...r.rows.map((x: any) => [x.projectName, x.customerName, x.revenue, x.cogs, x.grossProfit, x.expenses, x.profit, x.marginPct]),
          ["TOTAL", "", r.totals.revenue, r.totals.cogs, r.totals.grossProfit, r.totals.expenses, r.totals.profit, r.totals.marginPct],
        ],
      };
    }
    case "umkm-final-tax": {
      const r = await umkmFinalTaxReport(db, companyId, q.year);
      return {
        filename: `umkm-final-tax-${r.year}.csv`,
        header: [
          "Bulan",
          "Faktur",
          "Retur",
          "Penjualan (DPP)",
          "Retur Penjualan",
          "Peredaran Bruto",
          "Kumulatif Omzet",
          "Dasar Pengenaan Pajak",
          "PPh Final 0,5%",
          "Kumulatif PPh",
        ],
        rows: [
          ...r.months.map((x) => [
            x.label, x.invoices, x.returns, x.sales, x.salesReturns, x.omzet,
            x.cumulativeOmzet, x.taxableBase, x.pphFinal, x.cumulativeTax,
          ]),
          [
            "TOTAL", "", "", r.totals.sales, r.totals.salesReturns, r.totals.omzet,
            r.totals.omzet, r.totals.taxableBase, r.totals.pphFinal, r.totals.pphFinal,
          ],
        ],
      };
    }
    case "price-adjustments": {
      const r = await priceAdjustmentReport(db, companyId, q.from, q.to, q.itemId, q.salesCategoryId);
      return {
        filename: `price-adjustments${suffix([from, to])}.csv`,
        header: [
          "Nomor",
          "Tanggal",
          "Kategori Penjualan",
          "Kode Item",
          "Nama Item",
          "Harga Dasar",
          "Harga Baru",
          "Diskon (%)",
          "Harga Efektif",
          "Selisih Harga",
          "Selisih (%)",
        ],
        rows: r.rows.map((x) => [
          x.number,
          x.date,
          x.salesCategoryName,
          x.itemCode,
          x.itemName,
          x.basePrice,
          x.newPrice ?? "",
          x.discountPercent,
          x.effectivePrice,
          x.priceChange,
          x.priceChangePct ?? "",
        ]),
      };
    }
    case "profit-after-tax": {
      const r = await profitAfterTax(db, companyId, q.from, q.to);
      return {
        filename: `profit-after-tax${suffix([from, to])}.csv`,
        header: ["Keterangan", "Nilai"],
        rows: [
          ["Pendapatan", r.revenue],
          ["Beban", r.expense],
          ["Laba Sebelum Pajak", r.profitBeforeTax],
          ["Beban Pajak", r.taxExpense],
          ["Laba Setelah Pajak", r.profitAfterTax],
        ],
      };
    }
    case "unprocessed-sales-orders": {
      const r = await unprocessedSalesOrders(db, companyId, q.from, q.to);
      return {
        filename: `unprocessed-sales-orders${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pelanggan", "Status", "Total", "Qty Pesan", "Qty Kirim", "Sisa"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.customer, x.status, x.total, x.orderedQty, x.deliveredQty, x.remainingQty]),
      };
    }
    case "unprocessed-purchase-orders": {
      const r = await unprocessedPurchaseOrders(db, companyId, q.from, q.to);
      return {
        filename: `unprocessed-purchase-orders${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pemasok", "Status", "Total", "Qty Pesan", "Qty Terima", "Sisa"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.supplier, x.status, x.total, x.orderedQty, x.receivedQty, x.remainingQty]),
      };
    }
    case "unprocessed-purchase-qty": {
      const r = await unprocessedPurchaseQty(db, companyId, q.from, q.to);
      return {
        filename: `unprocessed-purchase-qty${suffix([from, to])}.csv`,
        header: ["Nomor PO", "Tanggal", "Pemasok", "Kode Item", "Nama Item", "Qty Pesan", "Qty Terima", "Sisa"],
        rows: r.rows.map((x) => [x.poNumber, x.dateDisplay, x.supplier, x.itemCode, x.itemName, x.orderedQty, x.receivedQty, x.remainingQty]),
      };
    }
    case "sales-invoices": {
      const r = await salesInvoicesReport(db, companyId, q.from, q.to);
      return {
        filename: `sales-invoices${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pelanggan", "Status", "No SO", "Penjual", "Jatuh Tempo", "Mata Uang", "Jumlah Baris", "Diskon", "Voucher", "Subtotal", "Pajak", "PPh 23", "Total", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.customer, x.status, x.soNumber, x.salesperson, x.dueDateDisplay, x.currencyCode, x.lineCount, x.discount, x.giftVoucher, x.subtotal, x.tax, x.withholding, x.total, x.memo]),
      };
    }
    case "sales-invoices-detail": {
      const r = await salesInvoicesDetail(db, companyId, q.from, q.to);
      return {
        filename: `sales-invoices-detail${suffix([from, to])}.csv`,
        header: ["Nomor Faktur", "Tanggal", "Pelanggan", "Status", "Kode Item", "Nama Item", "Qty", "Harga Satuan", "Diskon", "Jumlah"],
        rows: r.rows.map((x) => [x.invoiceNumber, x.dateDisplay, x.customer, x.status, x.itemCode, x.itemName, x.qty, x.unitPrice, x.discount, x.amount]),
      };
    }
    case "purchase-invoices": {
      const r = await purchaseInvoicesReport(db, companyId, q.from, q.to);
      return {
        filename: `purchase-invoices${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pemasok", "Status", "No PO", "Jatuh Tempo", "Jenis", "Jumlah Baris", "Biaya Tambahan", "Pembulatan", "Subtotal", "Pajak", "Total", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.supplier, x.status, x.poNumber, x.dueDateDisplay, x.kind, x.lineCount, x.extraCost, x.rounding, x.subtotal, x.tax, x.total, x.memo]),
      };
    }
    case "purchase-invoices-detail": {
      const r = await purchaseInvoicesDetail(db, companyId, q.from, q.to);
      return {
        filename: `purchase-invoices-detail${suffix([from, to])}.csv`,
        header: ["Nomor Faktur", "Tanggal", "Pemasok", "Status", "Jenis", "Kode Item", "Nama Item", "Deskripsi", "Akun", "Qty", "Harga Satuan", "Jumlah"],
        rows: r.rows.map((x) => [x.invoiceNumber, x.dateDisplay, x.supplier, x.status, x.kind, x.itemCode, x.itemName, x.description, x.accountName, x.qty, x.unitPrice, x.amount]),
      };
    }
    case "payment-orders": {
      const r = await paymentOrdersReport(db, companyId, q.from, q.to);
      return {
        filename: `payment-orders${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pemasok", "Status", "Bank", "Jumlah Baris", "Total", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.supplierName, x.status, x.bankAccount, x.lineCount, x.total, x.memo]),
      };
    }
    case "payment-orders-detail": {
      const r = await paymentOrdersDetail(db, companyId, q.from, q.to);
      return {
        filename: `payment-orders-detail${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pemasok", "Status", "Nomor Faktur", "Tanggal Faktur", "Jumlah", "Memo"],
        rows: r.rows.map((x) => [x.orderNumber, x.dateDisplay, x.supplierName, x.status, x.invoiceNumber, x.invoiceDateDisplay, x.amount, x.memo]),
      };
    }
    case "delivery-orders": {
      const r = await deliveryOrdersReport(db, companyId, q.from, q.to, q.customer);
      return {
        filename: `daftar-pengiriman-pesanan${suffix([from, to, q.customer])}.csv`,
        header: ["Nomor", "Tanggal", "No Pesanan", "Pelanggan", "Syarat Kirim", "Status", "Jumlah Baris", "Total Qty", "Total Nilai", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.soNumber, x.customer, x.deliveryTerm, x.status, x.lineCount, x.qty, x.total, x.memo]),
      };
    }
    case "delivery-orders-detail": {
      const r = await deliveryOrdersDetailReport(db, companyId, q.from, q.to, q.customer);
      return {
        filename: `rincian-pengiriman-pesanan${suffix([from, to, q.customer])}.csv`,
        header: ["Nomor", "Tanggal", "No Pesanan", "Pelanggan", "Status", "Kode Barang", "Nama Barang", "Deskripsi", "Qty", "Harga Satuan", "Jumlah"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.soNumber, x.customer, x.status, x.itemCode, x.itemName, x.description, x.qty, x.unitPrice, x.amount]),
      };
    }
    case "delivery-status": {
      const r = await deliveryStatusReport(db, companyId, q.from, q.to, q.customer);
      return {
        filename: `status-pengiriman-pesanan${suffix([from, to, q.customer])}.csv`,
        header: ["No Pesanan", "Tanggal", "Pelanggan", "Status Pesanan", "Qty Dipesan", "Qty Terkirim", "Sisa", "Status Pengiriman", "Jumlah Pengiriman", "Pengiriman Terakhir", "No Faktur", "Status Faktur"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.customer, x.status, x.orderedQty, x.deliveredQty, x.remainingQty, x.deliveryStatus, x.deliveryCount, x.lastDeliveryDateDisplay, x.invoiceNumber, x.invoiceStatus]),
      };
    }
    case "item-transfers": {
      const r = await itemTransfersReport(db, companyId, q.from, q.to, q.warehouse, q.item, q.status);
      return {
        filename: `daftar-pemindahan-barang${suffix([from, to, q.warehouse, q.item])}.csv`,
        header: ["Nomor", "Tanggal", "Kode Barang", "Nama Barang", "Gudang Asal", "Gudang Tujuan", "Qty", "Qty Diterima", "HPP Satuan", "Nilai", "Status", "Penerimaan", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.itemCode, x.itemName, x.fromWarehouse, x.toWarehouse, x.qty, x.qtyReceived, x.unitCost, x.amount, x.status, x.reception, x.memo]),
      };
    }
    case "item-transfers-detail": {
      const r = await itemTransfersDetailReport(db, companyId, q.from, q.to, q.item, q.warehouse);
      return {
        filename: `rincian-pemindahan-barang${suffix([from, to, q.item, q.warehouse])}.csv`,
        header: ["Kode Barang", "Nama Barang", "Gudang Asal", "Gudang Tujuan", "Jumlah Dokumen", "Qty", "Qty Diterima", "HPP Satuan", "Nilai", "Penerimaan", "Terakhir"],
        rows: r.rows.map((x) => [x.itemCode, x.itemName, x.fromWarehouse, x.toWarehouse, x.documents, x.qty, x.qtyReceived, x.unitCost, x.amount, x.reception, x.lastDateDisplay]),
      };
    }
    case "best-selling-items": {
      const r = await bestSellingItemsReport(db, companyId, q.from, q.to, q.item, q.category, q.limit, q.sort);
      return {
        filename: `barang-paling-laku${suffix([from, to, q.category, q.item])}.csv`,
        header: ["Peringkat", "Kode Barang", "Nama Barang", "Kategori", "Satuan", "Qty Terjual", "Nilai Penjualan", "Jumlah Faktur", "Porsi (%)"],
        rows: r.rows.map((x: any) => [x.rank, x.itemCode, x.itemName, x.category, x.unit, x.qtySold, x.revenue, x.invoices, x.sharePct ?? ""]),
      };
    }
    case "stock-count-sheet": {
      const r = await stockCountSheetReport(db, companyId, q.warehouse, q.item, q.category, q.asOf, q.includeZero);
      return {
        filename: `lembar-penghitungan-stok${suffix([from, to, q.warehouse, q.item, q.category])}.csv`,
        header: ["No", "Gudang", "Kode Barang", "Nama Barang", "Satuan", "Kategori", "Qty Sistem", "Qty Hitung", "Selisih", "Keterangan", "Mutasi Terakhir"],
        rows: r.rows.map((x: any) => [x.lineNo, x.warehouse, x.itemCode, x.itemName, x.unit, x.category, x.qtySystem, x.qtyCounted, x.difference, x.note, x.lastMovementDate]),
      };
    }
    case "stock-adjustments": {
      const r = await stockAdjustmentsReport(db, companyId, q.from, q.to, q.warehouse, q.item);
      return {
        filename: `daftar-penyesuaian-stok${suffix([from, to, q.warehouse, q.item])}.csv`,
        header: ["No", "Tanggal", "Kode Barang", "Nama Barang", "Gudang", "Arah", "Qty", "Perubahan Qty", "HPP Satuan", "Nilai", "No Jurnal", "Memo"],
        rows: r.rows.map((x: any) => [x.lineNo, x.dateDisplay, x.itemCode, x.itemName, x.warehouse, x.direction, x.qty, x.qtyChange, x.unitCost, x.amount, x.journalNumber, x.memo]),
      };
    }
    case "stock-adjustments-detail": {
      const r = await stockAdjustmentsDetailReport(db, companyId, q.from, q.to, q.item, q.warehouse);
      return {
        filename: `rincian-penyesuaian-stok${suffix([from, to, q.item, q.warehouse])}.csv`,
        header: ["Kode Barang", "Nama Barang", "Gudang", "Jumlah Penyesuaian", "Qty Masuk", "Qty Keluar", "Qty Neto", "Nilai Masuk", "Nilai Keluar", "Nilai Neto", "Terakhir"],
        rows: r.rows.map((x: any) => [x.itemCode, x.itemName, x.warehouse, x.adjustments, x.qtyIn, x.qtyOut, x.qtyNet, x.amountIn, x.amountOut, x.amount, x.lastDateDisplay]),
      };
    }
    case "sales-orders": {
      const r = await salesOrdersReport(db, companyId, q.from, q.to);
      return {
        filename: `sales-orders${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pelanggan", "Status", "Penjual", "Syarat Kirim", "FOB", "Jumlah Baris", "Diskon", "Subtotal", "Total", "Nilai Terkirim", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.customer, x.status, x.salesperson, x.deliveryTerm, x.fob, x.lineCount, x.discount, x.subtotal, x.total, x.deliveredTotal, x.memo]),
      };
    }
    case "sales-orders-detail": {
      const r = await salesOrdersDetail(db, companyId, q.from, q.to);
      return {
        filename: `sales-orders-detail${suffix([from, to])}.csv`,
        header: ["Nomor SO", "Tanggal", "Pelanggan", "Status", "Kode Item", "Nama Item", "Deskripsi", "Qty", "Qty Terkirim", "Harga Satuan", "Diskon", "Jumlah"],
        rows: r.rows.map((x) => [x.orderNumber, x.dateDisplay, x.customer, x.status, x.itemCode, x.itemName, x.description, x.qty, x.deliveredQty, x.unitPrice, x.discount, x.amount]),
      };
    }
    case "purchase-returns": {
      const r = await purchaseReturnsReport(db, companyId, q.from, q.to);
      return {
        filename: `purchase-returns${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "No Faktur", "Pemasok", "Status", "Ref", "Jumlah Baris", "Total", "Pajak", "Tukar Total", "Tipe Penyelesaian", "Nilai Penyelesaian", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.invoiceNumber, x.supplierName, x.status, x.refNo, x.lineCount, x.total, x.taxAmount, x.exchangeTotal, x.settlementType, x.settlementAmount, x.memo]),
      };
    }
    case "purchase-returns-detail": {
      const r = await purchaseReturnsDetail(db, companyId, q.from, q.to);
      return {
        filename: `purchase-returns-detail${suffix([from, to])}.csv`,
        header: ["Nomor Retur", "Tanggal", "No Faktur", "Pemasok", "Status", "Deskripsi", "Akun", "Qty", "Harga Satuan", "Jumlah"],
        rows: r.rows.map((x) => [x.returnNumber, x.dateDisplay, x.invoiceNumber, x.supplierName, x.status, x.description, x.accountCode ? `${x.accountCode} ${x.accountName}` : "", x.qty, x.unitPrice, x.amount]),
      };
    }
    case "purchase-returns-by-item": {
      const r = await purchaseReturnsByItem(db, companyId, q.from, q.to);
      return {
        filename: `purchase-returns-by-item${suffix([from, to])}.csv`,
        header: ["Deskripsi", "Akun", "Jumlah Retur", "Jumlah Baris", "Qty", "Total"],
        rows: r.rows.map((x) => [x.description, x.accountCode ? `${x.accountCode} ${x.accountName}` : "", x.returns, x.lines, x.qty, x.amount]),
      };
    }
    case "goods-receipts": {
      const r = await goodsReceiptsReport(db, companyId, q.from, q.to);
      return {
        filename: `goods-receipts${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "No PO", "Pemasok", "Status", "Jumlah Baris", "Qty Terima", "Total", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.poNumber, x.supplier, x.status, x.lineCount, x.receivedQty, x.total, x.memo]),
      };
    }
    case "goods-receipts-detail": {
      const r = await goodsReceiptsDetail(db, companyId, q.from, q.to);
      return {
        filename: `goods-receipts-detail${suffix([from, to])}.csv`,
        header: ["Nomor Penerimaan", "Tanggal", "No PO", "Pemasok", "Status", "Kode Item", "Nama Item", "Qty", "Harga Satuan", "Jumlah"],
        rows: r.rows.map((x) => [x.receiptNumber, x.dateDisplay, x.poNumber, x.supplier, x.status, x.itemCode, x.itemName, x.qty, x.unitPrice, x.amount]),
      };
    }
    case "sales-unprocessed-documents": {
      const r = await salesUnprocessedDocuments(db, companyId, q.from, q.to, q.customer);
      return {
        filename: `sales-unprocessed-documents${suffix([from, to])}.csv`,
        header: ["Jenis", "Nomor", "Tanggal", "Pelanggan", "Status", "Jumlah Baris", "Total", "Berlaku Sampai", "Memo"],
        rows: r.rows.map((x) => [x.docType, x.number, x.dateDisplay, x.customer, x.status, x.lineCount, x.total, x.validUntil, x.memo]),
      };
    }
    case "sales-unprocessed-by-customer": {
      const r = await salesUnprocessedByCustomer(db, companyId, q.from, q.to);
      return {
        filename: `sales-unprocessed-by-customer${suffix([from, to])}.csv`,
        header: ["Pelanggan", "Jumlah Penawaran", "Total Penawaran", "Jumlah Pesanan", "Total Pesanan", "Total"],
        rows: r.rows.map((x) => [x.customer, x.quotationCount, x.quotationTotal, x.orderCount, x.orderTotal, x.total]),
      };
    }
    case "sales-unprocessed-by-item": {
      const r = await salesUnprocessedByItem(db, companyId, q.from, q.to);
      return {
        filename: `sales-unprocessed-by-item${suffix([from, to])}.csv`,
        header: ["Kode Item", "Nama Item", "Deskripsi", "Qty Penawaran", "Nilai Penawaran", "Qty Pesanan", "Nilai Pesanan", "Total Qty", "Total Nilai"],
        rows: r.rows.map((x) => [x.itemCode, x.itemName, x.description, x.quotationQty, x.quotationAmount, x.orderQty, x.orderAmount, x.totalQty, x.totalAmount]),
      };
    }
    case "sales-process-history": {
      const r = await salesProcessHistory(db, companyId, q.from, q.to, q.customer);
      return {
        filename: `sales-process-history${suffix([from, to])}.csv`,
        header: ["Jenis", "Nomor", "Tanggal", "Pelanggan", "Status", "Tahap", "Total", "No Penawaran", "Tgl Penawaran", "Jumlah DO", "Tgl DO Terakhir", "Jumlah Faktur", "No Faktur", "Tgl Faktur"],
        rows: r.rows.map((x) => [x.docType, x.number, x.dateDisplay, x.customer, x.status, x.stage, x.total, x.quotationNumber, x.quotationDate, x.deliveryCount, x.lastDeliveryDate, x.invoiceCount, x.invoiceNumber, x.invoiceDate]),
      };
    }
    case "purchase-process-history": {
      const r = await purchaseProcessHistory(db, companyId, q.from, q.to, q.supplier);
      return {
        filename: `purchase-process-history${suffix([from, to])}.csv`,
        header: ["Jenis", "Nomor", "Tanggal", "Pemasok", "Status", "Tahap", "Total", "No Permintaan", "Tgl Permintaan", "Jumlah Penerimaan", "Tgl Terima Terakhir", "Jumlah Faktur", "No Faktur", "Tgl Faktur", "Jumlah Pembayaran", "Tgl Bayar Terakhir", "Nilai Dibayar"],
        rows: r.rows.map((x) => [x.docType, x.number, x.dateDisplay, x.supplier, x.status, x.stage, x.total, x.requisitionNumber, x.requisitionDate, x.receiptCount, x.lastReceiptDate, x.invoiceCount, x.invoiceNumber, x.invoiceDate, x.paymentCount, x.lastPaymentDate, x.paidAmount]),
      };
    }
    case "item-bundles": {
      const r = await itemBundlesReport(db, companyId, q.itemId);
      return {
        filename: `item-bundles${suffix([q.itemId])}.csv`,
        header: ["Kode Barang Grup", "Nama Barang Grup", "Satuan", "Harga Jual Grup", "Kode Komponen", "Nama Komponen", "Satuan Komponen", "Qty", "Harga Jual Komponen", "Nilai Komponen", "Harga Beli Terakhir", "Nilai Harga Beli", "Deskripsi"],
        rows: r.rows.map((x) => [x.bundleCode, x.bundleName, x.bundleUnit, x.bundlePrice, x.componentCode, x.componentName, x.componentUnit, x.qty, x.componentPrice, x.componentAmount, x.componentLastCost, x.componentCostAmount, x.description]),
      };
    }
    case "purchase-requisitions": {
      const r = await purchaseRequisitionsReport(db, companyId, q.from, q.to, q.status);
      return {
        filename: `purchase-requisitions${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pemohon", "Butuh", "Status", "No PO", "Jumlah Baris", "Total", "Memo"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.requestor, x.neededDate, x.status, x.poNumber, x.lineCount, x.total, x.memo]),
      };
    }
    case "purchase-requisitions-detail": {
      const r = await purchaseRequisitionsDetail(db, companyId, q.from, q.to, q.status);
      return {
        filename: `purchase-requisitions-detail${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Pemohon", "Status", "No PO", "Kode Item", "Nama Item", "Deskripsi", "Qty", "Harga Satuan", "Jumlah"],
        rows: r.rows.map((x) => [x.number, x.dateDisplay, x.requestor, x.status, x.poNumber, x.itemCode, x.itemName, x.description, x.qty, x.unitPrice, x.amount]),
      };
    }
    case "purchase-requisition-unprocessed": {
      const r = await purchaseRequisitionsUnprocessed(db, companyId, q.from, q.to);
      return {
        filename: `purchase-requisition-unprocessed${suffix([from, to])}.csv`,
        header: ["Kode Item", "Nama Item", "Deskripsi", "Jumlah Permintaan", "Qty", "Jumlah"],
        rows: r.rows.map((x) => [x.itemCode, x.itemName, x.description, x.requisitions, x.qty, x.amount]),
      };
    }
    case "unprocessed-delivery-qty": {
      const r = await unprocessedDeliveryQty(db, companyId, q.from, q.to);
      return {
        filename: `unprocessed-delivery-qty${suffix([from, to])}.csv`,
        header: ["Nomor SO", "Tanggal", "Pelanggan", "Kode Item", "Nama Item", "Qty Pesan", "Qty Kirim", "Sisa"],
        rows: r.rows.map((x) => [x.soNumber, x.dateDisplay, x.customer, x.itemCode, x.itemName, x.orderedQty, x.deliveredQty, x.remainingQty]),
      };
    }
    case "project-profit-loss": {
      const r = await projectProfitLoss(db, companyId, q.from, q.to);
      return {
        filename: `project-profit-loss${suffix([from, to])}.csv`,
        header: ["Proyek", "Kontrak", "Pelanggan", "Mulai", "Selesai", "Pendapatan", "Beban", "Laba", "Margin (%)"],
        rows: r.rows.map((x) => [x.name, x.contractNo, x.customer, x.startDateDisplay, x.endDateDisplay, x.revenue, x.expense, x.profit, x.marginPct]),
      };
    }
    case "project-progress": {
      const r = await projectProgressReport(db, companyId, q.projectId);
      return {
        filename: `project-progress${suffix([from, to])}.csv`,
        header: ["Proyek", "Kontrak", "Pelanggan", "Status", "Mulai", "Selesai", "Item RAB", "Nilai RAB", "Progres (%)", "Nilai Progres", "Sisa", "Survei", "Survei Terakhir"],
        rows: r.rows.map((x) => [x.name, x.contractNo, x.customer, x.status, x.startDate, x.endDate, x.rabItems, x.rabPrice, x.progressPct, x.progressValue, x.remainingValue, x.surveyCount, x.lastSurveyDate]),
      };
    }
    case "project-surveys": {
      const r = await projectSurveysReport(db, companyId, q.from, q.to, q.projectId);
      return {
        filename: `project-surveys${suffix([from, to])}.csv`,
        header: ["Proyek", "Nomor", "Tanggal", "Petugas", "Catatan", "Baris", "Progres (%)"],
        rows: r.rows.map((x) => [x.projectName, x.number, x.date, x.surveyor, x.memo, x.lineCount, x.progressPct]),
      };
    }
    case "project-survey-detail": {
      const r = await projectSurveyDetailReport(db, companyId, q.surveyId ?? "");
      return {
        filename: `project-survey-${r.number}.csv`,
        header: ["Item", "Satuan", "Volume RAB", "Nilai RAB", "Progres (%)", "Volume Progres", "Nilai Progres", "Catatan"],
        rows: r.rows.map((x) => [x.itemName, x.unit, x.rabVolume, x.rabPrice, x.progressPct, x.progressVolume, x.progressValue, x.note]),
      };
    }
    case "project-materials": {
      const r = await projectMaterialsReport(db, companyId, q.from, q.to, q.projectId, q.item);
      return {
        filename: `daftar-bahan-proyek${suffix([from, to])}.csv`,
        header: ["Proyek", "Nomor", "Tanggal", "Jenis", "Gudang", "Memo", "Baris", "Qty", "Biaya"],
        rows: r.rows.map((x) => [x.projectName, x.number, x.date, x.type, x.warehouse, x.memo, x.lineCount, x.qty, x.amount]),
      };
    }
    case "project-materials-detail": {
      const r = await projectMaterialsDetailReport(db, companyId, q.from, q.to, q.projectId, q.item);
      return {
        filename: `rincian-bahan-proyek${suffix([from, to])}.csv`,
        header: ["Proyek", "Kode Barang", "Nama Barang", "Satuan", "Qty Pakai", "Qty Kembali", "Qty Terpakai", "Biaya Pakai", "Biaya Kembali", "Biaya Terpakai"],
        rows: r.rows.map((x) => [x.projectName, x.itemCode, x.itemName, x.unit, x.usageQty, x.returnQty, x.usedQty, x.usageCost, x.returnCost, x.usedCost]),
      };
    }
    case "ledger": {
      const r = await accountLedger(db, companyId, q.accountId, from, to);
      return {
        filename: `ledger-${r.account.code}${suffix([from, to])}.csv`,
        header: ["Tanggal", "Nomor", "Memo", "Debit", "Kredit", "Saldo"],
        rows: [
          ["", "", "Saldo Awal", "", "", r.openingBalance],
          ...r.lines.map((x) => [x.date, x.number, x.memo, x.debit, x.credit, x.balance]),
          ["", "", "Saldo Akhir", "", "", r.closingBalance],
        ],
      };
    }
    case "bank-history": {
      const r = await bankHistory(db, companyId, q.bankAccountId, q.from, q.to);
      return {
        filename: `bank-history${suffix([from, to])}.csv`,
        header: ["Tanggal", "No Jurnal", "Sumber", "Rekening", "Keterangan", "Lawan", "Memo", "Masuk", "Keluar", "Saldo"],
        rows: r.entries.map((x) => [x.date, x.journalNumber, x.source, x.bankName, x.description, x.memo, "", x.debit, x.credit, x.balance]),
      };
    }
    case "ar-ledger": {
      const r = await arLedger(db, companyId, q.customer, q.from, q.to);
      return {
        filename: `ar-ledger${suffix([from, to])}.csv`,
        header: ["Tanggal", "Tipe", "Nomor", "Pelanggan", "Keterangan", "Debit", "Kredit", "Saldo"],
        rows: r.rows.map((x) => [x.date, x.type, x.number, x.party, x.description, x.debit, x.credit, x.balance]),
      };
    }
    case "ap-ledger": {
      const r = await apLedger(db, companyId, q.supplier, q.from, q.to);
      return {
        filename: `ap-ledger${suffix([from, to])}.csv`,
        header: ["Tanggal", "Tipe", "Nomor", "Pemasok", "Keterangan", "Debit", "Kredit", "Saldo"],
        rows: r.rows.map((x) => [x.date, x.type, x.number, x.party, x.description, x.debit, x.credit, x.balance]),
      };
    }
    case "payments-receipts": {
      const r = await paymentsReceipts(db, companyId, q.from, q.to, q.type);
      return {
        filename: `payments-receipts${suffix([from, to])}.csv`,
        header: ["Tanggal", "Tipe", "Jenis", "Nomor", "Pihak", "Faktur", "Bank", "Jumlah", "Memo"],
        rows: r.rows.map((x) => [x.date, x.type, x.kind, x.number, x.party, x.invoiceNumber, x.bank, x.amount, x.memo]),
      };
    }
    case "down-payment-card": {
      const r = await downPaymentCard(db, companyId, q.from, q.to, q.kind, q.type);
      return {
        filename: `down-payment-card${suffix([from, to])}.csv`,
        header: ["Jenis", "Nomor", "Tanggal", "Pihak", "Nilai", "Terpakai", "Refund", "Sisa", "Status"],
        rows: r.rows.map((x) => [x.kind, x.number, x.date, x.party, x.amount, x.applied, x.refunded, x.remaining, x.status]),
      };
    }
    case "returns-by-item": {
      const r = await returnsByItem(db, companyId, q.from, q.to, q.type);
      return {
        filename: `returns-by-item${suffix([from, to])}.csv`,
        header: ["Jenis", "Deskripsi", "Jumlah Retur", "Qty", "Nilai"],
        rows: r.rows.map((x) => [x.kind, x.description, x.returns, x.qty, x.amount]),
      };
    }
    case "retained-earnings": {
      const r = await retainedEarnings(db, companyId, asOf);
      return {
        filename: `retained-earnings${suffix([r.asOf])}.csv`,
        header: ["Komponen", "Keterangan", "Nilai"],
        rows: r.rows.map((x) => [x.component, x.label, x.amount]),
      };
    }
    case "equity-changes": {
      const r = await equityChanges(db, companyId, q.from, q.to);
      return {
        filename: `equity-changes${suffix([from, to])}.csv`,
        header: ["Kode Akun", "Nama Akun", "Saldo Awal", "Penambahan", "Pengurangan", "Saldo Akhir"],
        rows: r.rows.map((x) => [x.code, x.name, x.opening, x.additions, x.deductions, x.closing]),
      };
    }
    case "cash-flow-multi": {
      const r = await cashFlowMulti(db, companyId, q.from, q.to, q.granularity);
      return {
        filename: `cash-flow-multi${suffix([from, to, q.granularity])}.csv`,
        header: ["Periode", "Dari", "s/d", "Saldo Awal", "Operasi Masuk", "Operasi Keluar", "Operasi Neto", "Investasi Masuk", "Investasi Keluar", "Investasi Neto", "Pendanaan Masuk", "Pendanaan Keluar", "Pendanaan Neto", "Perubahan Neto", "Saldo Akhir"],
        rows: r.rows.map((x) => [x.period, x.from, x.to, x.opening, x.operatingIn, x.operatingOut, x.operatingNet, x.investingIn, x.investingOut, x.investingNet, x.financingIn, x.financingOut, x.financingNet, x.netChange, x.closing]),
      };
    }
    case "period-comparison": {
      const r = await periodComparison(db, companyId, q.from, q.to);
      return {
        filename: `period-comparison${suffix([from, to])}.csv`,
        header: ["Tipe", "Kode Akun", "Nama Akun", "Periode Ini", "Periode Lalu", "Perubahan", "Perubahan (%)"],
        rows: r.rows.map((x) => [x.type, x.code, x.name, x.current, x.previous, x.change, x.changePct]),
      };
    }
    case "bank-loans": {
      const r = await bankLoanReport(db, companyId, { from, to });
      return {
        filename: `bank-loans${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Bank", "No Kontrak", "Pokok", "Bunga", "Total", "Dibayar", "Sisa", "Status", "Memo"],
        rows: r.data.map((x) => [x.number, new Date(x.date).toISOString().slice(0, 10), x.bankName, x.contractNo, x.principal, x.interestAmount, x.totalAmount, x.paidPrincipal, x.paidInterest, x.remaining, x.status, x.memo]),
      };
    }
    case "sales-by-salesperson": {
      const r = await salesBySalespersonReport(db, companyId, q.from, q.to, q.salesperson);
      return {
        filename: `sales-by-salesperson${suffix([from, to])}.csv`,
        header: ["Penjual", "Jumlah Faktur", "Qty", "Subtotal", "Diskon", "Pajak", "PPh 23", "Total", "Retur", "Pajak Retur", "Neto"],
        rows: r.bySalesperson.map((x) => [x.salesperson, x.invoices, x.qty, x.subtotal, x.discount, x.tax, x.withholding, x.total, x.returns, x.returnsTax, x.net]),
      };
    }
    case "sales-by-salesperson-detail": {
      const r = await salesBySalespersonReport(db, companyId, q.from, q.to, q.salesperson);
      return {
        filename: `sales-by-salesperson-detail${suffix([from, to])}.csv`,
        header: ["Penjual", "Nomor", "Tanggal", "Pelanggan", "Status", "Qty", "Subtotal", "Diskon", "Pajak", "PPh 23", "Total", "Memo"],
        rows: r.rows.map((x) => [x.salesperson, x.number, x.dateDisplay, x.customer, x.status, x.qty, x.subtotal, x.discount, x.tax, x.withholding, x.total, x.memo]),
      };
    }
    case "sales-by-salesperson-items": {
      const r = await salesBySalespersonReport(db, companyId, q.from, q.to, q.salesperson);
      return {
        filename: `sales-by-salesperson-items${suffix([from, to])}.csv`,
        header: ["Penjual", "Kode Item", "Nama Item", "Qty", "Nilai"],
        rows: r.byItem.map((x) => [x.salesperson, x.itemCode, x.itemName, x.qty, x.amount]),
      };
    }
    case "inventory-account-check": {
      const r = await inventoryAccountCheck(db, companyId, q.asOf ?? q.to);
      return {
        filename: `inventory-account-check-${r.asOf}.csv`,
        header: ["Kode Item", "Nama Item", "Satuan", "Qty", "Nilai Barang"],
        rows: [...r.rows.map((x) => [x.itemCode, x.itemName, x.unit, x.qty, x.value]), ["Total", "", "", r.totals.qty, r.totals.itemValue], ["Saldo Akun Persediaan", "", "", "", r.totals.accountBalance], ["Selisih", "", "", "", r.totals.difference]],
      };
    }
    case "unbilled-purchase-check": {
      const r = await unbilledPurchaseCheck(db, companyId, q.asOf ?? q.to);
      return {
        filename: `unbilled-purchase-check-${r.asOf}.csv`,
        header: ["Nomor PO", "Pemasok", "Diterima", "Tertagih", "Belum Tertagih"],
        rows: [...r.rows.map((x) => [x.poNumber, x.supplier, x.received, x.invoiced, x.unbilled]), ["Total", "", r.totals.received, r.totals.invoiced, r.totals.unbilled], ["Saldo Akun Pembelian Belum Tertagih", "", "", "", r.totals.accountBalance], ["Selisih", "", "", "", r.totals.difference]],
      };
    }
    case "in-transit-transfer-check": {
      const r = await itemTransferCheck(db, companyId, q.asOf ?? q.to);
      return {
        filename: `in-transit-transfer-check-${r.asOf}.csv`,
        header: ["Nomor", "Tanggal", "Status", "Kode Item", "Nama Item", "Gudang Asal", "Gudang Tujuan", "Qty Dokumen", "Qty Keluar", "Qty Masuk", "Selisih Qty", "Selisih Nilai"],
        rows: [...r.rows.map((x) => [x.number, x.date, x.status, x.itemCode, x.itemName, x.fromWarehouse, x.toWarehouse, x.qtyDoc, x.qtyOut, x.qtyIn, x.diffQty, x.diffValue]), ["Total", "", "", "", "", "", "", r.totals.qtyDoc, r.totals.qtyOut, r.totals.qtyIn, r.totals.diffQty, r.totals.diffValue]],
      };
    }
    case "unpaid-invoices-by-salesperson": {
      const r = await receivableBySalespersonReport(db, companyId, q.asOf ?? q.to, q.salesperson);
      return {
        filename: `faktur-belum-lunas-per-penjual-${r.asOf}.csv`,
        header: ["Penjual", "Nomor", "Tanggal", "Jatuh Tempo", "Pelanggan", "Status", "Piutang", "Dibayar", "Retur", "Uang Muka", "Belum Lunas", "Hari", "Kelompok"],
        rows: r.rows.map((x) => [x.salesperson, x.number, x.date, x.dueDate, x.customer, x.status, x.receivable, x.paid, x.returned, x.applied, x.outstanding, x.days, x.bucket]),
      };
    }
    case "receivable-aging-by-salesperson": {
      const r = await receivableBySalespersonReport(db, companyId, q.asOf ?? q.to, q.salesperson);
      const bk = Object.keys(r.aging).filter((k) => k !== "total");
      return {
        filename: `umur-piutang-per-penjual-${r.asOf}.csv`,
        header: ["Penjual", "Jumlah Faktur", "Piutang", "Dibayar", "Belum Lunas", "Umur Tertua", ...bk],
        rows: [...r.bySalesperson.map((x) => [x.salesperson, x.invoices, x.receivable, x.paid, x.outstanding, x.oldestDays, ...bk.map((k) => x.aging[k])]), ["Total", r.totals.invoices, r.totals.receivable, r.totals.paid, r.totals.outstanding, "", ...bk.map((k) => r.aging[k])]],
      };
    }
    case "receivable-aging-by-salesperson-detail": {
      const r = await receivableBySalespersonReport(db, companyId, q.asOf ?? q.to, q.salesperson);
      return {
        filename: `rincian-umur-piutang-per-penjual-${r.asOf}.csv`,
        header: ["Penjual", "Nomor", "Tanggal", "Jatuh Tempo", "Pelanggan", "Belum Lunas", "Hari", "Kelompok"],
        rows: r.rows.map((x) => [x.salesperson, x.number, x.date, x.dueDate, x.customer, x.outstanding, x.days, x.bucket]),
      };
    }
    case "order-works": {
      const r = await orderWorkReport(db, companyId, q.from, q.to, q.status);
      return {
        filename: `pekerjaan-pesanan${suffix([from, to])}.csv`,
        header: ["Nomor", "Tanggal", "Status", "Kode Barang Jadi", "Nama Barang Jadi", "Satuan", "Qty", "Kode Pesanan Penjualan", "Gudang", "Jumlah Bahan", "Qty Bahan", "Biaya Bahan", "Qty Selesai", "Biaya Selesai", "Keterangan", "Memo"],
        rows: [...r.rows.map((x) => [x.number, x.date, x.status, x.itemCode, x.itemName, x.unit, x.qty, x.soNumber ?? "", x.warehouse, x.materialLines, x.materialQty, x.materialCost, x.finishedQty, x.finishedCost, x.description, x.memo]), ["Total", "", "", "", "", "", r.totals.qty, "", "", r.totals.materialLines, "", r.totals.materialCost, r.totals.completedQty, r.totals.completedCost, "", ""]],
      };
    }
    case "order-work-materials": {
      const r = await orderWorkMaterialsReport(db, companyId, q.from, q.to, q.woId);
      return {
        filename: `penambahan-bahan-baku${suffix([from, to])}.csv`,
        header: ["No Pekerjaan Pesanan", "Tanggal", "Status", "Kode Barang Jadi", "Nama Barang Jadi", "Kode Bahan", "Nama Bahan", "Satuan", "Keterangan", "Qty", "Harga Satuan", "Nilai"],
        rows: [...r.rows.map((x) => [x.workNumber, x.date, x.status, x.finishedItemCode, x.finishedItemName, x.materialCode, x.materialName, x.unit, x.description, x.qty, x.unitCost, x.amount]), ["Total", "", "", "", "", "", "", "", "", r.totals.qty, "", r.totals.amount]],
      };
    }
    case "order-work-completions": {
      const r = await orderWorkCompletionReport(db, companyId, q.from, q.to, q.woId);
      return {
        filename: `penyelesaian-pesanan${suffix([from, to])}.csv`,
        header: ["No Pekerjaan Pesanan", "Tanggal", "Kode Barang Jadi", "Nama Barang Jadi", "Satuan", "Qty Selesai", "Harga Satuan", "Total Biaya", "Kode Pesanan Penjualan", "Nomor Jurnal", "Tanggal Jurnal", "Status Jurnal"],
        rows: [...r.rows.map((x) => [x.number, x.date, x.itemCode, x.itemName, x.unit, x.qty, x.unitCost, x.totalCost, x.soNumber ?? "", x.journalNumber ?? "", x.journalDate ?? "", x.journalStatus ?? ""]), ["Total", "", "", "", "", r.totals.qty, "", r.totals.cost, "", "", "", ""]],
      };
    }
    case "profit-loss-by-dimension-trend": {
      const r = await profitLossByDimensionTrend(db, companyId, q.dimension, q.from, q.to, q.dimensionId);
      return {
        filename: `tren-laba-per-${r.dimension}${suffix([r.from, r.to])}.csv`,
        header: ["Dimensi", "Bulan", "Pendapatan", "HPP", "Beban", "Laba Kotor", "Laba Bersih"],
        rows: [
          ...r.rows.flatMap((d) => d.months.map((m) => [d.dimensionName, m.month, m.revenue, m.cogs, m.expenses, m.grossProfit, m.netProfit])),
          ...r.series.map((m) => ["Total", m.month, m.revenue, m.cogs, m.expenses, m.grossProfit, m.netProfit]),
        ],
      };
    }
    case "profit-loss-by-dimension-comparison": {
      const r = await profitLossByDimensionComparison(db, companyId, q.dimension, q.from, q.to, q.compareFrom, q.compareTo);
      const row = (name: string, x: { current: any; previous: any; delta: any; deltaPct: any }) => [
        name, x.current.revenue, x.current.cogs, x.current.expenses, x.current.grossProfit, x.current.netProfit,
        x.previous.netProfit, x.delta.netProfit, x.deltaPct.netProfit, x.deltaPct.revenue,
      ];
      return {
        filename: `perbandingan-laba-per-${r.dimension}${suffix([r.from, r.to])}.csv`,
        header: ["Dimensi", "Pendapatan Kini", "HPP Kini", "Beban Kini", "Laba Kotor Kini", "Laba Bersih Kini", "Laba Bersih Pembanding", "Selisih Laba Bersih", "Selisih % Laba Bersih", "Selisih % Pendapatan"],
        rows: [
          ...r.rows.map((x) => row(x.dimensionName, x)),
          row("Total", r.totals),
        ],
      };
    }
    case "budget-vs-actual-by-dimension": {
      const r = await budgetVsActualByDimension(db, companyId, q.dimension, q.period);
      return {
        filename: `anggaran-realisasi-per-${r.dimension}-${r.period}.csv`,
        header: ["Dimensi", "Kode Akun", "Nama Akun", "Anggaran", "Realisasi", "Selisih", "Selisih %", "Melebihi Anggaran"],
        rows: [
          ...r.rows.map((x) => [x.dimensionName, x.accountCode, x.accountName, x.budget, x.actual, x.variance, x.variancePct ?? "", x.overBudget ? "YA" : "TIDAK"]),
          ...[["Total", "", "", r.totals.budget, r.totals.actual, r.totals.variance, r.totals.variancePct ?? "", ""]],
        ],
      };
    }
    default:
      throw new LedgerError("Unknown report", 400);
  }
}
