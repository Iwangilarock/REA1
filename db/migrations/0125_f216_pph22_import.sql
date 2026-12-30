-- F216: PPh 22 impor pada dokumen PPN Impor Valas (tarif API 2,5% / non-API 3,5%)
ALTER TABLE purchase_invoice_import_vats ADD COLUMN IF NOT EXISTS pph22_rate NUMERIC(20, 4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_import_vats ADD COLUMN IF NOT EXISTS pph22_amount NUMERIC(20, 4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_import_vats ADD COLUMN IF NOT EXISTS has_api BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_purchase_import_vats_pph22 ON purchase_invoice_import_vats(company_id, date) WHERE pph22_amount > 0;
