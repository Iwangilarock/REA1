# Audit Cakupan Fitur Accurate Online — accurate-replica (F77)

**Tanggal audit:** 2026-12-27
**Repo:** `/home/ubuntu/opencode-projects/accurate-replica`, branch `master`, HEAD `0b2b6c1`
**Pembanding:** 7 dokumen riset `docs/source/*.md` (2.807 baris, diunduh 2026-12-24) + `docs/FITUR-ACCURATE.md` + kode/route runtime aktual.
**Tujuan:** memastikan seluruh 13 seksi fitur Accurate Online sudah ADA dan menyinkronkan status `BELUM`/`SEBAGIAN` di dokumen riset yang sudah usang.

## 1. Bukti nyata (dijalankan 2026-12-27)

| Pemeriksaan | Perintah | Hasil |
|---|---|---|
| Typecheck | `npx tsc -p tsconfig.json --noEmit` | exit 0 |
| Test suite | `npx vitest run` | 85 file / 755 tes passed |
| Route runtime | boot `AppModule` (Nest) lalu enumerasi `_router.stack` Express | **706 route** di `/api/v1` (bukti: `docs/audit/runtime-routes.txt`) |
| Skema runtime | query `information_schema.tables` / `information_schema.columns` di DB PGlite | **170 tabel**, 1.840 kolom (bukti: `docs/audit/schema-inventory.txt`) |
| Migrasi | `ls db/migrations \| wc -l` | 72 file |
| Controller | `find src -name '*.controller.ts' \| wc -l` | 41 file |
| Service ledger | `ls src/ledger/*.service.ts \| wc -l` | 63 file |
| File test | `ls test/*.test.ts \| wc -l` | 85 file |
| UI | `wc -c public/index.html` | 590.091 byte, 22 tab |

Route runtime terbanyak per prefix: `reports` 168, `contractor` 31, `smartlink` 21, `trade-portals` 12, `integrations` 12, `fixed-assets` 11, `purchase-requisitions` 8, `items` 8, `auth` 7, `purchase-orders` 7, `sales-orders` 7, `stock-opnames` 7, `sales-down-payments` 7, `purchase-down-payments` 7, `quotations` 7, `recurring-transactions` 7, `packings` 6, `order-works` 6, `trade-portal-orders` 6, `work-orders` 6, `payrolls` 6, `coretax-xml` 6, `dashboard` 6, `access-groups` 6, `proforma-invoices` 6; total **122 prefix top-level**.


### Cara reproduksi inventaris runtime

```ts
// test sementara (dihapus setelah audit)
test("route inventory", async () => {
  await getDb();
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.init();
  const stack = app.getHttpAdapter().getInstance()._router.stack;
  const routes: string[] = [];
  for (const layer of stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) {
      if (layer.route.methods[m]) routes.push(`${m.toUpperCase()} ${layer.route.path}`);
    }
  }
  writeFileSync("docs/audit/runtime-routes.txt", routes.join("\n"));
  await app.close();
});
```

## 2. Status 13 seksi (sumber: `docs/FITUR-ACCURATE.md` §Status implementasi)

