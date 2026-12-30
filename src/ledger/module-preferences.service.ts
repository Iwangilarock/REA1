// Preferensi per modul (17 artikel) — nilai tersimpan di module_preferences,
// fallback ke kolom company_settings yang setara, lalu default bawaan.
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";

export type PreferenceKind = "string" | "text" | "account" | "warehouse" | "int" | "rate" | "bool" | "enum";

export interface PreferenceFieldSpec {
  label: string;
  kind: PreferenceKind;
  default: string | number | boolean;
  min?: number;
  max?: number;
  options?: string[];
  pattern?: string;
  column?: string;
}

export interface ModuleSpec {
  label: string;
  fields: Record<string, PreferenceFieldSpec>;
}

const FOB_OPTIONS = ["", "EXW", "FCA", "FAS", "FOB", "CFR", "CIF", "CPT", "CIP", "DAP", "DPU", "DDP"];

export const MODULE_SPECS: Record<string, ModuleSpec> = {
  general: {
    label: "Umum",
    fields: {
      defaultUnit: { label: "Satuan Default", kind: "string", default: "PCS", column: "default_unit" },
      dateFormat: { label: "Format Tanggal", kind: "enum", default: "YYYY-MM-DD", options: ["YYYY-MM-DD", "DD/MM/YYYY"], column: "date_format" },
      fiscalYearStartMonth: { label: "Tahun Buku Mulai Bulan", kind: "int", default: 1, min: 1, max: 12, column: "fiscal_year_start_month" },
      defaultReceivableAgingDays: { label: "Umur Piutang Default (hari)", kind: "int", default: 30, min: 1, max: 3650, column: "default_receivable_aging_days" },
      defaultInventoryAgingDays: { label: "Umur Persediaan Default (hari)", kind: "int", default: 30, min: 1, max: 3650, column: "default_inventory_aging_days" },
      agingBase: { label: "Dasar Umur Piutang", kind: "enum", default: "DUE_DATE", options: ["DUE_DATE", "INVOICE_DATE"], column: "aging_base" },
      agingRanges: { label: "Rentang Umur Piutang/Utang (hari, pisah koma; kosong = otomatis)", kind: "string", default: "", pattern: "^\\d+(,\\d+)*$" },
      decimalFormat: { label: "Format Desimal Angka", kind: "enum", default: "ID", options: ["ID", "EN"], column: "decimal_format" },
      commissionBase: { label: "Dasar Komisi", kind: "enum", default: "INVOICE", options: ["INVOICE", "PAID"], column: "commission_base" },
      salesEnabled: { label: "Fitur Penjualan Aktif", kind: "bool", default: true },
      purchaseEnabled: { label: "Fitur Pembelian Aktif", kind: "bool", default: true },
      inventoryEnabled: { label: "Fitur Persediaan Aktif", kind: "bool", default: true },
      payrollEnabled: { label: "Fitur Gaji Aktif", kind: "bool", default: true },
      taxEnabled: { label: "Fitur Pajak Aktif", kind: "bool", default: true },
      preventMonthEndNegativeStock: { label: "Cegah Proses Akhir Bulan bila ada stok minus", kind: "bool", default: true },
    },
  },
  sales: {
    label: "Penjualan",
    fields: {
      defaultSalesAccount: { label: "Akun Default Penjualan", kind: "account", default: "4100", column: "default_sales_account" },
      accruedDeliveryAccount: { label: "Akun Barang Terkirim", kind: "account", default: "1190" },
      salesInvoiceMemo: { label: "Catatan Default Faktur Penjualan", kind: "string", default: "", column: "sales_invoice_memo" },
      salesOrderMemo: { label: "Catatan Default Pesanan Penjualan", kind: "string", default: "" },
      deliveryMemo: { label: "Catatan Default Pengiriman", kind: "string", default: "" },
      defaultPaymentTermDays: { label: "Termin Bayar Default (hari)", kind: "int", default: 30, min: 0, max: 3650, column: "default_payment_term_days" },
      salesReturnTaxMode: { label: "Pajak Retur Penjualan", kind: "enum", default: "EXCLUDE", options: ["INCLUDE", "EXCLUDE"] },
      salesDiscountAccount: { label: "Akun Potongan Penjualan / Voucher", kind: "account", default: "4210" },
      salesDownPaymentAccount: { label: "Akun Uang Muka Penjualan", kind: "account", default: "2130" },
      customerClaimAccount: { label: "Akun Klaim Pelanggan", kind: "account", default: "4210" },
    },
  },
  purchase: {
    label: "Pembelian",
    fields: {
      defaultPurchaseAccount: { label: "Akun Default Pembelian", kind: "account", default: "1300", column: "default_purchase_account" },
      purchaseInvoiceMemo: { label: "Catatan Default Faktur Pembelian", kind: "string", default: "", column: "purchase_invoice_memo" },
      purchaseOrderMemo: { label: "Catatan Default Pesanan Pembelian", kind: "string", default: "" },
      receiptMemo: { label: "Catatan Default Penerimaan Barang", kind: "string", default: "" },
      defaultPaymentTermDays: { label: "Termin Bayar Default (hari)", kind: "int", default: 30, min: 0, max: 3650, column: "default_payment_term_days" },
      receiveUpdateMode: { label: "Perbarui Harga/Kuantitas Penerimaan saat Faktur Pembelian", kind: "enum", default: "ALWAYS", options: ["ALWAYS", "NEVER", "SAME_PERIOD"] },
      purchaseDifferenceAccount: { label: "Akun Selisih Biaya Pembelian", kind: "account", default: "5100" },
      purchaseDifferenceDateMode: { label: "Tanggal Jurnal Selisih Biaya Pembelian", kind: "enum", default: "INVOICE", options: ["INVOICE", "RECEIPT"] },
      purchaseRoundingAccount: { label: "Akun Pembulatan Pembelian", kind: "account", default: "6900" },
      accruedPurchaseAccount: { label: "Akun Hutang Barang Diterima", kind: "account", default: "2150" },
      paymentClearingAccount: { label: "Akun Kas Penampungan Pembayaran Sementara", kind: "account", default: "1100" },
      purchaseDownPaymentAccount: { label: "Akun Uang Muka Pembelian", kind: "account", default: "1250" },
      purchaseAssetInterimAccount: { label: "Akun Perantara Pembelian Aset", kind: "account", default: "1255" },
      purchaseOtherSupplierDifferenceAccount: { label: "Akun Selisih Biaya Pemasok Lain", kind: "account", default: "5100" },
    },
  },
  inventory: {
    label: "Persediaan",
    fields: {
      defaultUnit: { label: "Satuan Default", kind: "string", default: "PCS", column: "default_unit" },
      defaultBrand: { label: "Merek Default", kind: "string", default: "", column: "default_brand" },
      defaultWarehouseId: { label: "Gudang Default", kind: "warehouse", default: "", column: "default_warehouse_id" },
      costMethod: { label: "Metode Harga Pokok", kind: "enum", default: "AVG", options: ["AVG", "FIFO"] },
      negativeStockAllowed: { label: "Stok Negatif Diizinkan", kind: "bool", default: false, column: "negative_stock_allowed" },
      quantityDecimals: { label: "Desimal Kuantitas", kind: "int", default: 4, min: 0, max: 6, column: "quantity_decimals" },
      inventoryAccount: { label: "Akun Persediaan", kind: "account", default: "1300" },
    },
  },
  "fixed-assets": {
    label: "Aset Tetap",
    fields: {
      defaultLifeMonths: { label: "Umur Aset Default (bulan)", kind: "int", default: 60, min: 1, max: 1200, column: "default_asset_life_months" },
      defaultMethod: { label: "Metode Penyusutan Default", kind: "enum", default: "SL", options: ["SL", "DDB", "SYD"], column: "default_asset_method" },
      salvageValuePercent: { label: "Nilai Residu Default (%)", kind: "rate", default: 0, min: 0, max: 100 },
      assetAccount: { label: "Akun Aset Tetap", kind: "account", default: "1500" },
      accumAccount: { label: "Akun Akumulasi Penyusutan", kind: "account", default: "1510" },
      depreciationAccount: { label: "Akun Beban Penyusutan", kind: "account", default: "6300" },
      creditAccount: { label: "Akun Lawan Perolehan", kind: "account", default: "1110" },
    },
  },
  payroll: {
    label: "Gaji & Karyawan",
    fields: {
      defaultPph21Rate: { label: "Tarif Default PPh 21 (%)", kind: "rate", default: 5, min: 0, max: 100, column: "default_pph21_rate" },
      defaultPensionContribution: { label: "Iuran Pensiun Default (%)", kind: "rate", default: 0, min: 0, max: 100 },
      defaultBpjsHealth: { label: "BPJS Kesehatan Default (%)", kind: "rate", default: 0, min: 0, max: 100 },
      salaryExpenseAccount: { label: "Akun Beban Gaji", kind: "account", default: "6100" },
      pph21PayableAccount: { label: "Akun Utang PPh 21", kind: "account", default: "2200" },
      payrollPayableAccount: { label: "Akun Utang Gaji", kind: "account", default: "2211" },
      payrollDeductionAccount: { label: "Akun Utang Iuran Pensiun & BPJS", kind: "account", default: "2210" },
    },
  },
  tax: {
    label: "Pajak",
    fields: {
      taxEnabled: { label: "Pajak Aktif", kind: "bool", default: false, column: "tax_enabled" },
      taxRate: { label: "Tarif PPN (%)", kind: "rate", default: 11, min: 0, max: 100, column: "tax_rate" },
      defaultPph23Rate: { label: "Tarif Default PPh 23 (%)", kind: "rate", default: 2, min: 0, max: 100 },
      defaultPph26Rate: { label: "Tarif Default PPh 26 (%)", kind: "rate", default: 20, min: 0, max: 100, column: "default_pph26_rate" },
      defaultTransactionCode: { label: "Kode Transaksi Faktur Pajak", kind: "string", default: "04" },
      isPkp: { label: "Perusahaan PKP", kind: "bool", default: false, column: "is_pkp" },
      dppFactor: { label: "Faktor DPP PPN 12%", kind: "enum", default: "1", options: ["1", "11/12"], column: "dpp_factor" },
      vatOutputAccount: { label: "Akun PPN Keluaran", kind: "account", default: "2110" },
      vatInputAccount: { label: "Akun PPN Masukan", kind: "account", default: "1150" },
      vatPayableAccount: { label: "Akun Utang PPN", kind: "account", default: "2200" },
      vatOverpaymentAccount: { label: "Akun Lebih Bayar PPN (Kompensasi)", kind: "account", default: "1160" },
      pphPayableAccount: { label: "Akun Utang PPh", kind: "account", default: "2200" },
      umkmExpenseAccount: { label: "Akun Beban PPh Final UMKM", kind: "account", default: "6900" },
      umkmPayableAccount: { label: "Akun Utang PPh Final UMKM", kind: "account", default: "2200" },
      pphPrepaidAccount: { label: "Akun PPh Dibayar Dimuka", kind: "account", default: "1160" },
    },
  },
  bank: {
    label: "Kas & Bank",
    fields: {
      defaultCashAccount: { label: "Akun Kas Default", kind: "account", default: "1100" },
      defaultBankAccount: { label: "Akun Bank Default", kind: "account", default: "1110" },
    },
  },
  accounting: {
    label: "Akuntansi",
    fields: {
      retainedEarningsAccount: { label: "Akun Laba Ditahan", kind: "account", default: "3200" },
      receivableAccount: { label: "Akun Piutang Usaha", kind: "account", default: "1200" },
      payableAccount: { label: "Akun Utang Usaha", kind: "account", default: "2100" },
      cogsAccount: { label: "Akun Harga Pokok Penjualan", kind: "account", default: "5100" },
      depreciationExpenseAccount: { label: "Akun Beban Penyusutan", kind: "account", default: "6300" },
      roundingDifferenceAccount: { label: "Akun Selisih Pembulatan", kind: "account", default: "5990" },
      openingBalanceEquityAccount: { label: "Akun Ekuitas Saldo Awal", kind: "account", default: "3200" },
    },
  },
  manufacturing: {
    label: "Produksi / Manufaktur",
    fields: {
      wipAccount: { label: "Akun Barang Dalam Proses", kind: "account", default: "1350" },
      laborCostAccount: { label: "Akun Biaya Tenaga Kerja", kind: "account", default: "5210" },
      overheadCostAccount: { label: "Akun Biaya Overhead", kind: "account", default: "5220" },
      varianceAccount: { label: "Akun Selisih Biaya Produksi", kind: "account", default: "5320" },
    },
  },
  projects: {
    label: "Proyek",
    fields: {
      defaultProjectCostAccount: { label: "Akun Biaya Proyek", kind: "account", default: "5100" },
      defaultProjectRevenueAccount: { label: "Akun Pendapatan Proyek", kind: "account", default: "4100" },
    },
  },
  shipping: {
    label: "Pengiriman",
    fields: {
      defaultFobTerm: { label: "Termin FOB Default", kind: "enum", default: "", options: FOB_OPTIONS },
      defaultShippingAccount: { label: "Akun Beban Pengiriman", kind: "account", default: "6900" },
      shippingMemo: { label: "Catatan Default Pengiriman", kind: "string", default: "" },
    },
  },
  expense: {
    label: "Biaya / Beban",
    fields: {
      defaultExpenseAccount: { label: "Akun Beban Default", kind: "account", default: "6900" },
      defaultVatInputAccount: { label: "Akun PPN Masukan Default", kind: "account", default: "1150" },
      expenseMemo: { label: "Catatan Default Beban", kind: "string", default: "" },
      prepaidRentAccount: { label: "Akun Sewa Dibayar Dimuka", kind: "account", default: "1540" },
      prepaidRenovationAccount: { label: "Akun Renovasi Dibayar Dimuka", kind: "account", default: "1550" },
      rentExpenseAccount: { label: "Akun Beban Sewa", kind: "account", default: "6200" },
      renovationExpenseAccount: { label: "Akun Beban Renovasi", kind: "account", default: "6320" },
    },
  },
  approval: {
    label: "Persetujuan Transaksi",
    fields: {
      requireApproval: { label: "Wajib Persetujuan", kind: "bool", default: false },
      allowOverBudget: { label: "Izinkan Melebihi Anggaran", kind: "bool", default: false },
      emailNotification: { label: "Notifikasi Email", kind: "bool", default: false },
    },
  },
  numbering: {
    label: "Penomoran Dokumen",
    fields: {
      defaultJournalPrefix: { label: "Prefix Jurnal Default", kind: "string", default: "JV" },
      resetPolicy: { label: "Reset Nomor", kind: "enum", default: "YEARLY", options: ["NONE", "YEARLY", "MONTHLY"] },
    },
  },
  email: {
    label: "Email & Notifikasi",
    fields: {
      smtpFrom: { label: "Email Pengirim (From)", kind: "string", default: "", column: "smtp_from" },
      senderName: { label: "Nama Pengirim", kind: "string", default: "" },
      invoiceSubject: { label: "Subjek Email Faktur", kind: "string", default: "Faktur Penjualan" },
      quoteSubject: { label: "Subjek Email Penawaran", kind: "string", default: "Penawaran Penjualan" },
      salesOrderSubject: { label: "Subjek Email Pesanan Penjualan", kind: "string", default: "Pesanan Penjualan" },
      purchaseOrderSubject: { label: "Subjek Email Pesanan Pembelian", kind: "string", default: "Pesanan Pembelian" },
      bodyTemplate: { label: "Template Isi Email (placeholder {{number}} {{company}} {{partner}} {{date}} {{total}} {{memo}})", kind: "text", default: "" },
      sendInvoiceEmail: { label: "Kirim Email Faktur Otomatis", kind: "bool", default: false },
    },
  },
  reports: {
    label: "Laporan & Cetak",
    fields: {
      dateFormat: { label: "Format Tanggal", kind: "enum", default: "YYYY-MM-DD", options: ["YYYY-MM-DD", "DD/MM/YYYY"], column: "date_format" },
      includeZeroBalance: { label: "Tampilkan Saldo Nol", kind: "bool", default: false },
      rowsPerPage: { label: "Baris per Halaman", kind: "int", default: 50, min: 10, max: 500 },
    },
  },
};

