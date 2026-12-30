# Riset: SmartLink Tax & Fitur Pajak Accurate Online

> **Sinkronisasi 2026-12-27 (F77):** tabel ringkasan §3 telah diperbarui terhadap kode aktual (706 route runtime, 170 tabel, 85 file test). Bukti lengkap: `docs/AUDIT-CAKUPAN-ACCURATE.md`.

Dokumen riset fungsional untuk proyek **accurate-replica**. Isinya deskripsi alur kerja dan aturan pajak
sebagaimana terlihat di help center Accurate Online, ditulis ulang dengan kata-kata sendiri.
Tidak ada aset, teks, logo, tangkapan layar, atau kode Accurate yang disalin.

- Tanggal riset: 24 Desember 2026
- Sumber utama: `help.accurate.id` (help center Accurate Online), pelengkap `accurate.id`, `pajak.go.id`
- Acuan status repo: `docs/FITUR-ACCURATE.md` **dan verifikasi langsung ke kode** (`db/migrations/0011_tax.sql`,
  `src/ledger/tax.service.ts`, `tax.controller.ts`, `payroll.service.ts`, `sales.service.ts`,
  `purchasing.service.ts`, `down-payments.service.ts`, `public/index.html`, `test/tax-payroll.test.ts`).
- Temuan penting: `docs/FITUR-ACCURATE.md` belum mencerminkan fase **F10** (pajak & payroll). Di dokumen itu
  Pajak/Pencatatan Gaji/SmartLink masih ditulis **BELUM**, padahal sejak F10 sudah ada modul inti
  (`taxes`, `tax_invoice_serials`, `tax_invoices`, `employees`, `payrolls`, `GET reports/vat-return`,
  `GET reports/payroll-summary`, UI tab "Pajak & Payroll"). Kolom status di bawah memakai keadaan kode
  yang sebenarnya, dengan catatan bila berbeda dari `FITUR-ACCURATE.md`.

Legenda status: **ADA** = API + jurnal/logika + UI + test; **SEBAGIAN** = ada sebagian jalur; **BELUM** = belum ada.

---

## 1. Peta menu pajak di Accurate Online

| Lokasi | Isi |
|---|---|
| Pengaturan → Preferensi → Pajak | Data pajak perusahaan (nama, tanggal & nomor pengukuhan PKP, tipe usaha, NPWP, KLU, NITKU, alamat pajak), pilihan sumber alamat faktur pajak, referensi e-Faktur (sertakan No. Faktur / No. PO), opsi **Default DPP 11/12** |
| Perusahaan → Pajak | Master **Tipe Pajak** (kode, nama, tarif, akun perkiraan penjualan & pembelian, akun PPh 23, status aktif) |
| Persediaan → Barang/Jasa → tab Penjualan/Pembelian | Kolom **Ref. Kode Pajak**, **Pajak Penjualan**, **Pajak Pembelian** per barang/jasa |
| Perusahaan → Karyawan | Data karyawan: NPWP, status pekerja, status PTKP, bulan mulai perhitungan, opsi dikenakan PPh 21 |
| Penjualan | Faktur Penjualan (PPN, tab Biaya Lainnya → PPN Keluaran, PPh 23), Uang Muka, Penerimaan Penjualan (pemotongan PPh 23), Retur Penjualan (nota retur) |
| Pembelian | Faktur Pembelian (PPN Masukan, PPh 23, impor), Uang Muka, Pembayaran Pembelian (pemotongan PPh 23), Retur Pembelian |
| Buku Besar → Pencatatan Gaji | Input gaji bulanan + hitung PPh 21 otomatis |
| **SmartLink Tax** | **e-Faktur Legacy**, **e-Faktur CTAS**, **Email Faktur Pajak**, **Penomoran Faktur Pajak (NSFP)** |
| Laporan | SPT Masa PPN/PPNBM, SPT PPh Ps.21, Formulir 1721, 1721-A1, Bukti Potong PPh Ps.21, SPT PPh Ps.23, SPT PPh Ps.15, ePPh 2326 & ePPh 1771, SPT PPh Ps.4(2), Daftar Laporan (termasuk Daftar PPN Masukan/Keluaran, Rekonsiliasi PPN Lebih/Kurang Bayar) |

Peta menu di repo (`docs/source/menu-tree.md`): `accurate__company__tax` (Pajak, masterdata),
`accurate__company__efaktur-ctas`, `accurate__company__efaktur-online`, `accurate__customer__efaktur-send`;
laporan: `accurate__report__spt-masa`, `accurate__report__formulir-1721-induk`,
`accurate__report__formulir-1721-bukti-potong`.

---

## 2. Riset per fitur

Format tiap fitur: **Tujuan → Data/input → Proses & jurnal → Output/laporan → Aturan penting → Status di accurate-replica**.

### 2.1 Master Pajak / Tipe Pajak

- **Tujuan**: mendefinisikan setiap jenis pajak (PPN Keluaran, PPN Masukan, PPh 21, PPh 22, PPh 23, PPh 26,
  PPh 15, PPh 4(2) final, PPh Final UMKM) beserta tarif dan akun perkiraan supaya dokumen transaksi bisa
  menghitung dan menjurnal pajak secara otomatis.
- **Data/input**: kode pajak, nama, tarif persen, akun perkiraan (*akun perkiraan* untuk PPh 23; untuk PPN
  ada *akun perkiraan penjualan* = PPN Keluaran dan *akun perkiraan pembelian* = PPN Masukan), jenis/tipe,
  opsi aktif. Contoh: PPN tarif 11% lalu disesuaikan ke 12%; PPh 23 jasa 2% (mis. jasa sertifikasi digital
  marketing) dengan akun pajak penjualan bertipe aset lancar lainnya dan akun pajak pembelian bertipe
  liabilitas jangka pendek.
- **Proses & jurnal**: master hanya menyimpan definisi. Jurnal baru muncul saat master dipakai di
  faktur/pembayaran. Penulisan jurnal yang lazim:
  - PPN Keluaran: `Kas/Piutang` (D) sebesar total + PPN; `Pendapatan` (K) sebesar DPP; `PPN Keluaran` (K) sebesar PPN.
  - PPN Masukan: `Persediaan/Beban` (D) sebesar DPP; `PPN Masukan` (D) sebesar PPN; `Utang/Kas` (K) sebesar total + PPN.
  - PPh 23 dipotong pihak lain (penjualan jasa): `Piutang` (D) neto; `PPN Keluaran`/`Pendapatan` sesuai; selisih potongan diakui sebagai `PPh 23 dibayar dimuka` (aset) atau pengurang saat penerimaan.
  - PPh 23 dipotong perusahaan (pembelian jasa): `Beban/Utang` (D) bruto; `Utang PPh 23` (K) sebesar tarif × DPP; `Kas/Utang` (K) neto.
- **Output/laporan**: daftar tipe pajak aktif yang muncul di dropdown pajak pada barang/jasa dan dokumen.
- **Aturan penting**: tarif disimpan sebagai persen; perubahan tarif (mis. PPN 11% → 12% pada 2025) dilakukan
  dengan mengubah tarif di master, tidak mengubah transaksi lama; tarif yang salah dikenali dari hasil
  potongan yang tidak sama dengan rate di master (penyebab umum: NPWP pelanggan/pemasok atau NPWP perusahaan
  belum diisi sehingga tarif berbeda dari 2%). Pajak berlaku untuk nilai DPP (harga jual/beli sebelum PPN).
- **Status di accurate-replica**: **SEBAGIAN** (F10, lebih maju dari catatan `FITUR-ACCURATE.md` yang menulis BELUM).
  Ada `GET/POST /taxes`, `PUT /taxes/:id`; tabel `taxes` (code, name, kind, rate 0–100, account_id, is_active);
  auto-seed 4 pajak; UI tab "Pajak & Payroll". **Jenis yang didukung hanya** `PPN_OUT`, `PPN_IN`, `PPH21`, `PPH23`.
  Belum ada jenis PPh 22/26/15/4(2)/final/UMKM, belum ada pemisahan akun perkiraan penjualan vs pembelian per
  tipe pajak (satu `account_id`), belum ada tarif berlapis/berlaku-mulai-tanggal.
  **F222**: tarif berlaku-mulai-tanggal via tabel `tax_rates` (`GET/POST /taxes/:id/rates`, `DELETE /taxes/:id/rates/:rateId`);
  `getTaxRate` memilih tarif riwayat terbaru `effective_from <= tanggal faktur` (fallback tarif master);
  faktur penjualan & pembelian memakai tanggal dokumen.

### 2.2 Data pajak perusahaan & Preferensi Pajak (DPP 11/12, PPN 12%)

- **Tujuan**: menyimpan identitas perpajakan perusahaan sekali saja agar otomatis terpasang di semua
  faktur pajak, dan mengatur perlakuan DPP saat tarif PPN 12% berlaku bagi barang yang harga jualnya sudah
  termasuk PPN.
- **Data/input**: nama perusahaan sesuai dokumen pajak, tanggal pengukuhan PKP, nomor pengukuhan, tipe usaha,
  NPWP, KLU, NITKU, alamat pajak lengkap; pilihan sumber alamat faktur pajak (alamat pajak pelanggan atau
  alamat faktur penjualan); centang "sertakan No. Faktur", "sertakan No. PO"; centang **Default DPP 11/12**;
  opsi DPP lain (100%, 10%, 20%, 30%, 40%) dan tarif PPN di master.
- **Proses & jurnal**: tidak ada jurnal. Nilai DPP memengaruhi basis pengenaan PPN: untuk harga sudah
  termasuk PPN dengan tarif 12%, DPP = harga termasuk PPN × 11/12, PPN = DPP × 12%; hasilnya sama dengan
  PPN 11% atas harga jual sehingga beban pelanggan tidak naik. Rumus cetak memakai nilai DPP (mis.
  `$F{salesInvoice.dppAmount}`).
- **Output/laporan**: kop faktur pajak lengkap; nominal DPP dan PPN di footer faktur; formulir pajak.
- **Aturan penting**: aplikasi tidak memaksa tarif selain 12% di 2025; kepatuhan tarif menjadi tanggung
  jawab pengguna, tetapi disarankan menyelesaikan transaksi 2024 sebelum mengubah tarif. DPP 11/12 hanya
  untuk transaksi dengan tarif PPN 12%; jangan dipakai untuk tarif 11%.
- **Status di accurate-replica**: **ADA (sebagian besar)**. `company_settings` menyimpan `npwp`, `is_pkp`,
  `pkp_registration_date`, `pkp_number`, `klu_code`, `nitku`, `tax_address`, `tax_address_source`,
  `include_tax_invoice_number`, `include_purchase_order_number`, `dpp_factor`; UI Pengaturan memuat semua
  kontrolnya (F227 menambah pilihan sumber alamat faktur pajak + centang No. Faktur/PO). Saat
  `tax_address_source = CUSTOMER`, faktur pajak mengisi `partner_address` dari master kontak (kecuali alamat
  eksplisit diberikan) dan mencetak variabel `partner_address`/baris "Alamat Pajak" (F227). Penerapan
  referensi ke seluruh output e-Faktur masih bertahap.

### 2.3 Akun pajak & akun perkiraan

- **Tujuan**: memisahkan kewajiban/aset pajak dari pendapatan dan beban sehingga saldo PPN/PPh bisa
  direkonsiliasi.
- **Data/input**: akun perkiraan pada master pajak: PPN Keluaran (liabilitas jangka pendek), PPN Masukan
  (aset lancar lainnya), Utang PPh 21/PPh 23, serta akun Beban Pajak Final UMKM (beban, induk Beban Pajak) dan
  Hutang PPh Final UMKM (liabilitas jangka pendek, induk Hutang Pajak) untuk UMKM.
- **Proses & jurnal**: jurnal mengikuti akun yang dipilih pada master transaksi. Contoh PPN Keluaran:
  Jurnal 1) `Piutang Usaha` D total+PPN; `Pendapatan Penjualan` K total; `PPN Keluaran` K PPN. PPN Masukan:
  `Persediaan/Beban` D total; `PPN Masukan` D PPN; `Utang Usaha` K total+PPN.
