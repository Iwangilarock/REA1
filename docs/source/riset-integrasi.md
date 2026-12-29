# Riset Integrasi & Fitur Lanjutan Accurate Online

> **Sinkronisasi 2026-12-27 (F77):** tabel ringkasan §19 telah diperbarui terhadap kode aktual (706 route runtime, 170 tabel, 85 file test). Bukti lengkap: `docs/AUDIT-CAKUPAN-ACCURATE.md`.

Dokumen riset untuk proyek `accurate-replica`. Semua deskripsi ditulis ulang dengan kata-kata
sendiri; tidak ada aset, teks, logo, atau kode Accurate yang disalin. Tanda "Status" merujuk
kondisi repo pada saat dokumen ini dibuat (migrasi `db/migrations/0001`–`0016`, `src/ledger/*`,
`public/index.html`).

Cakupan: SmartLink (e-Commerce, e-Banking, VA, e-Payment), Rekonsiliasi Bank, Accurate Store,
API publik, Faktur Proforma, PSAK 118, Desktop vs Online, multi-user, mobile, 2FA, log aktivitas,
transaksi favorit, kalender, kontak.

Catatan verifikasi: halaman help yang diakses langsung untuk dokumen ini adalah halaman SmartLink
Shopee, Rekonsiliasi Bank, SmartLink e-Banking, VA BCA, e-Payment, Accurate Store, Proforma,
PSAK 118, Kalender, 2FA, Log Aktivitas, Transaksi Favorit, dan halaman API di accurate.id.
Halaman marketplace lain (Tokopedia/Lazada/TikTok Shop/Blibli) tidak diakses satu per satu; pola
yang dijelaskan di bawah adalah pola umum SmartLink e-Commerce berdasarkan halaman Shopee dan
halaman "Mengenal Fitur Smartlink E-Commerce". Nilai yang tidak terverifikasi ditandai **(belum
terverifikasi)**.

---

## 1. SmartLink e-Commerce

**Tujuan.** Menarik penjualan dari marketplace ke data usaha tanpa input manual, sehingga stok dan
laporan ikut terbarui.

**Data.** Setting per toko (nama toko, cabang, akun-akun penampung, akun saldo e-Commerce, opsi
PPN, status impor, gudang, pelanggan); data penjualan hasil ekspor marketplace; item dan pelanggan
yang sudah dipetakan.

**Alur.**
1. Setting tab **Umum**: nama toko + kanal marketplace, cabang penjualan, akun penampung untuk
   diskon tambahan penjual, selisih ongkos kirim, biaya layanan/tambahan platform, biaya
   penyesuaian, biaya afiliasi; akun Tambahan Platform (tipe Beban Pokok Penjualan / Beban /
   Pendapatan Lainnya); akun Kas/Bank saldo e-Commerce; opsi "Penjualan Kena PPN"; pilihan status
   yang diimpor (**Selesai** atau **Semua Status**).
2. Setting tab **Lainnya**: gudang pemotong stok; mode pelanggan (satu pelanggan gabungan, buat
   otomatis, atau ikut pelanggan marketplace).
3. Ekspor data penjualan dari marketplace, lalu impor lewat menu **Impor e-Commerce**.
4. Sistem membuat faktur penjualan, memotong stok, dan mencatat biaya ke akun yang dipilih.

**Aturan.**
- "Semua Status" berarti transaksi yang belum selesai pun dianggap lunas saat diimpor; bila
  pesanan dibatalkan di marketplace, transaksi terkait dihapus otomatis pada impor berikutnya.
- Akun Kas/Bank saldo e-Commerce boleh dikosongkan; sistem akan membuatkannya otomatis.
- Pemotongan stok memakai satu gudang per setting toko.

