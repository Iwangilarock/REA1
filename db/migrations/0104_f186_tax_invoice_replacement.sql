-- F186: Faktur Pajak Pengganti (replacement tax invoice chain)
ALTER TABLE tax_invoices
  ADD COLUMN IF NOT EXISTS replaces_id UUID NULL REFERENCES tax_invoices(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS replacement_seq INT NOT NULL DEFAULT 0;

ALTER TABLE tax_invoices DROP CONSTRAINT IF EXISTS tax_invoices_company_id_tax_invoice_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_invoices_active_no
  ON tax_invoices (company_id, tax_invoice_no) WHERE status <> 'REPLACED';
CREATE INDEX IF NOT EXISTS idx_tax_invoices_replaces ON tax_invoices (replaces_id);