- **Output/laporan**: saldo akun pajak di Neraca, mutasi di Buku Besar, saldo PPN Keluaran dan PPN Masukan di
  laporan rekonsiliasi.
- **Aturan penting**: tipe akun menentukan di mana saldo muncul di neraca; menempatkan akun bertipe Persediaan
  pada akun pengeluaran ditolak aplikasi (peringatan tipe akun tidak sesuai). Akun pajak tidak boleh sama
  dengan akun pendapatan/beban.
- **Status di accurate-replica**: **SEBAGIAN**. Kode akun baku: `2110` PPN Keluaran, `1150` PPN Masukan,
  `2200` Utang PPh (dipakai payroll), `2100` Utang Usaha, `4100` Pendapatan, `1300` Persediaan. Sejak F118
  faktur penjualan/pembelian membaca master pajak (`taxes.rate`, akun `sales_account_id`/`purchase_account_id`
  fallback `account_id`) melalui pajak default barang atau `taxId` eksplisit (lihat 2.4–2.6). Sejak F234 akun
  Beban/Hutang PPh Final UMKM memakai preferensi pajak `umkmExpenseAccount` (default `6900`) dan
  `umkmPayableAccount` (default `2200`).

### 2.4 Referensi kode pajak pada Barang & Jasa

- **Tujuan**: menandai barang/jasa dengan tipe PPN dan kode referensi pajak, sehingga faktur penjualan/pembelian
  otomatis mengisi PPN untuk item tersebut dan kode referensi tercetak di dokumen pajak.
- **Data/input**: pada master barang/jasa, tab Penjualan dan tab Pembelian: **Ref. Kode Pajak** (kode faktur
  pajak transaksi, mis. kode 01/04 untuk faktur pajak keluaran), pilihan **Pajak Penjualan** (termasuk
  "tanpa PPN" / "dikenakan PPN" / digunggung), pilihan **Pajak Pembelian** (PPN Masukan; juga pilihan PPh 23
  untuk jasa yang dipotong).
- **Proses & jurnal**: dipakai sebagai default tarif PPN per baris saat membuat faktur; bila semua item
  dikenai PPN yang sama, PPN dihitung otomatis dari tarif master pajak atas total DPP baris.
- **Output/laporan**: PPN per faktur; kode referensi tercetak pada cetakan faktur pajak (mis. format
  "Kode dan Nomor Seri Faktur Pajak").
- **Aturan penting**: barang yang tidak dikenai PPN diberi setelan bebas PPN; untuk faktur pajak digunggung
  (penjualan eceran ke konsumen akhir) dipakai tipe transaksi pajak khusus pada pelanggan.
- **Status di accurate-replica**: **ADA (F118)**. Migrasi `db/migrations/0090_f118_item_tax_reference.sql`
  menambah kolom `items.tax_code_ref` (TEXT, maks 30 karakter), `items.sales_tax_id` dan
  `items.purchase_tax_id` (UUID ke `taxes`). `src/ledger/inventory.service.ts`: `createItem`/`updateItem`
  menerima `taxCodeRef`, `salesTaxId`, `purchaseTaxId`; `resolveItemTax` memvalidasi pajak ada di master
  perusahaan (tidak ada → 404 `Tax not found`) dan jenisnya cocok (penjualan hanya `PPN_OUT`, pembelian
  `PPN_IN`/`PPH23`; salah jenis → 400 `Sales tax must be PPN_OUT` / `Purchase tax must be PPN_IN or PPH23`).
  `taxCodeRef` > 30 karakter → 400 `Field too long (max 30)`. Daftar/detail barang mengembalikan
  `taxCodeRef`, `salesTaxId`, `salesTaxCode`, `salesTaxRate`, `purchaseTaxId`, `purchaseTaxCode`,
  `purchaseTaxRate`. UI form Barang menambahkan Ref. Kode Pajak + select Pajak Penjualan/Pembelian; tabel
  menampilkan ketiganya. Test `test/f118-item-tax-reference.test.ts`.

### 2.5 Pajak pada Faktur Penjualan (termasuk PPN Keluaran via Biaya Lainnya)

- **Tujuan**: mencatat pendapatan sekaligus kewajiban PPN Keluaran; juga sarana mengakui/menyesuaikan PPN
  Keluaran lewat komponen biaya lain saat nilai pajak perlu dikoreksi atau dialokasikan.
- **Data/input**: pelanggan, tanggal, syarat pembayaran, baris barang/jasa (kuantitas, harga, diskon, pajak),
  PPN di footer. Untuk pengakuan PPN khusus: tab **Biaya Lainnya** → pilih akun perkiraan **PPN Keluaran** →
  isi nilai → centang **"Alokasi nilai ke Pajak"**.
- **Proses & jurnal**: baris `Piutang Usaha` D (DPP + PPN); `Pendapatan Penjualan` K (DPP); `PPN Keluaran` K (PPN).
  Bila ada biaya lain dengan alokasi ke pajak, nilai baris footer PPN berkurang sebesar nilai yang
  dialokasikan, sehingga PPN efektif yang dijurnal adalah PPN footer setelah dikurangi alokasi; sisi biaya
  lain dicatat sesuai akun biaya lain.
- **Output/laporan**: cetakan faktur penjualan (dengan kolom PPN dan, bila diaktifkan di preferensi,
  nomor faktur pajak), laporan PPN Keluaran, SPT Masa PPN bagian Keluaran.
- **Aturan penting**: PPN diakui saat faktur penjualan diterbitkan (akrual), bukan saat kas diterima; PPN
  dihitung dari DPP (harga jual sebelum PPN); faktur yang sudah dipakai/terposting tidak boleh diubah tarifnya
  tanpa koreksi (retur/nota kredit); pembulatan PPN dibulatkan ke rupiah penuh pada cetakan/laporan.
  Faktur dengan uang muka: PPN dikenakan saat uang muka dibayar lebih dulu, lalu saat faktur pelunasan
  dikurangi porsi PPN uang muka.
- **Status di accurate-replica**: **ADA (dasar) / SEBAGIAN**. Sejak F118 `POST` faktur penjualan: bila
  `taxAmount` diisi → dipakai apa adanya (non-negatif); bila kosong dan `taxId` ada atau semua baris barang
  punya pajak default penjualan yang sama → PPN dihitung otomatis `taxFromRate(DPP, taxes.rate)` (pembulatan
  bigint 4 desimal) dan akun PPN mengikuti `sales_account_id`/`account_id` master pajak. Kombinasi item
  berpajak berbeda atau item berpajak + baris tanpa item → 400 `Items have different sales tax; specify taxId`.
  Jurnal `Piutang (1200) D total+PPN; Pendapatan (4100) K total; PPN Keluaran (2110) K PPN`; sisa piutang
  mempertimbangkan `tax_amount`. Kolom `tax_amount` ada di `sales_invoices`. UI punya input "PPN".
  **F224**: Biaya Lainnya (`sales_invoice_other_costs`, `other_cost_amount`, `other_cost_tax_allocated`,
  migrasi 0132) — baris non-alokasi menambah piutang dan dikreditkan ke akun baris; baris "Alokasi ke PPN"
  (total ≤ PPN) mengurangi PPN Keluaran yang dijurnal dan dikreditkan ke akun baris (mis. 2110). Integrasi
  NSFP di cetakan (yang TIDAK boleh ditutup F224): **ADA (F228)** — cetakan faktur penjualan
  (`print-template.service.ts` `loadDoc` SALES_INVOICE) menarik `tax_invoice_no` faktur pajak keluaran
  `POSTED` non-DP tertaut dan nomor SO; baris meta "No. Faktur Pajak" & "No. PO" tampil bila
  `include_tax_invoice_number` / `include_purchase_order_number` aktif; var `{{tax_invoice_no}}`, `{{so_number}}`.

### 2.6 Pajak pada Faktur Pembelian (PPN Masukan, impor, PPh 23/PPh 22)

- **Tujuan**: mencatat PPN Masukan yang menjadi kredit pajak, PPh 23 atas jasa yang dibeli, PPh 22 impor,
  dan PPN impor.
- **Data/input**: pemasok, tanggal, baris barang/jasa, PPN masukan, pilihan pajak pembelian per item
  (termasuk PPh 23 untuk jasa), akun PPN Masukan. Untuk impor: nilai impor, kurs pajak (KMK), PPN impor
  (tarif 12% × nilai impor termasuk bea masuk), PPh 22 impor (tarif 2,5% bila punya API/3,5% tanpa API atau
  sesuai PMK), ditahunkan memakai kurs pajak.
- **Proses & jurnal**: `Persediaan/Beban` D total; `PPN Masukan` D PPN; `Utang Usaha` K total+PPN. Untuk
  jasa kena PPh 23, potongan dicatat `Utang PPh 23` K dan utang usaha K neto. Untuk impor: `Persediaan` D
  nilai impor + bea + PPN impor (atau PPN Masukan sebagai kredit), PPh 22 impor masuk HPP/utang.
- **Output/laporan**: PPN Masukan di SPT Masa PPN bagian Masukan dan Daftar PPN Masukan; laporan PPN
  masukan operasional (biaya operasional yang PPN-nya bisa dikreditkan); bukti potong PPh 23 atas jasa.
- **Aturan penting**: PPN Masukan baru bisa dikreditkan bila faktur pajak masukan valid (NSFP valid,
  identitas lawan transaksi benar, telah diimpor ke e-Faktur/Coretax); PPN Masukan yang tidak dapat dikreditkan
  menjadi biaya (diakui sebagai HPP/beban). Nilai PPN Masukan dihitung dari DPP; kurs pajak dipakai pada impor.
- **Status di accurate-replica**: **ADA (dasar) / SEBAGIAN**. Sejak F118 sama dengan penjualan: `taxAmount`
  manual menang; bila kosong dan ada `taxId` atau pajak default pembelian barang (`PPN_IN` atau `PPH23`) →
  PPN dihitung dari `taxes.rate` dan akun mengikuti `purchase_account_id`/`account_id` (default `1150` untuk
  PPN Masukan, `2200` untuk PPh 23). Campuran berbeda → 400 `Items have different purchase tax; specify taxId`.
  Jurnal `Persediaan (1300) D total; PPN Masukan (1150) D PPN; Utang Usaha (2100) K total+PPN`; ada `tax_amount`
  di `purchase_invoices`. **F216** menambahkan PPh 22 impor pada dokumen PPN Impor Valas
  (`POST /api/v1/purchase-import-vats` field `pph22`, `hasApi`, `pph22Rate`; default 2,5% API / 3,5% non-API;
  jurnal `Persediaan (1300) D` vs `Utang PPh 22 (2200) K`) dan laporan `GET /api/v1/reports/pph22-import`
  (+ `.csv`, filter `from`/`to`). **F217**: kurs pajak (KMK) terpisah dari kurs transaksi pada dokumen
  PPN Impor Valas (`purchase_invoice_import_vats.tax_exchange_rate`, field `taxExchangeRate` pada
  `POST /api/v1/purchase-import-vats`; DPP PPN & PPh 22 = nilai valas × kurs KMK; kosong = kurs
  transaksi; kurs pajak ≤ 0 ditolak 400), ikut di daftar dan laporan `reports/pph22-import`, UI input
  "Kurs Pajak (KMK)". **F218**: pemisahan PPN Masukan dapat/tidak dapat dikreditkan per faktur
  pembelian (`purchase_invoices.vat_creditable`, field `vatCreditable` pada `POST /api/v1/purchase-invoices`;
  default `true` → PPN Masukan ke `1150`; `false` → PPN dikapitalisasi ke akun beban pertama atau `Persediaan (1300)`,
  retur pembelian ikut mengkredit `1300`; laporan `GET /api/v1/reports/vat-noncreditable` + `.csv`,
  filter `from`/`to`), UI select "PPN Masukan Dapat Dikreditkan". **F229**: PPh 23 item-level juga pada
  faktur pembelian (`purchase_invoice_lines.pph23_object_code/pph23_rate/pph23_base/pph23_amount`, migrasi 0134) —
  tiap baris ber-kode objek dipotong DPP (nilai baris) × tarif (eksplisit/master PPh 23), total ditaruh di
  `purchase_invoices.withholding_amount`/`withholding_number` (`BP23-<nomor>`), jurnal mengkredit Utang PPh 23
  dan mengurangi Utang usaha (`totalPayable`/`remaining`/batas pembayaran ikut bersih); laporan
  `GET /reports/pph23-item-lines?direction=PURCHASE` (+`.csv`), UI kolom Kode Objek/Tarif PPh 23 pada baris faktur pembelian.