**Marketplace payout.** Dana yang dicairkan marketplace masuk ke akun "saldo e-Commerce" lebih
dulu, baru dipindah ke rekening bank saat payout. Karena itu akun saldo e-Commerce berperan
sebagai akun perantara (piutang marketplace). Payout dicocokkan lewat Rekonsiliasi Bank terhadap
mutasi rekening. Komponen yang biasanya membedakan nilai pesanan dan dana cair: komisi platform,
biaya admin, biaya layanan, voucher ditanggung penjual, ongkos kirim, subsidi ongkir, refund,
pembalikan biaya. Fitur "Bayar dengan Impor Settlement" memilih akun penampung untuk komponen
biaya tersebut.

**Status di accurate-replica.** Belum ada. `src/ledger/marketplace.*` baru menangani payout
e-Commerce di level ledger (F8), belum ada setting toko, pemetaan akun per komponen biaya, impor
CSV penjualan marketplace, pemetaan item/pelanggan marketplace, maupun pembatalan otomatis.

---

## 2. SmartLink e-Banking

**Tujuan.** Mengambil mutasi rekening (rekening koran) langsung dari internet banking atau dari
file statement yang diunggah, agar rekonsiliasi tidak diketik manual.

**Data.** Registrasi internet banking: jenis bank, nomor rekening, relasi ke akun bank di aplikasi,
plus akun biaya/beban yang biasa muncul di rekening (format impor memuat kolom tanggal, keterangan,
debit, kredit, dan mapping akun lawan).

**Alur.** Kas & Bank → SmartLink e-Banking → isi jenis internet banking, nomor rekening, relasi
akun → simpan. Setelah terhubung, mutasi bisa di-refresh per rentang tanggal. Alternatif: unduh
statement bank lalu impor dengan format Excel yang disediakan.

**Aturan.** Tanpa e-Banking, pencocokan di rekonsiliasi dilakukan manual satu per satu. Refresh
rekonsiliasi hanya bekerja untuk akun yang sudah terhubung atau punya data rekening koran
terimpor.

**Status di accurate-replica.** Belum ada. Belum ada model `bank_feeds`/`bank_statements` maupun
impor CSV mutasi; `cash_transactions` sudah ada sebagai sumber "histori bank".

---

## 3. Rekening Koran / Impor Mutasi Bank

**Tujuan.** Memasukkan mutasi bank ke sistem supaya bisa dibandingkan dengan histori bank internal.

**Data.** File rekening koran (Excel/CSV format baku), akun bank tujuan, rentang tanggal, baris
mutasi (tanggal, keterangan, mutasi, saldo bila ada), status cocok/belum.

**Alur.** Impor file mutasi (format baku atau hasil refresh e-Banking) → buka Rekonsiliasi Bank →
sistem menampilkan pasangan yang kira-kira cocok → pengguna menekan "Cocok" → transaksi yang sudah
dicocokkan hilang dari daftar.

**Aturan.** Data yang sudah dicocokkan tidak dihapus, hanya ditandai. Pencocokan bisa dibatalkan
per transaksi lewat ikon ceklis hijau di Histori Bank. Rekonsiliasi bisa dilakukan massal.

**Status di accurate-replica.** **ADA (F190)** — impor rekening koran: tabel `bank_statements` (`0106_f190_bank_statement_import.sql`), `POST /api/v1/bank-statements/import` (CSV/rows; header fleksibel, angka format Indonesia), `GET /api/v1/bank-statements`, `POST /api/v1/bank-statements/auto-match`, `POST /api/v1/bank-statements/:id/match|unmatch`; baris cocok ditandai MATCHED + `cash_transactions.reconciled_at`; UI panel Impor Rekening Koran di Rekonsiliasi Bank.

---

## 4. Rekonsiliasi Bank (alur otomatis)

**Tujuan.** Membandingkan mutasi historis di aplikasi dengan mutasi rekening sebenarnya.

**Data.** Akun bank, rentang tanggal, mutasi bank (dari e-Banking/impot), transaksi kas/bank
internal (termasuk status sudah/belum direkonsiliasi).

**Alur.**
1. Kas & Bank → Rekonsiliasi Bank.
2. Pilih akun bank dan rentang tanggal; tekan Refresh bila data rekening koran sudah ada.
3. Sistem mencocokkan otomatis; baris yang cocok ditandai.
4. Tekan "Cocok" untuk baris yang disetujui; sisanya dicocokkan manual.
5. Pembatalan: Kas & Bank → Histori Bank → pilih akun terhubung → refresh → klik ceklis hijau →
   Ya.

