-- F224: Biaya Lainnya pada faktur penjualan + alokasi ke PPN Keluaran.
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS other_cost_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS other_cost_tax_allocated NUMERIC(20,4) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS sales_invoice_other_costs (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES sales_invoices(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES accounts(id),
  description TEXT NOT NULL DEFAULT '',
  amount NUMERIC(20,4) NOT NULL DEFAULT 0,
  allocate_to_tax BOOLEAN NOT NULL DEFAULT false,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_si_other_costs_invoice ON sales_invoice_other_costs(invoice_id);
