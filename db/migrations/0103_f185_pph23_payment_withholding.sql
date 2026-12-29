ALTER TABLE purchase_payments ADD COLUMN IF NOT EXISTS withholding_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_payments ADD COLUMN IF NOT EXISTS withholding_number TEXT NOT NULL DEFAULT '';
ALTER TABLE purchase_payments ADD COLUMN IF NOT EXISTS pph23_withholding_id UUID NULL;

ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS pph23_withholding_id UUID NULL;

ALTER TABLE pph23_withholdings ADD COLUMN IF NOT EXISTS certificate_number TEXT NOT NULL DEFAULT '';
ALTER TABLE pph23_withholdings ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT '';
ALTER TABLE pph23_withholdings ADD COLUMN IF NOT EXISTS source_id UUID NULL;
ALTER TABLE pph23_withholdings ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_pph23_withholdings_source ON pph23_withholdings(company_id, source_type, source_id);
