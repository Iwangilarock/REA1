# Riset: Modul Proyek Kontraktor (Beta) — Accurate Online

> Riset untuk proyek `accurate-replica`. Sumber utama: help.accurate.id (indeks kategori `Proyek Kontraktor (Beta)` = 11 artikel, diakses 2026-12-24) + halaman fitur resmi `accurate.id`. Seluruh uraian ditulis ulang secara fungsional; nama menu/modul dipakai hanya sebagai fakta fungsional. Tidak ada aset/teks/logo/kode Accurate yang disalin.
>
> Status di `accurate-replica` (disinkronkan 2026-12-27, F77): **ADA (SEBAGIAN)** — modul Proyek Kontraktor sudah dibangun di F23/F26 (`docs/FITUR-ACCURATE.md` §11, migrasi `0021_contractor_integrations.sql` + `0031_contractor_rab_custom.sql`, test `test/contractor.test.ts`). Status per bagian diperbarui di bawah; bukti lengkap `docs/AUDIT-CAKUPAN-ACCURATE.md`.

## 0. Gambaran umum

- Modul ini dikirim sebagai **add-on (aplikasi tambahan)** yang diinstal dari toko aplikasi internal (`Pengaturan > Accurate Store`), berstatus **beta**, dan dikenakan biaya integrasi terpisah saat instalasi (konfirmasi instalasi menampilkan informasi biaya).
- Setelah terpasang, muncul menu khusus **Kontraktor** dengan submenu: **Proyek Kontraktor, Rencana Anggaran, Bahan Baku Terpakai, Survei Proyek, Penyelesaian Proyek, Monitoring Kontraktor, Timeline Kontraktor, Alokasi Bahan Proyek**. Ada juga pengaturan preferensi khusus (`Pengaturan > Preferensi > Proyek Kontraktor`).
- Fungsi inti: mengelompokkan seluruh transaksi biaya & pendapatan per proyek, menyusun rencana anggaran biaya (RAB), mencatat pemakaian bahan, memantau progres, lalu melihat laba/rugi per proyek — semuanya otomatis masuk pembukuan biasa.
- Alur resmi yang disebut sumber: (1) Buat Proyek → (2) Susun RAB → (3) Alokasi Bahan → (4) Catat Biaya Aktual → (5) Pantau Progres (survei) → (6) Selesaikan Proyek.
- Bedanya dengan add-on **Cost & Profit Center (Pusat Laba & Biaya)**: yang itu hanya label pengelompokan transaksi per departemen/proyek tanpa RAB, bahan, dan progres; modul kontraktor adalah "ruang kendali proyek" (RAB, alokasi bahan, progres, laba/rugi).
- Jangkauan penggunaan: tidak hanya konstruksi — jasa renovasi/interior, wedding & event organizer, agency/production house, fotografi, software house, konsultan, engineering/instalasi, furniture, vendor proyek (klasifikasi menurut halaman fitur resmi).
- Berbeda dengan fitur **Proyek** bawaan (`Perusahaan > Proyek`, bagian dari add-on Cost & Profit Center) yang hanya menampung no. kontrak, kontak, manajer, tanggal, % penyelesaian, pelanggan untuk keperluan pelabelan transaksi.

---

## 1. Instalasi & Preferensi Proyek Kontraktor

- **Tujuan:** mengaktifkan modul dan menentukan akun perkiraan default sehingga setiap transaksi proyek otomatis tercatat ke akun yang tepat sejak awal.
- **Input/data:**
  - Instalasi: `Pengaturan > Accurate Store` → cari "Kontraktor" → Lihat → Install Aplikasi → konfirmasi (menampilkan info biaya integrasi).
  - Preferensi `Pengaturan > Preferensi > Proyek Kontraktor`: **Akun Proyek Kontraktor** (daftar akun perkiraan untuk transaksi proyek), **Pembelian dan Tagihan** (pemilihan data **Barang & Jasa** untuk **Bahan Baku** dan **Jasa**), **Bahan Baku Terpakai** (opsi aktif/tidak **substitusi**).
