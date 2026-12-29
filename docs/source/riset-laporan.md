# Riset Katalog Laporan (referensi riset)

> Tujuan: inventaris jenis laporan pada produk referensi (Accurate Online) sebagai pembanding fitur untuk `accurate-replica`.
> Sifat dokumen: riset fungsional. Semua uraian ditulis ulang dengan kata-kata sendiri; tidak ada aset, logo, teks, atau tangkapan layar yang disalin.
> Tanggal riset: 2026-12-24.
> **Sinkronisasi 2026-12-27 (F77):** status di bawah diperbarui terhadap 174 route `/reports/*` (`docs/audit/runtime-routes.txt`), 170 tabel, dan 85 file test. Bukti lengkap: `docs/AUDIT-CAKUPAN-ACCURATE.md`.
> Sumber utama: artikel tutorial `help.accurate.id` yang diakses langsung. Daftar nama laporan per kategori yang lengkap diambil dari katalog pihak ketiga (blog agen reseller produk referensi) dan dicocokkan dengan artikel tutorial resmi; katalog ini **bukan** daftar resmi dari vendor, sehingga jumlah dan penamaan bisa berbeda tergantung paket, add-on, dan versi.

## 1. Cara kerja modul laporan di produk referensi

- Akses: modul **Laporan → Daftar Laporan → pilih kategori → pilih laporan → atur parameter → Tampilkan**. Kategori besar yang terlihat: Keuangan, Buku Besar, Kas & Bank, Piutang, Utang, Penjualan, Pembelian, Persediaan, Aset Tetap, Manufaktur, Pajak, Proyek, Ditambah kelompok lain seperti Gudang, Tenaga Penjual, Pekerjaan Pesanan, Pusat Laba & Biaya, dan Pemeriksaan.
- Artikel tutorial mengklaim tersedia lebih dari 200 jenis laporan; katalog sekunder yang diakses mendaftar sekitar 300 judul laporan termasuk varian dan laporan add-on. Selisih angka ini wajar karena beberapa judul adalah variasi tampilan (multi periode, perbandingan, grafik) atau laporan modul tambahan.
- **Parameter umum**: rentang tanggal/periode (harian, bulanan, tahunan, kustom), cabang, dan pada sebagian laporan departemen/proyek, gudang, kategori barang, pelanggan, pemasok, akun, penjual, atau status dokumen. Laporan titik-waktu (neraca, umur piutang, daftar aset) memakai parameter "per tanggal"; laporan arus (laba rugi, penjualan, mutasi) memakai "dari–sampai".
- **Modifikasi laporan**: setiap laporan punya tombol Modifikasi (ikon pensil) untuk mengatur kolom yang ditampilkan, urutan, penyaringan nilai, serta **kolom skrip khusus** berisi ekspresi (misalnya menghitung umur piutang dari tanggal jatuh tempo tukar faktur). Pengaturan ini bisa disimpan ulang sebagai format laporan, sehingga tidak perlu diulang tiap kali membuka.
- **Tampilan khusus**: sejumlah laporan disajikan sebagai grafik batang/garis (tren penjualan bulanan, umur piutang, umur utang, rasio likuiditas, pendapatan vs biaya, ROA/ROE, harta bersih) dan sebagai tabel perbandingan berdampingan (multi periode, antar tahun, anggaran vs realisasi).
- **Format keluaran**: tampilan layar yang bisa dicetak, beberapa laporan punya varian unduhan CSV eksplisit (mis. rincian buku besar, keseluruhan jurnal, rincian jurnal akun, rincian nilai persediaan), dan hasil modifikasi laporan dapat disimpan sebagai format tetap. Ekspor PDF/Excel disebut di panduan pengguna, tetapi tidak ditemukan dokumentasi resmi API untuk itu.
- **Struktur data**: laporan dibangun dari jurnal (buku besar), dokumen transaksi (pesanan, pengiriman, faktur, penerimaan, pembayaran, retur), master (akun, pelanggan, pemasok, barang, gudang, aset), serta label dimensi (cabang, departemen, proyek, penjual).

## 2. Tabel katalog dan status implementasi

Status di `accurate-replica` dinilai dari endpoint runtime (`docs/audit/runtime-routes.txt`), `src/ledger/reports.controller.ts`, `ledger.controller.ts`, `inventory.controller.ts`, `tax.controller.ts`, serta uraian di `docs/FITUR-ACCURATE.md`:
- **ADA** — endpoint laporan tersedia (umumnya juga ada tampilan/ekspor CSV).
- **SEBAGIAN** — datanya ada atau sebagian kolom/filter tersedia, tetapi bentuk laporan belum utuh.
- **BELUM** — belum ada laporan/endpoint yang setara.

### 2.1 Keuangan

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Keuangan | Laba/Rugi (Standar) | Pendapatan, HPP, beban, laba bersih untuk periode tertentu | ADA — `reports/income-statement`, filter `from`/`to`, CSV |
| Keuangan | Laba/Rugi (Multi Periode, Kuartal, Multi Year, Perbandingan Periode) | Laba rugi beberapa bulan/tahun berdampingan atau dengan selisih dan persentase | ADA (F77) — `reports/income-statement-multi`, `reports/period-comparison` |
| Keuangan | Laba/Rugi (Perbandingan Anggaran) | Realisasi dibanding anggaran per akun | ADA (F77) — `reports/income-statement-budget` (+`.csv`), `reports/budget-variance` |
| Keuangan | Laba/Rugi Cabang (add-on) | Laba rugi dipisah per cabang | ADA (F77) — `reports/profit-loss-by-dimension` (dimensi cabang/departemen/proyek, `0020_dimensions_groups.sql`) |
| Keuangan | Neraca (Standar, Induk Skontro) | Posisi aset, kewajiban, ekuitas per tanggal | ADA (F77) — `reports/balance-sheet`, `reports/balance-sheet-skontro` (+CSV) |
| Keuangan | Neraca (Multi Periode, Perbandingan Periode, Multi Year) | Beberapa tanggal neraca berdampingan | ADA (F77) — `reports/balance-sheet-multi` |
| Keuangan | Arus Kas (Langsung) | Penerimaan dan pengeluaran kas per aktivitas | ADA — `reports/cash-flow` |
| Keuangan | Arus Kas (Tak Langsung) dan Rincian Arus Kas (Tak Langsung) | Rekonsiliasi laba bersih ke perubahan kas | ADA — `reports/cash-flow-indirect`; rincian: `reports/cash-flow-detail` |
| Keuangan | Arus Kas Multi Period (Langsung/Tak Langsung) dan Rinciannya | Arus kas per bulan dalam satu periode | ADA (F77) — `reports/cash-flow-multi` |
| Keuangan | Proyeksi Ketersediaan Kas; Proyeksi Kas per Bulan | Uji kemampuan kas menutup kewajiban jatuh tempo; proyeksi saldo | ADA (F77) — `reports/cash-projection` (+`.csv`) |
| Keuangan | Rasio Keuangan (Per Bulan, Per Tahun) | Likuiditas, solvabilitas, aktivitas, profitabilitas | ADA (F77) — `reports/financial-ratios` (+`.csv`) |
| Keuangan | Laba Ditahan | Akumulasi laba yang tidak dibagikan | ADA (F77) — `reports/retained-earnings` |
| Keuangan | Perubahan Ekuitas Pemilik | Pergerakan modal pemilik dalam periode | ADA (F77) — `reports/equity-changes` |
| Keuangan | Fokus Keuangan | Ringkasan indikator keuangan utama dalam satu layar | ADA (F77) — `reports/financial-focus` (+`.csv`) |
| Keuangan | Lima laporan grafik: Perbandingan Nilai Akun, Pendapatan vs Biaya, Harta Bersih, Rasio Likuiditas, ROA, ROE | Tren visual indikator keuangan | ADA (F77) — `reports/financial-charts` (+`.csv`), `reports/net-worth-chart`, `reports/chart` |