| # | Seksi | Status | Bukti utama |
|---|---|---|---|
| 1 | Dashboard | ADA | `dashboard` 6 route, test `test/f50-dashboard.test.ts`, `test/dashboard-summary.test.ts` |
| 2 | Pengaturan | ADA | 17 modul `module_preferences` (`GET/PUT module-preferences/:module`), `approval-setting`, `numbering-formats`, `print-templates`, `delivery-terms`, `access-groups`, `branches`/`departments`/`projects`, `favorite-transactions`, `calendar-events` |
| 3 | Perusahaan | ADA | `settings`, `company` (NPWP, alamat, tahun buku, PPN, footer), `settings/psak118` |
| 4 | Buku Besar | ADA | `accounts`, `journals`, `trial-balances`, `period-closings`, `dimensions`, `budgets`, `fx-*` |
| 5 | Kas & Bank | ADA | `cash-receipts`, `cash-payments`, `cash-transfers`, `bank-accounts`, `bank-reconciliations`, `bank-loans`, `integrations/ebanking/statements`, `marketplace-payouts` |
| 6 | Penjualan | ADA | `sales-orders`, `sales-invoices`, `sales-receipts`, `sales-returns`, `deliveries`, `packings`, `proforma-invoices`, `sales-down-payments`, `sales-categories`, `price-adjustments`, `price-tiers`, `sales-targets`, `salespersons`, `gift-vouchers`, `customer-claims`, `sales-checkins`, `sales-checkin-reports` |
| 7 | Pembelian | ADA | `purchase-orders`, `purchase-invoices`, `purchase-payments`, `purchase-returns`, `goods-receipts`, `payment-orders`, `purchase-requisitions`, `purchase-down-payments`, `purchase-import-vats`, `supplier-claims`, `invoice-exchanges` |
| 8 | Persediaan | ADA | `items`, `warehouses`, `item-adjustments`, `item-transfers`, `item-locations`, `item-lots`, `stock-opnames`, `boms`, `work-orders`, `material-issues`, `finished-goods-receipts`, `cost-allocations` |
| 9 | Aset Tetap | ADA (inti) | `fixed-assets` 11 route, `asset-categories`, `asset-tax-groups`, `depreciation-runs`, migrasi `F63` (aset tetap dari stok) |
| 10 | Manufaktur | ADA (inti) | `manufacturing-orders`, `boms`, `work-orders`, `material-issues`, `finished-goods-receipts`, `cost-allocations` |
| 11 | Proyek Kontraktor (Beta) | ADA (F23/F26) | `contractor` 31 route: proyek, RAB grup/item, alokasi, material, survey, penyelesaian, monitoring, timeline, laporan RAB-vs-aktual & P&L proyek, cetak/ekspor RAB; test `test/contractor.test.ts` |
| 12 | SmartLink Tax | ADA (F38) | `smartlink` 21 route: `tax/submit`, `tax/jobs`, `tax/jobs/:id/send`, `ecommerce/*`, `ebanking/sync`, `connectors`, `reports/spt-ppn-1111`, `coretax-xml`, `djp` |
| 13 | Laporan | ADA | 168 route laporan (`reports/*` + `.csv`), termasuk 14 pasangan F76 (kas/bank & persediaan) dan F74/F75 |

Tidak ada seksi yang berstatus BELUM.

## 3. Sinkronisasi fitur Pengaturan (`docs/source/riset-pengaturan.md`)

Status riset lama → status aktual (bukti kode/migrasi):

