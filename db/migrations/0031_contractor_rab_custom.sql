-- F26.4: RAB kustom (formula volume + komponen biaya per item), penandaan proyek di faktur penjualan
ALTER TABLE contractor_rab_items ADD COLUMN IF NOT EXISTS formula TEXT NOT NULL DEFAULT '';
ALTER TABLE contractor_rab_items ADD COLUMN IF NOT EXISTS material_cost NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE contractor_rab_items ADD COLUMN IF NOT EXISTS labor_cost NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE contractor_rab_items ADD COLUMN IF NOT EXISTS overhead_cost NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS project_id UUID NULL;
CREATE INDEX IF NOT EXISTS idx_sales_invoices_project ON sales_invoices(project_id);