### 2.2 Buku Besar

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Buku Besar | Ringkasan Buku Besar | Saldo awal, mutasi debit/kredit, saldo akhir tiap akun | ADA — `reports/ledger` per akun (dengan saldo awal/akhir) |
| Buku Besar | Rincian Buku Besar | Transaksi per akun dengan saldo berjalan | ADA — `reports/ledger`; varian CSV lewat `reports/export` |
| Buku Besar | Neraca Percobaan | Uji keseimbangan seluruh akun per tanggal | ADA — `reports/trial-balance`, `asOf`, CSV |
| Buku Besar | Daftar Akun Perkiraan (COA) | Bagan akun: kode, nama, tipe, saldo normal | ADA — master akun/COA (bukan endpoint laporan) |
| Buku Besar | Jurnal Umum; Keseluruhan Jurnal; Histori Buku Besar | Daftar kronologis jurnal seluruh transaksi | ADA untuk daftar jurnal (modul jurnal); ADA (F210) — CSV semua baris jurnal kronologis `GET /journals.csv?from=&to=&accountId=&source=&status=` (12 kolom termasuk nama dimensi, filter status POSTED/VOID) |
| Buku Besar | Rincian Jurnal Akun (dan CSV-nya) | Semua debit/kredit yang membentuk mutasi satu akun | ADA (F77) — `reports/ledger` + `reports/export` |
| Buku Besar | Laba/Rugi Terealisasi; Laba/Rugi Tidak Terealisasi | Selisih kurs valas yang sudah direalisasi vs masih terbuka | ADA (F154) — `reports/fx-gain-loss?from=&to=&asOf=&currency=` (CSV `export?report=fx-gain-loss`); terealisasi dari penerimaan faktur valas vs kurs faktur, tidak terealisasi dari saldo `fx_accounts` pada kurs `asOf` |
| Buku Besar | Ringkasan dan Rincian Pencatatan Beban | Daftar beban akrual dan status pembayarannya | ADA (F77) — `reports/expense-accruals` (+`.csv`), `expense_accruals` (`0017_master_accruals.sql`) |
| Buku Besar | Rincian Gaji per Bulan | Komponen gaji tiap karyawan dalam satu bulan | ADA (F77) — `reports/payroll-summary` per periode |
| Buku Besar | Rincian Gaji per Tahun; Porsi Gaji Karyawan; Gaji Karyawan per Tahun | Akumulasi dan proporsi beban gaji | ADA (F77) — `reports/payroll-yearly` (+`.csv`), `reports/payroll-proportion` (+`.csv`) |
| Buku Besar | Pajak Penghasilan Karyawan | PPh 21 per karyawan untuk disetor/dilaporkan | ADA (F77) — `reports/pph21-summary` (+`.csv`), `reports/spt-1721` (+5 CSV), `reports/pph21-1721`, `reports/pph21-1721-a1`, `reports/pph21-spt`, `reports/form-1721-vi` |

### 2.3 Kas & Bank

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Kas & Bank | Daftar Kas | Saldo kas muncul di COA/neraca, belum laporan daftar kas | ADA (F77) — `reports/cash-list` (+`.csv`), `reports/cash-summary` (+`.csv`), `reports/cash-activity` (+`.csv`) |
| Kas & Bank | Histori Bank; Rekening Koran | Belum ada rekening koran; rekonsiliasi ada sebagian | ADA (F77) — `reports/bank-history`, `reports/bank-statement` (+`.csv`) |
| Kas & Bank | Arus Kas per Akun | `reports/cash-flow-detail` memecah arus kas per bank (metode langsung) | ADA (F77) — `reports/cash-flow-by-account` (+`.csv`), `reports/cash-flow-detail` |
| Kas & Bank | Giro Mundur | BELUM | ADA (F77) — `reports/postdated-cheques` (+`.csv`) |
| Kas & Bank | Rekonsiliasi Bank (Jurnal / Rekening Koran) | Fungsi rekonsiliasi ada, laporan khusus belum | ADA (F77) — `reports/bank-reconciliation` (+`.csv`), `bank-reconciliations` |
| Kas & Bank | Transaksi Bank Terekonsiliasi dan Belum Terekonsiliasi | SEBAGIAN | ADA (F77) — `reports/bank-transaction-status` (+`.csv`) |
| Kas & Bank | Ringkasan/Rincian Pembayaran per Bank; Ringkasan/Rincian Penerimaan per Bank | Hanya agregat arus kas per bank | ADA (F77) — `reports/payments-receipts` (+`.csv`), `reports/cash-summary` (+`.csv`) |
| Kas & Bank | Ringkasan Daftar Pembayaran; Ringkasan Daftar Penerimaan; Rincian Beban | — | ADA (F76 daftar pembayaran/penerimaan; F182 Rincian Beban) — `reports/payments-receipts`; `reports/expense-detail` (detail jurnal akun EXPENSE per akun/dokumen, rekap per akun, filter account/source/tanggal, + CSV) |
| Kas & Bank | Daftar Piutang Karyawan; Angsuran per Karyawan; Histori Peminjaman | Modul pinjaman karyawan belum ada | ADA (F77) — modul `employee-loans` (5 route) + `reports/employee-loans` |

