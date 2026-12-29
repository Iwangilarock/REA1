ALTER TABLE pph_final_withholdings ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT '';
ALTER TABLE pph_final_withholdings ADD COLUMN IF NOT EXISTS source_id UUID NULL;
ALTER TABLE pph_final_withholdings ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pph_final_withholdings ADD COLUMN IF NOT EXISTS certificate_number TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_pph_final_withholdings_source ON pph_final_withholdings(company_id, source_type, source_id);

ALTER TABLE purchase_payments ADD COLUMN IF NOT EXISTS pph_final_withholding_id UUID NULL;
