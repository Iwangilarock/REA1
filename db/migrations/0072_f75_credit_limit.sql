-- F75: limit kredit pelanggan
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS credit_limit NUMERIC(20,4) NOT NULL DEFAULT 0;
