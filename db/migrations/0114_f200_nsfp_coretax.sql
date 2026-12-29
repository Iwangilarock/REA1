-- F200: NSFP Coretax 17 digit + tipe serial Utama/Cadangan
ALTER TABLE tax_invoice_serials ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'MAIN';
ALTER TABLE tax_invoice_serials ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'LEGACY';

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_invoice_serials_company_id_prefix_year_key') THEN
    ALTER TABLE tax_invoice_serials DROP CONSTRAINT tax_invoice_serials_company_id_prefix_year_key;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_invoice_serials_kind_check') THEN
    ALTER TABLE tax_invoice_serials ADD CONSTRAINT tax_invoice_serials_kind_check CHECK (kind IN ('MAIN', 'BACKUP'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_invoice_serials_format_check') THEN
    ALTER TABLE tax_invoice_serials ADD CONSTRAINT tax_invoice_serials_format_check CHECK (format IN ('LEGACY', 'CORETAX'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_invoice_serials_scope
  ON tax_invoice_serials (company_id, prefix, year, kind, format, start_no);