### 2.4 Piutang

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Piutang | Faktur Belum Lunas | Faktur penjualan bersaldo, umur tunggakan, jatuh tempo | ADA — `reports/aging-receivable` (wajib `asOf`), CSV |
| Piutang | Faktur Belum Lunas per Pelanggan | SEBAGIAN | ADA (F77) — `reports/unpaid-invoices` (+`.csv`), `reports/customer-statement` (+`.csv`), `reports/receivable-credit-limits` (+`.csv`) |
| Piutang | Umur Piutang; Rincian Umur Piutang; Grafik Umur Piutang | Aging per pelanggan (bucket umur) dan per faktur, plus grafik | ADA (F145) — `reports/aging-receivable-chart?asOf=` (bucket berlabel + persen, per pelanggan), CSV `export?report=aging-receivable-chart`; aging dasar `reports/aging-receivable` |
| Piutang | Rincian Tukar Faktur | BELUM | ADA (F77) — `reports/invoice-payments` (+`.csv`) |
| Piutang | Buku Besar Pembantu Piutang; Rincian Buku Besar Pembantu Piutang; Histori | Bisa ditelusuri manual lewat `reports/ledger` per akun | ADA (F77) — `reports/ar-ledger`; `reports/customer-dso` (+`.csv`) |
| Piutang | Pernyataan Piutang | BELUM | ADA (F77) — `reports/customer-statement` (+`.csv`) |
| Piutang | Pembayaran Faktur; Penerimaan Penjualan; Rincian Penerimaan Penjualan | Dokumen transaksi ada, laporannya belum | ADA (F77) — `reports/invoice-payments` (+`.csv`), `reports/payments-receipts` (+`.csv`) |
| Piutang | Pembayaran PPh Penjualan | PPh yang dipotong pelanggan dan disetor | ADA (F141) — `reports/pph23-payments?type=SALES` (+`.csv`) |
| Piutang | Rata-rata Pembayaran Pelanggan dan grafiknya | Rata-rata hari pelunasan (DSO) per pelanggan | ADA (F77) — `reports/customer-dso` (+`.csv`) |
| Piutang | Limit Piutang Pelanggan; Sisa Kredit Pelanggan | BELUM | ADA (F77) — `reports/receivable-credit-limits` (+`.csv`), `customers.credit_limit` (`0072_f75_credit_limit.sql`) |
| Piutang | Daftar Pelanggan | Master pelanggan | ADA — master pelanggan (bukan endpoint laporan) |

### 2.5 Utang

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Utang | Faktur Belum Lunas | Faktur pembelian belum dibayar dengan umur dan jatuh tempo | ADA — `reports/aging-payable` |
| Utang | Faktur Belum Lunas per Pemasok | Agregasi belum pisah dari daftar faktur | ADA (F77) — `reports/unpaid-invoices` (+`.csv`), `reports/supplier-statement` (+`.csv`) |
| Utang | Umur Utang; Rincian Umur Utang; Grafik Umur Utang | Aging per pemasok, per faktur, dan grafik | ADA (F145) — `reports/aging-payable-chart?asOf=` (bucket berlabel + persen, per pemasok), CSV `export?report=aging-payable-chart`; aging dasar `reports/aging-payable` |
| Utang | Buku Besar Pembantu Utang; Rinciannya; Histori Utang | BELUM | ADA (F77) — `reports/ap-ledger` |
| Utang | Pernyataan Utang | BELUM | ADA (F77) — `reports/supplier-statement` (+`.csv`) |
| Utang | Utang per Bulan | BELUM | ADA (F77) — `reports/payables-by-month` (+`.csv`) |
| Utang | Pembayaran Faktur; Pembayaran Pembelian; Rincian Pembayaran Pembelian | Dokumen transaksi ada, laporan belum | ADA (F77) — `reports/invoice-payments` (+`.csv`), `reports/payments-receipts` (+`.csv`) |
| Utang | Pembayaran PPh Pembelian | PPh 23 yang dipotong untuk disetor/dilaporkan | ADA (F141) — `reports/pph23-payments` (+`.csv`), `totals.deposited` dari `tax_payments` PPH_23 |
| Utang | Daftar Pemasok | Master pemasok: kota, termin, saldo | ADA — master pemasok (bukan endpoint laporan) |