**Aturan.** Rekonsiliasi hanya boleh menunjuk satu catatan bank per catatan pembukuan. Tanpa
e-Banking tidak ada pencocokan otomatis. Semua aksi tercatat di jejak audit.

**Status di accurate-replica.** **SEBAGIAN + F190** — rekonsiliasi saldo (`bank-reconciliations`) dan impor rekening koran dengan pencocokan otomatis berbasis tanggal+nominal+arah+kata kunci memo/ref, cocok massal (`POST /bank-statements/auto-match`), dan pembatalan cocok per baris (`POST /bank-statements/:id/unmatch`) tersedia (F190). Belum: tampilan dua sisi berdampingan.

---

## 5. SmartLink Virtual Account

**Tujuan.** Menerima pembayaran pelanggan lewat nomor VA yang otomatis tercatat sebagai penerimaan
pembayaran.

**Data.** Nomor VA per pelanggan (atau per perusahaan + sub company code), akun bank relasi,
riwayat pembayaran VA, faktur yang masih terbuka.

**Alur.** Pengaturan → Accurate Store → pasang add-on VA (contoh: BCA Virtual Account; UOB lewat
Accurate Store) → atur nomor VA per pelanggan di Pengaturan VA → buat faktur penjualan; bagian
Info Pembayaran menampilkan VA → saat pelanggan membayar, penerimaan pembayaran terbentuk
otomatis dan tampil di Histori Virtual Account.

**Aturan.** Satu VA terkait satu pelanggan; pembayaran masuk mengisi faktur terbuka pelanggan
tersebut. Sub company code dipakai bila satu perusahaan punya beberapa unit.

**Status di accurate-replica.** Belum ada. SVG VA bank yang dikenali belum dimodelkan; tidak ada
endpoint intake pembayaran dari gateway.

---

## 6. SmartLink e-Payment

**Tujuan.** Mencatat penerimaan faktur penjualan tetap mencatat pembayaran ke gateway online dan
mengirim pembayaran keluar (supplier, gaji, tagihan) dari dalam aplikasi.

**Data.** Konfigurasi kanal (API key, callback/webhook), faktur, status transaksi, metode bayar
(QRIS, VA, e-wallet, kartu, payment link).

**Alur.** Pengaturan → Accurate Store → pasang kanal (misalnya Xendit, Tokopedia E-Invoicing,
Paper.id, OY! Payment Link, Durianpay; Xendit Disbursement untuk pembayaran keluar) → isi API key
dan URL callback → pembayaran pelanggan mengubah status faktur → penerimaan pembayaran tercatat
otomatis. Untuk pembayaran keluar, pengguna membuat instruksi transfer dan statusnya diperbarui
setelah diproses penyedia.

**Aturan.** Webhook/callback menjadi kunci status; nominal harus sama dengan faktur atau menjadi
pembayaran sebagian. Halaman detail transaksi menampilkan status, bukan lagi diperlukan input
manual.

**Status di accurate-replica.** Belum ada. Tidak ada `payment_gateways`, webhook receiver, atau
model pembayaran keluar via gateway.

---

## 7. Accurate Store / aplikasi pihak ketiga

**Tujuan.** Pusat add-on dan integrasi: fitur tambahan (kasir/POS, HR, e-sign, gudang) plus
koneksi ke layanan pihak ketiga.

**Data.** Katalog add-on, status aktif/nonaktif per data usaha, kredensial integrasi (disimpan
oleh layanan masing-masing), API Token untuk integrasi kustom.

**Alur.** Pengaturan → Accurate Store → cari add-on → pasang → konfigurasi muncul di menu modul
terkait. Integrasi pihak ketiga yang terdokumentasi di help antara lain: Xendit (payment gateway
dan disbursement), Tokopedia E-Invoicing, Paper.id, OY! Payment Link, Durianpay, Pajak.io,
Virtual Account UOB, Qios FNB (lewat API Token).

