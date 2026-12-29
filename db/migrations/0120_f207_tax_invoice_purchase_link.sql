-- F207: faktur pajak masukan tertaut ke faktur pembelian + impor massal faktur pajak masukan
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS purchase_invoice_id UUID NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_invoices_purchase_invoice
  ON tax_invoices (company_id, purchase_invoice_id)
  WHERE purchase_invoice_id IS NOT NULL AND status = 'POSTED';
