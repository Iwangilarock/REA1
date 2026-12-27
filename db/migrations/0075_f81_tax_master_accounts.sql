ALTER TABLE taxes ADD COLUMN IF NOT EXISTS sales_account_id UUID REFERENCES accounts(id);
ALTER TABLE taxes ADD COLUMN IF NOT EXISTS purchase_account_id UUID REFERENCES accounts(id);
ALTER TABLE company_settings ALTER COLUMN aging_base SET DEFAULT 'DUE_DATE';
