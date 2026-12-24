CREATE TABLE IF NOT EXISTS sales_down_payments (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  date            DATE NOT NULL,
  customer_name   TEXT NOT NULL,
  amount          NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  bank_account_id UUID REFERENCES bank_accounts(id),
  journal_id      UUID REFERENCES journals(id),
  status          TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo            TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS purchase_down_payments (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  date            DATE NOT NULL,
  supplier_name   TEXT NOT NULL,
  amount          NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  bank_account_id UUID REFERENCES bank_accounts(id),
  journal_id      UUID REFERENCES journals(id),
  status          TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo            TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS down_payment_applications (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  kind            TEXT NOT NULL CHECK (kind IN ('SALES','PURCHASE')),
  down_payment_id UUID NOT NULL,
  invoice_id      UUID NOT NULL,
  date            DATE NOT NULL,
  amount          NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  journal_id      UUID NOT NULL REFERENCES journals(id),
  status          TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sales_returns (
  id                     UUID PRIMARY KEY,
  company_id             UUID NOT NULL REFERENCES companies(id),
  number                 TEXT NOT NULL,
  date                   DATE NOT NULL,
  invoice_id             UUID NOT NULL REFERENCES sales_invoices(id),
  customer_name          TEXT NOT NULL DEFAULT '',
  ref_no                 TEXT NOT NULL DEFAULT '',
  total                  NUMERIC(20,4) NOT NULL DEFAULT 0,
  tax_amount             NUMERIC(20,4) NOT NULL DEFAULT 0,
  refund_bank_account_id UUID REFERENCES bank_accounts(id),
  journal_id             UUID REFERENCES journals(id),
  status                 TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo                   TEXT NOT NULL DEFAULT '',
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS sales_return_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  return_id   UUID NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_returns (
  id                     UUID PRIMARY KEY,
  company_id             UUID NOT NULL REFERENCES companies(id),
  number                 TEXT NOT NULL,
  date                   DATE NOT NULL,
  invoice_id             UUID NOT NULL REFERENCES purchase_invoices(id),
  supplier_name          TEXT NOT NULL DEFAULT '',
  ref_no                 TEXT NOT NULL DEFAULT '',
  total                  NUMERIC(20,4) NOT NULL DEFAULT 0,
  tax_amount             NUMERIC(20,4) NOT NULL DEFAULT 0,
  refund_bank_account_id UUID REFERENCES bank_accounts(id),
  journal_id             UUID REFERENCES journals(id),
  status                 TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo                   TEXT NOT NULL DEFAULT '',
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS purchase_return_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  return_id   UUID NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sales_down_payments_company ON sales_down_payments(company_id);
CREATE INDEX IF NOT EXISTS idx_purchase_down_payments_company ON purchase_down_payments(company_id);
CREATE INDEX IF NOT EXISTS idx_dp_applications_company ON down_payment_applications(company_id);
CREATE INDEX IF NOT EXISTS idx_dp_applications_dp ON down_payment_applications(down_payment_id);
CREATE INDEX IF NOT EXISTS idx_dp_applications_invoice ON down_payment_applications(invoice_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_company ON sales_returns(company_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_invoice ON sales_returns(invoice_id);
CREATE INDEX IF NOT EXISTS idx_sales_return_lines_return ON sales_return_lines(return_id);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_company ON purchase_returns(company_id);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_invoice ON purchase_returns(invoice_id);
CREATE INDEX IF NOT EXISTS idx_purchase_return_lines_return ON purchase_return_lines(return_id);