**Aturan.** Add-on bisa diaktifkan/nonaktifkan per data usaha; beberapa add-on berbayar terpisah
(misalnya Multi Cabang). Integrasi API bisa dinonaktifkan dengan menghapus API Token.

**Status di accurate-replica.** Belum ada. Tidak ada registry add-on, aktivasi per perusahaan,
atau penyimpanan kredensial integrasi.

---

## 8. API Publik Accurate

**Tujuan.** Akses baca/tulis ke data usaha oleh aplikasi pihak ketiga.

**Dasar.**
- Pendaftaran aplikasi di Area Developer (`account.accurate.id/developer`), menghasilkan Client ID
  dan Client Secret, dengan URL OAuth Callback terdaftar per platform (Website: Authorization
  Code & Implicit; Android/iOS: Implicit).
- Dua jalur autentikasi: **OAuth 2.0** (Authorize → Token → Refresh) untuk aplikasi komersial
  multi-pengguna, atau **API Token** untuk pemakaian internal (tanpa refresh token).
- Otorisasi berbasis scope, misalnya `item_view`, `item_save`, `sales_invoice_view`,
  `sales_invoice_save`, `sales_invoice_delete`, `customer_view`, `purchase_invoice_view`,
  `journal_voucher_view`, `bank_statement_view`, dan sejenisnya untuk hampir setiap modul.
- Dua kelompok API: **API Dasar** di `https://account.accurate.id` (db-list, open-db, dsb.) dan
  **API Accurate** di `https://{host}/accurate` (host didapat dari respons open-db; untuk Private
  Cloud memakai kode subdomain). API Accurate memerlukan header `X-Session-ID`.
- Format endpoint: `/{entitas}/{aksi}.do` dengan aksi umum `list.do`, `view.do`, `save.do`,
  `delete.do`. Contoh yang terdokumentasi: `/api/db-list.do`, `/api/open-db.do`,
  `/api/sales-invoice/save.do`, `/api/sales-invoice/list.do`.
- Entitas utama pada OpenAPI: customer, vendor, item, warehouse, glaccount, sales-quotation,
  sales-order, delivery-order, sales-invoice, sales-receipt, sales-return, purchase-requisition,
  purchase-order, purchase-invoice, purchase-payment, purchase-return, receive-item,
  journal-voucher, bank-transfer, expense, fixed-asset, item-adjustment, item-transfer,
  stock-opname, branch, employee, tax, unit, dan lain-lain.
- Dokumentasi resmi: `account.accurate.id/developer/api-docs.do`; SwaggerHub
  `cpssoft/accurate-online_public_api`; OpenAPI JSON di `account.accurate.id/open-api/json.do`.

**Aturan / rate limit.** Maksimal **8 panggilan API per detik** dan maksimal **8 proses paralel**
yang belum selesai; melewati batas menghasilkan error. Access token punya masa berlaku
(`expires_in` dalam detik) dan harus diperbarui dengan refresh token.

**Status di accurate-replica.** **ADA (F134, F189)** — OAuth 2.0 client credentials (`oauth_clients`, `oauth_access_tokens`, `oauth-clients` 3 route, `oauth/token`, `oauth/revoke`), API Token per perusahaan (`api-tokens` 3 route, scope, `X-Company-Id`), autentikasi bearer token internal + `X-Company-Id`. Rate limit F189: maksimal **8 request/detik per token API/OAuth** (jendela geser 1 detik, `checkApiRateLimit` di `src/auth/auth.service.ts`, env `API_RATE_LIMIT_PER_SEC`, default 8); lewat batas → HTTP 429 `Rate limit exceeded: max 8 requests per second`. Token sesi internal tidak terkena batas ini. Belum: batas 8 proses paralel, header `Retry-After`.

---

## 9. Faktur Proforma

**Tujuan.** Dokumen penawaran/tagihan sementara yang bentuknya seperti faktur penjualan tetapi
belum berdampak akuntansi atau stok.

**Data.** Pelanggan, batas pembayaran, nomor proforma, baris barang/jasa (qty, harga), biaya
lainnya, opsi auto-batal.

