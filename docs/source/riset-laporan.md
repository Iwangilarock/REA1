# Riset Katalog Laporan (referensi riset)

> Tujuan: inventaris jenis laporan pada produk referensi (Accurate Online) sebagai pembanding fitur untuk `accurate-replica`.
> Sifat dokumen: riset fungsional. Semua uraian ditulis ulang dengan kata-kata sendiri; tidak ada aset, logo, teks, atau tangkapan layar yang disalin.
> Tanggal riset: 2026-12-24.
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

Status di `accurate-replica` dinilai dari endpoint yang ada di `src/ledger/reports.controller.ts`, `ledger.controller.ts`, `inventory.controller.ts`, `tax.controller.ts`, serta uraian di `docs/FITUR-ACCURATE.md`:
- **ADA** — endpoint laporan tersedia (umumnya juga ada tampilan/ekspor CSV).
- **SEBAGIAN** — datanya ada atau sebagian kolom/filter tersedia, tetapi bentuk laporan belum utuh.
- **BELUM** — belum ada laporan/endpoint yang setara.

### 2.1 Keuangan

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Keuangan | Laba/Rugi (Standar) | Pendapatan, HPP, beban, laba bersih untuk periode tertentu | ADA — `reports/income-statement`, filter `from`/`to`, CSV |
| Keuangan | Laba/Rugi (Multi Periode, Kuartal, Multi Year, Perbandingan Periode) | Laba rugi beberapa bulan/tahun berdampingan atau dengan selisih dan persentase | BELUM |
| Keuangan | Laba/Rugi (Perbandingan Anggaran) | Realisasi dibanding anggaran per akun | SEBAGIAN — hanya `reports/budget-variance` per periode, bukan format laba rugi |
| Keuangan | Laba/Rugi Cabang (add-on) | Laba rugi dipisah per cabang | BELUM — modul cabang belum ada |
| Keuangan | Neraca (Standar, Induk Skontro) | Posisi aset, kewajiban, ekuitas per tanggal | ADA untuk format standar (`reports/balance-sheet`, `asOf`, CSV); format skontro BELUM |
| Keuangan | Neraca (Multi Periode, Perbandingan Periode, Multi Year) | Beberapa tanggal neraca berdampingan | BELUM |
| Keuangan | Arus Kas (Langsung) | Penerimaan dan pengeluaran kas per aktivitas | ADA — `reports/cash-flow` |
| Keuangan | Arus Kas (Tak Langsung) dan Rincian Arus Kas (Tak Langsung) | Rekonsiliasi laba bersih ke perubahan kas | ADA — `reports/cash-flow-indirect`; rincian per akun+bank: `reports/cash-flow-detail` (detail metode langsung) |
| Keuangan | Arus Kas Multi Period (Langsung/Tak Langsung) dan Rinciannya | Arus kas per bulan dalam satu periode | BELUM |
| Keuangan | Proyeksi Ketersediaan Kas; Proyeksi Kas per Bulan | Uji kemampuan kas menutup kewajiban jatuh tempo; proyeksi saldo | BELUM |
| Keuangan | Rasio Keuangan (Per Bulan, Per Tahun) | Likuiditas, solvabilitas, aktivitas, profitabilitas | BELUM |
| Keuangan | Laba Ditahan | Akumulasi laba yang tidak dibagikan | BELUM — data tutup buku ada (jurnal CLOSE ke 3200), laporan belum |
| Keuangan | Perubahan Ekuitas Pemilik | Pergerakan modal pemilik dalam periode | BELUM |
| Keuangan | Fokus Keuangan | Ringkasan indikator keuangan utama dalam satu layar | BELUM |
| Keuangan | Lima laporan grafik: Perbandingan Nilai Akun, Pendapatan vs Biaya, Harta Bersih, Rasio Likuiditas, ROA, ROE | Tren visual indikator keuangan | BELUM — belum ada laporan grafik |