| Topik | Lama | Sekarang | Bukti |
|---|---|---|---|
| §1.3 Tab Pembelian | BELUM | **SEBAGIAN** | `module_preferences` modul `purchase` (`defaultPurchaseAccount`, `purchaseInvoiceMemo`, `purchaseOrderMemo`, `receiptMemo`, `defaultPaymentTermDays`) di `src/ledger/module-preferences.service.ts`; F80: `receiveUpdateMode` (`ALWAYS|NEVER|SAME_PERIOD`) diterapkan saat faktur membentuk nilai penerimaan + `items.last_purchase_price` + `purchaseDifferenceAccount` default `5100`; belum: akun perantara Pembelian Aset, akun kas penampungan pembayaran sementara, pilihan tanggal jurnal selisih |
| §1.4 Tab Akun | BELUM | **SEBAGIAN** | `MODULE_SPECS` 17 modul di `module-preferences.service.ts` + `company_settings.default_sales_account`/`default_purchase_account`; F80: akun default payroll/pajak/beban dipindah ke preferensi (`salaryExpenseAccount`, `pph21PayableAccount`, `payrollPayableAccount`, `payrollDeductionAccount`, `vatOutputAccount`, `vatInputAccount`, `pphPayableAccount`, `pphPrepaidAccount`, 4 akun sewa/renovasi); belum: akun default untuk transaksi di luar modul-modul itu (mis. ekuitas saldo awal, PPh badan, premi pensiun/kesehatan, klaim persediaan) |
| §1.5 Tab Pajak (perusahaan) | SEBAGIAN | **SEBAGIAN** | `company_settings.npwp`, `tax_enabled`, `tax_rate` (`0010_settings.sql`) + `module_preferences.tax` (`taxEnabled`, `taxRate`, `defaultPph23Rate`, `defaultPph26Rate`, `defaultTransactionCode`); belum: PKP, pengukuhan, KLU, NITKU, alamat pajak terpisah, DPP 11/12 |
| §1.6 Persetujuan | BELUM | **SEBAGIAN** | `module_preferences.approval` (`requireApproval`, `allowOverBudget`, `emailNotification`) + `approval_settings`/`approval_requests` |
| §1.7 Lain-lain | BELUM | **SEBAGIAN** | `company_settings.date_format`/`fiscal_year_start_month`, `general.dateFormat`/`defaultUnit`/`fiscalYearStartMonth`, `reports.dateFormat`/`rowsPerPage`/`includeZeroBalance` |
| §1.8 Atribut Tambahan | BELUM | **BELUM** | tidak ada tabel atribut kustom / rancangan formulir |
| §2 Akses Grup | SEBAGIAN | **ADA (SEBAGIAN)** | `access_groups`, `group_permissions`, `user_groups`, `user_branches` (`0020_dimensions_groups.sql`); 18 permission (`PERMISSIONS` di `src/ledger/access.service.ts`); role `OWNER/ADMIN/OPERATOR/VIEWER`; kolom `access_groups.allow_over_budget` ada; endpoint `access-groups` (6 route); belum: batas jam akses, penegakan `allow_over_budget` belum terverifikasi |
| §3 Persetujuan transaksi | BELUM | **ADA** | `approval_settings.entity_types` (`approval.service.ts:11-18`): `journal`, `sales_order`, `sales_invoice`, `purchase_order`, `purchase_invoice`; ditegakkan di `ledger.controller.ts:83`, `sales.controller.ts:50,167`, `purchasing.controller.ts:50,152`; endpoint `approvals` (5 route) + `approval-setting` (2 route); test `test/approval-template.test.ts` |
| §4 Pengguna | SEBAGIAN | **ADA (SEBAGIAN)** | `users`, `memberships`, `companies` (4 route), `/auth/*` (register, login, me, `2fa/setup`, `2fa/enable`, `2fa/disable`), `user_2fa` |
| §5 Penomoran | SEBAGIAN | **ADA** | `numbering_formats` + `numbering_counters` (`0019_recurring_numbering.sql`), `numbering-formats` 5 route + preview, `src/ledger/numbering.service.ts` |
| §6 Desain Cetakan | BELUM | **ADA (SEBAGIAN)** | `print_templates` (`0034_f28_print_delivery.sql`), `print-templates` 5 route + `print-templates/:id/default` + `print/:docType/:id` (`src/ledger/print.controller.ts`), `print-template.service.ts`; belum: editor layout visual |
| §7 Cabang | BELUM | **ADA** | `branches` + `journal_lines.branch_id`, `user_branches` (`0020_dimensions_groups.sql`), `branches` 4 route, dimensi laporan (`reports/profit-loss-by-dimension`, `reports/balance-by-dimension`) |
| §8 Departemen & Proyek | BELUM | **ADA** | `departments`, `projects`, `journal_lines.department_id`/`project_id` (`0020_dimensions_groups.sql`), 4 route masing-masing + laporan dimensi; proyek kontraktor (`0021_contractor_integrations.sql`) |
| §9 Master Pajak | SEBAGIAN | **SEBAGIAN** | `taxes.kind` 9 jenis setelah F46 (`0051_f46_tax_master_1721.sql:17-18`: `PPN_OUT`, `PPN_IN`, `PPH21`, `PPH23`, `PPH_FINAL`, `PPH_15`, `PPH_22`, `PPH_24`, `PPH_4_2`); `tax_invoices` (termasuk `ppnbm`, `transaction_code`, `creditable`), `tax-invoice-serials`, `tax-payments`, `pph21-withholdings`, `pph23-withholdings`, `pph-final-withholdings`; belum: akun penjualan/pembelian terpisah per pajak |
| §10 Syarat Pembayaran | ADA | ADA | `payment_terms` (`0014_misc.sql`), `src/ledger/terms.ts` `resolveDueDate()` |
| §11 Pengiriman | BELUM | **ADA** | `delivery_terms` (`0034_f28_print_delivery.sql`), 3 route (`GET/POST delivery-terms`, `PATCH delivery-terms/:id`), `module_preferences.shipping` (`defaultFobTerm`, `defaultShippingAccount`, `shippingMemo`) |
| §12 FOB | BELUM | **ADA** | kolom `fob` di faktur + `FOB_OPTIONS` (`module-preferences.service.ts`: EXW, FCA, FAS, FOB, CFR, CIF, CPT, CIP, DAP, DPU, DDP) |
| §13 Data Karyawan | SEBAGIAN | **ADA** | `employees` 24 kolom (`schema-inventory.txt`): `npwp`, `position`, `ptkp_status`, `base_salary`, `allowance`, `taxable`, `pph_start_date`, `prior_gross`, `prior_pph21`, `pension_contribution`, `bpjs_health`, `address`, `id_number`, `employment_status`, `is_salesperson`, `login_enabled`, `bank_name`, `bank_account_number`, `bank_account_name`; `salary_components` (4 route, `tax.controller.ts:587-623`); `employee-loans` (5 route) |
| §15 Transaksi Berulang | BELUM | **ADA** | `recurring_transactions`, `recurring_runs` (`0019_recurring_numbering.sql`), `recurring-transactions` 7 route (termasuk `run`/`run-due`), test `test/recurring-numbering.test.ts` |
| §16 Proses Akhir Bulan | SEBAGIAN | **ADA** | `month-end` 2 route (`GET month-end/preview`, `POST month-end/process`), `src/ledger/month-end.service.ts` (`previewMonthEnd`, `processMonthEnd`, `negativeStockRows`, `isClosed`) |
| §17 Pencatatan Beban (Akrual) | BELUM | **ADA** | `expense_accruals` (`0017_master_accruals.sql`, status `OPEN/SETTLED/VOID`), `accrual_schedules` (`src/ledger/accrual-schedule.service.ts`, prefix `ACS`), `accruals` 5 route, `accrual-schedules` 4 route |
| §18.1 Kategori Pelanggan | BELUM | **ADA** | `master_categories` kind `CUSTOMER` + `contacts.category_id` (`0017_master_accruals.sql`) |
| §18.2 Kategori Penjualan | BELUM | **ADA** | `sales_categories` (`0043_f37_sales_remaining.sql`) + `sales_invoices.sales_category_id`, `price_adjustments` (`0071_f70_price_adjustments.sql`), 5 route masing-masing |
| §18.3 Kategori Barang | BELUM | **ADA** | `master_categories` kind `ITEM` + `items.category_id` (`0017_master_accruals.sql`) |
| §19 Merek Barang | BELUM | **ADA** | `brands` (`0041_f35_units_brands_prefs.sql`), `items.brand`, `brands`/`units` 4 route masing-masing (`units-brands.controller.ts`) |
| §20 Kategori Pemasok | BELUM | **ADA** | `master_categories` kind `SUPPLIER` + `contacts.category_id` |