- **Proses:** set preferensi → simpan. Substitusi = kemampuan mengganti satu barang dengan barang lain sesuai kebutuhan saat pemakaian bahan.
- **Output/jurnal/laporan:** tidak ada jurnal langsung; preferensi ini menjadi default akun untuk transaksi-transaksi di modul kontraktor.
- **Aturan penting:** akun proyek wajib diatur lebih dulu sebelum mencatat transaksi; nama akun yang belum tersedia ditambahkan lewat preferensi.
- **Status accurate-replica:** **ADA (SEBAGIAN)** (F77) — add-on `contractor` di `ADDON_CATALOG` (`src/ledger/addons.ts`), gating `0025_addon_gating.sql`, `module_preferences.projects` (`defaultProjectCostAccount` 5100, `defaultProjectRevenueAccount` 4100); `addons` 3 route.

## 2. Proyek Kontraktor (master proyek)

- **Tujuan:** membuat & mengelola data proyek berjalan agar biaya dan pendapatan terpisah per proyek.
- **Input/data:** menu `Kontraktor > Proyek Kontraktor` → Data Baru:
  - Tab **Proyek**: No. Proyek, Nama, Keterangan, **Pelanggan** (harus sudah jadi master pelanggan), Info Alamat, tambah kontak.
  - Tab **Lain-lain**: No. Kontrak, **Penanggung Jawab** (harus sudah jadi master karyawan), Target Mulai, Tanggal Selesai, **Gudang**.
  - Tab **Akun**: **Info Akun** (akun perkiraan yang dipakai proyek) dan **Pembelian dan Tagihan** (Barang & Jasa untuk pembelian bahan baku & jasa proyek).
- **Proses:** isi tiga tab → Simpan. Daftar proyek tampil di tab list.
- **Output:** master proyek yang menjadi titik pengelompokan seluruh transaksi/laporan berikutnya; sendiri tidak menghasilkan jurnal.
- **Aturan penting:** pelanggan & karyawan wajib terdaftar dulu; akun bisa diambil dari preferensi. Struktur **proyek induk / proyek turunan** ada (lihat bagian laporan).
- **Status accurate-replica:** **ADA** (F77) — `projects` 4 route (`0020_dimensions_groups.sql`), `contractor/projects` 5 route, `departments` 4 route, kolom `projects.is_contractor`, `warehouse_id`, `contractor_account_id`, `contractor_status` (`0021_contractor_integrations.sql:2-5`).

## 3. Rencana Anggaran (RAB)

- **Tujuan:** menyusun perkiraan biaya pelaksanaan proyek sebelum pekerjaan dimulai — kebutuhan bahan, volume pekerjaan, biaya tenaga kerja, dan fee kontraktor dalam satu dokumen.
- **Input/data:** menu `Kontraktor > Rencana Anggaran`:
  - Header: Tanggal, Proyek Kontraktor, Nomor.
  - Tombol **(+) Anggaran** dengan dua jenis entri: **Grup** (pengelompok pekerjaan, mis. "Pekerjaan Pengecatan", ada No + deskripsi) dan **Pekerjaan** (rincian aktivitas dalam grup, mis. beli cat, plemir, jasa pengecatan).
  - Tab **Rincian** pada pekerjaan: pilih grup, estimasi pekerjaan, deskripsi, volume.
  - Opsi per pekerjaan: centang **ditagihkan per-pekerjaan** (pekerjaan langsung ditagihkan di faktur penjualan) + pilih jenis tagihan (**tagihan jasa** atau **tagihan bahan baku**); centang **dikerjakan pihak ketiga** (subpackage/subkontraktor).
  - Tab **Bahan & Biaya**: nama barang/jasa, kuantitas, biaya & total, harga jual (bisa diperbarui massal lewat ikon pensil ke semua harga jual yang masih kosong).
  - Tab **Bahan Baku dan Biaya**: rincian agregat bahan & biaya yang akan dipakai.
  - Tab **Biaya**: biaya proyek langsung & tidak langsung.
  - Tab **Rencana Anggaran Biaya** (ringkasan): **Fee Kontraktor** (persentase atau rupiah), **Diskon**, **PPN** (opsi centang **DPP 11/12** untuk tarif 12%), **Status Proyek** (centang **Disetujui** bila proyek sudah disetujui).