### 2.6 Penjualan

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Penjualan | Penjualan per Pelanggan | Omzet per pelanggan dalam periode | ADA — `reports/sales-by-customer`, CSV |
| Penjualan | Penjualan per Barang | `reports/gross-profit-by-item` memuat nilai & laba per barang | ADA (F77) — `reports/gross-profit-by-item`, `reports/returns-by-item`, `reports/sales-by-category` |
| Penjualan | Penjualan per Merek; Penjualan per Cabang | Master merek/cabang belum ada | ADA (F122) — `reports/sales-by-brand` (merek via `brands`/`items.brand`, HPP, laba, porsi, CSV); `reports/sales-by-category`; dimensi cabang lewat `reports/profit-loss-by-dimension` |
| Penjualan | Matriks: Barang per Pelanggan, Pelanggan per Barang, Barang per Gudang, Barang per Cabang, Barang per Penjual | Penjualan dua dimensi | ADA (F123/F177/F178/F179) — `reports/sales-matrix?rows=item|customer|warehouse|branch|salesperson` (Barang×Pelanggan dua arah, Barang×Gudang dari `delivery_lines.warehouse_id`, Barang×Cabang dari `warehouses.branch_id`, Barang×Penjual dari `sales_orders.salesperson_id` fallback Tanpa Penjual; qty, nilai, porsi, CSV) |
| Penjualan | Rincian Penjualan per Pelanggan dan per Barang | Faktur/retur per pelanggan atau per barang ditampilkan utuh | ADA (F146) — `reports/sales-detail-by-customer?from=&to=&customer=`, `reports/sales-detail-by-item?from=&to=&itemId=` (+ CSV via `/reports/export?report=`); UI tombol di Laporan Lanjutan |
| Penjualan | Porsi Penjualan per Pelanggan/Barang; Grafik Penjualan Bulanan; Grafik Penjualan | Kontribusi persen dan tren grafik | ADA (F147) — `GET /api/v1/reports/sales-share?groupBy=customer|item&from=&to=` (peringkat, persen, kumulatif), `GET /api/v1/reports/sales-chart?year=&from=&to=` (12 bulan: faktur, qty, nilai, persen); CSV `export?report=sales-share|sales-chart` |
| Penjualan | Penawaran dan Pesanan Belum Proses (per Pelanggan, per Barang); Histori Proses Penjualan | Dokumen pipeline yang belum jadi faktur; rantai dokumen | ADA (F143) — `reports/sales-unprocessed-documents?from=&to=&customer=`, `reports/sales-unprocessed-by-customer`, `reports/sales-unprocessed-by-item`, `reports/sales-process-history` (+ CSV via `/reports/export?report=`); UI tombol di Laporan Lanjutan |
| Penjualan | Daftar dan Rincian Penawaran Penjualan | Daftar quotation beserta item | ADA (F77) — `quotations` 7 route (`POST`, `GET`, `GET :id`, `PATCH`, `accept`, `void`, `convert`) |
| Penjualan | Daftar dan Rincian Pesanan Penjualan | Sales order dan itemnya | ADA (F132) |
| Penjualan | Daftar/Rincian Pengiriman Pesanan; Status Pengiriman Pesanan | Surat jalan, item, dan hubungan DO ke faktur | ADA (F160) — `reports/delivery-orders` (daftar DO per dokumen + qty/nilai), `reports/delivery-orders-detail` (rincian per baris + barang), `reports/delivery-status` (per pesanan: qty dipesan/terkirim/sisa, status BELUM/SEBAGIAN/PENUH, jumlah & tanggal pengiriman terakhir, status faktur), filter `from`/`to`/`customer`, CSV via `reports/export?report=delivery-orders[-detail]` & `delivery-status` |
| Penjualan | Daftar dan Rincian Faktur Penjualan | Faktur dan item harga jual | ADA (F128) — `reports/sales-invoices` (daftar per faktur + diskon/voucher/pajak/PPh 23) & `reports/sales-invoices-detail` (rincian per baris + item), filter `from`/`to`, CSV via `reports/export?report=sales-invoices[-detail]` |
| Penjualan | Daftar/Rincian Retur Penjualan; Retur Penjualan per Barang | Fitur retur belum ada | ADA (F77) — retur penjualan ada (F5/F39) + `reports/returns-by-item` |
| Penjualan | Uang Muka Penjualan; Penggunaan Uang Muka; Pembayaran Cicilan; Cicilan | BELUM | ADA (F77) — `reports/down-payment-card`, down-payments 14 route (`down-payments.service.ts`) |
| Penjualan | Target Penjualan (Barang, Kategori, Penjual, Bulan) | BELUM | ADA (F77) — `reports/sales-targets` |
| Penjualan | Monitoring HPP | `reports/gross-profit-by-item` dan `reports/cogs` | ADA (F77) — `reports/cogs`, `reports/gross-profit-by-item`, `reports/gross-profit-by-category`, `reports/sales-vs-profit` |
| Penjualan | Perubahan Harga Jual per Barang; Penyesuaian Harga Jual (per Kategori) | BELUM | ADA (F124) — `price_adjustments` (5 route) + laporan `reports/price-adjustments?from=&to=&itemId=&salesCategoryId=` (harga dasar/baru, diskon, harga efektif, selisih, ringkasan per barang & kategori, CSV); riwayat perubahan per barang tersedia lewat filter `itemId` |
| Penjualan | Barang Paling Laku | Peringkat barang berdasarkan frekuensi transaksi | ADA (F77 + F175) — `reports/gross-profit-by-item` & `reports/returns-by-item`; peringkat khusus `reports/best-selling-items?from=&to=&item=&category=&limit=&sort=qty\|revenue` (+ CSV `export?report=best-selling-items`), urut qty atau nilai penjualan, jumlah faktur, porsi |

### 2.7 Pembelian

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Pembelian | Pembelian per Pemasok | Belum ada laporan padanan `sales-by-customer` untuk pembelian | ADA (F77) — `reports/purchases-by-supplier` |
| Pembelian | Pembelian per Barang; Pembelian per Biaya | Total pembelian terlihat di `reports/cogs`, bukan per barang/pemasok | SEBAGIAN — `reports/purchases-by-supplier`, `reports/cogs` |
| Pembelian | Rincian Pembelian per Pemasok; Rincian Pembelian per Barang; Pembelian per Biaya | Faktur pembentuk total pembelian | ADA (F130) |
| Pembelian | Pesanan per Pemasok/Barang (Belum Proses); Daftar dan Rincian Pesanan Pembelian | PO terbuka/belum diterima dan itemnya | ADA (F126) — `reports/unprocessed-purchase-orders` (qty pesan/terima/sisa per PO), `reports/unprocessed-purchase-qty` (rincian per baris), keduanya bisa diekspor via `reports/export` (CSV) |
| Pembelian | Daftar dan Rincian Penerimaan Barang | Penerimaan barang terkait PO | ADA (F127) — `reports/goods-receipts` (daftar per penerimaan) & `reports/goods-receipts-detail` (rincian per baris + item), filter `from`/`to`, CSV via `reports/export?report=goods-receipts[-detail]` |
| Pembelian | Daftar dan Rincian Faktur Pembelian | Dokumen faktur ada | ADA (F129) — `reports/purchase-invoices`, `reports/purchase-invoices-detail` (+CSV) |
| Pembelian | Daftar/Rincian Retur Pembelian; Retur Pembelian per Barang | Retur beserta item dan akumulasi per barang | ADA (F133) — `reports/purchase-returns` (+`.csv`), `reports/purchase-returns-detail` (+`.csv`), `reports/purchase-returns-by-item` (+`.csv`) |
| Pembelian | Daftar Perintah Pembayaran | Dokumen instruksi pembayaran ke pemasok | ADA (F131) — `reports/payment-orders` (daftar per perintah pembayaran), `reports/payment-orders-detail` (rincian per baris + faktur), filter `from`/`to`, CSV via `reports/export?report=payment-orders[-detail]` |
| Pembelian | Uang Muka Pembelian; Penggunaan Uang Muka Pembelian | DP ke pemasok dan pemakaiannya pada faktur | ADA (F77) — `purchase-down-payments` 7 route (list, create, detail, by-po, void, apply, refund), `reports/down-payment-card` |
| Pembelian | Perubahan Harga Beli per Barang; Penyesuaian Harga Beli | Riwayat harga beli dan harga standar | ADA (F137) — `reports/purchase-price-history` (riwayat harga per item + harga sebelumnya, selisih, persen, status BERUBAH/TETAP), filter `from`/`to`/`itemId`, CSV via `reports/export?report=purchase-price-history` |
| Pembelian | Histori Proses Pembelian | Rantai permintaan → pesanan → penerimaan → faktur → bayar | ADA (F166) — `reports/purchase-process-history?from=&to=&supplier=` (+ CSV via `/reports/export?report=purchase-process-history`); UI tombol di Laporan Lanjutan |