### 2.7 Pajak pada Uang Muka (DP) penjualan & pembelian

- **Tujuan**: memungut PPN saat uang muka diterima/dibayar, dan memotong PPh 23 saat uang muka menjadi
  bagian pembayaran atas jasa konstruksi/konsultansi/sewa aset.
- **Data/input**: transaksi Uang Muka (penjualan/pembelian) dengan tambahan **Data Pajak**: tipe PPN dan tipe
  PPh 23 (pajak bersifat opsional; boleh PPN saja atau PPh 23 saja). Untuk DP PPh 23: isi NPWP lawan transaksi
  agar tarif tepat; bukti potong diisi saat **Penerimaan Penjualan** (penjualan) atau **Pembayaran Pembelian**.
- **Proses & jurnal**: DP penjualan: `Kas` D; `Uang Muka Penjualan` K (DPP); `PPN Keluaran` K (PPN bila DP
  ber-PPN). DP pembelian: `Uang Muka Pembelian` D (DPP); `PPN Masukan` D (PPN bila ada); `Kas` K.
  PPh 23 atas DP penjualan (dipotong pelanggan): jurnal PPh 23 baru muncul saat Penerimaan Penjualan
  diinput dengan **Bukti Potong PPh 23** — `Kas` D (nilai diterima neto); `PPh 23 dibayar dimuka` D; `Uang Muka Penjualan`/`Piutang` K
  sesuai. DP pembelian: `PPh 23` dicatat saat Pembayaran Pembelian — `Utang PPh 23` K dan `Kas`/`Utang` K neto.
- **Output/laporan**: faktur pajak atas uang muka (faktur pajak DP), bukti potong PPh 23, kartu uang muka;
  sisa DP mengkredit faktur pelunasan.
- **Aturan penting**: saat DP dilunasi, PPN DP dikreditkan terhadap PPN faktur total; PPh 23 dikenakan atas
  jumlah bruto DP untuk jenis jasa/objek PPh 23 (jasa konstruksi, konsultan, sewa aset). PPh 23 terhitung
  ganda (mis. 2× tarif) diperiksa di NPWP pelanggan/pemasok dan NPWP perusahaan di Preferensi.
- **Status di accurate-replica**: **SEBAGIAN**. Tabel `down_payments` dan faktur/retur menyimpan `tax_amount`,
  jurnal uang muka ada; F235 menambahkan **pemotongan PPh 23 atas DP tunai** (`withholdingAmount`/`withholdingBase`/
  `withholdingRate` → bukti potong otomatis `sourceType` `SALES_DOWN_PAYMENT`/`PURCHASE_DOWN_PAYMENT`, jurnal utang
  PPh 23 / PPh 23 dibayar dimuka, void DP membatalkan bukti potong). Jalur penerimaan/pembayaran sudah ada (2.8);
  **F238**: master data pajak per pelanggan/pemasok ada (`contacts.default_tax_id`, migrasi `0139_f238_contact_default_tax.sql`) — faktur penjualan/pembelian memakai pajak default kontak bila tidak ada `taxId`/`taxAmount` dan item tidak menentukan pajak (item tetap prioritas); validasi UUID 400, tidak ada/beda perusahaan 404.

### 2.8 Pemotongan PPh 23 saat penerimaan/pembayaran & bukti potong

- **Tujuan**: mencatat pemotongan pajak penghasilan pasal 23 (2% untuk jasa, 15% untuk sewa/dividen/bunga
  tertentu, 2% untuk royalti menurut ketentuan yang berlaku sesuai PMK) saat pembayaran diterima/dibayar.
- **Data/input**: pada Faktur Penjualan/Pembelian yang memuat jasa kena PPh 23 (barang bertanda PPh 23 di tab
  Pajak barang/jasa), saat membuat **Penerimaan Penjualan** atau **Pembayaran Pembelian** diisi informasi
  **Bukti Potong PPh 23** (nomor, tanggal) dan nominal potongan.
- **Proses & jurnal**: penjualan jasa (pelanggan memotong): `Kas/Bank` D nilai diterima; `PPh 23 dibayar dimuka`
  D nilai potongan; `Piutang Usaha` K bruto (PPN tetap masuk). pembelian jasa (perusahaan memotong):
  `Utang Usaha` D bruto; `Utang PPh 23` K potongan; `Kas/Bank` K neto.
- **Output/laporan**: **Bukti Potong PPh 23** tercetak dan terekap di SPT PPh Ps.23 (lihat 2.17);
  PPh 23 dibayar dimuka muncul di neraca aset sebagai kredit pajak.
- **Aturan penting**: jurnal PPh 23 **baru muncul pada penerimaan/pembayaran**, bukan saat faktur terbit;
  tarif berasal dari master pajak PPh 23; bila nominal potongan tidak sama dengan tarif di master, cek NPWP.
- **Status di accurate-replica**: **ADA (F185 + F204)**. Potongan PPh 23 dihitung saat **Penerimaan Penjualan**
  (`sales_receipts.pph23_withholding_id`, jurnal `PPh 23 dibayar dimuka 1160` D / `Kas` D / `Piutang` K) dan
  **Pembayaran Pembelian** (`purchase_payments.pph23_withholding_id`, `Utang Usaha` D / `Utang PPh 23 2200` K /
  `Bank` K neto), bukti potong otomatis di `pph23_withholdings` (`type=WITHHELD|RECEIVED`, `certificate_number`,
  `source_type`, `source_id`, `auto_generated`), laporan `reports/pph23-bupot`, `reports/pph23-return`, ePPh 2326.
  **F204**: bila `withholdingAmount` kosong dan `withholdingBase` (DPP) diisi, nominal dihitung otomatis
  `DPP × tarif` (`withholdingRate` opsional, default tarif master `PPH23` 2%); `withholdingAmount` eksplisit
  tetap menang; DPP ≤ 0 atau tarif di luar 0–100 ditolak 400.
  **F205**: `withholdingKind` pada Penerimaan Penjualan (`PPH23` default, `PPH_4_2`, `PPH_22`, `PPH_15`,
  `PPH_26`, `PPH_24`, `PPH_FINAL`) — pemotongan oleh pelanggan selain PPh 23 dicatat ke `pph_final_withholdings`
  `type=RECEIVED` (`sales_receipts.pph_final_withholding_id`, prefix `BP42/BP22/BP15/BP26/BP24/BPF`), tarif
  dari master atau `withholdingRate`; void penerimaan ikut mem-VOID bukti potong.

### 2.9 Retur penjualan/pembelian & nota retur pajak

- **Tujuan**: mengurangi PPN Keluaran/Masukan dan DPP saat barang dikembalikan, dengan dokumen pendukung
  **Nota Retur** yang berfungsi di administrasi pajak (pengurang PPN Keluaran penjual bagi pembeli; perlu
  didukung Coretax mulai 2026).
- **Data/input**: menu Retur Penjualan: Pelanggan, Tanggal, **Retur Dari** (Faktur, Pengiriman, Tanpa Faktur,
  Uang Muka), No Retur, tombol **Ambil** untuk memuat baris faktur, tab **Biaya Lainnya**, tab **Info Lainnya**
  (memuat data PPN), akun refund/dana pengembalian. Retur Pembelian: serupa dari sisi pemasok.
- **Proses & jurnal**: retur penjualan: `Retur Penjualan/Pendapatan` D (DPP); `PPN Keluaran` D (PPN);
  `Piutang Usaha` K total+PPN (atau `Kas` bila refund). Bila faktur sudah lunas, retur memicu pengembalian dana
  ke rekening bank atau kreditkan ke faktur lain. Retur pembelian: `Kas/Piutang` D total+PPN (atau kurangi utang);
  `Persediaan` K (DPP); `PPN Masukan` K (PPN).
- **Output/laporan**: Nota Retur; pengurang PPN Keluaran/Masukan pada SPT Masa periode retur; stok bertambah;
  saldo piutang/utang berkurang; retur mengoreksi faktur asal.
- **Aturan penting**: retur harus merujuk faktur asal; nilai retur (DPP + PPN) tidak melebihi sisa nilai
  faktur yang belum diretur; PPN retur mengikuti PPN faktur asal proporsional; retur atas faktur lunas
  diselesaikan lewat refund atau potong faktur lain; nota retur adalah dokumen pajak (mulai Coretax 2026
  wajib diadministrasikan daring). Kapan PPN diakui berkurang: pada tanggal nota retur diterbitkan, periode
  yang sama atau setelah faktur asal.
- **Status di accurate-replica**: **ADA (dasar)**. `POST` retur penjualan/pembelian menerima `taxAmount`
  manual; jurnal balik PPN eksplisit (`PPN Keluaran 2110` D untuk retur penjualan; `PPN Masukan 1150` K untuk
  retur pembelian); validasi total + PPN ≤ sisa faktur (`salesInvoiceRemaining`/`purchaseInvoiceRemaining`);
  refund bank opsional; UI tab retur penjualan/pembelian dengan input PPN.
  **F202**: dokumen Nota Retur Pajak (`tax_return_notes`, migrasi `0116_f202_tax_return_notes.sql`) —
  terbit dari retur ber-PPN (PPN > 0; retur tanpa PPN ditolak 400), arah `OUTPUT` (prefix `NR`, nota retur
  keluaran) / `INPUT` (prefix `NRI`, nota retur masukan), tautan `return_type`/`return_id`/`invoice_id`,
  `dpp`/`ppn` dari retur, tanggal tidak boleh sebelum tanggal faktur asal, satu nota POSTED per retur
  (unique partial index), nomor manual unik opsional, void → bisa terbit ulang; route
  `GET/POST /api/v1/tax-return-notes`, `GET /tax-return-notes/:id`, `POST /tax-return-notes/:id/void`,
  `GET /tax-return-notes.csv`; UI panel "Nota Retur Pajak (PPN)" di tab Pajak; test `test/f202-nota-retur.test.ts`.

### 2.10 Pajak lain yang dihitung manual: PPh Final UMKM 0,5%, PPh 22, PPh 4(2), PPh 26, PPh 15, PPh 21 freelance

- **Tujuan**: memberi jalur mencatat pajak yang tidak dipotong otomatis oleh faktur.
- **Data/input**: PPh Final UMKM: omzet periode × 0,5% (PP 55/2022); bila omzet setahun di bawah batas
  Rp500 juta, omzet pertama Rp500 juta PPh final-nya ditanggung pemerintah (tidak disetor). PPh 22 penjualan
  (barang mewah ke importir/distributor 0,25%–1,5% sesuai PMK) atau PPh 22 impor; PPh 4(2) final (sewa
  tanah/bangunan 10%, bunga deposito, hadiah); PPh 26 atas pembayaran ke wajib pajak luar negeri 20% atau tarif P3B;
  PPh 15 atas pelayaran/penerbangan (norma khusus); PPh 21 freelance (tenaga ahli: 50% bruto × tarif progresif
  atau TER).
- **Proses & jurnal**: dicatat manual dengan dua cara:
  - langsung saat pembayaran: `Kas & Bank → Pembayaran` dengan akun beban pajak + utang/kas;
  - akrual dulu: catat `Beban PPh Final UMKM` D / `Hutang PPh Final UMKM` K lalu saat setor `Hutang` D / `Kas` K.
  Karena komponen transaksi di accurate-replica tidak punya master perhitungan, nilai dihitung di luar lalu
  diinput sebagai nominal.
