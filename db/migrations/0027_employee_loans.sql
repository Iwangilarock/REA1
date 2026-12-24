-- F25.2: Pinjaman Karyawan (employee loans + payments)
INSERT INTO accounts (id, company_id, code, name, type, normal)
SELECT gen_random_uuid(), c.id, '1170', 'Piutang Karyawan', 'ASSET', 'DEBIT' FROM companies c
ON CONFLICT (company_id, code) DO NOTHING;

CREATE TABLE IF NOT EXISTS employee_loans (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         UUID NOT NULL REFERENCES companies(id),
  number             TEXT NOT NULL,
  date               DATE NOT NULL,
  employee_id        UUID NOT NULL REFERENCES employees(id),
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

CREATE TABLE IF NOT EXISTS employee_loan_payments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       UUID NOT NULL REFERENCES companies(id),
  loan_id          UUID NOT NULL REFERENCES employee_loans(id) ON DELETE CASCADE,
  number           TEXT NOT NULL,
  date             DATE NOT NULL,
  amount           NUMERIC(20,4) NOT NULL,
  principal_portion NUMERIC(20,4) NOT NULL DEFAULT 0,
  interest_portion  NUMERIC(20,4) NOT NULL DEFAULT 0,
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  journal_id       UUID NULL,
  memo             TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_employee_loans_company ON employee_loans(company_id);
CREATE INDEX IF NOT EXISTS idx_employee_loan_payments_loan ON employee_loan_payments(loan_id);
