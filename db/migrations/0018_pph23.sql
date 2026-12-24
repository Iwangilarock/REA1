ALTER TABLE payrolls ADD COLUMN IF NOT EXISTS calculation TEXT NOT NULL DEFAULT 'RATE';
ALTER TABLE payrolls ADD COLUMN IF NOT EXISTS pph21_info JSONB NULL;

CREATE TABLE IF NOT EXISTS pph23_withholdings (
  id                 UUID PRIMARY KEY,
  company_id         UUID NOT NULL REFERENCES companies(id),
  number             TEXT NOT NULL,
  date               DATE NOT NULL,
  type               TEXT NOT NULL CHECK (type IN ('WITHHELD','RECEIVED')),
  counterpart_name   TEXT NOT NULL,
  contact_id         UUID NULL,
  tax_object         TEXT NOT NULL,
  base_amount        NUMERIC(20,4) NOT NULL,
  rate               NUMERIC(8,4) NOT NULL,
  amount             NUMERIC(20,4) NOT NULL,
  expense_account_id UUID NULL,
  revenue_account_id UUID NULL,
  bank_account_id    UUID NOT NULL,
  journal_id         UUID NOT NULL,
  note               TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  void_journal_id   UUID NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_pph23_withholdings_company ON pph23_withholdings(company_id);
CREATE INDEX IF NOT EXISTS idx_pph23_withholdings_date ON pph23_withholdings(date);

INSERT INTO accounts (id, company_id, code, name, type, normal)
SELECT gen_random_uuid(), c.id, '1160', 'PPh 23 Dibayar Dimuka', 'ASSET', 'DEBIT'
  FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = '1160');