- **Output/laporan**: beban pajak di laporan laba rugi, utang pajak di neraca, SPT PPh Final UMKM (lampiran
  khusus), SPT PPh 23/15/4(2) bila relevan (lihat 2.17–2.19).
- **Aturan penting**: PPh final UMKM 0,5% dihitung dari **peredaran bruto (omzet)** tidak termasuk PPN; sejak
  2025 batas omzet bebas PPh final Rp500 juta setahun; PPh 26 bukan biaya yang bisa dipotong kecuali
  membawa dokumen; jangan pakai akun PPN untuk pajak final.
- **Status di accurate-replica**: **SEBAGIAN (F180)** — laporan `GET /api/v1/reports/umkm-final-tax?year=YYYY` (CSV `export?report=umkm-final-tax&year=`) menghitung peredaran bruto bulanan (DPP penjualan tanpa PPN dikurangi retur penjualan terposting), bebas pajak Rp500 juta/tahun secara kumulatif, PPh final 0,5% atas kelebihannya per bulan beserta kumulatif; UI tombol "PPh Final UMKM 0,5%" + CSV di panel laporan lanjutan. **F196**: jurnal akrual & setor otomatis per masa (`POST /api/v1/umkm-final-tax/accrual` → D Beban 6900 `EXPENSE` / K Utang PPh 2200 `LIABILITY`, `POST /api/v1/umkm-final-tax/payment` → D Utang / K Bank; `GET /api/v1/umkm-final-tax/entries?year=`) beserta panel UI di laporan PPh Final UMKM. Master jenis pajak sudah 9 jenis (termasuk `PPH_FINAL`, `PPH_22`, `PPH_24`, `PPH_4_2`). **F234**: akun Beban/Utang PPh Final UMKM diambil dari preferensi pajak `umkmExpenseAccount` (default `6900`) dan `umkmPayableAccount` (default `2200`), bisa di-override per akrual lewat payload. **F201**: pemotongan PPh 4(2)/22/15/24 otomatis pada pembayaran pembelian via `withholdingKind`; **F204**: tambah PPh 26 (`PPH_26`, tarif master `PPH26` default 20%, prefix bukti potong `BP26`, constraint `tax_kind` diperluas) pada pembayaran pembelian, plus hitung otomatis nominal dari `withholdingBase × tarif` untuk PPh 23/PPh 26 (tarif master atau `withholdingRate` P3B). **F205**: pemotongan `PPH_4_2`/`PPH_22`/`PPH_15`/`PPH_26`/`PPH_24`/`PPH_FINAL` oleh pelanggan pada Penerimaan Penjualan via `withholdingKind` (bukti potong `pph_final_withholdings` `type=RECEIVED`, `sales_receipts.pph_final_withholding_id`).

### 2.11 Rekonsiliasi PPN Lebih/Kurang Bayar

- **Tujuan**: menghitung selisih PPN Keluaran vs PPN Masukan yang menjadi kurang bayar atau lebih bayar
  dan mencatat setoran/kompensasi.
- **Data/input**: pilih periode; sistem menampilkan saldo PPN Keluaran dan PPN Masukan per tanggal beserta
  rincian transaksinya. Nilai kurang/lebih bayar dihitung selisih keduanya.
- **Proses & jurnal**: jurnal penyesuaian KMK manual lewat Buku Besar → Jurnal Umum. Berdasarkan referensi
  help center: bila PPN Keluaran (mis. 2.200.000) lebih besar dari PPN Masukan (1.705.000) atau kurang bayar
  → **debit akun PPN Keluaran**; bila PPN Masukan lebih besar (2.200.000) dari PPN Keluaran (1.705.000) atau
  lebih bayar → **kredit akun PPN Masukan**; selisihnya ke akun utang PPN (KB) atau piutang PPN/kompensasi (LB).
  Saat setor: `Utang PPN` D / `Kas` K. Kurang bayar dibayar via e-billing + bukti setor yang dicatat sebagai
  pembayaran; lebih bayar dikompensasi ke masa berikut atau diminta restitusi.
- **Output/laporan**: laporan **Rekonsiliasi PPN Lebih/Kurang Bayar**; SPT Masa PPN (bagian selisih /
  lebih bayar); bukti setor (e-billing/manual) dicatat sebagai pembayaran.
- **Aturan penting**: pengkreditan PPN Masukan hanya bila faktur pajak masukan sah; lebih bayar diperiksa atas
  keberadaan faktur masukan yang belum dikreditkan dan atas restitusi; pembulatan ke rupiah penuh.
- **Status di accurate-replica**: **ADA (F203)**. Laporan `GET /api/v1/reports/vat-reconciliation?month=YYYY-MM&priorCredit=` menghitung PPN Keluaran/Masukan dari `tax_invoices` POSTED, cek silang terhadap PPN faktur komersial (`sales_invoices`/`purchase_invoices` POSTED, selisih `differenceOutput`/`differenceInput`), setoran PPN `tax_payments` POSTED, kompensasi lebih bayar (eksplisit atau otomatis dari rekonsiliasi LEBIH_BAYAR bulan sebelumnya), status `KURANG_BAYAR|LEBIH_BAYAR|NOL`, sisa `remaining`, baris rekonsiliasi `lines`, rincian per faktur, dan CSV (`reports/vat-reconciliation.csv`). Jurnal koreksi otomatis `POST /api/v1/vat-reconciliations`: Dr PPN Keluaran 2110 / Cr PPN Masukan 1150 / Cr Utang PPN 2200 (KB) atau Dr Lebih Bayar PPN 1160 (LB); `GET /api/v1/vat-reconciliations`, `POST /api/v1/vat-reconciliations/:id/void` (balik jurnal, boleh posting ulang). Akun baku lewat preferensi `tax.vatPayableAccount` (default 2200) dan `tax.vatOverpaymentAccount` (default 1160).

### 2.12 Penomoran Faktur Pajak (NSFP)

- **Tujuan**: memastikan setiap faktur pajak menggunakan Nomor Seri Faktur Pajak yang sah dari DJP, berurutan
  tanpa duplikasi, dan terpisah per tahun.
- **Data/input**: menu **SmartLink Tax → Penomoran Faktur Pajak**: blok nomor (awal–akhir) dari NSFP yang diterbitkan DJP,
  tahun, tipe **Utama** atau **Cadangan**, tombol Simpan; tab **Nomor Faktur Pajak Belum Terpakai** (daftar
  nomor belum dipakai, tombol **Perbarui**).
- **Proses & jurnal**: saat faktur pajak diterbitkan/ditandatangani, nomor seri diambil dari blok yang masih
  tersisa lalu penunjuk maju. Di Coretax NSFP 17 digit berformat `XX.XX.XX.XXXXXXXXXXX` (kode transaksi, kode
  pengganti, tahun, dan 11 digit seri) yang di-generate sistem DJP/Coretax saat submit atau tanda tangan
  elektronik, sehingga tidak perlu e-Nofa lagi. Di era Legacy (PER-24/PJ/2012) NSFP 16 digit: 2 digit kode
  transaksi + 1 digit kode status + 13 digit seri; kode transaksi 01–09; e-Nofa online memberi NSFP untuk PKP
  baru/kecil hingga 75 nomor, dan bila lebih dari 75 faktur maka 120% dari jumlah faktur 3 masa pajak terakhir.
- **Output/laporan**: daftar nomor faktur pajak terpakai/belum terpakai; nomor faktur pajak pada cetakan faktur
  dan ekspor CSV/XML; penomoran faktur pajak komersial (nomor dokumen internal) juga diatur di Pengaturan →
  Penomoran (komponen Tahun/Tahun Singkat/Bulan/Romawi/Hari/Counter/Teks Pemisah, reset harian, jumlah digit,
  batasi per pengguna).
- **Aturan penting**: blok nomor tidak boleh tumpang tindih; satu blok Utama unik per tahun; nomor yang sudah
  terpakai pada faktur pajak VOID tidak bisa dipakai ulang (gunakan status batal sesuai aturan DJP); nomor
  tidak boleh meloncat melampaui blok.
- **Status di accurate-replica**: **ADA (F200)**. Tabel `tax_invoice_serials` (`prefix, year, start_no, end_no,
  next_no, kind MAIN|BACKUP, format LEGACY|CORETAX`; unik per company+prefix+year+kind+format+start_no),
  `POST /tax-invoice-serials` (terima `kind`, `format`; validasi rentang Legacy ≤ 99.999.999 dan Coretax
  ≤ 99.999.999.999; rentang tumpang tindih pada kind+format sama → 400), `GET /tax-invoice-serials` (kolom
  kind/format), `GET /tax-invoice-serials/unused?year=&prefix=&format=&limit=` (daftar nomor belum terpakai +
  `totals{serials, remaining, returned}`), penomoran otomatis saat `POST /tax-invoices`: memilih serial CORETAX
  lebih dulu lalu Utama lalu `next_no` terkecil, NSFP Coretax 17 digit `TTSSYYNNNNNNNNNNN` (kode transaksi 2 +
  kode status/pengganti 2 + tahun 2 + 11 digit seri) atau Legacy `PREFIX-YYYY-NNNNNNNN`; body `format` dapat
  memaksa LEGACY/CORETAX; blok habis → 400 "No tax invoice serial available". UI: form serial dengan Tipe
  (Utama/Cadangan), Format (Legacy 16 digit/Coretax 17 digit), tabel serial ber-kolom Tipe/Format, tabel dan
  tombol **Perbarui Nomor Belum Terpakai** (filter tahun/format). Belum: penomoran Coretax resmi dari DJP
  (API) dan blokir peringatan nomor 75/120% e-Nofa.

### 2.13 Faktur Pajak Keluaran & Masukan

- **Tujuan**: merekam dokumen faktur pajak (nomor seri, lawan transaksi, DPP, PPN) yang diterbitkan atau
  diterima, sebagai basis SPT Masa PPN dan pengkreditan PPN Masukan.
- **Data/input**: faktur penjualan/pembelian dengan PPN (keluaran); data faktur pajak masukan (dari pemasok)
  diinput/diimpor memakai nomor seri, masa pajak, NPWP lawan, DPP, PPN. Pengaturan → Pajak juga memuat opsi
  menampilkan No. Faktur Pajak dan No. PO di faktur penjualan.
- **Proses & jurnal**: penerbitan faktur pajak tidak menimbulkan jurnal baru — jurnal PPN sudah terjadi saat
  transaksi penjualan/pembelian diposting; faktur pajak adalah dokumen pelaporan. Faktur pajak masukan yang
  valid menambah kredit `PPN Masukan` pada SPT; buku besar tetap memakai jurnal pembelian.
- **Output/laporan**: daftar faktur pajak keluaran & masukan; SPT Masa PPN; ekspor CSV/XML untuk e-Faktur/Coretax.
- **Aturan penting**: faktur pajak dibuat saat penyerahan Barang Kena Pajak/Jasa Kena Pajak (saat barang
  diserahkan, jasa selesai, atau saat pembayaran diterima — mana yang lebih dulu); faktur pajak gabungan
  hanya untuk pembeli yang sama dalam satu masa; faktur pajak masukan yang terlambat bisa dikreditkan paling
  lambat 3 bulan setelah masa pajak (ketentuan UU HPP); faktur pajak batal/void tidak dihitung di SPT.
