-- F138: undangan pengguna via nomor HP (tautan WhatsApp)
ALTER TABLE user_invitations ALTER COLUMN email DROP NOT NULL;
ALTER TABLE user_invitations ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_user_invitations_phone ON user_invitations (company_id, phone);
