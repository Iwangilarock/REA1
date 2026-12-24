CREATE TABLE IF NOT EXISTS period_closings (
  id UUID PRIMARY KEY, company_id UUID NOT NULL REFERENCES companies(id),
  period TEXT NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  journal_id UUID NOT NULL, net_income NUMERIC(20,4) NOT NULL DEFAULT 0,
  total_revenue NUMERIC(20,4) NOT NULL DEFAULT 0, total_expense NUMERIC(20,4) NOT NULL DEFAULT 0,
  memo TEXT NOT NULL DEFAULT '', closed_by UUID, closed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, period)
);
CREATE INDEX IF NOT EXISTS idx_period_closings_company ON period_closings(company_id);