**Alur.** Aktifkan di Pengaturan → Preferensi → Fitur → Penjualan → Faktur Proforma. Buat dari
Penjualan → Faktur Proforma. Tindak lanjuti menjadi Faktur Penjualan atau Uang Muka Penjualan;
saat itu baru jurnal dan pengurangan stok terbentuk.

**Aturan.** Tidak ada jurnal, tidak ada mutasi stok selama status masih proforma. Opsi
"Auto Batal Proforma" + "Hari Setelah Batas Pembayaran" membatalkan otomatis setelah lewat
tenggat.

**Status di accurate-replica.** Belum ada. Tabel `quotations` ada (dokumen non-posting), bisa
dijadikan titik awal, tetapi belum ada konversi ke uang muka penjualan maupun auto-batal.

---

## 10. PSAK 118

**Tujuan.** Menyajikan laporan keuangan dengan format baru: Laba/Rugi dan Arus Kas (tidak
langsung) dengan pengelompokan kategori keuangan.

**Data.** Opsi aktif per perusahaan; kategori keuangan pada akun perkiraan laba rugi (5 kategori:
Operasional, Investasi, Pendanaan, Pajak Penghasilan, Operasi Dihentikan); kategori untuk akun
mata uang asing.

**Alur.** Preferensi → Info Perusahaan → centang "Menampilkan Laporan Format PSAK 118" → simpan →
lengkapi kategori keuangan tiap akun laba rugi (dan akun valas) → buka laporan Laba/Rugi; Arus Kas
(tidak langsung) ikut menyesuaikan.

**Aturan.** Kategori keuangan wajib untuk akun laba rugi agar laporan tersusun benar. Pada arus
kas bagian aktivitas operasi, acuannya berubah dari Laba/Rugi bersih menjadi Laba Operasional.

**Status di accurate-replica.** Belum ada. Laporan Laba/Rugi dan Arus Kas masih format standar;
belum ada kolom kategori keuangan pada `accounts` atau flag preferensi.

---

## 11. Accurate Desktop vs Online

**Tujuan pembanding.** Menentukan posisi replika: replika mengikuti pola cloud (akses web,
multi-pengguna, backup terkelola).

**Perbedaan pokok.**

| Aspek | Online | Desktop |
|---|---|---|
| Akses | Browser/aplikasi, dari mana saja | Terpasang di PC/server lokal, jaringan lokal |
| Data | Disimpan di server layanan, backup otomatis | Disimpan lokal, backup manual |
| Biaya | Langganan per pengguna/bulan/tahun | Lisensi, sebagian beredar berlangganan tahunan |
| Multi-cabang | Add-on | Tergantung edisi |
| Integrasi/API | Luas (API publik, marketplace, gateway) | Terbatas |
| Pembaruan | Otomatis | Manual |

**Aturan.** Fitur lanjutan di Online disediakan sebagai add-on; di Desktop lewat edisi.

**Status di accurate-replica.** Replika mengikuti model Online: web tunggal, API JSON, satu
database dengan `company_id`, multi-cabang lewat `branches`.

---

## 12. Multi-user & hak akses

**Tujuan.** Membatasi apa yang boleh dilihat dan dilakukan tiap pengguna, per data usaha.

**Data.** Pengguna, data usaha, peran/grup, izin per menu dan per aksi (lihat, buat, ubah, hapus),
pembatasan login (jam, hari, IP), akses per cabang.

**Alur.** Undang/tambah pengguna ke data usaha → atur izin → pengguna memilih data usaha saat login
→ menu muncul sesuai izin.

**Aturan.** Izin melekat pada pasangan pengguna–data usaha. Pembatasan login bersifat opsional.
Pengguna tanpa 2FA bisa ditolak bila data usaha mewajibkan 2FA.

**Status di accurate-replica.** Ada versi minimal: `memberships` dengan peran OWNER, ADMIN,
VIEWER; `requireWrite` menolak VIEWER. Belum ada izin per menu/aksi, pembatasan jam/IP, atau
peran kustom.

