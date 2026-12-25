-- F29: Diskon penjualan, harga bertingkat penjualan/pembelian, salesman & komisi,
--      biaya tambahan (landed cost) & pembulatan pembelian

CREATE TABLE IF NOT EXISTS item_price_tiers (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  item_id UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tier_type TEXT NOT NULL DEFAULT 'SALES' CHECK (tier_type IN ('SALES','PURCHASE')),
  min_qty NUMERIC(20,4) NOT NULL CHECK (min_qty > 0),
  unit_price NUMERIC(20,4) NOT NULL CHECK (unit_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, item_id, tier_type, min_qty)
);

CREATE TABLE IF NOT EXISTS salespersons (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  commission_percent NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (commission_percent >= 0 AND commission_percent <= 100),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

ALTER TABLE sales_order_lines
  ADD COLUMN IF NOT EXISTS discount NUMERIC(20,4) NOT NULL DEFAULT 0;

ALTER TABLE sales_orders
  ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(20,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS salesperson_id UUID REFERENCES salespersons(id);

ALTER TABLE sales_invoice_lines
  ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES items(id),
  ADD COLUMN IF NOT EXISTS discount NUMERIC(20,4) NOT NULL DEFAULT 0;

ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(20,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS salesperson_id UUID REFERENCES salespersons(id);

ALTER TABLE purchase_invoice_lines
  ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES items(id);

ALTER TABLE purchase_invoices
  ADD COLUMN IF NOT EXISTS extra_costs JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS extra_cost_total NUMERIC(20,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rounding_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
