CREATE TABLE IF NOT EXISTS dimension_opening_balances (
  id             UUID PRIMARY KEY,
  company_id     UUID NOT NULL REFERENCES companies(id),
  dimension_type TEXT NOT NULL CHECK (dimension_type IN ('branch','department','project')),
  dimension_id   UUID NOT NULL,
  account_id     UUID NOT NULL REFERENCES accounts(id),
  debit          NUMERIC(20,4) NOT NULL DEFAULT 0,
  credit         NUMERIC(20,4) NOT NULL DEFAULT 0,
  as_of_date    DATE NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, dimension_type, dimension_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_dimension_openings_dim
  ON dimension_opening_balances(company_id, dimension_type, dimension_id);
