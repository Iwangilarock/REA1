ALTER TABLE approval_settings
  ADD COLUMN IF NOT EXISTS entity_types JSONB NOT NULL DEFAULT '["journal"]'::jsonb;