- **Status di accurate-replica**: **ADA (F207)**. Tabel `tax_invoices` (`direction OUT/IN`, `partner_name`,
  `dpp`, `ppn`, `tax_invoice_no` unik per perusahaan, `sales_invoice_id` opsional yang mengambil DPP/PPN dari
  faktur penjualan, `purchase_invoice_id` opsional yang mengambil DPP/PPN + nama pemasok dari faktur
  pembelian), `POST /tax-invoices` (seri NSFP untuk faktur keluaran; faktur masukan dapat memakai `taxInvoiceNo`
  dari lawan tanpa membakar blok serial sendiri, nomor internal `FP-…`, tanpa jurnal),
  `GET /tax-invoices?direction=&month=`, `POST /tax-invoices/:id/void` (status VOID, ditolak bila sudah VOID);
  UI tabel Faktur Pajak + tombol void. Faktur pajak pengganti (F186): `POST /tax-invoices/:id/replace`
  menerbitkan versi baru dengan NSFP sama, `replaces_id`/`replacement_seq`, faktur lama menjadi `REPLACED`
  (tidak bisa di-void/diganti ulang), `FG_PENGGANTI=1` di CSV e-Faktur dan `<Pengganti>` di XML. Faktur pajak masukan (F207): `purchaseInvoiceId` pada `POST /tax-invoices` (arah `IN`) menautkan ke faktur
  pembelian — DPP/PPN dan nama lawan terisi otomatis bila kosong, `taxInvoiceNo` lawan wajib, satu faktur
  pembelian hanya boleh tertaut satu faktur pajak POSTED (duplikat → 409, PI VOID → 400, PI tidak ada → 404);
  `POST /tax-invoices/import` menerima `csv` (header `tax_invoice_no,date,partner_name,partner_npwp,dpp,ppn,
  transaction_code,creditable,description,purchase_invoice_id`) atau `rows` JSON, memproses per baris dan
  mengembalikan `{created, failed, errors:[{row,taxInvoiceNo,error}], data}`; `GET /tax-invoices` memuat
  `purchase_invoice_id`.

### 2.14 SmartLink Tax — e-Faktur CTAS

- **Tujuan**: mengunggah faktur pajak PPN langsung ke sistem **Coretax DJP** tanpa ekspor-impor manual,
  melalui PJAP penyedia layanan (Pajak.io) yang terhubung ke perusahaan.
- **Data/input**: hak akses SmartLink Tax pada akun; identitas PIC dan penandatangan faktur (nama, NPWP/NIK,
  jabatan) di Pajak.io; di Accurate: SmartLink Tax → e-Faktur CTAS (terhubung otomatis bila NPWP sama) →
  Pengaturan → **Pihak Berwenang e-Faktur** → isi **Penandatangan Faktur** dan **Pembuat Faktur** → Simpan →
  daftar Data Penandatangan & Pembuat Faktur; lalu faktur pajak yang akan dikirim.
- **Proses & jurnal**: tidak ada jurnal; proses adalah alur integrasi keluar-masuk. Faktur penjualan yang
  sudah ber-PPN dan memiliki faktur pajak (NSFP) diajukan ke Coretax melalui layanan PJAP; status
  pengiriman/persetujuan tercatat (status faktur pajak: disetujui/ditolak Coretax).
- **Output/laporan**: faktur pajak terunggah di Coretax; status pelaporan di dashboard Coretax.
- **Aturan penting**: memerlukan NPWP perusahaan terdaftar PKP di Coretax; kredensial PJAP; SmartLink Tax
  berbayar dengan biaya bervariasi sesuai jumlah dokumen dan modul pajak yang dipakai; NSFP terisi otomatis
  saat tanda tangan elektronik oleh PJAP; harus ada minimal satu penandatangan dan pembuat faktur.
- **Status di accurate-replica**: **SEBAGIAN (F212)** — Pihak Berwenang e-Faktur (`efaktur_authorities`:
  `role SIGNER|CREATOR`, nama, NPWP/NIK, jabatan; `GET/POST /api/v1/efaktur-authorities`,
  `PUT/DELETE /api/v1/efaktur-authorities/:id`; validasi NIK 16 / NPWP 15-16 digit) dan pengajuan
  status Coretax per faktur pajak keluaran (`POST /api/v1/tax-invoices/coretax-submit` wajib minimal
  satu Penandatangan + satu Pembuat; status `DRAFT`/`SUBMITTED`/`APPROVED`/`REJECTED` + referensi
  `CT-`; `GET /api/v1/tax-invoices/coretax-status?month=`); panel UI di tab Pajak. Kredensial PJAP
  dan tanda tangan elektronik otomatis tetap di luar inti.

### 2.15 SmartLink Tax — e-Faktur Legacy

- **Tujuan**: menjembatani basis data Accurate Online dengan aplikasi **e-Filing DJP** untuk mengirim
  faktur pajak keluar ke DJP dan menarik status faktur pajak.
- **Data/input**: langganan aplikasi PJAP dari Accurate Store (fitur berbayar); menu SmartLink Tax →
  e-Faktur Legacy → Hubungkan → masuk ke aplikasi PJAP.
- **Proses & jurnal**: tidak ada jurnal; sinkronisasi daftar faktur pajak keluar dan status approval DJP;
  metode lama memakai impor/ekspor berkas CSV/XML (lihat 2.17) untuk diproses e-Faktur.
- **Output/laporan**: status faktur pajak tersinkron, daftar faktur pajak keluaran terkirim.
- **Aturan penting**: tepat setelah migrasi ke Coretax, e-Faktur Legacy tidak lagi dipakai untuk
  pelaporan fiskal; arah migrasi adalah e-Faktur CTAS. Fitur ini opsional dan berbayar.
- **Status di accurate-replica**: **SEBAGIAN (F209)** — impor berkas faktur pajak keluaran hasil e-Faktur/PJAP
  lewat `POST /api/v1/tax-invoices/pjap-import` (CSV format e-Faktur `NOMOR_FAKTUR`/`TANGGAL_FAKTUR`/`KD_JENIS_TRANSAKSI`/`NAMA`/`NPWP`/`DPP`/`PPN`, CSV sederhana, atau XML `<FakturPajak>`); NSFP dipakai apa adanya
  tanpa membakar blok serial, tanggal `DD/MM/YYYY` dinormalisasi, NSFP yang sudah ada dilewati (idempoten),
  baris gagal dilaporkan per baris; panel UI di bagian Faktur Pajak. Sinkronisasi status approval DJP
  dan kredensial PJAP tetap di luar inti (`djp` 4 route untuk unggah/status manual sudah ada).

### 2.16 SmartLink Tax — Email Faktur Pajak

- **Tujuan**: mengirimkan faktur pajak kepada pelanggan lewat email secara massal/harian setelah faktur
  pajak diimpor.
- **Data/input**: menu SmartLink Tax → Email Faktur Pajak; daftar faktur penjualan yang dicocokkan dengan
  **Bukti Faktur Pajak PPN Keluaran** berdasarkan **NSFP**; pilih email pelanggan; centang baris; klik ikon
  Email untuk kirim.
- **Proses & jurnal**: tidak ada jurnal. Sistem memasangkan faktur penjualan (yang punya NSFP) dengan e-mail
  pelanggan, mengirim lampiran/tautan faktur pajak; baris yang berhasil terkirim hilang dari daftar antrean.
- **Output/laporan**: email faktur pajak terkirim; log pengiriman; antrean tersisa.
- **Aturan penting**: hanya bisa dipakai setelah **Impor Faktur Pajak** (data faktur pajak keluaran sudah
  masuk); pencocokan kunci adalah NSFP sehingga NSFP harus terisi benar di faktur penjualan; email harus
  valid dan bisa dikirim dari server aplikasi/PJAP; template email diatur pengguna.
- **Status di accurate-replica**: **SEBAGIAN (F188)** — `GET /api/v1/tax-invoices/email-queue?month=` (antrean faktur pajak keluaran POSTED yang `emailed_at` masih kosong, email pelanggan dicocokkan via pelanggan faktur penjualan → NPWP → nama lawan, flag `ready`), `POST /api/v1/tax-invoices/email-batch` (body `{ month }` atau `{ ids }`; kirim SMTP massal per faktur, hasil `sent`/`skipped` beralasan, faktur yang terkirim hilang dari antrean karena `emailed_at` terisi); UI panel Faktur Pajak (input Bulan, Lihat Antrean, Email Massal). **F208**: template email khusus faktur pajak — `company_settings.tax_email_subject`/`tax_email_body` (`PUT /settings`, field `taxEmailSubject`/`taxEmailBody`), placeholder `{{taxInvoiceNo}}`, `{{number}}`, `{{companyName}}`, `{{partnerName}}`, `{{partnerNpwp}}`, `{{date}}`, `{{dpp}}`, `{{ppn}}`, `{{ppnbm}}`, `{{description}}`; kosong = template bawaan; dipakai kirim tunggal & massal. Impor faktur pajak dari file PJAP ditutup F209 (`POST /tax-invoices/pjap-import`). Test `test/f188-tax-invoice-email-batch.test.ts`, `test/f208-tax-email-template.test.ts`, `test/f209-pjap-tax-import.test.ts`. **F211**: cetak Faktur Pajak lewat desain cetakan — `GET /api/v1/print/TAX_INVOICE/:id` (judul FAKTUR PAJAK; variabel `tax_invoice_no`, `partner_npwp`, `transaction_code`, `creditable`, `dpp`, `ppn`, `ppnbm`; migrasi `0122_f211_tax_invoice_print.sql`; test `test/f211-tax-invoice-print.test.ts`).

### 2.17 SPT Masa PPN / PPNBM dan ekspor e-Faktur (CSV/XML)

- **Tujuan**: menyusun laporan masa PPN (Pajak Masukan, Pajak Keluaran, atau keduanya) dan menyiapkan
  berkas ekspor yang siap diimpor ke e-Faktur/Coretax DJP, menggantikan pengetikan ulang.
- **Data/input**: Laporan → **SPT PPN/PPN BM**; pilih **periode** (masa pajak/bulan-tahun) dan **tipe
  pelaporan** (Masukan, Keluaran, atau Keduanya); periksa/edit transaksi pada daftar; tombol **efaktur**
  membuka pilihan ekspor **CSV** atau **XML**; tombol **Unduh semua** untuk mengunduh seluruh berkas. Di
  versi lama (v1): Ekspor Faktur Penjualan / Ekspor Lawan Transaksi.
- **Proses & jurnal**: laporan meringkas baris faktur pajak keluar (DPP, PPN, NSFP, lawan, NPWP, kode
  transaksi) dan masukan (DPP, PPN, NSFP, lawan, NPWP); pada SPT disajikan posisi kurang/lebih bayar. Ekspor
  hanya menghasilkan berkas, tidak mengubah jurnal.
- **Output/laporan**: SPT Masa PPN (formulir 1111 induk + lampiran A1/A2/B1/B2), berkas CSV atau XML
  berformat impor e-Faktur/Coretax. Di Coretax skema CSV untuk PPN Masukan/Keluaran memakai kolom seperti
  "Kode Dokumen", "Kode Transaksi", "No. Dokumen", "Tanggal", "NPWP Lawan", "Nama Lawan", "DPP", "PPN",
  "Keterangan".
- **Aturan penting**: setiap transaksi harus punya NSFP (keluaran) atau nomor faktur masukan yang valid;
  PPN Keluaran dikurangi PPN Masukan; lebih bayar dapat dikompensasi ke masa berikutnya atau diminta kembali;
  PPNBM ditambahkan sebagai pos terpisah untuk barang mewah; laporan disusun per masa pajak; transaksi yang
  dibatalkan (VOID) tidak diikutsertakan; data harus sama antara buku besar dan SPT.
