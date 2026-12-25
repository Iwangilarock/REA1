-- F28: Desain Cetakan (print templates) + Syarat Pengiriman / FOB

CREATE TABLE IF NOT EXISTS print_templates (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  doc_type TEXT NOT NULL CHECK (doc_type IN ('SALES_INVOICE','SALES_ORDER','DELIVERY','PURCHASE_INVOICE','PURCHASE_ORDER')),
  name TEXT NOT NULL,
  header_text TEXT NOT NULL DEFAULT '',
  footer_text TEXT NOT NULL DEFAULT '',
  paper_size TEXT NOT NULL DEFAULT 'A4' CHECK (paper_size IN ('A4','A5','LETTER')),
  copy_count INT NOT NULL DEFAULT 1 CHECK (copy_count BETWEEN 1 AND 5),
  show_tax BOOLEAN NOT NULL DEFAULT true,
  show_signature BOOLEAN NOT NULL DEFAULT true,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, doc_type, name)
);

CREATE TABLE IF NOT EXISTS delivery_terms (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

ALTER TABLE sales_orders
  ADD COLUMN IF NOT EXISTS delivery_term_id UUID REFERENCES delivery_terms(id),
  ADD COLUMN IF NOT EXISTS fob TEXT NOT NULL DEFAULT '';

ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS delivery_term_id UUID REFERENCES delivery_terms(id),
  ADD COLUMN IF NOT EXISTS fob TEXT NOT NULL DEFAULT '';