### 2.2 Buku Besar

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Buku Besar | Ringkasan Buku Besar | Saldo awal, mutasi debit/kredit, saldo akhir tiap akun | ADA — `reports/ledger` per akun (dengan saldo awal/akhir) |
| Buku Besar | Rincian Buku Besar | Transaksi per akun dengan saldo berjalan | ADA — `reports/ledger`; varian CSV BELUM |
| Buku Besar | Neraca Percobaan | Uji keseimbangan seluruh akun per tanggal | ADA — `reports/trial-balance`, `asOf`, CSV |
| Buku Besar | Daftar Akun Perkiraan (COA) | Bagan akun: kode, nama, tipe, saldo normal | ADA — master akun/COA (bukan endpoint laporan) |
| Buku Besar | Jurnal Umum; Keseluruhan Jurnal; Histori Buku Besar | Daftar kronologis jurnal seluruh transaksi | ADA untuk daftar jurnal (modul jurnal); CSV khusus BELUM |
| Buku Besar | Rincian Jurnal Akun (dan CSV-nya) | Semua debit/kredit yang membentuk mutasi satu akun | SEBAGIAN — tercakup `reports/ledger` |
| Buku Besar | Laba/Rugi Terealisasi; Laba/Rugi Tidak Terealisasi | Selisih kurs valas yang sudah direalisasi vs masih terbuka | BELUM — master valas/kurs ada (F8), laporan belum |
| Buku Besar | Ringkasan dan Rincian Pencatatan Beban | Daftar beban akrual dan status pembayarannya | BELUM — fitur pencatatan beban belum ada |
| Buku Besar | Rincian Gaji per Bulan | Komponen gaji tiap karyawan dalam satu bulan | SEBAGIAN — `reports/payroll-summary` per periode (bruto, PPh 21, netto) |
| Buku Besar | Rincian Gaji per Tahun; Porsi Gaji Karyawan; Gaji Karyawan per Tahun | Akumulasi dan proporsi beban gaji | BELUM |
| Buku Besar | Pajak Penghasilan Karyawan | PPh 21 per karyawan untuk disetor/dilaporkan | SEBAGIAN — total PPh 21 ada di ringkasan payroll, belum per komponen/formulir |

### 2.3 Kas & Bank

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Kas & Bank | Daftar Kas | Daftar akun kas/bank dan saldonya | SEBAGIAN — saldo kas muncul di COA/neraca, belum laporan daftar kas |
| Kas & Bank | Histori Bank; Rekening Koran | Buku besar per akun bank dengan saldo berjalan; mutasi versi rekening koran | BELUM — belum ada rekening koran; rekonsiliasi ada sebagian |
| Kas & Bank | Arus Kas per Akun | Mutasi kas masuk/keluar per akun kas/bank | SEBAGIAN — `reports/cash-flow-detail` memecah arus kas per bank (metode langsung) |
| Kas & Bank | Giro Mundur | Cek/bilyet giro yang dicairkan belakangan | BELUM |
| Kas & Bank | Rekonsiliasi Bank (Jurnal / Rekening Koran) | Perbandingan saldo jurnal dengan mutasi bank | SEBAGIAN — fungsi rekonsiliasi ada, laporan khusus belum |
| Kas & Bank | Transaksi Bank Terekonsiliasi dan Belum Terekonsiliasi | Status kecocokan tiap transaksi bank | SEBAGIAN |
| Kas & Bank | Ringkasan/Rincian Pembayaran per Bank; Ringkasan/Rincian Penerimaan per Bank | Rekap kas keluar/masuk per rekening | SEBAGIAN — hanya agregat arus kas per bank |
| Kas & Bank | Ringkasan Daftar Pembayaran; Ringkasan Daftar Penerimaan; Rincian Beban Pembayaran | Rekap dokumen pembayaran/penerimaan dan rincian beban | BELUM |
| Kas & Bank | Daftar Piutang Karyawan; Angsuran per Karyawan; Histori Peminjaman | Pinjaman karyawan: sisa pokok, angsuran, riwayat | BELUM — modul pinjaman karyawan belum ada |