- **Proses:** susun grup → pekerjaan → bahan & biaya → biaya → review ringkasan → Simpan.
- **Output:** dokumen RAB + ringkasan total biaya/harga jual; menjadi acuan anggaran pada laporan **Anggaran & Realisasi Proyek** dan sumber jadwal pada **Timeline**. Dari sisi pembukuan, RAB sendiri bukan transaksi (tidak ada jurnal yang dijelaskan sumber).
- **Aturan penting:** pekerjaan bertanda "ditagihkan per-pekerjaan" adalah unit yang muncul untuk ditagihkan; fee kontraktor bisa % atau nominal; RAB menjadi prasyarat isi Timeline.
- **Status accurate-replica:** **ADA (SEBAGIAN)** (F77) — RAB group/item CRUD (`contractor/projects/:id/rab`, `rab-groups`, `rab-items`), `GET .../rab/print`, `GET .../rab/export`, kolom `volume`, `unit_cost`, `total_cost`, `unit_price`, `total_price`, `billable`, `billing_type`, `progress_pct`, `progress_volume`. Sejak F176: diskon %, fee kontraktor %, PPN/DPP dan status persetujuan RAB (`PUT .../rab-settings`, `PATCH .../rab-status`).

## 4. Formula Pekerjaan & Biaya Proyek

- **Tujuan:** menyiapkan standar kebutuhan pekerjaan (bahan + jasa + biaya) agar tidak disusun ulang tiap proyek.
- **Input/data** (keduanya dibuat dari `Persediaan > Barang & Jasa`, sebagai jenis barang baru):
  - **Biaya Proyek**: Nama, Kategori, **Jenis Barang = Biaya Proyek**, **Tipe Biaya** = **Biaya Langsung** (langsung ke pekerjaan, mis. upah tukang, sewa alat) atau **Biaya Tidak Langsung** (pendukung, mis. transportasi operasional, administrasi proyek), Kode, Satuan, Catatan; tab **Akun** = akun beban untuk biaya tersebut.
  - **Formula Pekerjaan**: Nama, Kategori, **Jenis Barang = Formula Pekerjaan**, Kode, Satuan, Catatan; tab **Rincian Bahan** = daftar bahan + kuantitas + satuan.
- **Proses:** buat master Biaya Proyek → buat Formula Pekerjaan → isi Rincian Bahan → Simpan; keduanya tampil di tab list.
- **Output:** master yang dipakai sebagai komponen di RAB, bahan baku terpakai, dan transaksi biaya. Tidak ada jurnal pada pembuatan master.
- **Aturan penting:**
  - Jenis barang yang boleh masuk **Rincian Bahan** hanya **Persediaan** dan **Biaya Proyek**.
  - Akun biaya upah harus sudah diatur di **Akun Perkiraan Barang & Jasa** pada Preferensi.
- **Status accurate-replica:** **ADA (SEBAGIAN)** (F77) — `contractor_rab_items.formula`, `material_cost`, `labor_cost`, `overhead_cost` (`0031_contractor_rab_custom.sql:2-5`); validasi formula `Invalid formula` / `Division by zero in formula`; belum tipe biaya proyek lain.

## 5. Alokasi Bahan Proyek

- **Tujuan:** mencadangkan stok bahan untuk satu proyek agar tidak terpakai proyek lain / transaksi di luar proyek.
- **Input/data:** menu `Kontraktor > Alokasi Bahan Proyek`: nama **Proyek**, **Barang**, **Kuantitas**, **Gudang**, keterangan (Info Lainnya).
- **Proses:** pilih → isi kuantitas & gudang → Lanjut → Simpan.
- **Output:** status alokasi pada stok. **Tidak memindahkan stok** — stok tetap di gudang yang sama, hanya **penggunaannya dibatasi** sebesar jumlah alokasi.
- **Aturan penting:** alokasi membatasi pemakaian melebihi jumlah yang dialokasikan; bukan pemindahan barang.
- **Status accurate-replica:** **ADA** (F77) — `contractor_allocations` (`0021_contractor_integrations.sql:45-56`), `POST/GET/DELETE contractor/projects/:id/allocations` (`DELETE /contractor/allocations/:id`).

