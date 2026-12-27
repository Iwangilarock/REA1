# Menu & modul Accurate Online (referensi internal riset)

> Sumber: `init.do` data usaha 'Manufaktur Demo'. Nama modul = fakta fungsional; jangan pakai aset/teks/logo/branding Accurate di produk.
> **Sinkronisasi 2026-12-27 (F77):** status fitur per modul ada di `docs/AUDIT-CAKUPAN-ACCURATE.md` (706 route runtime, 170 tabel); dokumen ini hanya daftar menu referensi.


## Pengaturan (setting)
- `accurate__company__preferences` — Preferensi [SETTING]
- `accurate__company__access-privilege` — Akses Grup [SETTING]
- `accurate__company__user-company` — Pengguna [SETTING]
- `accurate__company__auto-number` — Penomoran [SETTING]
- `accurate__company__print-layout` — Desain Cetakan [SETTING]
- `accurate__company__application` — Accurate Store [SETTING]

## Perusahaan (company)
- `accurate__company__tax` — Pajak [MASTERDATA]
- `accurate__company__payment-term` — Syarat Pembayaran [MASTERDATA]
- `accurate__company__shipment` — Pengiriman [MASTERDATA]
- `accurate__company__freeonboard` — FOB [MASTERDATA]
- `accurate__company__employee-fee` — Gaji/Tunjangan [MASTERDATA]
- `accurate__company__employee` — Karyawan [MASTERDATA]
- `accurate__company__recurring` — Transaksi Berulang [TRANSACTION]
- `accurate__company__period-end` — Proses Akhir Bulan [TRANSACTION]
- `accurate__company__contact` — Kontak [INFORMATION]
- `accurate__company__memorize-transaction` — Transaksi Favorit [INFORMATION]
- `accurate__company__calendar` — Kalender [INFORMATION]
- `accurate__company__audit` — Log Aktifitas [INFORMATION]

## Buku Besar (general-ledger)
- `accurate__general-ledger__glaccount` — Akun Perkiraan [MASTERDATA]
- `accurate__general-ledger__expense-accrual` — Pencatatan Beban [TRANSACTION]
- `accurate__cash-bank__employee-payment` — Pencatatan Gaji [TRANSACTION]
- `accurate__general-ledger__journal-voucher` — Jurnal Umum [TRANSACTION]
- `accurate__general-ledger__account-history` — Histori Akun [INFORMATION]
- `accurate__company__audit-journal` — Log Aktifitas Jurnal [INFORMATION]

## Kas & Bank (cash-bank)
- `accurate__cash-bank__other-payment` — Pembayaran [TRANSACTION]
- `accurate__cash-bank__other-deposit` — Penerimaan [TRANSACTION]
- `accurate__cash-bank__bank-transfer` — Transfer Bank [TRANSACTION]
- `accurate__cash-bank__internet-banking` — SmartLink e-Banking [MASTERDATA]
- `accurate__cash-bank__bank-statement` — Rekening Koran [INFORMATION]
- `accurate__cash-bank__bank-book` — Histori Bank [INFORMATION]
- `accurate__cash-bank__bank-reconcile` — Rekonsiliasi Bank [INFORMATION]
- `accurate__company__application-virtual-account` — SmartLink Virtual Account [INFORMATION]
- `accurate__company__application-epayment` — SmartLink e-Payment [INFORMATION]

## Penjualan (customer)
- `accurate__customer__delivery-order` — Pengiriman Pesanan [TRANSACTION]
- `accurate__customer__sales-downpayment` — Uang Muka Penjualan [TRANSACTION]
- `accurate__customer__sales-invoice` — Faktur Penjualan [TRANSACTION]
- `accurate__customer__sales-receipt` — Penerimaan Penjualan [TRANSACTION]
- `accurate__customer__customer-category` — Kategori Pelanggan [MASTERDATA]
- `accurate__customer__price-category` — Kategori Penjualan [MASTERDATA]
- `accurate__customer__customer` — Pelanggan [MASTERDATA]
- `accurate__inventory__sellingprice-adjustment` — Penyesuaian Harga/Diskon [SETTING]
- `accurate__customer__ecommerce-setting` — SmartLink e-Commerce [SETTING]

