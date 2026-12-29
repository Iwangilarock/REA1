-- F167: Penomoran reset harian (DAILY)
ALTER TABLE numbering_formats DROP CONSTRAINT IF EXISTS numbering_formats_reset_period_check;
ALTER TABLE numbering_formats
  ADD CONSTRAINT numbering_formats_reset_period_check
  CHECK (reset_period IN ('NONE','YEARLY','MONTHLY','DAILY'));