### 2.4 Piutang

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Piutang | Faktur Belum Lunas | Faktur penjualan bersaldo, umur tunggakan, jatuh tempo | ADA — `reports/aging-receivable` (wajib `asOf`), CSV |
| Piutang | Faktur Belum Lunas per Pelanggan | Total tunggakan ringkas per pelanggan | SEBAGIAN — tersedia terdampil agregat per pelanggan di `reports/sales-by-customer` (bukan aging) |
| Piutang | Umur Piutang; Rincian Umur Piutang; Grafik Umur Piutang | Aging per pelanggan (bucket umur) dan per faktur, plus grafik | ADA untuk aging per faktur/pelanggan dasar; grafik BELUM |
| Piutang | Rincian Tukar Faktur | Tanda terima penyerahan faktur asli ke pelanggan | BELUM |
| Piutang | Buku Besar Pembantu Piutang; Rincian Buku Besar Pembantu Piutang; Histori Piutang | Mutasi piutang per pelanggan dengan saldo berjalan | BELUM — bisa ditelusuri manual lewat `reports/ledger` per akun |
| Piutang | Pernyataan Piutang | Rincian tagihan per pelanggan untuk dikirim | BELUM |
| Piutang | Pembayaran Faktur; Penerimaan Penjualan; Rincian Penerimaan Penjualan | Daftar pembayaran/penerimaan dan alokasinya ke faktur | BELUM — dokumen transaksi ada, laporannya belum |
| Piutang | Pembayaran PPh Penjualan | PPh yang dipotong pelanggan dan disetor | BELUM |
| Piutang | Rata-rata Pembayaran Pelanggan dan grafiknya | Rata-rata hari pelunasan (DSO) per pelanggan | BELUM |
| Piutang | Limit Piutang Pelanggan; Sisa Kredit Pelanggan | Batas kredit terpakai/sisa; kelebihan bayar belum dialokasikan | BELUM |
| Piutang | Daftar Pelanggan | Master pelanggan | ADA — master pelanggan (bukan endpoint laporan) |

### 2.5 Utang

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Utang | Faktur Belum Lunas | Faktur pembelian belum dibayar dengan umur dan jatuh tempo | ADA — `reports/aging-payable` |
| Utang | Faktur Belum Lunas per Pemasok | Total utang ringkas per pemasok | SEBAGIAN — agregasi belum pisah dari daftar faktur |
| Utang | Umur Utang; Rincian Umur Utang; Grafik Umur Utang | Aging per pemasok, per faktur, dan grafik | ADA untuk aging dasar per faktur (`reports/aging-payable`); grafik BELUM |
| Utang | Buku Besar Pembantu Utang; Rinciannya; Histori Utang | Saldo awal, faktur, pembayaran, retur, saldo berjalan per pemasok | BELUM |
| Utang | Pernyataan Utang | Rincian mutasi utang untuk dicocokkan dengan pemasok | BELUM |
| Utang | Utang per Bulan | Posisi utang per pemasok tiap bulan | BELUM |
| Utang | Pembayaran Faktur; Pembayaran Pembelian; Rincian Pembayaran Pembelian | Pembayaran ke pemasok, bank, PPh dipotong, diskon | BELUM — dokumen transaksi ada, laporan belum |
| Utang | Pembayaran PPh Pembelian | PPh 23 yang dipotong untuk disetor/dilaporkan | BELUM |
| Utang | Daftar Pemasok | Master pemasok: kota, termin, saldo | ADA — master pemasok (bukan endpoint laporan) |

