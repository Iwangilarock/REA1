-- F54: e-Bupot PPh 21/26 non-pegawai (bukti potong selain payroll)
DO $$
DECLARE cname TEXT;
BEGIN
  FOR cname IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
     WHERE rel.relname = 'taxes'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) LIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE taxes DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE taxes ADD CONSTRAINT taxes_kind_check
  CHECK (kind IN ('PPN_OUT','PPN_IN','PPH21','PPH23','PPH_FINAL','PPH_15','PPH_22','PPH_24','PPH_4_2','PPH26'));

CREATE TABLE IF NOT EXISTS pph21_withholdings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  number TEXT NOT NULL,
  date DATE NOT NULL,
  tax_kind TEXT NOT NULL CHECK (tax_kind IN ('PPH_21','PPH_26')),
  type TEXT NOT NULL CHECK (type IN ('WITHHELD','RECEIVED')),
  counterpart_name TEXT NOT NULL,
  counterpart_tin TEXT NOT NULL DEFAULT '',
  counterpart_country TEXT NOT NULL DEFAULT 'IDN',
  counterpart_address TEXT NOT NULL DEFAULT '',
  counterpart_dob DATE NULL,
  counterpart_birth_city TEXT NOT NULL DEFAULT '',
  counterpart_passport TEXT NOT NULL DEFAULT '',
  counterpart_kitas TEXT NOT NULL DEFAULT '',
  counterpart_receipt_number TEXT NOT NULL DEFAULT '',
  status_tax_exemption TEXT NOT NULL DEFAULT '',
  tax_certificate TEXT NOT NULL DEFAULT 'N/A',
  tax_object_code TEXT NOT NULL,
  tax_object TEXT NOT NULL DEFAULT '',
  gross_amount NUMERIC(20,4) NOT NULL,
  deemed NUMERIC(8,4) NOT NULL DEFAULT 100,
  rate NUMERIC(8,4) NOT NULL,
  amount NUMERIC(20,4) NOT NULL,
  document_type TEXT NOT NULL DEFAULT 'CommercialInvoice',
  document_number TEXT NOT NULL DEFAULT '',
  document_date DATE NULL,
  contact_id UUID NULL,
  expense_account_id UUID NULL,
  revenue_account_id UUID NULL,
  bank_account_id UUID NOT NULL,
  journal_id UUID NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  void_journal_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_pph21_withholdings_company ON pph21_withholdings(company_id);
CREATE INDEX IF NOT EXISTS idx_pph21_withholdings_date ON pph21_withholdings(company_id, date);