## 6. Bahan Baku Terpakai

- **Tujuan:** mencatat pemakaian (dan pengembalian) bahan dari gudang ke proyek agar stok sistem sesuai isi gudang.
- **Input/data:** menu `Kontraktor > Bahan Baku Terpakai`: Proyek Kontraktor, Tanggal, Nomor Transaksi, **Tipe** = **Pemakaian** atau **Pengembalian**, lalu tombol **Ambil** untuk memilih sumber baris: data **Bahan Baku** atau data **Pekerjaan** (dari RAB) → tentukan kuantitas → tab Info Lainnya (keterangan) → Simpan.
- **Proses:** pemakaian = stok gudang berkurang; pengembalian = stok gudang bertambah (dipakai saat ada kelebihan bahan di lapangan).
- **Output:** pembaruan stok persediaan + pencatatan biaya/bahan per proyek. Sumber tidak merinci rincian akun jurnal; secara fungsional nilai barang keluar dibebankan ke proyek (akun diset di preferensi/akun proyek) dan kredit ke persediaan.
- **Aturan penting:** hanya bisa dipakai bahan dengan jenis barang **Persediaan**; substitusi bahan (bila diaktifkan di preferensi) mengizinkan penggantian barang.
- **Status accurate-replica:** **ADA** (F77) — `contractor_materials`, `contractor_material_lines` (`0021_contractor_integrations.sql:58-86`), `POST/GET contractor/projects/:id/materials`, `GET .../materials/:materialId`, `GET .../materials-summary`, tipe `USAGE`/`RETURN` dengan jurnal.

## 7. Survei Proyek (progres lapangan)

- **Tujuan:** mencatat progres pekerjaan hasil survei lapangan untuk membandingkan realisasi vs rencana.
- **Input/data:** menu `Kontraktor > Survei Proyek`: Proyek Kontraktor, Tanggal, Nomor Transaksi → (+) → pilih & centang pekerjaan yang disurvei (pekerjaan diambil dari RAB) → per pekerjaan isi progres lewat:
  - tab **Rincian**: **Progres Saat Ini** dalam **persentase** atau **volume pekerjaan** + Catatan.
  - tab **Bahan & Biaya**: **Progres Saat Ini** per **kuantitas barang** atau **persentase**.
  - tab **Lampiran**: unggah dokumen pendukung.
  - tab Info Lainnya: **Surveyor**, Keterangan.
- **Proses:** pilih pekerjaan → isi progres → lampiran → Simpan.
- **Output:** pembaruan % progres proyek; menjadi dasar **Progress Proyek** dan **Kurva S** di Monitoring, serta pembanding RAB vs realisasi. Tidak disebutkan jurnal (survei = pencatatan progres, bukan transaksi keuangan).
- **Aturan penting:** **progres bersifat kumulatif** — jika survei sebelumnya 10% dan tambahan sekarang 5%, isi **15%**, bukan 5%.
- **Status accurate-replica:** **ADA** (F77) — `POST/GET contractor/projects/:id/surveys`, `GET contractor/surveys/:id`.

## 8. Penyelesaian Proyek

- **Tujuan:** menutup proyek yang sudah rampung agar pencatatan biaya tidak menggantung dan sisa bahan kembali ke gudang.
- **Input/data:** menu `Kontraktor > Penyelesaian Proyek`: Tanggal, pilih Proyek Kontraktor (status proyek ikut ditampilkan), Nomor (bisa penomoran otomatis), Keterangan, dan **sisa barang** (input baris sisa; dikosongkan bila tidak ada) → Simpan.
- **Proses:** pilih proyek → lihat status → input sisa barang → Simpan.
- **Output:** proyek berstatus selesai; **sisa bahan baku kembali ke persediaan gudang** (stok naik senilai sisa), sehingga biaya proyek final tersisa yang benar-benar terpakai.
- **Aturan penting:** penyelesaian berbasis data biaya & bahan yang sudah digunakan; tanpa sisa barang, tidak ada pergerakan stok.
- **Status accurate-replica:** **ADA** (F77) — `POST/GET contractor/projects/:id/closings`.

