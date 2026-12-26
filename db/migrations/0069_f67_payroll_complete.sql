-- F67: Pencatatan Gaji lengkap (PPh 21 THR/bonus/Desember, karyawan baru, metode pembayaran gaji).
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS taxable BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS pph_start_date DATE NULL,
  ADD COLUMN IF NOT EXISTS prior_gross NUMERIC(20,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS prior_pph21 NUMERIC(20,4) NOT NULL DEFAULT 0;

ALTER TABLE payrolls
  ADD COLUMN IF NOT EXISTS salary_account_id UUID NULL REFERENCES accounts(id),
  ADD COLUMN IF NOT EXISTS pph21_account_id UUID NULL REFERENCES accounts(id),
  ADD COLUMN IF NOT EXISTS pph21_due_date DATE NULL,
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'BANK',
  ADD COLUMN IF NOT EXISTS paid_date DATE NULL,
  ADD COLUMN IF NOT EXISTS payment_journal_id UUID NULL REFERENCES journals(id);

ALTER TABLE payrolls ALTER COLUMN bank_account_id DROP NOT NULL;