### 2.6 Penjualan

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Penjualan | Penjualan per Pelanggan | Omzet per pelanggan dalam periode | ADA — `reports/sales-by-customer`, CSV |
| Penjualan | Penjualan per Barang | Kuantitas dan nilai jual per barang | SEBAGIAN — `reports/gross-profit-by-item` memuat nilai & laba per barang |
| Penjualan | Penjualan per Merek; Penjualan per Cabang | Omzet per merek atau cabang | BELUM — master merek/cabang belum ada |
| Penjualan | Matriks: Barang per Pelanggan, Pelanggan per Barang, Barang per Gudang, Barang per Cabang | Penjualan dua dimensi | BELUM |
| Penjualan | Rincian Penjualan per Pelanggan dan per Barang | Faktur/retur per pelanggan atau per barang ditampilkan utuh | SEBAGIAN — transaksi ada, laporan rinci belum |
| Penjualan | Porsi Penjualan per Pelanggan/Barang; Grafik Penjualan Bulanan; Grafik Penjualan | Kontribusi persen dan tren grafik | BELUM |
| Penjualan | Penawaran dan Pesanan Belum Proses (per Pelanggan, per Barang); Histori Proses Penjualan | Dokumen pipeline yang belum jadi faktur; rantai dokumen | BELUM |
| Penjualan | Daftar dan Rincian Penawaran Penjualan | Daftar quotation beserta item | BELUM — fitur penawaran belum ada |
| Penjualan | Daftar dan Rincian Pesanan Penjualan | Sales order dan itemnya | SEBAGIAN — dokumen SO ada, laporan khusus belum |
| Penjualan | Daftar/Rincian Pengiriman Pesanan; Status Pengiriman Pesanan | Surat jalan, item, dan hubungan DO ke faktur | SEBAGIAN — DO ada, laporan status belum |
| Penjualan | Daftar dan Rincian Faktur Penjualan | Faktur dan item harga jual | SEBAGIAN — dokumen faktur ada, laporan rinci belum |
| Penjualan | Daftar/Rincian Retur Penjualan; Retur Penjualan per Barang | Retur beserta item dan akumulasi per produk | BELUM — fitur retur belum ada |
| Penjualan | Uang Muka Penjualan; Penggunaan Uang Muka; Pembayaran Cicilan; Cicilan Belum Terbayar | DP penjualan dan pemakaiannya, angsuran | BELUM |
| Penjualan | Target Penjualan (Barang, Kategori, Penjual, Bulan) | Target vs realisasi | BELUM |
| Penjualan | Monitoring HPP | Harga jual vs harga beli dan margin per barang | SEBAGIAN — `reports/gross-profit-by-item` dan `reports/cogs` |
| Penjualan | Perubahan Harga Jual per Barang; Penyesuaian Harga Jual (per Kategori); Penyesuaian Diskon Jual (per Kategori) | Riwayat perubahan harga dan dokumen penyesuaian | BELUM |
| Penjualan | Barang Paling Laku | Peringkat barang berdasarkan frekuensi transaksi | BELUM |

### 2.7 Pembelian

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Pembelian | Pembelian per Pemasok | Nilai pembelian tiap pemasok | BELUM — belum ada laporan padanan `sales-by-customer` untuk pembelian |
| Pembelian | Pembelian per Barang; Pembelian per Biaya | Nilai & kuantitas beli per barang; biaya non-barang per akun | SEBAGIAN — total pembelian terlihat di `reports/cogs`, bukan per barang/pemasok |
| Pembelian | Rincian Pembelian per Pemasok; Rincian Pembelian per Barang | Faktur pembentuk total pembelian | BELUM |
| Pembelian | Pesanan per Pemasok/Barang (Belum Proses); Daftar dan Rincian Pesanan Pembelian | PO terbuka/belum diterima dan itemnya | BELUM — dokumen PO ada, laporan belum |
| Pembelian | Daftar dan Rincian Penerimaan Barang | Penerimaan barang terkait PO | BELUM |
| Pembelian | Daftar dan Rincian Faktur Pembelian | Faktur pembelian dan status bayar | BELUM — dokumen faktur ada |
| Pembelian | Daftar/Rincian Retur Pembelian; Retur Pembelian per Barang | Retur beserta item dan akumulasi per barang | BELUM — fitur retur belum ada |
| Pembelian | Daftar Perintah Pembayaran | Dokumen instruksi pembayaran ke pemasok | BELUM |
| Pembelian | Uang Muka Pembelian; Penggunaan Uang Muka Pembelian | DP ke pemasok dan pemakaiannya pada faktur | BELUM |
| Pembelian | Perubahan Harga Beli per Barang; Penyesuaian Harga Beli | Riwayat harga beli dan harga standar | BELUM |
| Pembelian | Histori Proses Pembelian | Rantai permintaan → pesanan → penerimaan → faktur → bayar | SEBAGIAN — dokumennya ada, laporan rantai proses belum |