### 2.8 Persediaan

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Persediaan | Nilai Persediaan | `reports/stock` memuat kuantitas & nilai per barang (filter barang/gudang/tanggal) | ADA (F77) — `reports/inventory-value` (+`.csv`), `reports/stock` |
| Persediaan | Rincian Nilai Persediaan (dan versi CSV) | BELUM | ADA (F77) — `reports/inventory-value-detail` (+`.csv`) |
| Persediaan | Umur Persediaan; Rincian Umur Persediaan | BELUM | ADA (F77) — `reports/inventory-aging` (+`.csv`), `reports/inventory-aging-detail` (+`.csv`) |
| Persediaan | Ketersediaan Stok Penjualan; Rinciannya | BELUM | ADA (F77) — `reports/stock-availability` (+`.csv`) |
| Persediaan | Kartu Stok Persediaan | Stok per gudang ada, kartu mutasi lengkap belum | ADA (F77) — `reports/stock-card` (+`.csv`) |
| Persediaan | Permintaan Barang: per Barang (Belum Proses), Daftar, Rincian, Status Pesanan | Permintaan internal dan realisasinya ke PO | ADA (F25.1 fitur) + laporan ADA (F142) — `reports/purchase-requisitions`, `reports/purchase-requisitions-detail`, `reports/purchase-requisition-unprocessed` (+ CSV) |
| Persediaan | Daftar Barang dan Jasa | Katalog barang: kode, harga, stok | ADA — master barang |
| Persediaan | Barang Grup | Komponen penyusun barang paket/bundling | ADA (F144) — `GET/PUT /api/v1/items/:id/bundles`, `DELETE /api/v1/items/:id/bundles/:componentId`, laporan `GET /api/v1/reports/item-bundles?itemId=` (+ CSV `export?report=item-bundles`) |
| Persediaan | Penyesuaian Stok Barang | Dokumen koreksi stok hasil opname | ADA (F171) — `GET /api/v1/reports/stock-adjustments?from=&to=&warehouse=&item=` (daftar) & `-detail` (rincian per barang × gudang), CSV `export?report=stock-adjustments[-detail]` |
| Persediaan | Umur Nomor Seri/Batch | Nomor seri belum didukung | ADA (F77) — `reports/serial-numbers`, `reports/stock-expiring` |
| Persediaan | Stok Minimum (laporan stok minimum) | Peringatan barang di bawah batas | ADA — `reports/stock-minimum`, `reports/stock-low` (padanan tambahan di replica) |

### 2.9 Aset Tetap

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Aset Tetap | Daftar Aset Tetap | Daftar aset + `reports/assets-by-location` (CSV) | ADA — `reports/assets-by-location`, `reports/fixed-assets-summary` |
| Aset Tetap | Aset Tetap per Kategori | Subtotal per kategori & penyusutan tahun berjalan | ADA (F149) — `reports/assets-by-category` (+ CSV, filter `year`) |
| Aset Tetap | Detail Aset Tetap | Komponen biaya pembentuk harga perolehan | ADA — `GET /api/v1/reports/fixed-asset-detail` (CSV `export?report=fixed-asset-detail`) (F139) |
| Aset Tetap | Daftar Kategori Aset Tetap Pajak; Perbedaan Penyusutan | BELUM | ADA (F77) — `reports/fiscal-depreciation` (+`.csv`) |
| Aset Tetap | Histori Aset; Jurnal Aset | Buku besar penyusutan per aset; ayat jurnal penyusutan | ADA_F187 — Histori Perubahan Aset (F150) + Jurnal Aset Tetap (F187, filter aset/rentang + CSV) |
| Aset Tetap | Histori Lokasi Aset | `POST /fixed-assets/:id/move` + riwayat mutasi (F14) | ADA — `POST /fixed-assets/:id/move` + riwayat mutasi (F14) |
| Aset Tetap | Histori Perubahan Aset; Daftar Perubahan Aset Tetap | Jejak edit kartu aset dan penambahan nilai (capex) | ADA (F150) |
| Aset Tetap | Daftar Disposisi Aset Tetap | Aset yang dijual/dihentikan beserta laba-rugi pelepasan | ADA — fitur disposisi (F7) |

### 2.10 Manufaktur

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Manufaktur | Daftar Formula Produksi; Rincian Formula Produksi | Daftar BOM ada (F6); rincian berbiaya SEBAGIAN | SEBAGIAN (F77) — `production-cost` ada; rincian BOM per komponen belum |
| Manufaktur | Rincian Standar Biaya Produksi | Kamus harga standar bahan & overhead | ADA (F152) |
| Manufaktur | Rincian Rencana Produksi per Tanggal / per Barang | Rencana produksi ada, laporan rekap belum | ADA (F77) — `reports/production-schedule` |
| Manufaktur | Daftar Perintah Kerja; Rincian Perintah Kerja; Rincian Perintah Kerja | WO dan histori WO ada; laporan variance per komponen/tahap belum | ADA (F77) — `/work-orders` 7 route, `reports/work-order-monitor`, `reports/production-variance` |
| Manufaktur | Daftar/Rincian Pengambilan Bahan Baku (per Bulan) | Bahan yang keluar gudang untuk produksi | ADA (F172) — `GET /api/v1/reports/material-issues` (daftar per dokumen) & `-detail` (rincian per bulan × bahan), CSV `export?report=material-issues` / `material-issues-detail` |
| Manufaktur | Daftar Bahan Dalam Proses per Perintah Kerja; Nilai Akun Dalam Proses | Nilai WIP per WO dan saldo akun WIP | ADA (F151) — `reports/wip-materials` (+`.csv`), `wipMaterialReport` |
| Manufaktur | Tahapan per Perintah Kerja; Rincian Tahap; Tahapan Dalam Proses; Tahapan Subkon Dalam Proses | Progres tahapan produksi dan subkon | ADA (F153) — tabel `work_order_stages` (`0097_f153_work_order_stages.sql`), `POST/GET work-orders/:id/stages`, `PUT/DELETE work-order-stages/:id`, laporan `reports/work-order-stages?from=&to=&woId=&status=&processType=` (+CSV) |
| Manufaktur | Daftar Penyelesaian Barang Jadi; Rincian Penyelesaian per Bulan | Output barang jadi dan yield | ADA (F173) — `reports/finished-goods` (+CSV) dan `reports/finished-goods-detail` (+CSV), filter `from`/`to`/`woId`/`item`/`warehouse` |
| Manufaktur | Harga Pokok Produksi | ADA | ADA — `reports/production-cost` (filter `from`,`to`,`itemId`, CSV) |
| Manufaktur | Pembelian (HPP); Penyesuaian Bahan (HPP) | Rincian pembelian bahan dan koreksi nilai bahan | SEBAGIAN — laporan HPP & `reports/cogs` tersedia |
| Manufaktur | Rincian Alokasi Overhead Manufaktur | Pembebanan overhead pabrik ke tiap WO | ADA (F148) — `reports/manufacturing-overhead` (+ CSV, filter `from`/`to`/`woId`/`kind`) |
| Manufaktur | Jurnal Perintah Kerja | Ayat jurnal siklus produksi | ADA (F183) — `reports/work-order-journals`: baris jurnal POSTED untuk pengambilan bahan, alokasi overhead/subkon, penyelesaian barang jadi, dan jurnal tutup WO per perintah kerja; rekap per WO, filter `from`/`to`/`woId` (UUID atau nomor parsial), CSV `jurnal-perintah-kerja*.csv` |
| Manufaktur | Ringkasan Produksi | ADA | ADA — `reports/production-summary` (CSV) |

