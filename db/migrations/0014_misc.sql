CREATE TABLE IF NOT EXISTS payment_terms (
  id         UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  name       TEXT NOT NULL,
  days       INT NOT NULL CHECK (days >= 0),
  is_active  BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_payment_terms_company ON payment_terms(company_id);

ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS due_date DATE;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS payment_term_id UUID REFERENCES payment_terms(id);
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS due_date DATE;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS payment_term_id UUID REFERENCES payment_terms(id);
ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS customer_id UUID;

CREATE TABLE IF NOT EXISTS quotations (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  number        TEXT NOT NULL,
  date          DATE NOT NULL,
  valid_until   DATE,
  customer_id   UUID,
  customer_name TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','ACCEPTED','CONVERTED','VOID')),
  tax_amount    NUMERIC(20,4) NOT NULL DEFAULT 0,
  total         NUMERIC(20,4) NOT NULL DEFAULT 0,
  memo          TEXT NOT NULL DEFAULT '',
  so_id         UUID REFERENCES sales_orders(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX IF NOT EXISTS idx_quotations_company ON quotations(company_id);

CREATE TABLE IF NOT EXISTS quotation_lines (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  quotation_id UUID NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  description  TEXT NOT NULL DEFAULT '',
  qty          NUMERIC(20,4) NOT NULL,
  unit_price   NUMERIC(20,4) NOT NULL,
  amount       NUMERIC(20,4) NOT NULL,
  item_id      UUID REFERENCES items(id)
);
CREATE INDEX IF NOT EXISTS idx_quotation_lines_quotation ON quotation_lines(quotation_id);

CREATE TABLE IF NOT EXISTS budgets (
  id         UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  period     TEXT NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  amount     NUMERIC(20,4) NOT NULL CHECK (amount >= 0),
  memo       TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, account_id, period)
);
CREATE INDEX IF NOT EXISTS idx_budgets_company ON budgets(company_id);
