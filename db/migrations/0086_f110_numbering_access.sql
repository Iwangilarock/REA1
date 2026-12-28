-- F110: akses pengguna per format penomoran
ALTER TABLE numbering_formats
  ADD COLUMN IF NOT EXISTS allowed_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