### 2.11 Pajak

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Pajak | Daftar PPN/PPnBM Keluaran | SEBAGIAN | ADA (F77) — `reports/spt-ppn-1111` (+CSV), `reports/spt-ppn-1111/induk.csv`, `reports/vat-return` (+`.csv`) |
| Pajak | Daftar PPN/PPnBM Masukan | SEBAGIAN | ADA (F77) — `reports/spt-ppn-1111` (+CSV), `reports/vat-return` (+`.csv`) |
| Pajak | Rekonsiliasi PPN Lebih/Kurang Bayar | Rekap bulanan tersedia, baris rekonsiliasi belum terpisah | ADA (F203) — `reports/vat-reconciliation` (+`.csv`) cek silang faktur komersial + setoran + kompensasi LB, jurnal koreksi otomatis `POST /vat-reconciliations` (void/post ulang); dasar F77 `reports/vat-return` |
| Pajak | Faktur Penjualan SPT Masa PPN; Faktur Pembelian SPT Masa PPN | `reports/vat-return` (periode `YYYY-MM`) | ADA (F77) — `reports/spt-ppn-1111` (+CSV), `reports/efaktur.csv`, `reports/efaktur.xml` |
| Pajak | Daftar Bukti Potong PPh Pembelian; Daftar Bukti Potong PPh Penjualan | BELUM | ADA (F77) — `reports/pph23-bupot` (+`.csv`), `reports/pph-final-bupot`, `reports/pph-unifikasi-bupot` (+`.csv`) |
| Pajak | SPT Masa PPN/PPnBM, Formulir 1721, 1721-A1, Formulir SPT PPh 21, Bukti | BELUM | ADA (F77) — `reports/spt-ppn-1111`, `reports/spt-1721` (+5 CSV), `reports/pph21-1721`, `reports/pph21-1721-a1`, `reports/form-1721-vi`, `reports/pph23-return`, `reports/pph-final-return`, `reports/pph-unifikasi`, `reports/epph-1771`, `reports/epph-2126`, `reports/epph-2326`, `reports/pph-body-return`, `reports/pph21-26-nonpegawai`, `reports/withholding-tax` |

### 2.12 Payroll / Gaji dan Karyawan

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Payroll / Gaji | Rincian Gaji per Bulan | SEBAGIAN | ADA (F77) — `reports/payroll-summary` dengan `period=YYYY-MM` |
| Payroll / Gaji | Rincian Gaji per Tahun | BELUM | ADA (F77) — `reports/payroll-yearly` (+`.csv`) |
| Payroll / Gaji | Pajak Penghasilan Karyawan (PPh 21) | SEBAGIAN | ADA (F77) — `reports/pph21-summary` (+`.csv`), `reports/pph21-1721`, `reports/pph21-spt` |
| Payroll / Gaji | Porsi Gaji Karyawan; Gaji Karyawan per Tahun | BELUM | ADA (F77) — `reports/payroll-proportion` (+`.csv`), `reports/payroll-yearly` (+`.csv`) |
| Payroll / Gaji | Pinjaman Karyawan: Daftar Piutang Karyawan, Angsuran per Karyawan, Hist | BELUM | ADA (F77) — `reports/employee-loans` + modul `employee-loans` |

### 2.13 Proyek

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Proyek | Daftar Proyek; Daftar Anggaran (RAB); Histori Proyek | BELUM | ADA (F77) — `contractor/projects` 5 route, `.../rab` 6 route, `reports/project-summary` |
| Proyek | Progres Proyek; Daftar Survei Proyek; Rincian Survei Proyek | BELUM | ADA (F158) — `reports/project-progress`, `reports/project-surveys`, `reports/project-survey-detail` (+ CSV) |
| Proyek | Daftar dan Rincian Bahan Baku Terpakai | BELUM | ADA (F170) — `reports/project-materials`, `reports/project-materials-detail` (+ CSV) |
| Proyek | Anggaran & Realisasi Proyek; Proyeksi Keuntungan Proyek; Laba/Rugi Pro | BELUM | ADA (F77) — `reports/rab-vs-actual`, `reports/project-profit-loss`, `reports/project-summary` |
| Proyek | Jurnal Proyek Dalam Proses; Jurnal Proyek Kontraktor; Mutasi Bank per  | BELUM | SEBAGIAN (F77) — `reports/balance-by-dimension`, `reports/profit-loss-by-dimension` |
| Proyek | 10 laporan laba rugi per departemen dan per proyek | Dimensi departemen/proyek belum ada | ADA (F77, F198) — `reports/profit-loss-by-dimension`, `reports/balance-by-dimension`, `reports/profit-loss-by-dimension-trend`, `reports/profit-loss-by-dimension-comparison` |