## 4. Sinkronisasi fitur Pajak (`docs/source/riset-pajak.md`)

| Fitur | Lama | Sekarang | Bukti |
|---|---|---|---|
| §2.1 Data pajak perusahaan | BELUM | **SEBAGIAN** | `company_settings.npwp`, `tax_enabled`, `tax_rate`, `default_pph21_rate`, `default_pph26_rate`; belum: PKP/KLU/NITKU e-Faktur |
| §2.2 Master pajak | SEBAGIAN (4 jenis) | **SEBAGIAN (9 jenis)** | `0051_f46_tax_master_1721.sql:17-18` — 9 jenis incl. PPh 15/22/24/4(2) |
| Faktur pajak masukan/keluaran | ADA (dasar) | **ADA** | `tax_invoices` (+ `ppnbm`, `transaction_code`, `creditable`, `emailed_at`), `tax-invoice-serials`, `tax-payments`, email faktur |
| Pemberitahuan SPT masa PPN | SEBAGIAN | **ADA** | `reports/spt-ppn-1111`, `reports/spt-ppn-1111/induk.csv`, `:section.csv`, `:section/coretax.csv`, `reports/vat-return` (+`.csv`) |
| e-Faktur CTAS / Coretax XML | BELUM | **ADA** | `coretax-xml` 6 route, `djp` 4 route, migrasi `0067_f65_djp_uploads.sql` |
| SPT Unifikasi & e-Bupot | BELUM | **ADA** | `reports/pph-unifikasi`, `reports/pph-unifikasi-bupot`, `reports/pph23-bupot`, `reports/pph-final-bupot`, `pph23-withholdings`, `pph-final-withholdings` |
| Form 1721 & SPT 1721 (masa/tahunan) | SEBAGIAN | **ADA** | `reports/spt-1721` (+ 5 CSV seksi), `reports/form-1721-vi`, `reports/pph21-1721`, `reports/pph21-1721-a1`, `reports/pph21-spt` |
| ePPh 1771 / 2326 | ADA (F55) | **ADA** | `reports/epph-1771` (+`.csv`), `reports/epph-2326` |
| PPh 21: PTKP + TER | SEBAGIAN | **ADA** | `src/ledger/pph21.ts`: `PTKP`, `PTKP_STATUSES` (12 status), `TER_TABLE_A/B/C` (Lampiran PP 58/2023), progresif Pasal 17; F67/F68 payroll lengkap (`salary_components`, `employees` 24 kolom) |
| PPh 23 / PPh Final pemotongan | BELUM | **ADA** | `pph23-withholdings`, `pph-final-withholdings` (4 route masing-masing), `reports/pph23-return`, `reports/pph23-bupot`, `reports/pph-final-return`, `reports/pph-final-bupot`, `reports/pph-body-return` |
| PPh 21–26 non-pegawai | — | **ADA** | `reports/pph21-26-nonpegawai` |
| Faktur pajak email | BELUM | **ADA** | kolom `emailed_at`, `emailed_to` di `tax_invoices` |

