-- F79: atribut tambahan rincian transaksi + rancangan formulir + nilai atribut per baris
CREATE TABLE IF NOT EXISTS custom_attributes (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  name TEXT NOT NULL,
  field_type TEXT NOT NULL DEFAULT 'TEXT',
  input_type TEXT NOT NULL DEFAULT 'TEXT',
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);

CREATE TABLE IF NOT EXISTS form_layouts (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  doc_type TEXT NOT NULL,
  attribute_id UUID NOT NULL REFERENCES custom_attributes(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, doc_type, attribute_id)
);

CREATE TABLE IF NOT EXISTS custom_attribute_values (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  attribute_id UUID NOT NULL REFERENCES custom_attributes(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL,
  doc_id UUID NOT NULL,
  line_id UUID NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (line_id, attribute_id)
);

CREATE INDEX IF NOT EXISTS idx_custom_attribute_values_doc
  ON custom_attribute_values (company_id, doc_type, doc_id);
CREATE INDEX IF NOT EXISTS idx_form_layouts_doc
  ON form_layouts (company_id, doc_type);
