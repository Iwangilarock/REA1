# Akurat — Replika Akuntansi (ledger-first)

Repo baru dari nol. Meniru **alur kerja** Accurate Online, bukan aset/teks/logo/kode Accurate.

## Aturan inti
- **Approach A, ledger-first**: setiap dokumen bisnis WAJIB menghasilkan jurnal. Tidak ada saldo yang dihitung di luar ledger.
- Uang = BigInt skala 10^4 (4 desimal), masuk/keluar sebagai string. Helper `dec()` di `src/ledger.ts`.
- DB: PGlite in-memory saat test; `DATABASE_URL` → `pg` di produksi. Migrasi SQL berurutan `db/migrations/000N_*.sql`, idempoten (`IF NOT EXISTS`).
- Stack: NestJS + TypeScript, frontend `public/index.html` vanilla (satu file), vitest.
- Auth: bearer token hex (SHA-256 di DB, scrypt untuk password), header `X-Company-Id`, guard `requireWrite` → viewer 403.
- Single-tenant dulu; skema menyiapkan `company_id` + RLS tapi RLS belum aktif.

## Skema minimum (F0)
`companies`, `users`, `memberships(company_id, user_id, role OWNER|ADMIN|VIEWER)`, `sessions`,
`accounts` (kode, nama, tipe ASSET|LIABILITY|EQUITY|REVENUE|EXPENSE, saldo normal, parent),
`journals` (nomor, tanggal, memo, status POSTED|VOID, source), `journal_lines` (account_id, debit, credit, company_id),
`audit_log`.

## Aturan jurnal
- Debit = kredit per jurnal; jika tidak seimbang → error 400.
- `postJournal` membuat nomor via `nextNumber(prefix)`, `reverseJournal` membuat jurnal pembalik, `audit` mencatat aksi.
- Void dokumen = jurnal dibalik, bukan dihapus.

## Fase
- **F0** fondasi: migrasi 0001, ledger (dec/postJournal/reverseJournal/audit), API dasar, auth, UI dasar, laporan neraca/laba-rugi.
- **F1** COA + jurnal umum + buku besar + neraca saldo.
- **F2** kas & bank: penerimaan, pengeluaran, transfer, rekonsiliasi sederhana.
- **F3** pembelian: PO → penerimaan barang → tagihan (PI) → pembayaran (PPY).
- **F4** penjualan: SO → pengiriman (DO) → faktur (SI) → penerimaan pembayaran (SPY).
- **F5** persediaan: master barang, gudang, mutasi (masuk/keluar/adjustment), HPP rata-rata.
- **F6** manufaktur: BOM, MO, WO, pengambilan bahan (MS), barang jadi (FGS), alokasi biaya (CDT), tutup WO (variance).
- **F7** aset tetap: master aset, run penyusutan bulanan (SL/DDB/SYD), void, pelepasan.
- **F8** multi-valas (USD/CNY) + payout e-Commerce.
- **F9** pengaturan & laporan lanjutan.

## Konvensi kode
- Nomor dokumen prefix: `JV`, `PO`, `RI`, `PI`, `PPY`, `SO`, `DO`, `SI`, `SPY`, `MS`, `FGS`, `CDT`, `BOM`, `MO`, `WO`.
- Error domain: class `XxxError` dengan status; filter HTTP memetakan ke `{error, message}`.
- Test: unit (`test/*.test.ts`) + e2e (`test/*.e2e.test.ts`). Wajib `npx tsc --noEmit` bersih dan `npx vitest run` hijau sebelum commit.
- Commit per fase, pesan: `F<n> <ringkas>`.