export const MODULE_PREFERENCE_MODULES = Object.keys(MODULE_SPECS);
export const MODULE_PREFERENCE_COUNT = MODULE_PREFERENCE_MODULES.length;

interface StoredRow {
  values: unknown;
}

async function loadCompanySettingsRow(db: Queryable, companyId: string): Promise<Record<string, unknown>> {
  await db.query("INSERT INTO company_settings (company_id) VALUES ($1) ON CONFLICT DO NOTHING", [companyId]);
  const r = await db.query<Record<string, unknown>>("SELECT * FROM company_settings WHERE company_id = $1", [companyId]);
  return r.rows[0] || {};
}

async function loadStoredValues(db: Queryable, companyId: string, module: string): Promise<Record<string, unknown>> {
  const r = await db.query<StoredRow>("SELECT values FROM module_preferences WHERE company_id = $1 AND module = $2", [companyId, module]);
  if (!r.rows.length) return {};
  const raw = r.rows[0].values;
  if (!raw) return {};
  if (typeof raw === "string") {
    try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
  }
  return raw as Record<string, unknown>;
}

function specFor(module: string): ModuleSpec {
  const spec = MODULE_SPECS[module];
  if (!spec) throw new LedgerError(`Unknown preference module: ${module}`, 404);
  return spec;
}

