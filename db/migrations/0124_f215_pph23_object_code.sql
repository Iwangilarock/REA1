-- F215: kode objek pajak PPh 23 (format XX-XXX-XX, mis. 24-104-01)
ALTER TABLE pph23_withholdings ADD COLUMN IF NOT EXISTS tax_object_code TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_pph23_withholdings_object_code ON pph23_withholdings(company_id, tax_object_code);
