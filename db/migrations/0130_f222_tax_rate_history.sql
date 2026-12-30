-- F222: tarif pajak berlaku-mulai-tanggal (rate history per tax)
CREATE TABLE IF NOT EXISTS tax_rates (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  tax_id UUID NOT NULL REFERENCES taxes(id) ON DELETE CASCADE,
  effective_from DATE NOT NULL,
  rate NUMERIC(8,4) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tax_id, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_tax_rates_tax_date ON tax_rates(company_id, tax_id, effective_from DESC);
