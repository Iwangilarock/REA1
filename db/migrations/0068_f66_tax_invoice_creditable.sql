-- F66: SPT Masa PPN 1111 (klasifikasi faktur masukan dapat dikreditkan / tidak).
ALTER TABLE tax_invoices
  ADD COLUMN IF NOT EXISTS creditable BOOLEAN NOT NULL DEFAULT true;
