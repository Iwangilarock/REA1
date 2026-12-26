-- F59: setoran pajak (SSP/PBK/bukti pembayaran pajak lainnya) + Formulir 1721-IV.
-- Setiap setoran memposting jurnal: Dr akun utang pajak / Cr akun bank.
CREATE TABLE IF NOT EXISTS tax_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  number TEXT NOT NULL,
  date DATE NOT NULL,
  tax_kind TEXT NOT NULL CHECK (tax_kind IN ('PPH_21','PPH_26','PPH_23','PPH_FINAL','PPN','PPH_15','PPH_22','PPH_24','PPH_4_2')),
  period TEXT NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  payment_type TEXT NOT NULL DEFAULT 'SSP' CHECK (payment_type IN ('SSP','PBK','OTHER')),
  amount NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  ntpn TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  journal_id UUID NOT NULL REFERENCES journals(id),
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  void_journal_id UUID NULL REFERENCES journals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_tax_payments_company ON tax_payments(company_id);
CREATE INDEX IF NOT EXISTS idx_tax_payments_period ON tax_payments(company_id, period);
CREATE INDEX IF NOT EXISTS idx_tax_payments_date ON tax_payments(company_id, date);