- **Status di accurate-replica**: **ADA** (F136 melengkapi; sebelumnya SEBAGIAN). `GET /reports/vat-return?month=YYYY-MM`
  menghasilkan `{month, report_type, creditable_filter, output, input, ppnbm, prior_credit, payable, status, overpayment, detail_out[], detail_in[]}`
  dari `tax_invoices` POSTED; tiap rincian memuat `creditable` + `creditable_status` (DIKREDITKAN/TIDAK_DIKREDITKAN).
  Query opsional `type=ALL|OUTPUT|INPUT` (tipe pelaporan: keduanya/keluaran/masukan) dan
  `creditable=ALL|CREDITED|NOT_CREDITED` (filter status kredit PPN Masukan; PPN Keluaran tidak terpengaruh).
  Nilai tidak valid → 400. Total PPN Keluaran/Masukan/PPNBM dan kurang/lebih bayar selalu dihitung dari
  kedua sisi agar angka SPT utuh; filter hanya memangkas daftar rincian yang ditampilkan. Ekspor CSV
  `GET /reports/vat-return.csv` menerima parameter filter yang sama (kolom tetap 8 kolom). UI tab "SPT Masa
  PPN": select Tipe Pelaporan + Status Kredit Masukan, tabel PPN Masukan berkolom "Status Kredit", tombol
  CSV memakai filter. e-Faktur CSV/XML (`/reports/efaktur.csv|xml`) dan PPNBM detail sudah ada (F68, F27).
  **F232**: filter cabang `branchId` pada SPT Masa PPN 1111 — `GET /reports/spt-ppn-1111` (+`/induk.csv`,
  `/:section.csv`, `/:section/coretax.csv`) memfilter `tax_invoices.branch_id`; respons induk memuat
  `branchId`; `branchId` bukan UUID → 400.

### 2.18 SPT PPh 21, Formulir 1721, 1721-A1, 1721-VI, bukti potong 21, dan e-PPh 2126

- **Tujuan**: memotong PPh 21 atas penghasilan karyawan/penerima penghasilan (pegawai tetap, tidak tetap,
  bukan pegawai), lalu melaporkan SPT PPh 21 serta menerbitkan bukti potong tahunan.
- **Data/input**: Perusahaan → Karyawan: tab **Pajak Penghasilan** → centang **Dikenakan PPh 21**, isi
  **NPWP**, **Status Pekerja** (pegawai tetap/tidak tetap), **Status PTKP** (TK/0 dsb), **bulan mulai
  perhitungan**, gaji pokok, tunjangan. Lalu Buku Besar → **Pencatatan Gaji**: tipe pembayaran (Bulanan),
  cabang, bulan, tanggal, jatuh tempo, rincian gaji pokok/tunjangan/potongan. Untuk SPT: Laporan →
  **SPT PPh Ps.21**, isi NPWP, jenis SPT, periode; Laporan → **Formulir 1721** dan **Formulir 1721-A1**,
  **Bukti Potong PPh Ps.21**.
- **Proses & jurnal**: perhitungan:
  - Bulanan (Jan–Nov) memakai **TER** (tarif efektif rata-rata, PP 58/2023) berdasarkan bruto bulanan dan
    status PTKP. Contoh dari help center: gaji Rp8.000.000, iuran pensiun Rp100.000 → PPh 21
    Rp120.000/bulan (TER Kategori A, tarif efektif 1,5%). Di Desember dilakukan perhitungan tahunan
    (setahun: bruto − biaya jabatan 5% maks Rp6.000.000 − iuran pensiun − PTKP, tarif progresif Pasal 17
    UU HPP), lalu dikurangi PPh 21 yang telah dipotong Jan–Nov.
  - Pegawai tidak tetap/bukan pegawai: tarif TER atau 50% bruto × tarif Pasal 17 untuk tenaga ahli.
  Jurnal pencatatan gaji: `Beban Gaji` D (bruto); `Utang PPh 21` K (potongan); `Kas/Bank` K (neto).
  Contoh: bruto Rp12.500.000, PPh 21 Rp500.000 → neto Rp12.000.000. Saat setor: `Utang PPh 21` D / `Kas` K.
- **Output/laporan**: SPT PPh 21 (induk 1721 + lampiran); **Formulir 1721-A1** (pegawai tetap, per tahun);
  **Formulir 1721-VI** (pegawai tidak tetap); **bukti potong PPh 21**; ekspor CSV **e-PPh 2126** (format
  impor Coretax untuk SPT/bukti potong); rekap payroll bulanan.
- **Aturan penting**: PTKP tahunan (TK/0 Rp54.000.000, K/0 Rp58.500.000, K/1 Rp63.000.000, dst. sesuai
  PMK 101/2016); biaya jabatan 5% maks Rp6.000.000/tahun (Rp500.000/bulan); PPh 21 dihitung atas penghasilan
  bruto (tidak termasuk PPN); pembulatan ke rupiah penuh ke bawah pada tarif; pegawai yang mulai bekerja di
  tengah tahun dihitung proporsional (bulan mulai perhitungan); THR/bonus diperlakukan sebagai penghasilan
  tidak teratur (tarif tersendiri di Desember).
- **Status di accurate-replica**: **SEBAGIAN**. Tabel `employees` (name, npwp, position, ptkp_status default
  TK/0, base_salary, allowance, is_active) + CRUD; tabel `payrolls` (period, gross, pph21, net, bank_account,
  journal) + `POST /payrolls` (PPh 21 = gross × rate dari master PPH21 pertama aktif, atau input manual
  `pph21Rate` 0–100), jurnal `Beban Gaji (6100) D gross; Utang PPh (2200) K pph21; Bank K net`; `POST
  /payrolls/:id/void`; `GET /reports/payroll-summary`. UI tab "Pajak & Payroll" (Karyawan, Payroll & PPh 21).
  Perhitungan TER/progresif sudah ada di `payroll.service.ts` (lihat test payroll); **belum ada** SPT PPh 21
  resmi, Formulir 1721-A1, bukti potong 21 pegawai tetap. **Sejak F56**: ekspor e-PPh 2126 (sheet 21 & 26)
  dan Formulir 1721-VI tersedia di `GET /reports/epph-2126(.csv)`, `GET /reports/form-1721-vi(.csv)`
  (`src/ledger/epph2126.service.ts`), UI tab Pajak bagian "e-PPh 2126 dan Formulir 1721-VI".
- **Format e-PPh 2126 (F56)**: mengikuti templat resmi DJP `FORMAT_UPLOAD_EBUPOT21.xlsx`
  (`https://static.pajak.go.id/download/bupot21/FORMAT_UPLOAD_EBUPOT21.xlsx`), sheet **21** (PPh 21) 19 kolom:
  `No`, `Tanggal Pemotongan (dd/mm/yyyy)`, `Penerima Penghasilan? (NPWP/NIK)`, `NPWP (Tanpa format/Tanda Baca)`,
  `NIK (Tanpa format/Tanda Baca)`, `Nama Penerima Penghasilan Sesuai NIK`, `Alamat Penerima Penghasilan Sesuai NIK`,
  `Kode Objek Pajak`, `Penandatangan Menggunakan? (NIK/NPWP)`, `NPWP Penandatangan (Tanpa format/Tanda Baca)`,
  `NIK Penandatangan (Tanpa format/Tanda Baca)`, `Kode PTKP`, `Pegawai Harian? (Ya/Tidak)`,
  `Menggunakan Gross Up? (Ya/Tidak)`, `Penghasilan Bruto`, `Terdapat Akumulasi Penghasilan Bruto Sebelumnya? (Ya/Tidak)`,
  `Akumulasi Penghasilan Bruto Sebelumnya`, `Mendapatkan Fasilitas? (N/SKB/DTP)`, `Nomor SKB/DTP`; sheet **26** (PPh 26)
  14 kolom: `No`, `Tanggal Pemotongan (dd/mm/yyyy)`, `TIN (dengan format/tanda baca)`, `Nama Penerima Penghasilan`,
  `Alamat Penerima Penghasilan`, `Nomor Passpor Penerima Penghasilan`, `Kode Negara`, `Penandatangan Menggunakan? (NIK/NPWP)`,
  `NPWP Penandatangan (Tanpa format/Tanda Baca)`, `NIK Penandatangan (Tanpa format/Tanda Baca)`, `Penghasilan Bruto`,
  `Mendapatkan Fasilitas? (N/SKD)`, `Nomor Tanda Terima SKD`, `Tarif SKD`. NPWP = tepat 15 digit; NIK = tepat 16 digit
  (wajib diisi nama + alamat sesuai KTP). Penandatangan diambil dari `company_settings.npwp` (15 digit → NPWP, 16 digit → NIK).
  Baris sheet 21 = payroll pegawai tetap (satu baris per pegawai per masa, KOP `21-100-01`, PTKP dari master karyawan,
  PPh 21 = 0 dilewati) + semua bukti potong `pph21_withholdings` `type='WITHHELD'`, `status='POSTED'`, `tax_kind='PPH_21'`
  di bulan berjalan. Sheet 26 = bukti potong `tax_kind='PPH_26'` di bulan berjalan. Manual e-Bupot 21/26 DJP
  (`User_Manual_Ebupot2126.pdf`) tidak memuat instruksi impor CSV — templat XLSX adalah acuan header.
- **Formulir 1721-VI (F56)**: daftar bukti pemotongan PPh 21 **tidak final** atas pegawai tidak tetap/tenaga kerja lepas/
  bukan pegawai + bukti potong PPh 26 dalam satu masa, satu baris per bukti potong `pph21_withholdings`
  (`type='WITHHELD'`, `status='POSTED'`, `date` di bulan berjalan). Dikecualikan: KOP `21-100-01` (pegawai tetap) dan
  `21-100-02` (pensiun berkala) → bukti potong tahunan 1721-A1/A2, serta KOP final `21-401-*` (pesangon/UPMK/UPMT/UPTJ).
  Kolom CSV (19): `No`, `Nomor Bukti Potong`, `Tanggal Bukti Potong`, `Masa Pajak`, `Jenis PPh`, `Kode Objek Pajak`,
  `Jenis Penghasilan`, `Jenis Identitas`, `NPWP/NIK`, `Nama Penerima`, `Alamat Penerima`, `Penghasilan Bruto`,
  `Dasar Pemotongan (%)`, `Dasar Pengenaan`, `Tarif (%)`, `PPh Dipotong`, `Fasilitas`, `Nomor SKB/SKD`, `Keterangan`.
  Dasar Pengenaan = Bruto × Dasar Pemotongan / 100 (pembulatan ke rupiah terdekat).
- **Rekap tahunan bukti potong 1721 (F219)**: `GET /reports/pph21-1721-recap?year=YYYY` (+`.csv`) —
  satu daftar per tahun untuk Formulir 1721: payroll pegawai tetap → **1721-A1**; `pph21_withholdings`
  `POSTED` `WITHHELD` tahun itu: KOP `21-100-01` → 1721-A1, `21-100-02` → 1721-A2, `21-4*` → 1721-III,
  KOP 21 lainnya & PPh 26 → 1721-II. Ringkasan per formulir (`byForm`) + total; VOID dikecualikan;
  `year` bukan YYYY → 400; UI tab Pajak bagian "Rekap Tahunan Bukti Potong PPh 21".

- **F233 — Rincian 1721-A1 per pegawai**: `GET reports/pph21-1721-a1/:employeeId?year=YYYY` mengembalikan
  identitas pemberi kerja & pegawai (NPWP, NIK, jabatan, alamat, PTKP), rincian tiap masa (nomor, tanggal,
  bruto, PPh 21, iuran pensiun, BPJS kesehatan, neto), dan ringkasan tahunan (bruto, biaya jabatan, iuran
  pensiun, BPJS, penghasilan neto, PTKP, PKP, PPh dipotong, PPh terutang, selisih, neto); payroll `VOID`
  dan tahun lain dikecualikan. `GET reports/pph21-1721-a1/:employeeId/csv` → CSV (baris ringkasan + tabel
  bulanan). `employeeId` bukan UUID / `year` bukan YYYY → 400; pegawai tidak ada atau tanpa payroll tahun
  itu → 404. UI: tombol "Rincian" pada tabel 1721-A1.

### 2.19 SPT PPh 23 & ekspor ePPh 2326 / ePPh 1771

- **Tujuan**: melaporkan PPh 23 yang dipotong/dipungut dalam satu masa dan mencetak bukti potong PPh 23
  untuk lawan transaksi, serta mengekspor berkas untuk aplikasi pelaporan.
