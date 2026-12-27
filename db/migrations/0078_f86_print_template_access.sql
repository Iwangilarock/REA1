-- F86: akses pengguna per desain cetakan (array kosong = semua pengguna)
ALTER TABLE print_templates ADD COLUMN IF NOT EXISTS allowed_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
