CREATE TABLE IF NOT EXISTS currencies (
  code   TEXT PRIMARY KEY,
  name   TEXT NOT NULL,
  symbol TEXT NOT NULL DEFAULT ''
);

INSERT INTO currencies (code, name, symbol) VALUES
  ('IDR', 'Rupiah', 'Rp'),
  ('USD', 'US Dollar', '$'),
  ('CNY', 'Chinese Yuan', '¥')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS fx_rates (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  date          DATE NOT NULL,
  rate          NUMERIC(20,4) NOT NULL CHECK (rate > 0),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, currency_code, date)
);

CREATE TABLE IF NOT EXISTS fx_accounts (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  currency_code   TEXT NOT NULL REFERENCES currencies(code) CHECK (currency_code <> 'IDR'),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, bank_account_id),
  UNIQUE (company_id, id)
);

CREATE TABLE IF NOT EXISTS fx_transactions (
  id                UUID PRIMARY KEY,
  company_id        UUID NOT NULL REFERENCES companies(id),
  number            TEXT NOT NULL,
  fx_account_id     UUID NOT NULL REFERENCES fx_accounts(id),
  date              DATE NOT NULL,
  type              TEXT NOT NULL CHECK (type IN ('IN','OUT')),
  qty               NUMERIC(20,4) NOT NULL,
  rate              NUMERIC(20,4) NOT NULL,
  amount            NUMERIC(20,4) NOT NULL,
  counter_account_id UUID NOT NULL REFERENCES accounts(id),
  journal_id        UUID NOT NULL REFERENCES journals(id),
  status            TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo              TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS fx_revaluations (
  id         UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  number     TEXT NOT NULL,
  date       DATE NOT NULL,
  status     TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  journal_id UUID REFERENCES journals(id),
  memo       TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS fx_revaluation_lines (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  revaluation_id UUID NOT NULL REFERENCES fx_revaluations(id) ON DELETE CASCADE,
  fx_account_id UUID NOT NULL REFERENCES fx_accounts(id),
  currency_code TEXT NOT NULL,
  qty           NUMERIC(20,4) NOT NULL,
  rate          NUMERIC(20,4) NOT NULL,
  book_value    NUMERIC(20,4) NOT NULL,
  revalued_value NUMERIC(20,4) NOT NULL,
  diff          NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS marketplace_payouts (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  date            DATE NOT NULL,
  channel         TEXT NOT NULL,
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  gross_amount    NUMERIC(20,4) NOT NULL,
  fee_amount      NUMERIC(20,4) NOT NULL DEFAULT 0,
  net_amount      NUMERIC(20,4) NOT NULL,
  journal_id      UUID NOT NULL REFERENCES journals(id),
  status          TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo            TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_fx_rates_company ON fx_rates(company_id);
CREATE INDEX IF NOT EXISTS idx_fx_accounts_company ON fx_accounts(company_id);
CREATE INDEX IF NOT EXISTS idx_fx_transactions_company ON fx_transactions(company_id);
CREATE INDEX IF NOT EXISTS idx_fx_revaluations_company ON fx_revaluations(company_id);
CREATE INDEX IF NOT EXISTS idx_fx_revaluation_lines_company ON fx_revaluation_lines(company_id);
CREATE INDEX IF NOT EXISTS idx_marketplace_payouts_company ON marketplace_payouts(company_id);