### 2.8 Persediaan

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Persediaan | Nilai Persediaan | Saldo awal, masuk, keluar, saldo akhir nilai stok per barang | SEBAGIAN — `reports/stock` memuat kuantitas & nilai per barang (filter barang/gudang/tanggal) |
| Persediaan | Rincian Nilai Persediaan (dan versi CSV) | Transaksi penyusun nilai stok | BELUM |
| Persediaan | Umur Persediaan; Rincian Umur Persediaan | Sebaran umur stok dan dokumen sumbernya | BELUM |
| Persediaan | Ketersediaan Stok Penjualan; Rinciannya | Stok bersih yang bisa dijanjikan (dikurangi komitmen) | BELUM |
| Persediaan | Kartu Stok Persediaan | Mutasi keluar-masuk per barang dengan saldo berjalan | SEBAGIAN — stok per gudang ada, kartu mutasi lengkap belum |
| Persediaan | Permintaan Barang: per Barang (Belum Proses), Daftar, Rincian, Status Pesanan | Permintaan internal dan realisasinya ke PO | BELUM — fitur permintaan barang belum ada |
| Persediaan | Daftar Barang dan Jasa | Katalog barang: kode, harga, stok | ADA — master barang |
| Persediaan | Barang Grup | Komponen penyusun barang paket/bundling | BELUM |
| Persediaan | Penyesuaian Stok Barang | Dokumen koreksi stok hasil opname | SEBAGIAN — penyesuaian persediaan ada (F5), laporan belum |
| Persediaan | Umur Nomor Seri/Batch | Umur stok per nomor seri/batch | BELUM — nomor seri belum didukung |
| Persediaan | Stok Minimum (laporan stok minimum) | Peringatan barang di bawah batas | ADA — `reports/stock-minimum`, `reports/stock-low` (padanan tambahan di replica) |

### 2.9 Aset Tetap

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Aset Tetap | Daftar Aset Tetap | Seluruh aset: harga perolehan, akumulasi penyusutan, nilai buku per tanggal | ADA — daftar aset + `reports/assets-by-location` (CSV) |
| Aset Tetap | Aset Tetap per Kategori | Subtotal per kategori & penyusutan tahun berjalan | BELUM — kategori aset pajak belum ada |
| Aset Tetap | Detail Aset Tetap | Komponen biaya pembentuk harga perolehan | BELUM |
| Aset Tetap | Daftar Kategori Aset Tetap Pajak; Perbedaan Penyusutan | Tabel tarif/umur fiskal dan beda penyusutan komersial vs pajak | BELUM |
| Aset Tetap | Histori Aset; Jurnal Aset | Buku besar penyusutan per aset; ayat jurnal penyusutan | SEBAGIAN — jurnal penyusutan masuk buku besar, laporan historis per aset belum |
| Aset Tetap | Histori Lokasi Aset | Lokasi awal dan perpindahan aset | ADA — `POST /fixed-assets/:id/move` + riwayat mutasi (F14) |
| Aset Tetap | Histori Perubahan Aset; Daftar Perubahan Aset Tetap | Jejak edit kartu aset dan penambahan nilai (capex) | BELUM |
| Aset Tetap | Daftar Disposisi Aset Tetap | Aset yang dijual/dihentikan beserta laba-rugi pelepasan | ADA — fitur disposisi (F7) |

