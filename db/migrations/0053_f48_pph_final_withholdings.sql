CREATE TABLE IF NOT EXISTS pph_final_withholdings (
  id                  UUID PRIMARY KEY,
  company_id          UUID NOT NULL REFERENCES companies(id),
  number              TEXT NOT NULL,
  date                DATE NOT NULL,
  tax_kind            TEXT NOT NULL DEFAULT 'PPH_FINAL'
                        CHECK (tax_kind IN ('PPH_FINAL','PPH_4_2','PPH_15','PPH_22','PPH_24')),
  type                TEXT NOT NULL CHECK (type IN ('WITHHELD','RECEIVED')),
  counterpart_name    TEXT NOT NULL,
  contact_id          UUID NULL,
  tax_object          TEXT NOT NULL,
  base_amount         NUMERIC(20,4) NOT NULL,
  rate                NUMERIC(8,4) NOT NULL,
  amount              NUMERIC(20,4) NOT NULL,
  expense_account_id UUID NULL,
  revenue_account_id UUID NULL,
  bank_account_id    UUID NOT NULL,
  journal_id          UUID NOT NULL,
  note                TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  void_journal_id    UUID NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_pph_final_withholdings_company ON pph_final_withholdings(company_id);
CREATE INDEX IF NOT EXISTS idx_pph_final_withholdings_date ON pph_final_withholdings(date);