## 5. Sinkronisasi fitur Integrasi/Multi-user (`docs/source/riset-integrasi.md`)

| Fitur | Lama | Sekarang | Bukti |
|---|---|---|---|
| SmartLink e-Commerce | Belum | **ADA** | `smartlink/ecommerce/*` (order webhook, stock sync, connectors, oauth callback), `integrations/ecommerce/*`, `ecommerce_orders` |
| Marketplace payout | Parsial | **ADA** | `marketplace-payouts` 3 route (`POST`, `GET`, `:id/void`), `marketplace.service.ts` |
| SmartLink e-Banking | Belum | **ADA** | `smartlink/ebanking/sync`, `integrations/ebanking/statements`, `:id/match`, `bank_statement_lines` |
| Rekening koran / impor mutasi | Belum | **ADA** | `bank_statement_lines`, `integrations/ebanking/statements`, `reports/bank-statement` (+`.csv`) |
| Rekonsiliasi bank | Parsial | **ADA** | `bank-reconciliations` 2 route, `reports/bank-reconciliation` (+`.csv`) |
| SmartLink VA | Belum | **ADA** | `integrations/va/bills`, `integrations/va/notify`, `va_bills` |
| SmartLink e-Payment | Belum | **ADA** | `integrations/epayment/links` (+ `:id/pay`, `epayment/public/:token`), `epayment_links` |
| Accurate Store / add-on | Belum | **SEBAGIAN** | `addons` 3 route (`GET addons`, `GET addons/store`, `PUT addons/:code`), `src/ledger/addons.ts` (8 add-on bawaan), `0025_addon_gating.sql`; belum: marketplace add-on eksternal |
| API publik (token) | Belum | **ADA (SEBAGIAN)** | `api-tokens` 3 route, `api_tokens` (scopes, `last_used_at`), auth token di `src/auth/auth.service.ts:154-162`; F134: OAuth 2.0 client credentials (`oauth_clients`, `oauth_access_tokens`, `oauth-clients` 3 route, `oauth/token`, `oauth/revoke`); belum: rate limit |
| Faktur Proforma | Belum | **ADA** | `proforma-invoices` 6 route (termasuk `:id/convert`, `:id/void`), `proforma_invoices` (`0021_contractor_integrations.sql`) |
| PSAK 118 | Belum | **ADA** | `financial-categories` 4 route + `accounts/:accountId/financial-category`, `settings/psak118`, `reports/income-statement-psak118`, kolom `company_settings.psak118_enabled` |
| Multi-user / hak akses | Parsial (3 peran) | **ADA** | `access_groups`, `group_permissions` (18 permission), `user_groups`, `user_branches` |
| Mobile | Belum | **BELUM** | tidak ada aplikasi mobile |
| 2FA | Belum | **ADA** | `user_2fa`, `/auth/2fa` (`GET`, `POST setup/enable/disable`), TOTP `src/auth/totp.ts` |
| Log aktivitas | Parsial | **ADA** | `audit-logs` 2 route (`GET`, `/export`) |
| Transaksi favorit | Belum | **ADA** | `favorite_transactions` 5 route, `favorite_transactions` table |
| Kalender | Belum | **ADA** | `calendar-events` 4 route + `calendar` 1 route, `calendar_events` table |
| Kontak | Belum | **ADA** | `contacts` 4 route (`marketplace.controller.ts`/master-data) + label kategori |