- **Data/input**: Laporan → **SPT PPh Ps. 23**: tab **Surat Pemberitahuan (SPT)** (pilih jenis SPT dan tanggal
  cetak, isi informasi lain, Cetak Surat Pemberitahuan); tab **Bukti Pemotongan** (Cetak Bukti Pemotongan,
  pilih **Bukti Potong PPh 23**). Ekspor **ePPh 2326** dan **ePPh 1771** dari menu **ePPh 2326 dan ePPh 1771**
  (Laporan → ePPh 2326 & ePPh 1771, memilih periode lalu unduh CSV).
- **Proses & jurnal**: SPT merekap PPh 23 yang dipotong (dari pembayaran pembelian/DP) dan dipungut/dipotong
  pihak lain (dari penerimaan penjualan jasa bila Accurate dipakai mencatat). Jurnal PPh 23 sudah terjadi pada
  pembayaran (lihat 2.8); SPT tidak menjurnal ulang.
- **Output/laporan**: SPT Masa PPh 23 (formulir induk + daftar bukti potong), bukti potong PPh 23 per lawan,
  berkas CSV ePPh 2326 (format impor bukti potong/spt masa PPh 23) dan ePPh 1771 (lampiran SPT Tahunan Badan).
- **Aturan penting**: tarif PPh 23 2% atas bruto untuk jasa (kecuali jasa konstruksi yang diatur PPh final 4(2)),
  15% untuk sewa dan dividen/bunga/royalti (royalti 2% untuk non-pemegang hak paten sesuai aturan saat ini),
  4% bunga; jasa yang tidak punya NPWP dikenakan 100% lebih tinggi (tarif ×2); objek PPh 23 harus jelas kode
  objek pajaknya; pemotong wajib menerbitkan bukti potong.
- **Status di accurate-replica**: **ADA** (F55) — ekspor CSV ePPh 2326 (`GET /reports/epph-2326`,
  `GET /reports/epph-2326.csv?month=YYYY-MM`, `src/ledger/epph.service.ts`) dan ePPh 1771
  (`GET /reports/epph-1771`, `GET /reports/epph-1771.csv?year=YYYY`), UI tab Pajak bagian
  "ePPh 2326 dan ePPh 1771". **F215**: kode objek pajak PPh 23 (`pph23_withholdings.tax_object_code`,
  format `XX-XXX-XX`, daftar `GET /api/v1/pph23-object-codes`, tampil di bukti potong & ePPh 2326
  serta XML Coretax BPPU; dikirim dari form bukti potong/pembayaran pembelian/penerimaan penjualan).
  **F221**: PPh 23 item-level per baris faktur penjualan (kode objek + tarif per baris, DPP = amount baris,
  tarif master dipakai bila kosong; laporan `GET /reports/pph23-item-lines`). **F229**: PPh 23 item-level pada
  faktur pembelian (potong langsung di faktur: kredit Utang PPh 23, Utang usaha bersih; laporan
  `GET /reports/pph23-item-lines?direction=PURCHASE`).
  Keterbatasan: NTPN kosong, lampiran selain PPh 23 belum diisi; header mengikuti format
  impor DJP yang terdokumentasi publik, belum diverifikasi terhadap template resmi terbaru.

### 2.20 SPT PPh 15

- **Tujuan**: melaporkan PPh 15 atas usaha pelayaran/penerbangan nasional (norma khusus: mis. 1,2% untuk
  penerbangan dalam negeri, 1,8% untuk pelayaran dalam negeri sesuai tarif yang berlaku) dan menerbitkan
  bukti potong/pungut.
- **Data/input**: Laporan → **SPT PPh Ps. 15**; tab **Surat Pemberitahuan**: pilih bulan dan tahun beserta
  data pelaporan, klik **Cetak Surat Pemberitahuan**; tab **Bukti Pemotongan**: pilih bulan/tahun, klik
  **Cetak bukti pemotongan** lalu pilih jenis bukti potong PPh Ps.15.
- **Proses & jurnal**: tidak ada jurnal khusus dari laporan; PPh 15 diakui saat penerimaan/pembayaran sesuai
  konfigurasi masa pajak. Laporan merangkum dasar pengenaan dan tarif norma.
- **Output/laporan**: SPT Ps.15 dan bukti potong Ps.15.
- **Aturan penting**: PPh 15 final atas peredaran usaha penerbangan/pelayaran tertentu; bukti potong diterbitkan
  untuk tiap transaksi; nilai PPh = tarif norma × peredaran bruto sesuai ketentuan.
- **Status di accurate-replica**: **ADA** (F159) — pemotongan PPh 15 lewat `pph-final-withholdings` (`tax_kind = PPH_15`, nomor `BP15-YYYY-NNNNNN`), laporan SPT Masa PPh 15 `GET /reports/pph15-return` (+`.csv`) dengan norma `PENERBANGAN_DALAM_NEGERI` 1,2% dan `PELAYARAN_DALAM_NEGERI` 1,8%, bukti potong `GET /reports/pph15-bupot`; UI tab Pajak bagian "SPT Masa PPh 15".

### 2.21 Laporan PPN Masukan & Keluaran (daftar laporan pajak)

- **Tujuan**: menyediakan rincian transaksi pajak per masa untuk pemeriksaan/konsiliasi dengan SPT, serta
  rekap untuk konsultan pajak.
- **Data/input**: Laporan → kategori **Pajak**: **Daftar Laporan** (38 laporan), **SPT Masa PPN/PPNBM**,
  **Formulir 1721**, **Formulir 1721 A1**, **Formulir SPT PPh PS.21**, **Bukti Potong PPh PS.21**,
  **ePPh 2326 dan ePPh 1771**, **SPT PPh Ps.23**, **SPT PPh Ps.15**, **SPT PPh Ps.4(2)**; filter tanggal/period,
  cabang, pelanggan/pemasok sesuai jenis laporan.
- **Proses & jurnal**: laporan sifatnya read-only (tidak posting jurnal). Daftar PPN Keluaran mencakup
  pelanggan, nomor faktur pajak, tanggal, masa pajak, DPP, PPN; Daftar PPN Masukan mencakup pemasok, nomor
  faktur masukan, tanggal, DPP, PPN, yang bisa/tidak bisa dikreditkan.
- **Output/laporan**: tampilan daftar, cetak, ekspor CSV/Excel. Termasuk **Rekonsiliasi PPN Lebih/Kurang
  Bayar** (lihat 2.11).
- **Aturan penting**: laporan pajak hanya mengikutkan dokumen berstatus sah (faktur pajak VOID tidak masuk);
  saldo PPN di laporan harus sama dengan saldo akun pajak di neraca bila semua transaksi memakai akun pajak.
- **Status di accurate-replica**: **SEBAGIAN**. Ada `GET /reports/vat-return?month` (rincian keluar/masuk
  + total) dan `GET /reports/payroll-summary`; UI menampilkan tabel SPT Masa PPN (keluaran/masukan) dan
  payroll. **F213**: Daftar PPN Keluaran & Masukan terpisah `GET /reports/vat-invoice-list` (+`.csv`) dengan
  filter tipe (`ALL|OUTPUT|INPUT`), masa `month` atau rentang `from`/`to`, status kredit
  (`CREDITED|NOT_CREDITED`), ringkasan total + per-arah, faktur VOID dikecualikan, UI tab Pajak. **F214**: rekap
  PPh potong/pungut lintas jenis per masa `GET /reports/withholding-recap` (+`.csv`) — satukan
  `pph21_withholdings`, `pph23_withholdings`, `pph_final_withholdings` (jenis `PPH21|PPH23|PPH15|PPH42|PPH22|PPH24|PPH26|PPH_FINAL`),
  filter `year`/`month`/`kind`/`type` (`WITHHELD|RECEIVED`), ringkasan total, per jenis, per arah, baris di-group
  per bulan × jenis × arah, status VOID dikecualikan; UI tab Pajak bagian "Rekap PPh Potong/Pungut per Masa".
  **F219**: rekap tahunan bukti potong 1721 (A1/A2/II/III) `GET /reports/pph21-1721-recap` (+`.csv`), UI tab Pajak.
  **F220**: filter cabang (`branchId`) — kolom `branch_id` pada `tax_invoices`, `pph21_withholdings`,
  `pph23_withholdings`, `pph_final_withholdings` (migrasi 0128); diterima di body create faktur/bukti potong dan
  query `vat-return`, `vat-invoice-list`, `withholding-recap` (+`.csv`); UI select Cabang di tiga bagian tab Pajak.
  **F231**: filter cabang diperluas ke laporan PPh 21/23/15/Final — query `branchId` diterima di
  `reports/pph21-1721-recap` (bukti potong; payrolls tidak bercabang), `reports/pph23-return`,
  `reports/pph23-bupot`, `reports/pph-final-return`, `reports/pph-final-bupot`, `reports/pph15-return`,
  `reports/pph15-bupot` (+ semua `.csv`); respons memuat `branchId`; nilai bukan UUID → 400.
  **F232**: filter cabang `branchId` pada SPT Masa PPN 1111 — `reports/spt-ppn-1111`, `/induk.csv`,
  `/:section.csv`, `/:section/coretax.csv` memfilter `tax_invoices.branch_id`; nilai bukan UUID → 400.
  **F237**: cetak Bukti Potong PPh 23 (BPPU) lewat desain cetakan `PPH23_BUPOT` (`GET /print/PPH23_BUPOT/:id`, variabel `pph23_bupot_type/tax_object/tax_object_code/base/rate/tax`, `counterpart_npwp`; `pph23-withholdings` report memuat `id`).
  **F221**: PPh 23 item-level pada faktur penjualan (`sales_invoice_lines.pph23_object_code/pph23_rate/pph23_base/pph23_amount`, migrasi 0129),
  withholding faktur otomatis dari jumlah PPh 23 baris (`BP23-<nomor>`), laporan `GET /reports/pph23-item-lines` (+`.csv`), UI kolom objek/tarif pada baris faktur. **F223**: PPN atas uang muka (DP) memakai `getTaxRate` + pref `tax.dppFactor` (11/12), faktur pajak uang muka & faktur pelunasan merujuk faktur uang muka (`is_down_payment`, `down_payment_id`, `down_payment_tax_invoice_id`, migrasi 0131), e-Faktur `FG_UANG_MUKA` + referensi.

---

## 3. Ringkasan status di accurate-replica (verifikasi kode, F10/F16)

