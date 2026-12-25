-- F41: Checkin tenaga penjual dan Trade Portal (Beta) — katalog, agen/reseller, pesanan B2B.
CREATE TABLE IF NOT EXISTS sales_checkins (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  sales_id UUID,
  sales_name TEXT NOT NULL,
  customer_id UUID,
  customer_name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  contact_name TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  checked_at TIMESTAMPTZ NOT NULL,
  photo_url TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sales_checkins_company ON sales_checkins (company_id, checked_at DESC);

CREATE TABLE IF NOT EXISTS checkin_transactions (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  checkin_id UUID NOT NULL,
  doc_type TEXT NOT NULL DEFAULT 'SALES_ORDER',
  doc_id UUID,
  doc_number TEXT NOT NULL DEFAULT '',
  amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_checkin_transactions_checkin ON checkin_transactions (checkin_id);

CREATE TABLE IF NOT EXISTS trade_portals (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  shop_name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  warehouse_id UUID,
  payment_cash BOOLEAN NOT NULL DEFAULT true,
  payment_tempo BOOLEAN NOT NULL DEFAULT false,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, slug)
);

CREATE TABLE IF NOT EXISTS trade_portal_catalogs (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  portal_id UUID NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_trade_portal_catalogs_portal ON trade_portal_catalogs (portal_id);

CREATE TABLE IF NOT EXISTS trade_portal_products (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  portal_id UUID NOT NULL,
  catalog_id UUID NOT NULL,
  item_id UUID NOT NULL,
  price NUMERIC(20, 4) NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (portal_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_trade_portal_products_portal ON trade_portal_products (portal_id);

CREATE TABLE IF NOT EXISTS trade_portal_agents (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  portal_id UUID NOT NULL,
  contact_id UUID,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  invite_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'INVITED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_trade_portal_agents_portal ON trade_portal_agents (portal_id);

CREATE TABLE IF NOT EXISTS trade_portal_orders (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  portal_id UUID NOT NULL,
  agent_id UUID NOT NULL,
  number TEXT NOT NULL,
  date DATE NOT NULL,
  payment_type TEXT NOT NULL DEFAULT 'CASH',
  status TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
  total NUMERIC(20, 4) NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  payment_proof TEXT NOT NULL DEFAULT '',
  payment_note TEXT NOT NULL DEFAULT '',
  sales_order_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_trade_portal_orders_company ON trade_portal_orders (company_id, date DESC);

CREATE TABLE IF NOT EXISTS trade_portal_order_lines (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  order_id UUID NOT NULL,
  item_id UUID NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  qty NUMERIC(20, 4) NOT NULL DEFAULT 0,
  unit_price NUMERIC(20, 4) NOT NULL DEFAULT 0,
  amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_trade_portal_order_lines_order ON trade_portal_order_lines (order_id);
