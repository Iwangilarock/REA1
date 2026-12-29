-- F199: anggaran per dimensi (cabang/departemen/proyek) + perbandingan anggaran vs realisasi per dimensi
ALTER TABLE budgets ADD COLUMN IF NOT EXISTS dimension_type TEXT;
ALTER TABLE budgets ADD COLUMN IF NOT EXISTS dimension_id UUID;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'budgets_company_id_account_id_period_key') THEN
    ALTER TABLE budgets DROP CONSTRAINT budgets_company_id_account_id_period_key;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_budgets_account_period_dimension
  ON budgets (company_id, account_id, period, COALESCE(dimension_type, ''), COALESCE(dimension_id, '00000000-0000-0000-0000-000000000000'::uuid));

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'budgets_dimension_pair_chk') THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_dimension_pair_chk
      CHECK ((dimension_type IS NULL) = (dimension_id IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'budgets_dimension_type_chk') THEN
    ALTER TABLE budgets ADD CONSTRAINT budgets_dimension_type_chk
      CHECK (dimension_type IS NULL OR dimension_type IN ('branch', 'department', 'project'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_budgets_dimension ON budgets(company_id, dimension_type, dimension_id, period);