### 2.10 Manufaktur

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Manufaktur | Daftar Formula Produksi; Rincian Formula Produksi | Daftar resep (BOM) dan rincian bahan, takaran, HPP standar | ADA untuk daftar BOM (F6); rincian berbiaya SEBAGIAN |
| Manufaktur | Rincian Standar Biaya Produksi | Kamus harga standar bahan & overhead | BELUM |
| Manufaktur | Rincian Rencana Produksi per Tanggal / per Barang | Jadwal rencana produksi dan progresnya | SEBAGIAN — rencana produksi ada, laporan rekap belum |
| Manufaktur | Daftar Perintah Kerja; Rincian Perintah Kerja; Rincian Perintah Kerja per Tahapan | Status WO; biaya standar vs riil dan variance | SEBAGIAN — WO dan histori WO ada; laporan variance per komponen/tahap belum |
| Manufaktur | Daftar/Rincian Pengambilan Bahan Baku (per Bulan) | Bahan yang keluar gudang untuk produksi | SEBAGIAN — dokumen pengambilan bahan ada, laporan per bulan belum |
| Manufaktur | Daftar Bahan Dalam Proses per Perintah Kerja; Nilai Akun Dalam Proses | Nilai WIP per WO dan saldo akun WIP | BELUM |
| Manufaktur | Tahapan per Perintah Kerja; Rincian Tahap; Tahapan Dalam Proses; Tahapan Subkon Dalam Proses | Progres tahapan produksi dan subkon | BELUM |
| Manufaktur | Daftar Penyelesaian Barang Jadi; Rincian Penyelesaian per Bulan | Output barang jadi dan yield | SEBAGIAN — penyelesaian barang jadi ada, rekap per bulan belum |
| Manufaktur | Harga Pokok Produksi | Penyusunan HPP: bahan, konversi, WIP | ADA — `reports/production-cost` (filter `from`,`to`,`itemId`, CSV) |
| Manufaktur | Pembelian (HPP); Penyesuaian Bahan (HPP) | Rincian pembelian bahan dan koreksi nilai bahan | SEBAGIAN — laporan HPP & `reports/cogs` tersedia |
| Manufaktur | Rincian Alokasi Overhead Manufaktur | Pembebanan overhead pabrik ke tiap WO | BELUM |
| Manufaktur | Jurnal Perintah Kerja | Ayat jurnal siklus produksi | SEBAGIAN — jurnal produksi ada di buku besar |
| Manufaktur | Ringkasan Produksi | Rekap kuantitas/nilai produksi (laporan tambahan produk referensi) | ADA — `reports/production-summary` (CSV) |

### 2.11 Pajak

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Pajak | Daftar PPN/PPnBM Keluaran | Pajak keluaran atas penjualan kena pajak | SEBAGIAN — `reports/vat-return` per bulan memuat faktur keluaran & masukan |
| Pajak | Daftar PPN/PPnBM Masukan | Pajak masukan atas pembelian | SEBAGIAN — idem |
| Pajak | Rekonsiliasi PPN Lebih/Kurang Bayar | Selisih keluaran dikurangi masukan | SEBAGIAN — rekap bulanan tersedia, baris rekonsiliasi belum terpisah |
| Pajak | Faktur Penjualan SPT Masa PPN; Faktur Pembelian SPT Masa PPN | Daftar faktur pajak per lawan transaksi untuk SPT | SEBAGIAN — `reports/vat-return` (periode `YYYY-MM`) |
| Pajak | Daftar Bukti Potong PPh Pembelian; Daftar Bukti Potong PPh Penjualan | Bukti potong PPh 23 yang dipotong/diterima | BELUM |
| Pajak | SPT Masa PPN/PPnBM, Formulir 1721, 1721-A1, Formulir SPT PPh 21, Bukti Potong PPh 21, ePPh 2326/1771, SPT PPh 23, SPT PPh 15 | Keluaran formulir pelaporan pajak (kelompok "SPT" di pusat bantuan) | BELUM |