---

## 13. Aplikasi mobile

**Tujuan.** Melengkapi aplikasi web untuk pekerjaan lapangan: cek piutang/jatuh tempo, buat dan
cetak invoice, pindai barcode, lihat laporan keuangan per cabang.

**Aturan.** Aplikasi mobile (Accurate Lite) termasuk dalam langganan Accurate Online; fungsinya
fokus pada transaksi dan laporan dasar, bukan pengganti penuh versi web.

**Status di accurate-replica.** Belum ada. UI web belum responsif untuk perangkat kecil; tidak ada
API khusus mobile.

---

## 14. 2FA / keamanan

**Tujuan.** Mencegah akses akun hanya dengan kata sandi.

**Data.** Status 2FA per akun, metode (aplikasi authenticator atau email), secret/backup, status
wajib-2FA per data usaha.

**Alur.** Profil → Aktifkan 2FA → pilih metode → pindai kode QR atau masukkan kode manual → masukkan
6 digit → aktif. Untuk data usaha: aktifkan pengamanan 2FA data usaha sehingga hanya pengguna
ber-2FA yang bisa membuka; data ditandai ikon perisai.

**Aturan.** 2FA data usaha dapat dinonaktifkan kembali. Kode berlaku singkat dan berubah tiap
30 detik (TOTP standar; belum terverifikasi detail masa berlakunya).

**Status di accurate-replica.** Belum ada. Password memakai scrypt, sesi bearer token SHA-256;
tidak ada TOTP, backup code, atau kebijakan 2FA per perusahaan.

---

## 15. Log aktivitas

**Tujuan.** Mengetahui siapa mengubah apa dan kapan, untuk investigasi selisih data.

**Data.** Jenis transaksi, nomor transaksi, pengguna, waktu, aksi (dibuat/disetujui/diubah/dihapus),
rincian perubahan sebelum–sesudah, rincian jurnal terkait.

**Alur.** Perusahaan → Log Aktivitas → filter Tipe Transaksi/Pengguna → klik baris untuk detail →
lepaskan centang "Hanya Tampilkan Perubahan" untuk melihat seluruh isi → tombol Rincian Jurnal
menampilkan log jurnal transaksi tersebut. Log khusus jurnal ada di Buku Besar → Log Aktivitas
Jurnal.

**Aturan.** Log bersifat riwayat, tidak diubah pengguna. Status transaksi (misalnya "Dibuat" lalu
"Disetujui") ikut tercatat.

**Status di accurate-replica.** Parsial. Tabel `audit_log` diisi lewat `audit()` dan ada hitungan
di `misc.service.ts`; belum ada tampilan, filter tipe/pengguna, rincian before–after, atau log
khusus jurnal.

---

## 16. Transaksi favorit (memorize)

**Tujuan.** Menyimpan template transaksi agar tidak mengetik ulang akun dan baris barang.

**Data.** Nama favorit, tipe transaksi asal, isi baris (akun/barang, qty, harga, keterangan), daftar
pengguna yang boleh memakai.

**Alur.** Setelah transaksi diisi → menu Lain-lain → "Transaksi Favorit" → beri nama dan pilih
akses pengguna → Lanjut → Simpan. Pemakaian: form transaksi baru → Ambil → Favorit → pilih →
Lanjut → ubah qty/harga → simpan. Daftar dikelola di Perusahaan → Transaksi Favorit.

**Aturan.** Template bisa milik bersama atau terbatas pengguna tertentu. Template hanya menyalin
isi form; tidak memengaruhi jurnal.

**Status di accurate-replica.** Belum ada. Tidak ada tabel template, endpoint salin, atau
pembatasan pemakai.

---

## 17. Kalender

**Tujuan.** Melihat transaksi dan agenda per tanggal serta memantau jatuh tempo.

**Data.** Kalender (jenis, nama, deskripsi, pengguna yang boleh lihat), event (nama, tanggal
mulai–selesai, waktu, keterangan), transaksi pada tanggal tersebut, tagihan jatuh tempo.