### 2.14 Lainnya

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Lainnya | Daftar Gudang; Kuantitas Barang per Gudang; Lembar Penghitungan Stok | ADA | ADA (F77, F174) — `reports/stock-by-warehouse` (+`.csv`), `reports/stock`, `reports/stock-count-sheet` (+ CSV) |
| Lainnya | Mutasi per Barang; Mutasi per Gudang; Ringkasan Mutasi Gudang | Dokumen mutasi ada, laporan ringkas belum | ADA (F77) — `reports/stock-card` (+`.csv`) |
| Lainnya | Pemindahan Barang: Ringkasan, Rincian, Barang Diterima Sebagian | Rekap pemindahan antar gudang + status penerimaan | ADA (F169) — `reports/item-transfers?from=&to=&warehouse=&item=&status=` (daftar dokumen + `qtyReceived` dari mutasi `TRF`/`TRFVOID` gudang tujuan, status penerimaan `PENUH`/`SEBAGIAN`/`BELUM`/`VOID`, totals `qty`/`qtyReceived`/`amount`/`penuh`/`sebagian`/`belum`), `reports/item-transfers-detail?from=&to=&item=&warehouse=` (agregat per barang × gudang asal → tujuan, `documents`/`qty`/`qtyReceived`/`unitCost`/`amount`/`reception`/`lastDate`, totals), CSV `export?report=item-transfers` / `item-transfers-detail` |
| Lainnya | Stok/Mutasi/Histori Nomor Seri atau Produksi; Sisa Umur per Nomor Prod | BELUM | ADA (F77) — `reports/serial-numbers`, `reports/stock-expiring` |
| Tenaga Penjual | Faktur Belum Lunas per Penjual; Umur Piutang per Penjual; Rincian Umur Piutang per Penjual | Tunggakan dan aging per sales | ADA (F164) — `reports/unpaid-invoices-by-salesperson`, `reports/receivable-aging-by-salesperson`, `reports/receivable-aging-by-salesperson-detail` (`?asOf=&salesperson=`, bucket mengikuti preferensi aging, ringkasan `bySalesperson` + `aging` + `totals`), CSV `export?report=unpaid-invoices-by-salesperson` / `receivable-aging-by-salesperson` / `receivable-aging-by-salesperson-detail` |
| Tenaga Penjual | Penjualan Barang per Penjual; Faktur Penjualan per Penjual; Retur Penjualan per Penjual; Histori Transaksi per Penjual | Kinerja transaksi tiap sales | ADA (F161) — `reports/sales-by-salesperson?from=&to=&salesperson=` (faktur + retur per penjual, ringkasan `bySalesperson` berisi subtotal/diskon/pajak/PPh 23/total/retur/neto, `byItem` per barang, `totals`), CSV `export?report=sales-by-salesperson` / `-detail` / `-items` |
| Lainnya | Daftar Komisi Penjual; Ringkasan/Rincian Komisi per Periode dan per Fa | BELUM | ADA (F77) — `reports/sales-commission` |
| Tenaga Penjual | Check In per Karyawan | Kunjungan lapangan sales | ADA (F155) — `reports/sales-checkins?from=&to=&sales=` (rekap per sales + rincian check-in, CSV `export?report=sales-checkins`); data `sales_checkins`/`checkin_transactions` (F41) |
| Pekerjaan Pesanan | Daftar Pekerjaan Pesanan; Daftar Penyelesaian Pesanan; Daftar Penambahan Bahan Baku | Job costing perakitan/bundling: pekerjaan, penyelesaian, tambahan bahan | ADA (F163) — `reports/order-works?from=&to=&status=` (baris pekerjaan + bahan + selesai, ringkasan `byMonth` dan `totals`), `reports/order-work-materials?from=&to=&woId=` (rincian bahan baku + `byWorkOrder`), `reports/order-work-completions?from=&to=&woId=` (penyelesaian + jurnal + `byMonth`), CSV via `export?report=order-works` / `order-work-materials` / `order-work-completions` |
| Pekerjaan Pesanan | Bahan dan Biaya Pekerjaan per Bulan; Rincian Penambahan Bahan Baku; Penyelesaian Barang/Biaya per Bulan; Rincian Barang/Akun Penyelesaian Pesanan; Histori dan Rincian Jurnal Pekerjaan Pesanan | Konsumsi material, output, alokasi biaya, jurnal job | ADA (F163) — ringkasan bulanan (`byMonth`) di `reports/order-works` dan `reports/order-work-completions`, rincian bahan per pekerjaan di `reports/order-work-materials`, akun jurnal (`journalLines`) di `reports/order-work-completions`; pekerjaan VOID dikecualikan dari bahan/penyelesaian |
| Pemeriksaan | Selisih Saldo Akun Persediaan dengan Nilai Barang; Selisih Akun Pembelian Belum Tertagih; Perbedaan Persediaan Terkirim Pemindahan Barang | Rekonsiliasi internal atas selisih pencatatan persediaan/pembelian | ADA (F162) — `reports/inventory-account-check?asOf=` (saldo akun persediaan vs nilai barang `item_movements`), `reports/unbilled-purchase-check?asOf=` (saldo `2150` vs penerimaan per PO belum tertagih), `reports/in-transit-transfer-check?asOf=` (dokumen vs mutasi pemindahan), CSV via `export?report=inventory-account-check` / `unbilled-purchase-check` / `in-transit-transfer-check` |
| Lainnya | Laba Setelah Pajak; Selisih Penjualan vs Laba Rugi; Grafik Harta Bersi | Fitur modifikasi laporan, kolom skrip, dan simpan format belum ada | ADA (F77) — `reports/profit-after-tax`, `reports/sales-vs-profit`, `reports/net-worth-chart`; modifikasi kolom/kolom skrip/simpan format tetap BELUM |
| Laporan tambahan di replica | Laporan arus kas rinci per bank; laporan HPP lengkap; laba kotor per barang; aset per lokasi; ringkasan produksi; stok minimum; budget variance | Tidak selalu ada sebagai laporan terpisah di produk referensi, tetapi relevan secara fungsional | ADA — masing-masing punya endpoint dan (kecuali sebagian) CSV |

### 2.15 Ringkasan status

- **ADA** (laporan inti keuangan + F74–F76): laba rugi, neraca, neraca percobaan, buku besar, arus kas langsung & tak langsung, umur piutang, umur utang, penjualan per pelanggan, HPP, laba kotor per barang, HPP produksi, ringkasan produksi, aset per lokasi, laporan PPN bulanan, ringkasan payroll, budget variance, stok/stok minimum; ditambah multi periode/anggaran/skontro, proyeksi & rasio keuangan, laba ditahan, perubahan ekuitas, rekonsiliasi bank, rekening koran, giro mundur, kartu stok, nilai & umur persediaan, ketersediaan stok, aset tetap pajak, laporan SPT/PPH 21/23/final/unifikasi/1771/2326, pinjaman karyawan, retur/DP/target/komisi penjualan, proyek kontraktor, nomor seri, barang kadaluarsa; 174 route `/reports/*`, sebagian besar punya varian `.csv`, plus `reports/export`.
- **SEBAGIAN**: rincian laporan yang hanya tersedia lewat dokumen transaksi (rincian pesanan/faktur/pengiriman, rincian pembelian per barang), penyesuaian stok, rekap manufaktur per komponen, kategori aset pajak/reklasifikasi, dan laporan pusat laba/biaya sudah ADA (F77/F198), perbandingan anggaran per dimensi sudah ADA (F199); transfer antar gudang sudah ADA di F169.
- **SEBAGIAN**: kustomisasi kolom laporan **ADA (F191)** — view kolom tersimpan (`report_views`, `GET/POST/PATCH/DELETE /api/v1/report-views`) diterapkan pada `GET /api/v1/reports/export?report=...&view=<id>` untuk memilih + mengurutkan ulang kolom CSV; simpan format laporan tetap (filter) ADA (F53, `report-formats`); laporan pusat laba/biaya ADA (`profit-loss-by-dimension`/`balance-by-dimension`, plus tren bulanan & perbandingan periode F198).
- **SEBAGIAN (F191–F195)**: urutan baris/sort, filter nilai, filter rentang `between` (angka/tanggal/teks), gabungan `filtersMatch` all/any, dan kolom skrip terhitung (`computedColumns`: `[Kolom]`, `+ - * / %`, `round/abs/ceil/floor/min/max`) di view kolom sudah ada (`report_views`, diterapkan saat export CSV). **ADA (F195)**: laporan Jurnal Proyek (`reports/project-journals`) dan Ringkasan Proyek (`reports/project-summary`) dari `journal_lines.project_id` + CSV. **ADA (F197)**: rekonsiliasi manual lintas modul (`manual-reconciliations`, `reports/manual-reconciliations`, `.csv`), pasangan modul/ref/nominal, selisih otomatis (`MATCHED`/`DIFFERENCE`), void, filter + total; **ADA (F206)**: tautan otomatis ke dokumen sumber (`resolveReconSource`, auto isi nominal/tanggal) + kandidat pencocokan (`manual-reconciliations/candidates`) + auto-match (`manual-reconciliations/auto-match`); sisa BELUM rekonsiliasi manual lintas modul otomatis ditutup F206. **ADA (F211)**: cetak Faktur Pajak memakai desain cetakan (`GET /api/v1/print/TAX_INVOICE/:id`, template docType `TAX_INVOICE`). Detail per laporan sudah ditandai di tabel.

