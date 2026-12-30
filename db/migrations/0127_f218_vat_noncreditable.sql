-- F218: PPN Masukan tidak dapat dikreditkan pada faktur pembelian (dikapitalisasi ke persediaan/beban)
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS vat_creditable BOOLEAN NOT NULL DEFAULT TRUE;
