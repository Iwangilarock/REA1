CREATE TABLE IF NOT EXISTS bank_statements (
  id                    UUID PRIMARY KEY,
  company_id            UUID NOT NULL REFERENCES companies(id),
  bank_account_id       UUID NOT NULL REFERENCES bank_accounts(id),
  date                  DATE NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  amount                NUMERIC(20,4) NOT NULL,
  balance               NUMERIC(20,4),
  ref                   TEXT,
  status                TEXT NOT NULL DEFAULT 'UNMATCHED' CHECK (status IN ('UNMATCHED','MATCHED')),
  matched_transaction_id UUID REFERENCES cash_transactions(id),
  matched_at            TIMESTAMPTZ,
  import_batch          UUID,
  created_by            UUID REFERENCES users(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_bank_statements_company ON bank_statements(company_id);
CREATE INDEX IF NOT EXISTS idx_bank_statements_bank ON bank_statements(bank_account_id);
CREATE INDEX IF NOT EXISTS idx_bank_statements_status ON bank_statements(company_id, status);
