-- F32: Pinjaman Bank (bank loans + installments)
INSERT INTO accounts (id, company_id, code, name, type, normal)
SELECT gen_random_uuid(), c.id, '2120', 'Utang Bank', 'LIABILITY', 'CREDIT' FROM companies c
ON CONFLICT (company_id, code) DO NOTHING;

INSERT INTO accounts (id, company_id, code, name, type, normal)
SELECT gen_random_uuid(), c.id, '6240', 'Beban Bunga Pinjaman', 'EXPENSE', 'DEBIT' FROM companies c
ON CONFLICT (company_id, code) DO NOTHING;

CREATE TABLE IF NOT EXISTS bank_loans (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         UUID NOT NULL REFERENCES companies(id),
  number             TEXT NOT NULL,
  date               DATE NOT NULL,
  bank_name          TEXT NOT NULL,
  contract_no        TEXT NOT NULL DEFAULT '',
  principal          NUMERIC(20,4) NOT NULL,
  interest_rate      NUMERIC(20,4) NOT NULL DEFAULT 0,
  interest_amount    NUMERIC(20,4) NOT NULL DEFAULT 0,
  total_amount       NUMERIC(20,4) NOT NULL,
  installments       INTEGER NOT NULL DEFAULT 1,
  installment_amount NUMERIC(20,4) NOT NULL DEFAULT 0,
  paid_principal     NUMERIC(20,4) NOT NULL DEFAULT 0,
  paid_interest      NUMERIC(20,4) NOT NULL DEFAULT 0,
  bank_account_id    UUID NOT NULL REFERENCES bank_accounts(id),
  journal_id         UUID NULL,
  status             TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAID','VOID')),
  memo               TEXT NOT NULL DEFAULT '',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS bank_loan_payments (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID NOT NULL REFERENCES companies(id),
  loan_id           UUID NOT NULL REFERENCES bank_loans(id) ON DELETE CASCADE,
  number            TEXT NOT NULL,
  date              DATE NOT NULL,
  amount            NUMERIC(20,4) NOT NULL,
  principal_portion NUMERIC(20,4) NOT NULL DEFAULT 0,
  interest_portion  NUMERIC(20,4) NOT NULL DEFAULT 0,
  bank_account_id   UUID NOT NULL REFERENCES bank_accounts(id),
  journal_id        UUID NULL,
  memo              TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_bank_loans_company ON bank_loans(company_id);
CREATE INDEX IF NOT EXISTS idx_bank_loan_payments_loan ON bank_loan_payments(loan_id);