## 9. Monitoring Kontraktor

- **Tujuan:** menampilkan kondisi proyek menyeluruh (progres, biaya, pendapatan) dalam satu layar.
- **Input/data:** menu `Kontraktor > Monitoring Kontraktor` → pilih proyek → pilih tipe monitoring → Refresh. Tersedia:
  - **History Proyek**: riwayat transaksi & aktivitas proyek per tanggal — survei proyek, faktur penjualan, penerimaan penjualan, dll.
  - **Progress Proyek**: rincian pekerjaan, **% progres rencana vs realisasi**, dan **status tagihan**; bisa difilter periode tanggal.
  - **Kurva S**: grafik perbandingan progres rencana vs realisasi (S-curve) untuk melihat penyimpangan jadwal.
- **Output:** tampilan informasi saja (bukan jurnal). Merangkum data dari RAB, survei, faktur & penerimaan.
- **Aturan penting:** status tagihan diambil dari transaksi penjualan terkait proyek.
- **Status accurate-replica:** **ADA** (F77) — `GET contractor/projects/:id/monitoring`.

## 10. Timeline Kontraktor

- **Tujuan:** melihat jadwal dan urutan pekerjaan (mulai–selesai tiap pekerjaan) untuk mendeteksi pekerjaan terlambat.
- **Input/data:** menu `Kontraktor > Timeline Kontraktor` → pilih proyek → Refresh.
- **Proses/output:** tabel timeline berisi jadwal tiap pekerjaan; menampilkan pekerjaan belum selesai dan potensi keterlambatan. Read-only.
- **Aturan penting:** **tabel hanya terisi bila RAB sudah dibuat** untuk proyek tersebut.
- **Status accurate-replica:** **ADA** (F77) — `GET contractor/projects/:id/timeline`.

## 11. Termin / Tagihan Proyek (progress billing)

- **Tujuan:** menagih proyek bertahap sesuai pekerjaan yang sudah disepakati.
- **Input/data (dari sumber resmi yang diakses):**
  - Pada RAB, pekerjaan dapat ditandai **"ditagihkan per-pekerjaan"** dengan jenis **tagihan jasa** atau **tagihan bahan baku** — penagihan dilakukan lewat **Faktur Penjualan** biasa (menu Penjualan), memakai pelanggan proyek.
  - Monitoring tipe **Progress Proyek** menampilkan **status tagihan** per pekerjaan, sehingga progres penagihan bisa dipantau bersama progres fisik.
  - Faktur diteruskan dengan **Penerimaan Penjualan** (disebut di History Proyek).
- **Proses:** RAB tandai pekerjaan dapat ditagihkan → buat Faktur Penjualan untuk pelanggan proyek (materi/tagihan sesuai pekerjaan) → penerimaan dicatat → status tagihan muncul di monitoring.
- **Output/jurnal:** jurnal faktur penjualan biasa (piutang/pendapatan sesuai akun yang dipakai) + jurnal penerimaan. Sumber yang diakses **tidak menjelaskan rincian pengakuan pendapatan/HPP bertahap** (mis. model % progress × RAB) di Accurate Online — mekanisme persisnya tidak terdokumentasi di artikel help center yang tersedia; jangan diasumsikan.
- **Aturan penting:**
  - Tidak ada artikel help center khusus "termin/BAST/progress billing" untuk Accurate Online (indeks kategori berisi 11 artikel, tidak ada topik termin). Frasa "termin/tagihan proyek" hanya muncul sebagai istilah produk lain.
  - **Accurate 5** (produk desktop berbeda, BUKAN Accurate Online) punya alur Project Bill dengan jadwal termin (% billing / % progress) — dipakai hanya sebagai konteks konsep, bukan spesifikasi AOL.
  - PPN pada RAB diisi di ringkasan RAB (opsi DPP 11/12), bukan di faktur.
