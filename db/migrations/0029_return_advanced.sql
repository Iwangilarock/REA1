-- F25.4: advanced returns (exchange, cross-invoice credit), down payment refunds

ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS exchange_total NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS exchange_tax_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS settlement_type TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS settlement_amount NUMERIC(20,4) NOT NULL DEFAULT 0;

ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS exchange_total NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS exchange_tax_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS settlement_type TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS settlement_amount NUMERIC(20,4) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS sales_return_exchange_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  return_id   UUID NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_return_exchange_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  return_id   UUID NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS return_applications (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  kind        TEXT NOT NULL CHECK (kind IN ('SALES','PURCHASE')),
  return_id   UUID NOT NULL,
  invoice_id  UUID NOT NULL,
  date        DATE NOT NULL,
  amount      NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  journal_id  UUID REFERENCES journals(id),
  status      TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS down_payment_refunds (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  kind            TEXT NOT NULL CHECK (kind IN ('SALES','PURCHASE')),
  down_payment_id UUID NOT NULL,
  number          TEXT NOT NULL,
  date            DATE NOT NULL,
  amount          NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  bank_account_id UUID REFERENCES bank_accounts(id),
  journal_id      UUID REFERENCES journals(id),
  status          TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo            TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