**Alur.** Perusahaan → Kalender → tampil transaksi → "Buat Baru" untuk kalender khusus → atur
pengguna → tambah event. Event juga tampil di dasbor.

**Aturan.** Akses kalender dibatasi per pengguna. Event tidak menciptakan transaksi.

**Status di accurate-replica.** Belum ada.

---

## 18. Kontak

**Tujuan.** Satu daftar gabungan pelanggan, pemasok, dan tenaga penjual untuk dihubungi.

**Data.** Nama, tipe (pelanggan/pemasok/salesman), telepon, handphone, email, jabatan, alamat,
keterangan; kolom yang ditampilkan dapat diatur.

**Alur.** Perusahaan → Kontak → filter tipe → lihat/ekspor daftar. Data berasal dari master
pelanggan, pemasok, dan karyawan.

**Aturan.** Kontak tidak menyimpan data sendiri; ia tampilan gabungan. Kolom tampilan diatur di
Pengaturan.

**Status di accurate-replica.** **ADA (SEBAGIAN)** (diperbarui F77) — endpoint `contacts` (4 route) ada;
pengaturan kolom tampilan belum ada.

---

## 19. Ringkasan status di accurate-replica

| Fitur | Status | Catatan |
|---|---|---|
| SmartLink e-Commerce | ADA | `smartlink/ecommerce/*` (orders, stock, stock/sync, connectors, authorize-url, refresh, disconnect, oauth/callback), `integrations/ecommerce/*`, tabel `ecommerce_orders` |
| Marketplace payout | ADA | `marketplace-payouts` 3 route (`POST`, `GET`, `:id/void`), `src/ledger/marketplace.service.ts` |
| SmartLink e-Banking | ADA | `POST smartlink/ebanking/sync`, `integrations/ebanking/import`, `GET integrations/ebanking/statements`, `POST .../statements/:id/match` |
| Rekening koran/impor mutasi | ADA | `bank_statement_lines`, `integrations/ebanking/import`, `reports/bank-statement` (+`.csv`) |
| Rekonsiliasi bank | ADA | `bank-reconciliations` 2 route, `reports/bank-reconciliation` (+`.csv`) |
| SmartLink VA | ADA | `POST/GET integrations/va/bills`, `POST integrations/va/notify`, tabel `va_bills` |
| SmartLink e-Payment | ADA | `POST/GET integrations/epayment/links`, `GET .../:token`, `POST .../:id/pay`, `GET epayment/public/:token`, tabel `epayment_links` |
| Accurate Store/add-on | SEBAGIAN | `addons` 3 route (`GET addons`, `GET addons/store`, `PUT addons/:code`), `src/ledger/addons.ts` (8 add-on bawaan), `0025_addon_gating.sql` |
| API publik (OAuth, scope, limit) | ADA (SEBAGIAN) | `api-tokens` 3 route (`POST`, `GET`, `DELETE`), tabel `api_tokens` (`scopes`, `last_used_at`), auth token `src/auth/auth.service.ts:154-162`; F134: OAuth 2.0 client credentials (`oauth-clients` 3 route, `POST oauth/token`, `POST oauth/revoke`, tabel `oauth_clients`/`oauth_access_tokens`, scope `read`/`write`); rate limit belum |
| Faktur Proforma | ADA | `proforma-invoices` 6 route (list, create, detail, void, convert, delete), tabel `proforma_invoices` (`0021_contractor_integrations.sql`) |
| PSAK 118 | ADA | `financial-categories` 4 route, `accounts/:accountId/financial-category`, `GET/PUT settings/psak118`, `reports/income-statement-psak118`, kolom `company_settings.psak118_enabled` |
| Multi-user/hak akses | ADA | `access_groups`, `group_permissions` (18 permission), `user_groups`, `user_branches`; `/auth/*` (register, login, me); `access-groups` 6 route (`0020_dimensions_groups.sql`) |
| Mobile | BELUM | tidak ada aplikasi mobile |
| 2FA | ADA | `user_2fa`, `/auth/2fa` (`GET`), `/auth/2fa/setup|enable|disable`, TOTP `src/auth/totp.ts` |
| Log aktivitas | ADA | `audit-logs` 2 route (`GET`, `/export`) |
| Transaksi favorit | ADA | `favorite-transactions` 5 route, tabel `favorite_transactions` |
| Kalender | ADA | `calendar-events` 4 route + `calendar` 1 route, tabel `calendar_events` |
| Kontak | ADA | `contacts` 4 route (`GET/POST/PUT/DELETE`), tabel `contacts` (`type` CUSTOMER/SUPPLIER/BOTH, `category_id`) |