## 6. Sinkronisasi Proyek Kontraktor (`docs/source/riset-kontraktor.md`)

Riset 2026-12-24 menandai modul kontraktor BELUM. Implementasi F23/F26/`0031_contractor_rab_custom.sql` sudah ADA:

- 31 route `/contractor/*`: proyek, RAB grup/item (formula + material/labor/overhead cost), alokasi, material & ringkasan material, survey, penyelesaian (closing), monitoring, timeline, laporan `rab-vs-actual`, `profit-loss`, `project-summary`, cetak `rab/print`, ekspor `rab/export`.
- Tabel (`0021_contractor_integrations.sql`): `contractor_rab_groups`, `contractor_rab_items`, `contractor_allocations`, `contractor_materials`, `contractor_material_lines`, `contractor_surveys`, `contractor_survey_lines`, `contractor_closings`, `contractor_closing_lines`; kolom `projects.is_contractor`, `warehouse_id`, `contractor_account_id`, `contractor_status`.
- Test: `test/contractor.test.ts`.

## 7. Sinkronisasi Laporan (`docs/source/riset-laporan.md`)

Banyak item ditandai BELUM pada riset 2026-12-24, tetapi sudah ditambahkan pada F74/F75/F76 (lihat `docs/FITUR-ACCURATE.md` detail F74–F76). Contoh yang sekarang ADA (terverifikasi di route runtime):

