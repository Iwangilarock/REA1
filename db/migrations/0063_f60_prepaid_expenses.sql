-- F60: Sewa Dibayar Dimuka & Renovasi/Pembangunan — biaya dibayar dimuka + amortisasi bulanan
INSERT INTO accounts (id, company_id, code, name, type, normal)
SELECT gen_random_uuid(), c.id, '1540', 'Sewa Dibayar Dimuka', 'ASSET', 'DEBIT'
  FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = '1540');

INSERT INTO accounts (id, company_id, code, name, type, normal)
SELECT gen_random_uuid(), c.id, '1550', 'Renovasi Bangunan', 'ASSET', 'DEBIT'
  FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = '1550');

CREATE TABLE IF NOT EXISTS prepaid_expenses (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  number TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('RENT', 'RENOVATION')),
  name TEXT NOT NULL,
  start_date DATE NOT NULL,
  months INTEGER NOT NULL CHECK (months > 0),
  total NUMERIC(20,4) NOT NULL CHECK (total > 0),
  monthly_amount NUMERIC(20,4) NOT NULL CHECK (monthly_amount > 0),
  prepaid_account_id UUID NOT NULL REFERENCES accounts(id),
  expense_account_id UUID NOT NULL REFERENCES accounts(id),
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  journal_id UUID NOT NULL REFERENCES journals(id),
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOID')),
  void_journal_id UUID REFERENCES journals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_prepaid_expenses_company ON prepaid_expenses(company_id);

CREATE TABLE IF NOT EXISTS prepaid_amortizations (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  prepaid_id UUID NOT NULL REFERENCES prepaid_expenses(id),
  period TEXT NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  seq INTEGER NOT NULL CHECK (seq > 0),
  date DATE NOT NULL,
  amount NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  journal_id UUID NOT NULL REFERENCES journals(id),
  status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'VOID')),
  void_journal_id UUID REFERENCES journals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_prepaid_amortizations_posted
  ON prepaid_amortizations(company_id, prepaid_id, period) WHERE status = 'POSTED';
CREATE INDEX IF NOT EXISTS idx_prepaid_amortizations_prepaid
  ON prepaid_amortizations(company_id, prepaid_id, period);
CREATE INDEX IF NOT EXISTS idx_prepaid_amortizations_period
  ON prepaid_amortizations(company_id, period);