## 3. Pola filter, tampilan, dan keluaran yang perlu ditiru

- Parameter periode: dua jenis — rentang `dari`–`sampai` (laba rugi, arus kas, penjualan, pembelian, mutasi) dan titik `per tanggal` (neraca, neraca percobaan, umur piutang/utang, daftar aset).
- Dimensi: cabang hampir di semua laporan; gudang pada laporan persediaan/pengiriman; kategori barang; pelanggan/pemasok; penjual; departemen/proyek pada add-on pusat laba biaya dan proyek.
- Tampilan: tabel dengan subtotal per kelompok, total di kaki; laporan tertentu berupa grafik (batang/garis) atau tabel berpasangan (realisasi vs pembanding).
- Penyesuaian: modifikasi kolom, filter nilai, kolom ekspresi (skrip), simpan sebagai format laporan, nomor urut baris, format tanggal lokal.
- Unduhan: CSV tersurat untuk empat laporan (rincian buku besar, keseluruhan jurnal, rincian jurnal akun, rincian nilai persediaan); di replica, ekspor CSV tersedia untuk sebagian besar route `/reports/*` (cek `docs/audit/runtime-routes.txt`) plus endpoint lama `GET /api/v1/reports/export?report=...`.

## 4. Daftar sumber yang diakses

Artikel pusat bantuan resmi (diambil 2026-12-24):
- https://help.accurate.id/product/laporan/ — daftar subkategori laporan dan jumlah artikel (Daftar Laporan 38 artikel; SPT Masa PPN/PPnBM 1; Formulir 1721 1; 1721 A1 1; SPT PPh 21 1; Bukti Potong PPh 21 1; ePPh 2326/1771 1; SPT PPh 23 1; SPT PPh 15 1).
- https://help.accurate.id/product/daftar-laporan/ — indeks artikel Daftar Laporan (38 judul).
- https://help.accurate.id/product/accurate-online/fitur-aol/laporan/daftar-laporan/cara-membuka-laporan-accurate-online/ — alur Daftar Laporan, parameter tanggal, tampilkan; klaim ">200 jenis laporan", modifikasi laporan.
- https://help.accurate.id/product/accurate-online/fitur-aol/laporan/daftar-laporan/umur-piutang/ — laporan Faktur Belum Lunas, parameter rentang tanggal + cabang, Modifikasi, tab Kolom Data, kolom skrip khusus, simpan.
- Hasil pencarian (cuplikan) artikel terkait: `nomor-urut`, `permintaan-kategori`, `pembelian-pemasok`, `laporan-pesanan-ditutup`, `manufaktur/perintah-kerja/proses-akhir-bulan` — menunjukkan pola parameter tanggal+cabang, tab Kolom Data, penyaringan, dan simpan pengaturan.

Katalog sekunder (blog agen reseller; dipakai untuk daftar nama laporan dan deskripsi fungsionalnya, bukan sebagai kebijakan resmi):
- https://www.doniirvan.id/laporan-accurate/ — indeks kategori.
- https://www.doniirvan.id/laporan-accurate/keuangan/ — 31 laporan.
- https://www.doniirvan.id/laporan-accurate/buku-besar/ — 21 laporan.
- https://www.doniirvan.id/accurate-online/fitur-accurate-online/kas-bank/ — 19 laporan kas & bank (halaman fitur yang diakses; URL katalog `/laporan-accurate/kas-dan-bank/` tidak berhasil dimuat).
- https://www.doniirvan.id/laporan-accurate/piutang/ — 19 laporan.
- https://www.doniirvan.id/laporan-accurate/utang/ — 15 laporan.
- https://www.doniirvan.id/laporan-accurate/penjualan/ — 46 laporan.
- https://www.doniirvan.id/laporan-accurate/pembelian/ — 22 laporan.
- https://www.doniirvan.id/laporan-accurate/persediaan/ — 16 laporan.
- https://www.doniirvan.id/laporan-accurate/aset/ — 11 laporan.
- https://www.doniirvan.id/laporan-accurate/manufaktur/ — 24 laporan.
- https://www.doniirvan.id/laporan-accurate/pajak/ — 7 laporan.
- https://www.doniirvan.id/laporan-accurate/proyek-kontraktor/ — 14 laporan.
- https://www.doniirvan.id/laporan-accurate/pusat-laba-biaya/ — 10 laporan.
- https://www.doniirvan.id/laporan-accurate/gudang/ — 16 laporan.
- https://www.doniirvan.id/laporan-accurate/tenaga-penjual/ — 13 laporan.
- https://www.doniirvan.id/laporan-accurate/pekerjaan-pesanan-accurate/ — 10 laporan.
- https://www.doniirvan.id/laporan-accurate/pemeriksaan/ — 3 laporan.

Berkas internal yang dibaca untuk memetakan status:
- `docs/FITUR-ACCURATE.md`, `docs/source/menu-tree.md`, `src/ledger/reports.controller.ts`, `src/ledger/ledger.controller.ts`, `src/ledger/inventory.controller.ts`, `src/ledger/tax.controller.ts`.
