# Studi Fitur Accurate Online (referensi riset)

> Sumber utama: pusat tutorial resmi `help.accurate.id` (indeks https://help.accurate.id/product/fitur-aol/ dan tiap kategori, diambil 2026-12-24) + `docs/source/menu-tree.md` (dari `init.do`) + `docs/source/api-catalog.md` (dari HAR).
> Dokumen ini inventaris fitur + status implementasi di `accurate-replica`. Nama fitur = fakta fungsional; tidak ada aset/teks/branding Accurate yang disalin.

## Ringkasan kategori (help.accurate.id)

| Kategori | Submenu | Artikel |
|---|---|---|
| Dashboard | widget | 11 |
| Pengaturan | 6 | 6 |
| Perusahaan | 16 | 16 |
| Buku Besar | 8 | 10 |
| Kas & Bank | 12 | 12 |
| Penjualan | 20 | 30+ |
| Pembelian | 12 | 17 |
| Persediaan | 17 | 28 |
| Aset Tetap | 7 | 10 |
| Manufaktur | 18 | 19 |
| Proyek Kontraktor (Beta) | 8 | 11 |
| SmartLink Tax | 3 | 3 |
| Laporan | 9 | 9 |

Total ± 177 topik tutorial.

## Status implementasi di accurate-replica

Legenda: **ADA** (API+test+UI), **SEBAGIAN** (sebagian aturan/field), **BELUM**.

### 1. Dashboard (help) — BELUM
Widget: arus kas, beban, faktur terlewat/jatuh tempo, saldo kas & bank, laba rugi tahun ini, pelanggan berutang, aktivitas penjualan, permintaan barang antar cabang, pesanan penjualan, monitoring HPP & margin, laba per cabang.
Di menu-tree: widget upcoming-events, top-expense, sales, recently-transaction, purchase, profit-loss, net-sales, cash-flow.

### 2. Pengaturan — SEBAGIAN
- Preferensi (17 artikel): fitur per modul, periode, akun default, dll — **SEBAGIAN** (company_settings: pajak, tahun buku, footer).
- Akses Grup / hak akses — **ADA** (F22: `access-groups` CRUD + izin per modul 18 kunci via `GET/PUT access-groups/:id/permissions`; pemeriksaan `requireModulePermission` di semua controller; `allowOverBudget` per grup; role OWNER/ADMIN/OPERATOR/VIEWER; UI tab Dimensi & Akses).
- Pengguna — **ADA** (F22: `GET/POST/PUT/DELETE companies/:companyId/users` dengan role, `groupId`, `branchIds`; pembatasan cabang per user; hanya OWNER/ADMIN yang boleh kelola grup & pengguna).
- Penomoran (format nomor per dokumen, romawi, counter) — **ADA** (F21: `numbering-formats` + `numbering-counters`, token `{PREFIX}{YYYY}{YY}{MM}{DD}{ROMAN}{SEQ}{SEQ:n}`, reset NONE/YEARLY/MONTHLY, counter per periode, preview, fallback `PREFIX-000000` bila tidak ada format; berlaku untuk semua pemanggil `nextNumber`).
- Desain Cetakan (40 artikel) — **BELUM**.
- Penyetuju Transaksi / Approval — **ADA** (F22: `approval-setting` toggle, jurnal operator yang dikirim saat approval aktif disimpan sebagai `approvals` PENDING tanpa posting; `approve`/`reject`/`batch-approve`; jurnal baru diposting setelah approve; transaksi tertahan tidak masuk laporan; audit peminta & pemutus; UI di tab Dimensi & Akses).

### 3. Perusahaan — SEBAGIAN
- Mata Uang — **ADA** (F8: currencies, kurs).
- Cabang — **ADA** (F22: `branches` CRUD (nama, telepon, alamat), dimensi `branchId` di jurnal, laporan `reports/profit-loss-by-dimension` & `reports/balance-by-dimension` (dimension=branch|department|project), filter dimensi di trial balance/neraca/laba rugi; cabang yang sudah dipakai tidak bisa dihapus).
- Pajak (master pajak, akun pajak, PPN/PPh, tarif, kena pajak) — **SEBAGIAN** (F10: `taxes` PPN_OUT/PPN_IN/PPH21/PPH23, PPN di faktur/retur, `tax-invoice-serials` NSFP sederhana, `tax-invoices` keluaran/masukan + void, laporan `reports/vat-return`; F20: bukti potong PPh 23 `pph23-withholdings` WITHHELD/RECEIVED + void, `reports/pph23-return` + `.csv`, `reports/pph21-summary` + `.csv`; BELUM: e-Faktur CTAS/Legacy, email faktur pajak, PPNBM, SPT 15/1721/ePPh, 1721-A1, e-Bupot upload).
- Syarat Pembayaran (payment term) — **ADA** (F14: `payment-terms`, dropdown faktur jual/beli).
- Pengiriman / FOB — **BELUM**.
- Gaji dan Tunjangan / Karyawan — **SEBAGIAN** (F10: `employees`, `payrolls`, `reports/payroll-summary`; F20: `pph21.ts` PTKP 12 status, TER Kategori A/B/C PP 58/2023, progresif Pasal 17 + biaya jabatan 5% maks 6jt; payroll `calculation` RATE/TER/ANNUAL + `pph21_info`; BELUM: 1721-A1, THR/Desember true-up, iuran pensiun/BPJS).
- Transaksi Berulang (recurring) — **ADA** (F21: `recurring-transactions` template jurnal dengan frekuensi DAILY/WEEKLY/MONTHLY/QUARTERLY/YEARLY + interval, tanggal mulai/akhir, run manual & `run-due` catch-up, jurnal source `REC`, auto-nonaktif setelah `endDate`; UI tab Berulang & Tutup Buku).
- Proses Akhir Bulan (tutup buku, penyusutan via proses, cegah stok minus) — **ADA** (F17 `period-closings`; F21 `GET /month-end/preview` + `POST /month-end/process`: pra-cek stok minus menolak seluruh proses, urutan tetap recurring → penyusutan → revaluasi kurs → tutup buku, status per langkah DONE/SKIPPED/ERROR).
- Departemen & Proyek — **ADA** (F22: `departments` & `projects` CRUD dengan induk/hierarki, proyek: no kontrak, pelanggan, kontak, manajer, tgl mulai/selesai, % penyelesaian, alamat; dimensi `departmentId`/`projectId` di jurnal dan laporan per dimensi).
- Kontak, Kalender, Log Aktivitas, Transaksi Favorit (memorize) — **BELUM** (audit ada internal).

### 4. Buku Besar — SEBAGIAN
- Akun Perkiraan (COA) — **ADA** (F1).
- Jurnal Umum + Histori/Log — **ADA** (jurnal + void/reverse).
- Pencatatan Beban (expense accrual) — **ADA** (F19: `/accruals` → jurnal Dr beban / Cr 2160 Utang Beban, `/settle` Dr utang / Cr bank, `/void` reversal; laporan `reports/expense-accruals` + umur; auto-jurnal akrual berulang BELUM).
- Pencatatan Gaji (+PPh 21, THR, karyawan baru, Desember) — **SEBAGIAN** (F20 payrolls mode RATE/TER/ANNUAL; THR/Desember true-up BELUM).
- Anggaran / Transfer Anggaran / Monitor Anggaran — **SEBAGIAN** (F13: `budgets` + `reports/budget-variance`; transfer anggaran BELUM).
- Pinjaman Karyawan — **BELUM**.
- Histori Akun — **SEBAGIAN** (bisa lihat buku besar per akun; buku besar pembantu piutang/utang, kartu uang muka, retur per barang, laba ditahan, perubahan ekuitas, arus kas multi periode, perbandingan periode F26.2).

### 5. Kas & Bank — SEBAGIAN
- Pembayaran, Penerimaan, Transfer Bank — **ADA** (F3).
- Rekonsiliasi Bank, Rekening Koran, Histori Bank — **SEBAGIAN** (rekonsiliasi ada; rekening koran/bank book belum).
- Pencairan Pinjaman, Pembayaran Angsuran, Pelunasan Pinjaman — **BELUM**.
- SmartLink e-Banking / VA / e-Payment — **BELUM** (integrasi pihak ketiga; di luar inti).

### 6. Penjualan — SEBAGIAN
- Pelanggan, Kategori Pelanggan — **SEBAGIAN** (F19: master `contacts` CUSTOMER/SUPPLIER/BOTH + `master_categories`; dokumen penjualan masih `customerName` teks bebas, belum pakai contactId).
- Penawaran Penjualan (quotation) — **ADA** (F13: `quotations`, accept/convert ke SO, void).
- Pesanan Penjualan (SO, dengan DP) — **ADA** (SO; DP kaitan **BELUM**).
- Pengiriman Pesanan (DO) — **ADA**.
- Uang Muka Penjualan (DP, potong faktur, DP dengan barang, saldo awal) — **SEBAGIAN** (F12: `sales-down-payments` + `apply` + void, akun Uang Muka; saldo awal & DP dengan barang BELUM).
- Faktur Penjualan (termasuk faktur dimuka, diskon bertingkat, harga grosir, PPh 23, valas) — **ADA** (dasar; fitur lanjutan **BELUM**).
- Penerimaan Penjualan (termasuk overpay, multi mata uang, bukti potong) — **ADA** (dasar).
- Retur Penjualan (dengan/tanpa faktur, tukar barang, dari faktur lunas, potong faktur lain, refund, retur DP) — **SEBAGIAN** (F12: `sales-returns` + void; tukar barang/potong faktur lain/refund DP BELUM).
- Tukar Faktur, Klaim Pelanggan, Pengepakkan Barang, Faktur Proforma, Gift Voucher, Target Penjualan, Komisi Penjualan, Penyesuaian Harga/Diskon, Kategori Penjualan — **BELUM**.
- Kategori Penjualan / harga grosir berdasarkan kuantitas — **BELUM**.
- SmartLink E-Commerce — **SEBAGIAN** (payout marketplace F8 ada; integrasi/order belum).
- Checkin, Trade Portal — **BELUM**.

### 7. Pembelian — SEBAGIAN
- Pemasok, Kategori Pemasok — **SEBAGIAN** (F19: master `contacts` type SUPPLIER/BOTH + kategori kind SUPPLIER; dokumen pembelian masih `supplierName` teks).
- Pesanan Pembelian (PO) — **ADA**.
- Penerimaan Barang — **ADA**.
- Uang Muka Pembelian (DP, partial, dari PO, barang, saldo awal) — **SEBAGIAN** (F12: `purchase-down-payments` + `apply` + void; saldo awal & DP dengan barang BELUM).
- Faktur Pembelian (termasuk pembulatan, alokasi biaya tambahan ke HPP, dilunasi pihak ketiga, PPN impor valas) — **SEBAGIAN** (dasar **ADA**; alokasi biaya tambahan/pembulatan **BELUM**).
- Pembayaran Pembelian (termasuk kelebihan bayar) — **ADA**.
- Retur Pembelian (dari faktur, sebagian, faktur lunas, dimuka, biaya, jasa) — **SEBAGIAN** (F12: `purchase-returns` + void; sebagian biaya/jasa BELUM).
- Perintah Pembayaran, Transfer Pemasok, Harga Pemasok, Klaim Pemasok — **BELUM**.

### 8. Persediaan — SEBAGIAN
- Barang & Jasa (termasuk jasa, non-persediaan, multi gudang, nomor seri, FIFO/Average, stok minus) — **ADA** (dasar, metode rata-rata & FIFO; nomor seri/batch/expiry F26).
- Gudang, Satuan Barang, Kategori Barang, Merek Barang — **SEBAGIAN** (F19: `items.categoryId` ke `master_categories` kind ITEM + `items.brand`; gudang F5; satuan teks; CRUD kategori bukan level satuan/merek terpisah).
- Penyesuaian Persediaan — **ADA** (F5).
- Permintaan Barang (purchase requisition) — **BELUM** (di menu-tree `purchase-requisition`).
- Pemindahan Barang (transfer gudang) — **ADA** (F13: `item-transfers` + void, mutasi per gudang; area ini juga dipakai F14 `stock-transfers`? cek route).
- Perintah Stok Opname + Hasil Stok Opname (proses 2 tahap, import excel) — **ADA** (F13: `stock-opnames` + count/post/void; import Excel/CSV F26).
- Pekerjaan Pesanan / Penyelesaian Pesanan (work order non-manufaktur), Pemenuhan Pesanan — **BELUM**.
- Penambahan Bahan Baku — **BELUM** (ada di manufaktur F6?
- Barang Stok Minimum (alert, beli otomatis) — **SEBAGIAN** (F13: laporan `reports/stock-minimum`; alert & beli otomatis BELUM).
- Pengisian Nomor Seri, Barang per Gudang, Aset Tetap ↔ Stok — **BELUM** (barang per gudang ada via stok per gudang).

### 9. Aset Tetap — ADA (inti)
- Aset Tetap (master, penyusutan) — **ADA** (F7).
- Kategori Aset Tetap / Pajak — **BELUM**.
- Perubahan Aset Tetap (revaluasi/kapitalisasi nilai) — **BELUM**.
- Disposisi Aset Tetap — **ADA**.
- Pindah Aset Tetap, Aset per Lokasi — **ADA** (F14: `POST /fixed-assets/:id/move`, riwayat mutasi, laporan aset per lokasi).
- Sewa dibayar dimuka (aset tak berwujud + amortisasi), renovasi/pembangunan — **SEBAGIAN** (metode garis lurus DDB SYD tersedia; aset tak berwujud **BELUM**).

### 10. Manufaktur — ADA (inti)
- Formula Produksi (BOM), Rencana Produksi (MO), Perintah Kerja (WO), Pengambilan Bahan Baku (material slip), Persiapan Bahan Baku, Penyelesaian Barang Jadi, Alokasi Biaya Produksi, Tahapan Proses, Standar Biaya Produksi, Penanggung Jawab, Tahapan Produksi — **ADA** (F6; standar biaya produksi / variance **BELUM**).
- Subkon Biaya Produksi, Perhitungan Nilai Variance, Laporan HPP Produksi, Jadwal Produksi, Pemenuhan Bahan Baku, Monitor WO, Histori WO — **SEBAGIAN** (F14: laporan HPP produksi `reports/production-cost`, ringkasan produksi `reports/production-summary`, histori WO `work-orders/:id/history`; subkon & variance **BELUM**).

### 11. Proyek Kontraktor (Beta) — ADA (F23)
Proyek kontraktor, rencana anggaran (RAB berkelompok), bahan baku terpakai (alokasi material issue), survey proyek, penyelesaian proyek, monitoring, timeline, laporan RAB-vs-aktual & P&L proyek — `contractor.controller.ts` / `contractor.service.ts`, tab UI **Kontraktor** (`POST/GET /contractor/projects`, `/rab-groups`, `/rab`, `/materials`, `/survey`, `/closing`, `/reports/rab-vs-actual`, `/reports/profit-loss`). Formula pekerjaan & komponen biaya per item RAB, cetak RAB (HTML) dan ekspor CSV RAB **ADA** (F26.4); penandaan proyek di faktur penjualan dan ringkasan proyek **ADA** (F26.4).

### 12. SmartLink Tax — BELUM
- e-Faktur CTAS, e-Faktur Legacy, Email Faktur Pajak.
- Terkait: penomoran faktur pajak (NSFP), faktur pajak masukan/keluaran, PPN 12%, SPT Masa PPN/PPNBM, SPT PPh 21 (1721), 1721-A1, bukti potong, SPT PPh 23, PPh 15, ePPh 2326/1771.

### 13. Laporan — SEBAGIAN
Sudah ada: buku besar, neraca saldo (filter `asOf`), neraca (`asOf`), laba rugi (`from`/`to`), arus kas langsung/rinci/tidak langsung, laporan HPP (`reports/cogs`), laba kotor per barang, aging piutang, aging utang, penjualan per pelanggan, aset per lokasi, laporan HPP/ringkasan produksi, laporan pajak (PPN return), laporan stok/minimum, ringkasan payroll, budget variance, **ekspor CSV 13 laporan** (`GET /reports/export?report=…`) (F15–F16).
Belum: laporan per departemen/cabang, laporan per kategori barang, laporan pembelian per pemasok, pesanan belum proses, kuantitas DO belum diproses, laba setelah pajak, grafik harta bersih, laporan pinjaman karyawan, laporan selisih penjualan vs laba rugi, SPT, laporan proyek, format laporan tersimpan, format tanggal DD/MM/YYYY.

## Prioritas usulan pengembangan berikutnya

1. **Pajak**: master pajak (PPN keluaran/masukan, PPh 21/23), akun pajak, kenakan pajak di faktur/DP/pembayaran, faktur pajak + laporan PPN, SPT Masa sederhana.
2. **Uang muka (DP)**: penjualan & pembelian, potong ke faktur, saldo awal, retur DP.
3. **Retur**: penjualan & pembelian (dari faktur, sebagian, lunas → refund/potong faktur lain).
4. **Stok opname 2 tahap** (perintah → hasil, import) + stok minimum + FIFO + multi gudang transfer.
5. **Master pendukung**: payment term, syarat pengiriman, FOB, kategori pelanggan/pemasok/barang, merek, karyawan, departemen & proyek.
6. **Buku besar lanjutan**: pencatatan beban (accrual), pencatatan gaji + PPh 21, anggaran + monitor, pinjaman karyawan. ~~proses akhir bulan (tutup buku)~~ → **ADA** F17 (`period-closings`: jurnal CLOSE ke akun 3200, kunci periode di `postJournal` → 409, reopen closing terakhir, laporan P&L mengecualikan jurnal CLOSE).
7. **Pajak & laporan lanjutan**: umur utang, laporan per departemen/cabang, monitoring HPP, laporan pajak.
8. **Canggih/opsional**: penawaran penjualan, faktur proforma, approval, penomoran fleksibel, desain cetakan, dashboard widget, transaksi berulang, cabang, kontraktor, integrasi e-faktur/e-commerce. → **ADA** F18–F23 (penawaran/proforma, approval, dashboard widget, recurring v2, penomoran fleksibel, print preview, dimensi cabang/departemen/proyek, grup akses berbasis modul, approval jurnal lewat `POST /journals`; F23: laporan multi-periode+grafik+CSV per dimensi, kontraktor lengkap, kategori keuangan, PSAK 118, add-on, import e-commerce & e-banking, e-payment link + VA bill, API token scopes, 2FA TOTP, audit-log filter, pencarian kontak `q`, tab UI Kontraktor & Integrasi).

## Ringkasan fase terakhir (F14–F23)
- **F14**: dropdown syarat pembayaran (`payment-terms`), pindah aset + riwayat + aset per lokasi, histori WO, HPP & ringkasan produksi.
- **F15**: arus kas rinci (per bank + 3 kategori) & tidak langsung (`netChangeCheck == netChange`), laporan HPP lengkap (persediaan awal + pembelian − persediaan akhir), laba kotor per barang.
- **F16**: filter tanggal neraca saldo/neraca (`asOf`) & laba rugi (`from`,`to`), ekspor CSV 13 laporan (`/reports/export`, escaping RFC, `Content-Disposition`), UI Neraca/Laba Rugi/Neraca Saldo per tanggal + tombol CSV.
- **F17**: tutup buku per periode (`period_closings` 0016), jurnal `CLOSE` menolkan REVENUE/EXPENSE ke 3200 Laba Ditahan, kunci periode (`Period is closed` 409, opsi `allowClosed`), reopen closing terakhir (VOID + hapus), laporan P&L/HPP/arus kas tidak langsung/dashboard/budget tidak menghitung jurnal CLOSE.
- **F18–F21**: penawaran penjualan, faktur proforma, approval bertingkat, dashboard widget, recurring v2, penomoran fleksibel, print preview, ekspor/impor master.
- **F22**: dimensi cabang/departemen/proyek (`dimension_entries` 0020, `openingBalances` per dimensi), grup akses berbasis modul (18 permission, role OWNER/ADMIN/OPERATOR/VIEWER), approval jurnal via `POST /journals`.
- **F24**: kontak master dipakai dokumen penjualan/pembelian — `contactId` opsional di `sales-orders`, `sales-invoices`, `purchase-orders`, `purchase-invoices` (migrasi `0022_contacts_docs.sql`, kolom `contact_id`); nama diambil dari kontak bila `customerName`/`supplierName` kosong; validasi tipe (`resolveContact`: not found 404, tipe salah 400); update draft SO/PO bisa pasang `contactId`; dropdown Kontak di form UI (`poContact/piContact/soContact/siContact`, `fillContactSelects`). Approval per jenis transaksi — `approval_settings.entity_types` (migrasi `0023_approval_templates.sql`, default `["journal"]`), `PUT /approval-setting` terima `entityTypes`, `needsApproval(db, ctx, entityType)`, `createApprovalRequest` per entityType, `approve` memposting jurnal/SO/SI/PO/PI sesuai `entity_type`, UI checkbox `dimAppTypes` (Jurnal/Pesanan Penjualan/Faktur Penjualan/Pesanan Pembelian/Faktur Pembelian).
- **F24.3**: saldo awal per dimensi — tabel `dimension_opening_balances` (migrasi `0024_dimension_opening.sql`; kolom `dimension_type/dimension_id/account_id/debit/credit/as_of_date`, unik per company+dimensi+akun), `src/ledger/dimension-opening.service.ts` (`listDimensionOpenings`, `saveDimensionOpening` upsert, `deleteDimensionOpening`), endpoint `GET/POST /dimension-opening-balances` + `DELETE /dimension-opening-balances/:id`; laporan `GET /reports/balance-by-dimension?opening=true` menambahkan `openingDebit/openingCredit/openingNet/closingNet` per baris + total; UI bagian "Saldo Awal per Dimensi" (`dimOpenDim`, `dimOpenTarget`, `dimOpenAcc`, `dimOpenDate`, `dimOpenDebit`, `dimOpenCredit`, `dimOpenSave`, `dimOpenLoad`, `dimOpenBody`) dan kolom Saldo Awal/Saldo Akhir di tabel mutasi; test `test/dimension-openings.test.ts`.
- **F24.4**: gating add-on + placeholder Accurate Store — katalog + `isAddonEnabled`/`requireAddon`/`seedDefaultAddons` di `src/ledger/addons.ts`; 8 add-on built-in aktif otomatis untuk perusahaan baru (`register`, `seedDefaultAddons`) dan perusahaan lama (migrasi `0025_addon_gating.sql`, `ON CONFLICT (company_id, code) DO NOTHING`); add-on OFF → endpoint modul terkait menolak 403 `Add-on <nama> belum aktif` (`contractor` di `contractor.controller.ts`; `psak118` di financial-categories/accounts financial-category/settings/psak118/reports/income-statement-psak118; `smartlink-ecommerce`, `smartlink-ebanking`, `smartlink-va`, `smartlink-epayment` di `integrations.controller.ts`; `two-factor` di `auth.controller.ts` untuk `2fa/setup|enable|disable`, login 2FA tidak digating agar tidak terkunci); `GET /addons/store` mengembalikan placeholder `{ data: [], placeholder: true, message }`; UI tab Integrasi menampilkan tabel Add-on + bagian "Accurate Store" placeholder (`storeMsg`, `storeBody`); test `test/integrations.test.ts` (C7).
- **F25.1**: Permintaan Barang (purchase requisition) — tabel `purchase_requisitions` + `purchase_requisition_lines` (migrasi `0026_purchase_requisitions.sql`, status `DRAFT|CONFIRMED|PROCESSED|VOID`, `po_id` ke PO hasil konversi, unik `(company_id, number)`); `src/ledger/purchase-requisition.service.ts` (`createPurchaseRequisition` penomoran `PRQ` + validasi tanggal/qty>0/unitPrice>=0/`itemId` company-scope, `listPurchaseRequisitions` filter `status`, `getPurchaseRequisition`, `updatePurchaseRequisition` hanya DRAFT, `confirmPurchaseRequisition` DRAFT→CONFIRMED, `voidPurchaseRequisition` tolak PROCESSED, `convertPurchaseRequisition` CONFIRMED→PROCESSED membuat PO via `createPurchaseOrder` lalu set `po_id`); `src/ledger/purchase-requisition.controller.ts` (`POST/GET /purchase-requisitions`, `GET/PATCH /purchase-requisitions/:id`, `POST :id/confirm|void|convert`) permission modul `purchasing` + `requireWrite`; UI tab Pembelian bagian "Permintaan Barang" (`prqDate/prqRequestor/prqNeeded/prqMemo/prqLines/prqLineAdd/prqCreate/prqSupplier/prqMsg/prqBody`, tombol Konfirmasi/Jadikan PO/Void); test `test/purchase-requisitions.test.ts`.
- **F25.2**: Pinjaman Karyawan — akun COA `1170` Piutang Karyawan (migrasi `0027_employee_loans.sql` + `DEFAULT_COA`); tabel `employee_loans` (number `EL-000001`, employee_id, principal, interest_rate, interest_amount, total_amount, installments, installment_amount, paid_principal, paid_interest, bank_account_id, journal_id, status `ACTIVE|PAID|VOID`, unik `(company_id, number)`) dan `employee_loan_payments` (number `ELP-000001`, loan_id, amount, principal_portion, interest_portion, bank_account_id, journal_id); `src/ledger/employee-loan.service.ts` (`createEmployeeLoan` jurnal Dr 1170 / Cr bank, `listEmployeeLoans`, `getEmployeeLoan`, `addEmployeeLoanPayment` Dr bank / Cr 1170 (porsi pokok) + Cr 4200 (porsi bunga, alokasi pokok dulu), status `PAID` otomatis, `voidEmployeeLoan` tolak jika ada pembayaran lalu `reverseJournal`, `employeeLoanReport` dengan summary per karyawan + totals); `src/ledger/employee-loan.controller.ts` (`GET/POST /employee-loans`, `GET /employee-loans/:id`, `POST /employee-loans/:id/payments`, `POST /employee-loans/:id/void`, `GET /reports/employee-loans?employeeId=&from=&to=`) permission modul `payroll` (laporan: `reports`) + `requireWrite`; UI tab Pajak bagian "Pinjaman Karyawan" (`elEmp/elDate/elAmount/elRate/elInst/elBank/elMemo/elSave/elFilterStatus/elReportFrom/elReportTo/elReportLoad/elReportSummary/elBody`, tombol Angsuran/Void); test `test/employee-loans.test.ts`.
- **F25.4**: Retur penjualan/pembelian lanjutan + refund uang muka — migrasi `0029_return_advanced.sql` (kolom `exchange_total`, `exchange_tax_amount`, `settlement_type`, `settlement_amount` di `sales_returns`/`purchase_returns`; tabel `sales_return_exchange_lines`, `purchase_return_exchange_lines`, `return_applications`, `down_payment_refunds`). `POST /sales-returns` dan `POST /purchase-returns` terima `exchangeLines` (barang pengganti; `exchangeTaxAmount`), `applyToInvoiceId` + `applyAmount` (kredit retur dipotong ke faktur lain lewat `return_applications`, dengan jurnal kontrol AR/AP), dan `settlementType` (`NONE` bila nilai tukar sama, `CREDIT` bila tukar lebih murah, `CHARGE` bila tukar lebih mahal, `REFUND` bila `refundBankAccountId` ada dan selisih positif). Jurnal: Dr/Cr akun penjualan/persediaan sebesar nilai retur dan nilai tukar, selisih ke AR/AP/bank. `remaining` faktur kini mengurangi selisih bersih retur (`total + tax_amount - exchange_total - exchange_tax_amount`) plus `return_applications`. Void retur ditolak jika ada kredit yang sudah diterapkan (`Return has applied credits`). Refund uang muka: `POST /sales-down-payments/:id/refund` dan `POST /purchase-down-payments/:id/refund` (body `{date, amount?, bankAccountId?, memo?}`; default `amount` = sisa yang belum dipakai/refund; nomor `SDPR`/`PDPR`; jurnal Dr 2130/Cr bank untuk DP penjualan, Dr bank/Cr 1250 untuk DP pembelian; kolom `refunded_amount` dan `remaining` pada list/detail DP + `refunds`). UI tab DP & Retur: field tukar barang, potong faktur, tombol Refund DP, kolom Refund/Tukar/Settlement. Test `test/returns-advanced.test.ts`.
- **F25.3**: Laporan lanjutan + format tanggal — `company_settings.date_format` (`YYYY-MM-DD` default, `DD/MM/YYYY`; migrasi `0028_report_date_format.sql`, `GET/PUT /settings` field `dateFormat`, UI select `setDateFormat`); helper `getReportDateFormat`/`formatReportDate` di `src/ledger/reports.service.ts`; endpoint baru: `GET /reports/purchases-by-supplier?from=&to=` (jumlah faktur, total, pajak, grand total per pemasok), `GET /reports/gross-profit-by-category?from=&to=` (qty terjual, pendapatan, HPP, laba kotor, margin per kategori barang; kategori kosong → "Tanpa Kategori"), `GET /reports/profit-after-tax?from=&to=` (pendapatan, beban, laba sebelum pajak, beban pajak dari akun beban bernama Pajak/PPh/PPn/Tax, laba setelah pajak, `taxLines`), `GET /reports/unprocessed-sales-orders?from=&to=` (SO DRAFT/CONFIRMED tanpa faktur POSTED/PAID, qty pesan/kirim/sisa, `dateDisplay`), `GET /reports/unprocessed-delivery-qty?from=&to=` (baris SO dengan sisa qty belum dikirim), `GET /reports/project-profit-loss?from=&to=` (pendapatan/beban/laba/margin per proyek dari jurnal `project_id`); semua juga tersedia di `GET /reports/export?report=<nama>` (`purchases-by-supplier`, `gross-profit-by-category`, `profit-after-tax`, `unprocessed-sales-orders`, `unprocessed-delivery-qty`, `project-profit-loss`); UI tab Laporan bagian "Laporan Lanjutan (F25.3)" (input `advFrom/advTo`, tombol `data-adv`, ringkasan `advSummary`, tabel `advHead/advBody`); test `test/advanced-reports.test.ts`.
- **F23**: laporan multi-periode (`income-statement-multi`, `balance-sheet-multi`, granularity day/week/month/year + branch/department/project), `reports/chart`, CSV per dimensi; kontraktor (proyek/RAB berkelompok/alokasi material/survey/closing/pemantauan/timeline, laporan RAB-vs-aktual & P&L proyek); kategori keuangan per akun + laporan PSAK 118 (flag `company_settings.psak118_enabled`); add-on on/off; import e-commerce (orders→sales order) & e-banking (import/match statements); VA bill + notifikasi; proforma invoice (draft→void/convert, ≥1 baris `itemId`); e-payment link publik `epayment/public/:token`; API token scopes+revoke; 2FA TOTP; audit-log filter (`userId/from/to`); pencarian kontak `q`. UI: tab Kontraktor & Integrasi di `public/index.html`.
- **F26**: Persediaan lanjutan — migrasi `0030_inventory_lots.sql` (`items.track_serial`, `items.track_batch`, `goods_receipt_lines.batch_no/expiry_date/serials`, tabel `item_lots`: company_id, item_id, warehouse_id, batch_no, serial_no, expiry_date, qty, unit_cost, status `AVAILABLE|ISSUED|VOID`, ref_type, ref_id, counterpart_lot_id, memo). Parser spreadsheet minimal tanpa dependency: `src/ledger/xlsx.ts` (`readXlsxRows` zip+XML pakai `node:zlib.inflateRawSync`, `readCsvRows` CSV/TSV, `readZipEntries`, `xmlUnescape`). Serial tracking: item `trackSerial` → goods receipt wajib jumlah serial = qty, duplikat ditolak (`Serial already exists: X`); pengiriman (`POST /deliveries` lines `serials?`, `batchNo?`) mencatat serial ISSUED; void pengiriman mengembalikan AVAILABLE; void goods receipt ditolak jika lot sudah terpakai (`serial/batch already issued`). Batch/expiry: item `trackBatch` → goods receipt wajib `batchNo`, `expiryDate` opsional; pengiriman tanpa `batchNo` memakai FEFO (expiry terdekat); dengan `batchNo` hanya batch itu. Transfer antar gudang (`POST /item-transfers` menerima `serials?`, `batchNo?`) memindah/memecah lot, void transfer membalik. Endpoint: `GET /item-lots?itemId=&warehouseId=&status=&batchNo=&serialNo=`, `GET /items/:id/lots`, `GET /reports/stock-expiring?before=&days=&warehouseId=`, `POST /stock-opnames/:id/import` body `{contentBase64, filename}` atau `{rows}` (baris 1 header `Kode,Qty`, item dicocokkan dari kode; error `Row N: item code not found: X`). UI tab Persediaan: checkbox `itTrackSerial`/`itTrackBatch`, kolom Lacak, tombol Import Excel/CSV di detail opname, bagian Batch/Nomor Seri + Laporan Batch Akan Expired. Test `test/inventory-lots.test.ts`.
- **F26.2**: Laporan keuangan & buku besar pembantu — `src/ledger/finance-reports.service.ts` (9 laporan, memakai helper `requireDate`/`pct2`/`buildPeriodColumns` dari `reports.service.ts`). Endpoint: `GET /reports/ar-ledger?customer=&from=&to=` (buku besar piutang per pelanggan: saldo awal, baris INVOICE/DP_APPLICATION/RECEIPT/RETURN berurut tanggal+tipe, saldo berjalan, totals, rekap `byCustomer`; retur yang langsung di-refund tidak mengurangi AR karena jurnalnya Dr pendapatan/PPN Cr bank), `GET /reports/ap-ledger?supplier=&from=&to=` (sama untuk utang, saldo = kredit − debit), `GET /reports/payments-receipts?from=&to=&type=SALES|PURCHASE` (daftar penerimaan/pembayaran + faktur, bank, memo; totals receipts/payments/net/count), `GET /reports/down-payment-card?from=&to=&kind=SALES|PURCHASE&party=` (kartu DP: nilai, terpakai, refund, sisa, status AVAILABLE/USED + `applications` dan `refunds` dalam periode), `GET /reports/returns-by-item?from=&to=&type=` (qty & nilai retur per deskripsi barang, jumlah retur, totals), `GET /reports/retained-earnings?asOf=` (saldo akun 3200 + laba/rugi belum ditutup, total; periode sudah closing → laba pindah ke retained), `GET /reports/equity-changes?from=&to=` (saldo awal, penambahan, pengurangan, saldo akhir per akun ekuitas + baris Laba (Rugi) Berjalan; totals + netIncome), `GET /reports/cash-flow-multi?from=&to=&granularity=month|quarter|year` (arus kas per kolom periode: operasi/investasi/pendanaan masuk-keluar-neto, perubahan neto, saldo awal/akhir), `GET /reports/period-comparison?from=&to=&compareFrom=&compareTo=` (pendapatan/beban per akun periode ini vs periode sebelumnya, `change`, `changePct`, totals termasuk laba bersih; default pembanding = periode sama panjang tepat sebelumnya). Semua tersedia di `GET /reports/export?report=<nama>` (CSV: `ar-ledger`, `ap-ledger`, `payments-receipts`, `down-payment-card`, `returns-by-item`, `retained-earnings`, `equity-changes`, `cash-flow-multi`, `period-comparison`). UI tab Laporan bagian "Laporan Lanjutan": input `advParty`, select `advType`, `advGran` + tombol `data-adv` baru. Test `test/finance-reports.test.ts`.
- **F26.4**: RAB kustom, cetak/ekspor RAB, proyek di faktur, ringkasan proyek — migrasi `0031_contractor_rab_custom.sql` (`contractor_rab_items.formula/material_cost/labor_cost/overhead_cost`, `sales_invoices.project_id` + index). `rab-items` menerima `formula` (evaluator aritmetika aman: angka, `+ - * /`, kurung; hasil harus > 0; `Division by zero in formula`/`Invalid formula` 400) yang menghitung `volume`, dan `materialCost`/`laborCost`/`overheadCost` yang dijumlahkan menjadi `unitCost`. Endpoint baru: `GET /contractor/projects/:id/rab/print` (HTML siap cetak, tombol `window.print()`), `GET /contractor/projects/:id/rab/export` (CSV RAB per item dengan formula & komponen biaya), `GET /contractor/reports/project-summary` (per proyek: progres, RAB biaya/harga, realisasi material, aktual, ditagih dari faktur proyek, estimasi laba, margin + totals). `POST /sales-invoices` menerima `projectId` (validasi proyek 404 `Project not found`; jurnal AR/pendapatan/PPN diberi `project_id` sehingga laporan laba rugi proyek ikut). UI: select Proyek di form faktur penjualan (`siProject`), tombol Cetak RAB/Ekspor RAB CSV/Ringkasan Proyek di tab Kontraktor (`kpPrint/kpCsv/kpSummary`, `openAuthedHtml`). Test `test/contractor.test.ts` (3 test F26.4).
