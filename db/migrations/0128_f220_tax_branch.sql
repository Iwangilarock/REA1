-- F220: dimensi cabang pada faktur pajak & bukti potong untuk filter laporan pajak
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS branch_id UUID NULL REFERENCES branches(id);
CREATE INDEX IF NOT EXISTS idx_tax_invoices_branch ON tax_invoices(branch_id);

ALTER TABLE pph21_withholdings ADD COLUMN IF NOT EXISTS branch_id UUID NULL REFERENCES branches(id);
CREATE INDEX IF NOT EXISTS idx_pph21_withholdings_branch ON pph21_withholdings(branch_id);

ALTER TABLE pph23_withholdings ADD COLUMN IF NOT EXISTS branch_id UUID NULL REFERENCES branches(id);
CREATE INDEX IF NOT EXISTS idx_pph23_withholdings_branch ON pph23_withholdings(branch_id);

ALTER TABLE pph_final_withholdings ADD COLUMN IF NOT EXISTS branch_id UUID NULL REFERENCES branches(id);
CREATE INDEX IF NOT EXISTS idx_pph_final_withholdings_branch ON pph_final_withholdings(branch_id);