### 2.12 Payroll / Gaji dan Karyawan

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Payroll | Rincian Gaji per Bulan | Gaji bruto, PPh 21, netto tiap karyawan per periode | SEBAGIAN — `reports/payroll-summary` dengan `period=YYYY-MM` |
| Payroll | Rincian Gaji per Tahun | Akumulasi komponen gaji satu tahun | BELUM |
| Payroll | Pajak Penghasilan Karyawan (PPh 21) | PPh 21 per karyawan untuk disetor | SEBAGIAN — total PPh 21 ada di ringkasan payroll |
| Payroll | Porsi Gaji Karyawan; Gaji Karyawan per Tahun | Proporsi dan tren beban gaji | BELUM |
| Payroll | Pinjaman Karyawan: Daftar Piutang Karyawan, Angsuran per Karyawan, Histori Peminjaman | Kasbon dan pelunasannya | BELUM |

### 2.13 Proyek

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Proyek Kontraktor (add-on) | Daftar Proyek; Daftar Anggaran (RAB); Histori Proyek | Master proyek, dokumen RAB, riwayat dokumen proyek | BELUM |
| Proyek Kontraktor | Progres Proyek; Daftar Survei Proyek; Rincian Survei Proyek | Progres fisik vs rencana dan status tagihan | BELUM |
| Proyek Kontraktor | Daftar dan Rincian Bahan Baku Terpakai | Bahan gudang yang dipakai proyek | BELUM |
| Proyek Kontraktor | Anggaran & Realisasi Proyek; Proyeksi Keuntungan Proyek; Laba/Rugi Proyek Kontraktor | Realisasi biaya vs RAB, proyeksi margin, laba per proyek | BELUM |
| Proyek Kontraktor | Jurnal Proyek Dalam Proses; Jurnal Proyek Kontraktor; Mutasi Bank per Proyek | Jurnal bertanda proyek dan arus kas per proyek | BELUM |
| Pusat Laba & Biaya (add-on) | 10 laporan laba rugi per departemen dan per proyek | Laba rugi terpisah per segmen/departemen | BELUM — dimensi departemen/proyek belum ada |

### 2.14 Lainnya

| Kategori | Nama laporan | Isi/kegunaan | Status |
|---|---|---|---|
| Gudang | Daftar Gudang; Kuantitas Barang per Gudang; Lembar Penghitungan Stok | Master gudang, stok per lokasi, lembar hitung fisik | SEBAGIAN — `reports/stock` bisa difilter gudang; lembar hitung belum |
| Gudang | Mutasi per Barang; Mutasi per Gudang; Ringkasan Mutasi Gudang | Pergerakan stok masuk/keluar per barang/gudang | SEBAGIAN — dokumen mutasi ada, laporan ringkas belum |
| Gudang | Pemindahan Barang: Ringkasan, Rincian, Barang Diterima Sebagian | Transfer antar gudang | BELUM — pemindahan antar gudang belum ada |
| Gudang | Stok/Mutasi/Histori Nomor Seri atau Produksi; Sisa Umur per Nomor Produksi; Nomor Produksi Segera Kadaluarsa | Pelacakan IMEI/nomor seri/batch dan kadaluarsa | BELUM |
| Tenaga Penjual | Faktur Belum Lunas per Penjual; Umur Piutang per Penjual; Rincian Umur Piutang per Penjual | Tunggakan dan aging per sales | BELUM — dimensi penjual pada faktur belum ada |
| Tenaga Penjual | Penjualan Barang per Penjual; Faktur Penjualan per Penjual; Retur Penjualan per Penjual; Histori Transaksi per Penjual | Kinerja transaksi per sales | BELUM |
| Tenaga Penjual | Daftar Komisi Penjual; Ringkasan/Rincian Komisi per Periode dan per Faktur | Skema dan perhitungan komisi | BELUM |
| Tenaga Penjual | Check In per Karyawan | Kunjungan lapangan sales | BELUM |
| Pekerjaan Pesanan | Daftar Pekerjaan Pesanan; Daftar Penyelesaian Pesanan; Daftar Penambahan Bahan Baku | Job costing perakitan/bundling: pekerjaan, penyelesaian, tambahan bahan | BELUM |
| Pekerjaan Pesanan | Bahan dan Biaya Pekerjaan per Bulan; Rincian Penambahan Bahan Baku; Penyelesaian Barang/Biaya per Bulan; Rincian Barang/Akun Penyelesaian Pesanan; Histori dan Rincian Jurnal Pekerjaan Pesanan | Konsumsi material, output, alokasi biaya, jurnal job | BELUM |
| Pemeriksaan | Selisih Saldo Akun Persediaan dengan Nilai Barang; Selisih Akun Pembelian Belum Tertagih; Perbedaan Persediaan Terkirim Pemindahan Barang | Rekonsiliasi internal atas selisih pencatatan persediaan/pembelian | BELUM |
| Laporan lanjutan (dokumentasi pusat bantuan) | Laba Setelah Pajak; Selisih Penjualan vs Laba Rugi; Grafik Harta Bersih; Total Transaksi Penjualan; Sisa Kuantitas DO; Pesanan Belum Proses; Rincian Piutang; KTS-0; Umur Piutang per Penjual; Format Tanggal DD/MM/YYYY; Simpan Format Laporan; Nomor Urut baris | Umumnya dibuat lewat Modifikasi Laporan (kolom skrip/filter) di atas laporan dasar, bukan laporan bawaan terpisah | BELUM — fitur modifikasi laporan, kolom skrip, dan simpan format belum ada |
| Laporan tambahan di replica | Laporan arus kas rinci per bank; laporan HPP lengkap; laba kotor per barang; aset per lokasi; ringkasan produksi; stok minimum; budget variance | Tidak selalu ada sebagai laporan terpisah di produk referensi, tetapi relevan secara fungsional | ADA — masing-masing punya endpoint dan (kecuali sebagian) CSV |

