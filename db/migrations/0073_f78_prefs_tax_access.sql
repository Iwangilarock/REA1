-- F78: data pajak perusahaan lengkap, preferensi piutang/komisi/format, dan batas jam akses
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS is_pkp BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS pkp_registration_date DATE;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS pkp_number TEXT NOT NULL DEFAULT '';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS klu_code TEXT NOT NULL DEFAULT '';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS nitku TEXT NOT NULL DEFAULT '';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS tax_address TEXT NOT NULL DEFAULT '';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS dpp_factor TEXT NOT NULL DEFAULT '1';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS default_receivable_aging_days INTEGER NOT NULL DEFAULT 30;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS default_inventory_aging_days INTEGER NOT NULL DEFAULT 30;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS commission_base TEXT NOT NULL DEFAULT 'INVOICE';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS decimal_format TEXT NOT NULL DEFAULT 'ID';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS aging_base TEXT NOT NULL DEFAULT 'INVOICE_DATE';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS access_hours_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS access_hours_start TEXT NOT NULL DEFAULT '08:00';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS access_hours_end TEXT NOT NULL DEFAULT '17:00';

ALTER TABLE access_groups ADD COLUMN IF NOT EXISTS access_hours_enabled BOOLEAN;
ALTER TABLE access_groups ADD COLUMN IF NOT EXISTS access_hours_start TEXT;
ALTER TABLE access_groups ADD COLUMN IF NOT EXISTS access_hours_end TEXT;

ALTER TABLE items ADD COLUMN IF NOT EXISTS last_purchase_price NUMERIC(20,4);
