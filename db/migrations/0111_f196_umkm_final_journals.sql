-- F196: jurnal akrual & setor PPh Final UMKM 0,5% per masa pajak
CREATE TABLE IF NOT EXISTS umkm_final_tax_journals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  period TEXT NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  type TEXT NOT NULL CHECK (type IN ('ACCRUAL','PAYMENT')),
  amount NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  journal_id UUID NOT NULL REFERENCES journals(id),
  expense_account_id UUID NULL REFERENCES accounts(id),
  payable_account_id UUID NULL REFERENCES accounts(id),
  bank_account_id UUID NULL REFERENCES bank_accounts(id),
  note TEXT NOT NULL DEFAULT '',
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, period, type)
);

CREATE INDEX IF NOT EXISTS idx_umkm_final_tax_journals_company ON umkm_final_tax_journals(company_id, period);
