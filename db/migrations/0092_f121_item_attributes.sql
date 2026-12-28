-- F121: Atribut tambahan pada master barang & jasa
CREATE TABLE IF NOT EXISTS item_attribute_values (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  item_id      UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  attribute_id UUID NOT NULL REFERENCES custom_attributes(id) ON DELETE CASCADE,
  value        TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (item_id, attribute_id)
);

CREATE INDEX IF NOT EXISTS idx_item_attribute_values_item
  ON item_attribute_values (company_id, item_id);
