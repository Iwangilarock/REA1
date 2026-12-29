-- F208: template email faktur pajak (subjek + isi kustom dengan placeholder)
ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS tax_email_subject TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS tax_email_body TEXT NOT NULL DEFAULT '';
