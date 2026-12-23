CREATE TABLE IF NOT EXISTS bank_accounts (
  id             UUID PRIMARY KEY,
  company_id     UUID NOT NULL REFERENCES companies(id),
  name           TEXT NOT NULL,
  account_id     UUID NOT NULL REFERENCES accounts(id),
  kind           TEXT NOT NULL CHECK (kind IN ('CASH','BANK')),
  account_number TEXT,
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);

CREATE TABLE IF NOT EXISTS cash_transactions (
  id                 UUID PRIMARY KEY,
  company_id         UUID NOT NULL REFERENCES companies(id),
  bank_account_id    UUID NOT NULL REFERENCES bank_accounts(id),
  type               TEXT NOT NULL CHECK (type IN ('RECEIPT','PAYMENT','TRANSFER')),
  date               DATE NOT NULL,
  amount             NUMERIC(20,4) NOT NULL,
  contra_account_id  UUID REFERENCES accounts(id),
  to_bank_account_id UUID REFERENCES bank_accounts(id),
  memo               TEXT NOT NULL DEFAULT '',
  ref                TEXT,
  journal_id         UUID NOT NULL REFERENCES journals(id),
  status             TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  reconciled_at      TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bank_reconciliations (
  id                UUID PRIMARY KEY,
  company_id        UUID NOT NULL REFERENCES companies(id),
  bank_account_id   UUID NOT NULL REFERENCES bank_accounts(id),
  statement_date    DATE NOT NULL,
  statement_balance NUMERIC(20,4) NOT NULL,
  book_balance      NUMERIC(20,4) NOT NULL,
  difference        NUMERIC(20,4) NOT NULL,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_bank_accounts_company ON bank_accounts(company_id);
CREATE INDEX IF NOT EXISTS idx_cash_transactions_company ON cash_transactions(company_id);
CREATE INDEX IF NOT EXISTS idx_cash_transactions_bank ON cash_transactions(bank_account_id);
CREATE INDEX IF NOT EXISTS idx_bank_reconciliations_company ON bank_reconciliations(company_id);