Urutan pengerjaan yang disarankan dari risiko/ledger: (a) kategori keuangan + laporan PSAK 118,
(b) transaksi favorit dan kontak (murah, tanpa jurnal), (c) impor mutasi + rekonsiliasi otomatis,
(d) log aktivitas UI, (e) API Token + scope + batas laju, (f) SmartLink e-Commerce + payout,
(g) VA/e-Payment lewat webhook, (h) Proforma, (i) 2FA, kalender, add-on.

---

## 20. Daftar URL sumber yang diakses

Halaman help:
- https://help.accurate.id/product/accurate-online/fitur-aol/penjualan/smartlink-ecommerce/mengenal-fitur-smartlink-ecommerce/
- https://help.accurate.id/product/accurate-online/fitur-aol/penjualan/smartlink-ecommerce/smartlink-shopee/
- https://help.accurate.id/product/accurate-online/fitur-aol/kas-bank/rekonsiliasi-bank/rekonsiliasi-bank-accurate-online/
- https://help.accurate.id/product/accurate-online/fitur-aol/kas-bank/rekonsiliasi-bank/rekonsiliasi-bank-secara-massal/
- https://help.accurate.id/product/accurate-online/fitur-aol/kas-bank/smartlink-ebanking/daftar-internet-banking-accurate-online/
- https://help.accurate.id/product/accurate-online/fitur-aol/kas-bank/smartlink-ebanking/smartlink-e-Banking-format-aol/
- https://help.accurate.id/product/accurate-online/fitur-aol/kas-bank/smartlink-virtual-account/cara-menggunakan-va-bca/
- https://help.accurate.id/product/accurate-online/fitur-aol/kas-bank/smartlink-epayment/mengenal-fitur-smartlink-e-payment/
- https://help.accurate.id/product/accurate-store/
- https://help.accurate.id/product/accurate-online/fitur-aol/laporan/daftar-laporan/laporan-psak-118/
- https://help.accurate.id/product/accurate-online/fitur-aol/penjualan/faktur-proforma/buat-faktur-proforma/
- https://help.accurate.id/product/accurate-online/fitur-aol/perusahaan/kalender/cara-membaca-kalender-accurate-online/
- https://help.accurate.id/product/accurate-online/fitur-aol/cara-aktivasi-fitur-2fa-google-auth/
- https://help.accurate.id/product/accurate-online/fitur-aol/perusahaan/log-aktivitas/cara-membaca-log-aktivitas/
- https://help.accurate.id/product/accurate-online/fitur-aol/perusahaan/transaksi-favorit/mengenal-fitur-transaksi-favorit/

Halaman accurate.id:
- https://accurate.id/api-integration/
- https://accurate.id/api-integration/app-register/
- https://accurate.id/api-integration/oauth/
- https://accurate.id/api-integration/api-example/
- https://accurate.id/api-integration/batasan-pemanggilan-api/
- https://accurate.id/online/fitur/smartlink-ebanking/
- https://accurate.id/online/fitur/smartlink-ecommerce/
- https://accurate.id/online/fitur/smartlink-epayment/
- https://accurate.id/akuntansi/accurate-online-vs-accurate-desktop/
- https://accurate.id/lite/

Spesifikasi API pihak ketiga (cermin OpenAPI publik Accurate):
- https://raw.githubusercontent.com/tickernelz/accurate-openapi/refs/heads/main/llms.txt

Sumber ini hanya dibaca untuk pelacakan sumber; dokumen ini tidak menyalin teks atau asetnya.