- **Status accurate-replica:** **ADA (SEBAGIAN)** (F77) — `sales_invoices.project_id` (`0031_contractor_rab_custom.sql:6`), `contractor/projects/:id/closings`, `contractor_rab_items.progress_pct`/`progress_volume`; belum endpoint termin terpisah.

## 12. Laporan Proyek

- **Tujuan:** mengevaluasi progres, rincian biaya & pendapatan, serta anggaran vs realisasi untuk tahu untung/rugi proyek.
- **Input/data:** `Daftar Laporan > Daftar Laporan` → kategori **Proyek Kontraktor** → pilih laporan → isi parameter (**Proyek**, dll.) → Tampilkan.
- **Output laporan (dua laporan utama menurut halaman resmi):**
  - **Anggaran & Realisasi Proyek**: rencana vs realisasi **per item pekerjaan**, lengkap dengan selisihnya.
  - **Laba/Rugi Proyek Kontraktor**: pendapatan, beban pokok (HPP), laba kotor/beban operasional, dan laba bersih per proyek, berdasarkan transaksi yang sudah dicatat.
- **Aturan penting:**
  - **Proyek induk tidak dijumlahkan di kolom Total** laporan Laba/Rugi Proyek — hanya nilai proyek turunan (child) yang dijumlahkan; proyek induk hanya pengelompok. (Sumber: artikel penyebab total berbeda.)
  - Proyek induk/turunan juga berlaku pada fitur Proyek bawaan (`Perusahaan > Proyek`).
  - Biaya penyusutan yang menyangkut beberapa proyek dialokasikan lewat **Jurnal Umum** (baris debit per proyek, satu baris kredit tanpa proyek) agar masuk laba/rugi per proyek — pola alokasi manual, bukan otomatis.
- **Status accurate-replica:** **ADA** (F77) — `GET contractor/reports/rab-vs-actual`, `GET contractor/reports/profit-loss`, `GET contractor/reports/project-summary`.

## 13. Relasi ke akun persediaan / HPP / pendapatan

Fungsional, sesuai yang terdokumentasi:

- **Persediaan:** Bahan Baku Terpakai (pemakaian menurunkan stok gudang, pengembalian menaikkannya), Penyelesaian Proyek (sisa barang kembali ke persediaan), Alokasi Bahan Proyek (membatasi pemakaian stok tanpa memindahkannya). Semua bahan harus berjenis **Persediaan**. Jenis barang **Persediaan** dan **Biaya Proyek** adalah satu-satunya komponen Rincian Bahan pada Formula Pekerjaan.
- **Beban/HPP:** Biaya Proyek memakai **akun beban** yang dipilih per item (langsung/tidak langsung); akun proyek diatur di Preferensi Proyek Kontraktor dan di tab Akun tiap proyek, sehingga transaksi biaya otomatis masuk akun yang benar. Biaya material/tenaga kerja tercatat per proyek (klaim halaman resmi: "transaksi proyek otomatis tercatat ke akun yang tepat, tanpa rekap ulang").
- **Pendapatan:** penagihan lewat Faktur Penjualan (pekerjaan bertanda ditagihkan per-pekerjaan) + Penerimaan Penjualan; pendapatan proyek muncul di Laba/Rugi Proyek Kontraktor dan History Proyek.
- **Pembelian:** preferensi menentukan data **Barang & Jasa** untuk "Pembelian dan Tagihan" (bahan baku & jasa proyek) — pemakaian barang pembelian sebagai bahan proyek mengikuti rantai persediaan di atas.
- **Pajak:** PPN RAB diinput pada ringkasan RAB (opsi DPP 11/12).
- **Catatan kejujuran:** artikel help center yang diakses **tidak memuat contoh jurnal debet/kredit spesifik** modul ini. Poin-poin di atas adalah relasi fungsional yang dinyatakan sumber (akun yang dipilih, stok bergerak, akun beban, faktur/penerimaan); rincian mutasi akun persisnya harus diverifikasi langsung ke aplikasi sebelum dijadikan spesifikasi implementasi.