function normalizeValue(field: PreferenceFieldSpec, value: unknown): string | number | boolean {
  if (field.kind === "bool") return Boolean(value);
  if (field.kind === "int") {
    const n = Number(value);
    if (!Number.isInteger(n)) throw new LedgerError(`Invalid ${field.label}`, 400);
    if (field.min !== undefined && n < field.min) throw new LedgerError(`Invalid ${field.label}`, 400);
    if (field.max !== undefined && n > field.max) throw new LedgerError(`Invalid ${field.label}`, 400);
    return n;
  }
  if (field.kind === "rate") {
    const v = String(value ?? "0").trim();
    if (!/^-?\d+(\.\d+)?$/.test(v)) throw new LedgerError(`Invalid ${field.label}`, 400);
    const n = Number(v);
    if (field.min !== undefined && n < field.min) throw new LedgerError(`Invalid ${field.label}`, 400);
    if (field.max !== undefined && n > field.max) throw new LedgerError(`Invalid ${field.label}`, 400);
    return fmt(dec(v));
  }
  const s = value === null || value === undefined ? "" : String(value);
  if (field.kind === "enum" && !(field.options || []).includes(s))
    throw new LedgerError(`Invalid ${field.label}`, 400);
  if (field.pattern && s !== "" && !new RegExp(field.pattern).test(s))
    throw new LedgerError(`Invalid ${field.label}`, 400);
  return s;
}

