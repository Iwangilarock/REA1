CREATE TABLE IF NOT EXISTS company_settings (
  company_id UUID PRIMARY KEY REFERENCES companies(id),
  address TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  npwp TEXT NOT NULL DEFAULT '',
  fiscal_year_start_month INT NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  tax_enabled BOOLEAN NOT NULL DEFAULT false,
  tax_rate NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0),
  invoice_footer TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
