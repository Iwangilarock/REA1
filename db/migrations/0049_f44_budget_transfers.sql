-- F44: Transfer anggaran antar akun beban dalam satu periode
CREATE TABLE IF NOT EXISTS budget_transfers (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  period          TEXT NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  from_account_id UUID NOT NULL REFERENCES accounts(id),
  to_account_id   UUID NOT NULL REFERENCES accounts(id),
  amount          NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  memo            TEXT NOT NULL DEFAULT '',
  created_by      UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX IF NOT EXISTS budget_transfers_company_idx ON budget_transfers(company_id, period);