---

## Ringkasan status di accurate-replica

Seluruh fitur modul Proyek Kontraktor (Beta) = **ADA (SEBAGIAN)** (disinkronkan F77, 2026-12-27) — lihat `docs/FITUR-ACCURATE.md` §11 dan `docs/AUDIT-CAKUPAN-ACCURATE.md`. 40+ route `/contractor/*`, `/projects`, `/departments` terverifikasi di route runtime; test `test/contractor.test.ts`. Sisa kecil: endpoint termin khusus.

## Daftar sumber yang diakses

Diakses penuh (diekstrak isinya):

1. https://help.accurate.id/product/kontraktor/ — indeks "Proyek Kontraktor (Beta)" (11 artikel, 8 subfolder + 3 artikel langsung)
2. https://help.accurate.id/product/proyek-kontraktor/
3. https://help.accurate.id/product/rencana-anggaran/
4. https://help.accurate.id/product/bahan-baku-terpakai/
5. https://help.accurate.id/product/survey-proyek/
6. https://help.accurate.id/product/penyelesaian-proyek/
7. https://help.accurate.id/product/monitoring-kontraktor/
8. https://help.accurate.id/product/timeline-kontraktor/
9. https://help.accurate.id/product/alokasi-bahan-proyek/
10. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/install-setup-proyek-kontraktor/ — install & preferensi
11. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/proyek-kontraktor/buat-proyek-kontraktor/ — membuat proyek
12. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/rencana-anggaran/buat-rencana-anggaran/ — RAB
13. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/formula-pekerjaan-biaya/ — Biaya Proyek & Formula Pekerjaan
14. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/bahan-baku-terpakai/gunakan-bahan-baku-terpakai/
15. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/survey-proyek/
16. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/penyelesaian-proyek/buat-penyelesaian-proyek/
17. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/alokasi-bahan-proyek/catat-alokasi-bahan/
18. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/monitoring-kontraktor/cara-monitoring-kontraktor/
19. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/timeline-kontraktor/melihat-timeline-kontraktor/
20. https://help.accurate.id/product/accurate-online/fitur-aol/kontraktor/laporan-proyek/
21. https://help.accurate.id/product/accurate-online/fitur-aol/laporan/daftar-laporan/total-proyek/ — total Laba/Rugi Proyek & proyek induk
22. https://accurate.id/online/fitur/proyek-kontraktor/ — halaman fitur resmi (alur 6 langkah, 2 laporan utama, FAQ, perbandingan Cost & Profit Center)

Hanya terbaca sebagai cuplikan hasil pencarian (tidak diekstrak penuh, dipakai terbatas untuk konteks/penandaan):

- https://help.accurate.id/product/fitur-aol/ — indeks fitur (konfirmasi 11 artikel)
- https://help.accurate.id/product/accurate-online/fitur-aol/perusahaan/menambahkan-data-departemen-dan-proyek/ — fitur Proyek bawaan (Cost & Profit Center)
- https://help.accurate.id/product/accurate-online/accurate-insight/membagi-biaya-penyusutan/ — alokasi penyusutan ke proyek via Jurnal Umum
- https://help.accurate.id/product/accurate-online/fitur-aol/penjualan/faktur-penjualan/ (indeks/cuplikan) — faktur penjualan sebagai kanal tagihan
- https://account.co.id/accurate-untuk-perusahaan-project-kontraktor/ dan https://trainingaccurate.com/blog/membuat-penagihan-proyek-di-accurate-5/ — konteks **Accurate 5** (produk berbeda) soal termin Project Bill; bukan spesifikasi AOL
- https://www.doniirvan.id/pajak-kontraktor-accurate/, https://triwibowo.id/fitur-accurate-online/proyek-kontraktor/, https://www.acisindonesia.com/... — pihak ketiga, hanya silang-konfirmasi istilah laporan
