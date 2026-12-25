-- F45: Template akrual berulang (auto-jurnal beban akrual tiap bulan)
CREATE TABLE IF NOT EXISTS accrual_schedules (
  id                  UUID PRIMARY KEY,
  company_id          UUID NOT NULL REFERENCES companies(id),
  number              TEXT NOT NULL,
  expense_account_id UUID NOT NULL REFERENCES accounts(id),
  payable_account_id UUID NOT NULL REFERENCES accounts(id),
  amount              NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  memo                TEXT NOT NULL DEFAULT '',
  day_of_month       INT NOT NULL DEFAULT 1 CHECK (day_of_month BETWEEN 1 AND 31),
  start_period       TEXT NOT NULL CHECK (start_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  end_period         TEXT CHECK (end_period IS NULL OR end_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  is_active          BOOLEAN NOT NULL DEFAULT true,
  last_generated_period TEXT,
  created_by         UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX IF NOT EXISTS accrual_schedules_company_idx ON accrual_schedules(company_id);