### 2.15 Ringkasan status

- **ADA** (laporan inti keuangan): laba rugi, neraca, neraca percobaan, buku besar, arus kas langsung & tak langsung, umur piutang, umur utang, penjualan per pelanggan, HPP, laba kotor per barang, HPP produksi, ringkasan produksi, aset per lokasi, laporan PPN bulanan, ringkasan payroll, budget variance, stok/stok minimum, ekspor CSV 13 laporan.
- **SEBAGIAN**: laporan berbasis dimensi (per barang, per gudang, per akun bank), laporan pajak PPN, payroll bulanan, laporan jurnal/retur/pesanan yang baru tersedia sebagai dokumen transaksi, rekonsiliasi bank, amortisasi/penyusutan historis per aset.
- **BELUM**: multi periode/perbandingan/anggaran, grafik, rasio & proyeksi, laporan per cabang/departemen/proyek/penjual, buku besar pembantu piutang/utang, semua laporan PPh/SPT, pinjaman karyawan, laporan retur/DP/komisi/target, laporan gudang lanjutan (transfer, nomor seri, kadaluarsa), pekerjaan pesanan, pusat laba & biaya, proyek kontraktor, laporan pemeriksaan, serta fitur modifikasi laporan (kolom skrip, filter, simpan format, format tanggal).

## 3. Pola filter, tampilan, dan keluaran yang perlu ditiru

- Parameter periode: dua jenis — rentang `dari`–`sampai` (laba rugi, arus kas, penjualan, pembelian, mutasi) dan titik `per tanggal` (neraca, neraca percobaan, umur piutang/utang, daftar aset).
- Dimensi: cabang hampir di semua laporan; gudang pada laporan persediaan/pengiriman; kategori barang; pelanggan/pemasok; penjual; departemen/proyek pada add-on pusat laba biaya dan proyek.
- Tampilan: tabel dengan subtotal per kelompok, total di kaki; laporan tertentu berupa grafik (batang/garis) atau tabel berpasangan (realisasi vs pembanding).
- Penyesuaian: modifikasi kolom, filter nilai, kolom ekspresi (skrip), simpan sebagai format laporan, nomor urut baris, format tanggal lokal.
- Unduhan: CSV tersurat untuk empat laporan (rincian buku besar, keseluruhan jurnal, rincian jurnal akun, rincian nilai persediaan); di replica, ekspor CSV sudah mencakup 13 laporan inti lewat satu endpoint `GET /api/v1/reports/export?report=...`.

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
