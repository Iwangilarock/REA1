ALTER TABLE boms ADD COLUMN IF NOT EXISTS standard_cost NUMERIC(20,4);

ALTER TABLE cost_allocations ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'OVERHEAD';
ALTER TABLE cost_allocations ADD COLUMN IF NOT EXISTS vendor_name TEXT NOT NULL DEFAULT '';

ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS due_date DATE;

CREATE INDEX IF NOT EXISTS idx_cost_allocations_company_kind ON cost_allocations(company_id, kind);
CREATE INDEX IF NOT EXISTS idx_work_orders_company_due ON work_orders(company_id, due_date);
