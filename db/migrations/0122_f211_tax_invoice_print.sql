-- F211: izinkan template cetak Faktur Pajak (TAX_INVOICE)
ALTER TABLE print_templates DROP CONSTRAINT IF EXISTS print_templates_doc_type_check;
ALTER TABLE print_templates
  ADD CONSTRAINT print_templates_doc_type_check
  CHECK (doc_type IN ('SALES_INVOICE','SALES_ORDER','DELIVERY','PURCHASE_INVOICE','PURCHASE_ORDER','TAX_INVOICE'));