async function effectiveValue(
  db: Queryable,
  companyId: string,
  csRow: Record<string, unknown>,
  field: PreferenceFieldSpec,
  stored: Record<string, unknown>,
  key: string,
): Promise<string | number | boolean> {
  if (Object.prototype.hasOwnProperty.call(stored, key)) {
    return normalizeValue(field, stored[key]);
  }
  let raw: unknown;
  if (field.column && Object.prototype.hasOwnProperty.call(csRow, field.column)) raw = csRow[field.column];
  if (raw === null || raw === undefined || raw === "") return field.default;
  if (field.kind === "bool") return Boolean(raw);
  if (field.kind === "int") return Number(raw);
  if (field.kind === "rate") return fmt(dec(String(raw)));
  return String(raw);
}

export interface ModulePreferenceView {
  module: string;
  label: string;
  fields: Array<{
    key: string;
    label: string;
    kind: PreferenceKind;
    min?: number;
    max?: number;
    options?: string[];
  }>;
  values: Record<string, string | number | boolean>;
}

async function buildView(db: Queryable, companyId: string, module: string, csRow?: Record<string, unknown>, stored?: Record<string, unknown>): Promise<ModulePreferenceView> {
  const spec = specFor(module);
  const cs = csRow || (await loadCompanySettingsRow(db, companyId));
  const sv = stored || (await loadStoredValues(db, companyId, module));
  const values: Record<string, string | number | boolean> = {};
  const fields: ModulePreferenceView["fields"] = [];
  for (const [key, field] of Object.entries(spec.fields)) {
    values[key] = await effectiveValue(db, companyId, cs, field, sv, key);
    fields.push({
      key,
      label: field.label,
      kind: field.kind,
      ...(field.min !== undefined ? { min: field.min } : {}),
      ...(field.max !== undefined ? { max: field.max } : {}),
      ...(field.options ? { options: field.options } : {}),
    });
  }
  return { module, label: spec.label, fields, values };
}

