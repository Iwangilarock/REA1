-- F135: preferensi pembelian — akun perantara pembelian aset & akun selisih biaya pemasok lain
-- Akun CoA 1255 "Pembelian Aset Perantara" untuk perusahaan yang sudah ada.
-- Perusahaan baru mendapatkannya lewat seedDefaultCoa (DEFAULT_COA).

INSERT INTO accounts (id, company_id, code, name, type, normal)
SELECT gen_random_uuid(), c.id, '1255', 'Pembelian Aset Perantara', 'ASSET', 'DEBIT'
  FROM companies c
ON CONFLICT (company_id, code) DO NOTHING;

ALTER TABLE purchase_invoice_lines
  ADD COLUMN IF NOT EXISTS is_asset BOOLEAN NOT NULL DEFAULT false;