| Fitur | FITUR-ACCURATE.md lama | Keadaan kode |
|---|---|---|
| Master Pajak (9 jenis: PPN_OUT, PPN_IN, PPH21, PPH23, PPH_FINAL, PPH_15, PPH_22, PPH_24, PPH_4_2) | BELUM | **SEBAGIAN** — CRUD + auto-seed + UI; 9 jenis (`0051_f46_tax_master_1721.sql:17-18`); belum akun penjualan/pembelian terpisah |
| Data pajak perusahaan / Preferensi | BELUM (settings: npwp, tax_enabled, tax_rate) | **SEBAGIAN** — `company_settings` (`npwp`, `tax_enabled`, `tax_rate`, `default_pph21_rate`, `default_pph26_rate`) + `module_preferences.tax` (`taxEnabled`, `taxRate`, `defaultPph23Rate`, `defaultPph26Rate`, `defaultTransactionCode`); tanpa PKP/KLU/NITKU/DPP 11-12 |
| PPN 12% / DPP 11/12 | BELUM | **SEBAGIAN** — F157/F222 faktor DPP di `createTaxInvoice`; F223 DP memakai `tax.dppFactor` (11/12) + PPN uang muka & faktur pajak uang muka/pelunasan |
| Pajak faktur penjualan/pembelian | BELUM | **ADA** — `taxAmount` tingkat header faktur penjualan & pembelian, jurnal PPN `2110`/`1150`, impor PPN `purchase-import-vats` (3 route) |
| Referensi kode pajak pada Barang & Jasa | BELUM | **ADA (F118)** — `items.tax_code_ref` (maks 30), `items.sales_tax_id` (PPN_OUT), `items.purchase_tax_id` (PPN_IN/PPH23) (`0090_f118_item_tax_reference.sql`); PPN faktur otomatis dari tarif master saat `taxAmount` kosong; `resolveItemTax`, `defaultItemTaxId`, `getTaxRate`, `taxFromRate` (`tax.service.ts`); test `test/f118-item-tax-reference.test.ts` |
| Pajak uang muka & PPh 23 potong | BELUM | **ADA (SEBAGIAN)** — DP penjualan/pembelian 14 route (`down-payments.service.ts`); pemotongan PPh 23 via `pph23-withholdings` (4 route), PPh Final via `pph-final-withholdings` (4 route) |
| Retur + PPN | BELUM | **ADA** — retur penjualan/pembelian dengan PPN, jurnal balik PPN; **F202**: dokumen Nota Retur Pajak (`tax-return-notes` + `.csv`, keluaran `NR-` / masukan `NRI-`) |
| Faktur pajak keluaran/masukan (NSFP) | BELUM | **ADA** — `tax-invoice-serials` (2 route), `tax-invoices` (4 route: list, create, email, void); nomor `PREFIX-YYYY-NNNNNNNN`; kolom `transaction_code`, `ppnbm`, `creditable`, `emailed_at` |
| e-Faktur CTAS / Legacy | BELUM | **ADA (SEBAGIAN)** — `coretax-xml` 6 route (preview, generate, import, download, uploaded) + `djp` 4 route (`0067_f65_djp_uploads.sql`); ekspor CTAS/Legacy CSV ada di `src/ledger/tax.service.ts:362-469` |
| Email Faktur Pajak | BELUM | **ADA** — `POST /tax-invoices/:id/email`, kolom `emailed_at`, `emailed_to` |
| SPT Masa PPN + ekspor CSV/XML | BELUM | **ADA** — `reports/spt-ppn-1111` (+ `induk.csv`, `:section.csv`, `:section/coretax.csv`), `reports/vat-return` (+`.csv`) |
| Rekonsiliasi PPN lebih/kurang bayar | BELUM | **ADA** — `reports/vat-return` (+`.csv`), `reports/spt-ppn-1111`, `tax-payments` (4 route) |
| Pencatatan gaji + PPh 21 | BELUM | **ADA** — `payrolls`, `employees` 24 kolom, `src/ledger/pph21.ts` (`PTKP`, `PTKP_STATUSES`, `TER_TABLE_A/B/C`, `pph21Annual`, `pph21Ter`), test `test/f67-payroll-complete.test.ts` |
| SPT PPh 21 / 1721 / 1721-A1 / 1721-VI / bukti potong / e-PPh 2126 | BELUM | **ADA** — `reports/spt-1721` (+ 5 CSV), `reports/form-1721-vi`, `reports/pph21-1721`, `reports/pph21-1721-a1`, `reports/pph21-spt`, `reports/pph21-summary`, `reports/epph-2326` (+`.csv`) |
| SPT PPh 23 / 15 / ePPh 2326 / 1771 | BELUM | **ADA (SEBAGIAN)** — `reports/pph23-return`, `reports/pph23-bupot`, `reports/pph-final-return`, `reports/pph-final-bupot`, `reports/pph-unifikasi`, `reports/pph-unifikasi-bupot`, `reports/epph-1771` (+`.csv`), `reports/epph-2326`, `reports/pph15-return` (+`.csv`), `reports/pph15-bupot` (F159) |
| PPh Final UMKM 0,5%, PPh 22, PPh 26, PPh 4(2) | BELUM | **SEBAGIAN** — master pajak 9 jenis termasuk `PPH_FINAL`, `PPH_22`, `PPH_24`, `PPH_4_2`; pemotongan `pph-final-withholdings` (`PPH_FINAL`); PPh 22 impor via `purchase-import-vats`; laporan & kalkulasi PPh Final UMKM 0,5% via `reports/umkm-final-tax` (F180); jurnal akrual/setor otomatis via `umkm-final-tax/accrual|payment` (F196); **F201**: pemotongan PPh 4(2)/22/15/24 otomatis pada pembayaran pembelian via `withholdingKind` (`pph_final_withholdings` auto-generated, `purchase_payments.pph_final_withholding_id`); **F204**: PPh 26 pada pembayaran pembelian (`PPH_26`, tarif master 20%/override P3B) + hitung otomatis nominal dari DPP × tarif (PPh 23 & PPh 26); **F205**: pemotongan PPh 4(2)/22/15/26/24/final oleh pelanggan pada Penerimaan Penjualan (`withholdingKind`, `pph_final_withholdings` RECEIVED) |
| SPT PPh 23 / 15 / ePPh 2326 / 1771 | BELUM | **ADA** — PPh 23 (F55: ekspor CSV ePPh 2326 PPh 23/26 + ePPh 1771 Lampiran III PPh 23, `src/ledger/epph.service.ts`); PPh 15 (F159: `reports/pph15-return` + `.csv`, `reports/pph15-bupot`) |
| PPh Final UMKM 0,5%, PPh 22, PPh 26, PPh 4(2) | BELUM | **SEBAGIAN** — laporan/kalkulasi PPh Final UMKM 0,5% (`reports/umkm-final-tax`, F180) + akrual/setor otomatis (F196); pemotongan PPh 4(2)/22/15/24 otomatis pada pembayaran pembelian (F201, `withholdingKind`); PPh 26 + hitung otomatis DPP × tarif (F204); **F205**: pemotongan PPh 4(2)/22/15/26/24/final pada Penerimaan Penjualan |

Catatan: `docs/FITUR-ACCURATE.md` perlu diperbarui agar status Pajak/Pencatatan Gaji/SmartLink tidak lagi
ditulis "BELUM" secara seragam; dokumen ini tidak mengubah file itu (hanya `docs/source/riset-pajak.md`).

---

## 4. Celah implementasi yang paling berdampak (usulan lanjutan, ringkas)

1. Hubungkan master `taxes` ke transaksi: PPN faktur dihitung dari tarif/basis DPP, bukan `taxAmount` manual;
   tambah jenis `PPH22`, `PPH26`, `PPH15`, `PPH42`, `PPH_FINAL_UMKM` dan akun perkiraan penjualan vs pembelian.
2. Tambah `dpp_rate`/opsi DPP 11/12 di settings dan format NSFP (16/17 digit) pada `tax_invoice_serials`.
3. PPh 23 item-level pada barang/jasa + potongan otomatis pada penerimaan/pembayaran + tabel bukti potong.
   (F221 faktur penjualan, F229 faktur pembelian, F230 bukti potong otomatis dari potongan faktur — sudah)
4. Ekspor CSV/XML SPT Masa PPN (skema kolom e-Faktur/Coretax) dan Daftar PPN Masukan/Keluaran; rekap
   1721/23/15/4(2); masuk ke ekspor CSV laporan.
5. PPh 21: TER bulanan, perhitungan tahunan Desember, PTKP/biaya jabatan, 1721-A1/1721-VI, e-PPh 2126. Cetak bukti potong 1721-A1 per pegawai via desain cetakan `PPH21_BUPOT` (F236, `GET /print/PPH21_BUPOT/<employeeId>:<tahun>`), variabel `bupot_year`/`employee_npwp`/`gross`/`pkp`/`tax_withheld`/`tax_annual`/dst.

---

## 5. Daftar URL sumber yang benar-benar diakses

Halaman yang dibaca isinya lewat `web_extract` (24 Des 2026):

1. https://help.accurate.id/product/smartlink-tax/
2. https://help.accurate.id/product/accurate-online/fitur-aol/smartlink-tax/e-faktur-ctas/efaktur-ctas/
3. https://help.accurate.id/product/accurate-online/fitur-aol/smartlink-tax/e-faktur-legacy/efaktur-legacy/
4. https://help.accurate.id/product/accurate-online/fitur-aol/smartlink-tax/email-faktur-pajak/email-faktur/
5. https://help.accurate.id/product/accurate-online/fitur-aol/tutorial-penyesuaian-tarif-ppn/
6. https://help.accurate.id/product/accurate-online/fitur-aol/laporan/spt-masa-ppn-ppnbm/cara-membuat-SPT-masa-PPN-PPNbm/
7. https://help.accurate.id/product/accurate-online/fitur-aol/perusahaan/pajak/cara-menambahkan-data-pajak/
8. https://help.accurate.id/product/accurate-online/fitur-aol/perusahaan/pajak/ (halaman kategori Pajak)
9. https://help.accurate.id/product/accurate-online/fitur-aol/pengaturan/preferensi/cara-isi-data-pajak-perusahaan/
10. https://help.accurate.id/product/accurate-online/fitur-aol/penjualan/faktur-penjualan/ppn-biaya-lainnya/
11. https://help.accurate.id/product/accurate-online/fitur-aol/penjualan/mencatat-uang-muka-pph23/
12. https://help.accurate.id/product/accurate-online/fitur-aol/penjualan/retur-penjualan/mengenal-fitur-retur-penjualan/
13. https://help.accurate.id/product/accurate-online/fitur-aol/laporan/spt-pph-ps23/membuat-SPT-Ps.23/
14. https://help.accurate.id/product/spt-pph-ps23/
15. https://help.accurate.id/product/accurate-online/fitur-aol/laporan/spt-pph-ps15/membuat-SPT-Ps.15/
16. https://help.accurate.id/product/accurate-online/accurate-insight/pph23-jasa/
17. https://help.accurate.id/product/accurate-online/fitur-aol/laporan/bukti-potong-pph-ps21/bukti-potong-pph21/
18. https://help.accurate.id/product/accurate-online/fitur-aol/laporan/laporan-spt-pph-ps21/cara-membuat-spt-pph-21/
19. https://help.accurate.id/product/accurate-online/fitur-aol/laporan/epph-2326-1771/ekspor-epph-2326-1771/
20. https://help.accurate.id/product/accurate-online/fitur-aol/perusahaan/karyawan/pph21-tidak-tetap/
21. https://help.accurate.id/product/accurate-online/fitur-aol/buku-besar/pencatatan-gaji/catat-gaji-pph21-spt/
22. https://help.accurate.id/product/accurate-online/fitur-aol/buku-besar/pencatatan-gaji/mencatat-beban-gaji-pph21/
23. https://help.accurate.id/product/accurate-online/fitur-aol/buku-besar/pencatatan-gaji/catat-pph21-karyawan-tengah-tahun/
24. https://help.accurate.id/product/accurate-online/fitur-aol/pengaturan/penomoran/cara-membuat-penomoran-otomatis/
25. https://help.accurate.id/product/accurate-online/accurate-insight/mencatat-pph-final/
26. https://help.accurate.id/product/accurate-online/accurate-insight/pajak-marketplace/
27. https://help.accurate.id/product/accurate-online/accurate-insight/kurang-lebih-bayar-ppn/
28. https://help.accurate.id/product/accurate-online/accurate-insight/mencatat-ppn-masukan/
29. https://help.accurate.id/product/tags/fitur-lanjutan/
30. https://help.accurate.id/product/laporan/
31. https://accurate.id/ekonomi-keuangan/kode-faktur-pajak-di-coretax/
32. https://accurate.id/ekonomi-keuangan/nsfp/
33. https://accurate.id/ekonomi-keuangan/pajak-perusahaan/
34. https://accurate.id/online/fitur/smartlink-tax/
35. https://www.pajak.go.id/id/berita/kpp-bojonagara-sosialisasikan-tata-cara-pemberian-nomor-seri-faktur

URL yang dicoba tetapi gagal: `https://help.accurate.id/product/accurate-online/fitur-aol/laporan/cara-membuat-SPT-Ps.23-dan-pemotongan/`
(404). Sumber pendukung penomoran pajak (hanya lewat hasil pencarian, bukan pembacaan penuh):
`account.co.id/pengaturan-penomoran-pajak-accurate-online/`, `tutorial.szetoaccurate.com`, `triwibowo.id`,
`trainingaccurate.com`, `pembukuanku.id`, `penjualanonline.id/penomoran-faktur-pajak/`.