## Pembelian (vendor)
- `accurate__vendor__purchase-order` — Pesanan Pembelian [TRANSACTION]
- `accurate__vendor__receive-item` — Penerimaan Barang [TRANSACTION]
- `accurate__vendor__purchase-downpayment` — Uang Muka Pembelian [TRANSACTION]
- `accurate__vendor__purchase-invoice` — Faktur Pembelian [TRANSACTION]
- `accurate__vendor__purchase-payment` — Pembayaran Pembelian [TRANSACTION]
- `accurate__vendor__purchase-return` — Retur Pembelian [TRANSACTION]
- `accurate__vendor__vendor-category` — Kategori Pemasok [MASTERDATA]
- `accurate__vendor__vendor` — Pemasok [MASTERDATA]
- `accurate__vendor__transfer-order` — Perintah Pembayaran [TRANSACTION]
- `accurate__vendor__multi-vendor-transfer` — Transfer Pemasok [INFORMATION]

## Persediaan (inventory)
- `accurate__vendor__purchase-requisition` — Permintaan Barang [TRANSACTION]
- `accurate__inventory__item-adjustment` — Penyesuaian Persediaan [TRANSACTION]
- `accurate__inventory__stock-opname-order` — Perintah Stok Opname [TRANSACTION]
- `accurate__inventory__stock-opname-result` — Hasil Stok Opname [TRANSACTION]
- `accurate__inventory__item` — Barang & Jasa [MASTERDATA]
- `accurate__inventory__unit` — Satuan Barang [MASTERDATA]
- `accurate__inventory__item-category` — Kategori Barang [MASTERDATA]
- `accurate__inventory__item-brand` — Merek Barang [MASTERDATA]
- `accurate__inventory__minimum-stock-item` — Barang Stok Minimum [INFORMATION]

## Manufaktur (fabrication)
- `accurate__fabrication__standard-product-cost` — Standar Biaya Produksi [SETTING]
- `accurate__fabrication__bill-of-material` — Formula Produksi [SETTING]
- `accurate__fabrication__manufacture-order` — Rencana Produksi [TRANSACTION]
- `accurate__fabrication__work-order` — Perintah Kerja [TRANSACTION]
- `accurate__fabrication__material-slip` — Pengambilan Bahan Baku [TRANSACTION]
- `accurate__fabrication__material-preparation` — Persiapan Bahan Baku [TRANSACTION]
- `accurate__fabrication__process-stages` — Tahapan Proses [TRANSACTION]
- `accurate__fabrication__finished-good-slip` — Penyelesaian Barang Jadi [TRANSACTION]
- `accurate__fabrication__cost-distribution` — Alokasi Biaya Produksi [TRANSACTION]
- `accurate__fabrication__production-schedule` — Jadwal Produksi [INFORMATION]
- `accurate__fabrication__material-inquiry` — Pemenuhan Bahan Baku [INFORMATION]
- `accurate__fabrication__monitor-work-order` — Monitor Perintah Kerja [INFORMATION]
- `accurate__fabrication__work-order-history` — Histori Perintah kerja [INFORMATION]
- `accurate__fabrication__bom-process-category` — Tahapan Produksi [MASTERDATA]
- `accurate__fabrication__wo-person-in-charge` — Penanggung Jawab [MASTERDATA]

## SmartLink Tax (smartlinktax)
- `accurate__company__efaktur-ctas` — e-Faktur CTAS [INFORMATION]
- `accurate__customer__efaktur-send` — Email Faktur Pajak [INFORMATION]
- `accurate__company__efaktur-online` — e-Faktur Legacy [INFORMATION]

## Daftar Laporan (report)
- `accurate__report__report` — Daftar Laporan [INFORMATION]
- `accurate__report__spt-masa` — SPT PPN / PPNBM [INFORMATION]
- `accurate__report-insight-analysis` — Analisa AI [INFORMATION]
- `accurate__report__formulir-1721-induk` — SPT PPh Ps.21 [INFORMATION]
- `accurate__report__formulir-1721-bukti-potong` — Bukti Potong PPh Ps.21 [INFORMATION]