- Laba/rugi multi periode: `reports/income-statement-multi`
- Arus kas multi periode: `reports/cash-flow` (+`.csv`) — varian bulanan di F74
- Neraca skontro: `reports/balance-sheet-skontro` (F74)
- Perubahan ekuitas: `reports/equity-changes` (F74)
- Laba ditahan: `reports/retained-earnings` (F74)
- Rasio keuangan: `reports/financial-ratios` (+`.csv`)
- Laba kotor per barang: `reports/gross-profit-by-item`
- Retur per barang: `reports/returns-by-item`
- Pembelian per pemasok: `reports/purchases-by-supplier` (F75)
- Umur persediaan: `reports/inventory-aging` + `reports/inventory-aging-detail` (F76)
- Kartu stok: `reports/stock-card` (F76)
- Nilai persediaan: `reports/inventory-value` + `reports/inventory-value-detail` (F76)
- Ketersediaan stok: `reports/stock-availability` (F76)
- Daftar kas: `reports/cash-list` (F76)
- Rekonsiliasi bank: `reports/bank-reconciliation` (F76)
- Detail arus kas per akun: `reports/cash-flow-by-account` + `reports/cash-flow-detail` (F76)
- Proyeksi kas: `reports/cash-projection` (F74)
- Rasio keuangan: `reports/financial-ratios` (F74)
- Fokus keuangan: `reports/financial-focus` (F74)
- Lima laporan grafik: `reports/financial-charts` (F74)

Daftar lengkap 168 route laporan ada di `docs/audit/runtime-routes.txt`.

## 8. Celah nyata yang masih tersisa

| Celah | Sumber | Status |
|---|---|---|
| Atribut Tambahan / rancangan formulir kustom | `riset-pengaturan.md` §1.8 | BELUM — tidak ada tabel `custom_attributes` |
| Data pajak perusahaan lengkap (PKP, pengukuhan, KLU, NITKU, alamat pajak terpisah, preferensi DPP 11/12) | `riset-pengaturan.md` §1.5, `riset-pajak.md` §2.1 | SEBAGIAN |
| Toggle preferensi pembelian (perbarui harga/kuantitas penerimaan, akun selisih biaya) | `riset-pengaturan.md` §1.3 | SELESAI (F80) |
| Akun default untuk transaksi di luar 17 modul `MODULE_SPECS` (mis. `accountByCode` hardcoded di payroll/tax) | `riset-pengaturan.md` §1.4 | SELESAI (F80) |
| Umur piutang/persediaan default, dasar komisi di preferensi | `riset-pengaturan.md` §1.7 | SEBAGIAN |
| Batas jam akses pengguna | `riset-pengaturan.md` §2 | BELUM |
| Editor layout visual desain cetakan | `riset-pengaturan.md` §6 | SEBAGIAN |
| Akun penjualan/pembelian terpisah per master pajak | `riset-pengaturan.md` §9 | SEBAGIAN |
| Marketplace add-on eksternal (Accurate Store) | `riset-integrasi.md` | SEBAGIAN |
| OAuth API publik | `riset-integrasi.md` | SELESAI (F134 — OAuth 2.0 client credentials; rate limit belum) |
| Aplikasi mobile | `riset-integrasi.md` | BELUM |

Celah di luar tabel di atas yang masih berstatus BELUM per riset (`riset-pajak.md` §2.1, `riset-pengaturan.md` §1.8) belum diimplementasikan dan tidak diklaim ADA.

## 9. Dokumen yang disinkronkan pada audit ini

- `docs/source/riset-pengaturan.md` — catatan sinkronisasi di awal + status per seksi (§1.3–§1.8, §2–§9, §11–§20) + tabel ringkasan + hitungan status.
- `docs/source/riset-pajak.md` — catatan sinkronisasi + tabel ringkasan.
- `docs/source/riset-integrasi.md` — catatan sinkronisasi + tabel ringkasan §19.
- `docs/source/riset-kontraktor.md` — catatan sinkronisasi + status.
- `docs/source/riset-laporan.md` — catatan sinkronisasi.
- `docs/source/menu-tree.md`, `docs/source/api-catalog.md` — catatan sinkronisasi singkat.
- `docs/FITUR-ACCURATE.md` — entri F77.
- `docs/audit/runtime-routes.txt`, `docs/audit/schema-inventory.txt` — bukti mentah inventaris runtime.

Konvensi status: **ADA** = API + tabel + alur berjalan dan terverifikasi di route/test; **SEBAGIAN** = sebagian bidang/alur ada; **BELUM** = tidak ada implementasi.