export async function getModulePreferences(db: Queryable, companyId: string, module: string): Promise<ModulePreferenceView> {
  return buildView(db, companyId, module);
}

export async function listModulePreferences(db: Queryable, companyId: string): Promise<{ data: ModulePreferenceView[] }> {
  const cs = await loadCompanySettingsRow(db, companyId);
  const r = await db.query<{ module: string; values: unknown }>("SELECT module, values FROM module_preferences WHERE company_id = $1", [companyId]);
  const storedByModule = new Map<string, Record<string, unknown>>();
  for (const row of r.rows) {
    let v = row.values;
    if (typeof v === "string") { try { v = JSON.parse(v); } catch { v = {}; } }
    storedByModule.set(row.module, (v || {}) as Record<string, unknown>);
  }
  const data: ModulePreferenceView[] = [];
  for (const module of MODULE_PREFERENCE_MODULES) {
    data.push(await buildView(db, companyId, module, cs, storedByModule.get(module) || {}));
  }
  return { data };
}

export async function updateModulePreferences(
  db: Queryable,
  ctx: { companyId: string },
  module: string,
  body: Record<string, unknown>,
): Promise<ModulePreferenceView> {
  const spec = specFor(module);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new LedgerError("Invalid preference payload", 400);
  const stored = await loadStoredValues(db, ctx.companyId, module);
  const merged: Record<string, unknown> = { ...stored };
  for (const [key, raw] of Object.entries(body)) {
    const field = spec.fields[key];
    if (!field) throw new LedgerError(`Unknown preference field: ${key}`, 400);
    if (field.kind === "account") {
      const code = String(raw ?? "").trim();
      if (!code) throw new LedgerError(`Account code not found: ${code}`, 400);
      const acc = await db.query("SELECT id FROM accounts WHERE company_id = $1 AND code = $2", [ctx.companyId, code]);
      if (!acc.rows.length) throw new LedgerError(`Account code not found: ${code}`, 400);
      merged[key] = code;
    } else if (field.kind === "warehouse") {
      const id = String(raw ?? "").trim();
      if (id) {
        const wh = await db.query("SELECT id FROM warehouses WHERE company_id = $1 AND id = $2", [ctx.companyId, id]);
        if (!wh.rows.length) throw new LedgerError("Warehouse not found", 400);
      }
      merged[key] = id;
    } else {
      merged[key] = normalizeValue(field, raw);
    }
  }
  await db.query(
    `INSERT INTO module_preferences (company_id, module, values, updated_at)
     VALUES ($1, $2, $3::jsonb, now())
     ON CONFLICT (company_id, module) DO UPDATE SET values = EXCLUDED.values, updated_at = now()`,
    [ctx.companyId, module, JSON.stringify(merged)],
  );
  return buildView(db, ctx.companyId, module, undefined, merged);
}

/** Nilai efektif satu kunci preferensi (override modul → company_settings → default). */
export async function getModulePreferenceValue(
  db: Queryable,
  companyId: string,
  module: string,
  key: string,
): Promise<string | number | boolean> {
  const view = await buildView(db, companyId, module);
  if (!(key in view.values)) throw new LedgerError(`Unknown preference field: ${key}`, 400);
  return view.values[key];
}

/** Semua nilai efektif satu modul sebagai objek polos. */
export async function getModulePreferenceValues(
  db: Queryable,
  companyId: string,
  module: string,
): Promise<Record<string, string | number | boolean>> {
  return (await buildView(db, companyId, module)).values;
}

export type FeatureModule = "sales" | "purchase" | "inventory" | "payroll" | "tax";

/** Tolak transaksi modul bila toggle fitur di Preferensi Umum dimatikan. */
export async function assertModuleEnabled(
  db: Queryable,
  companyId: string,
  module: FeatureModule,
): Promise<void> {
  const enabled = await getModulePreferenceValue(db, companyId, "general", `${module}Enabled`);
  if (!enabled) throw new LedgerError(`Module ${module} is disabled`, 403);
}
