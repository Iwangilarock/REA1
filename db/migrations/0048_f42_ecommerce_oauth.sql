-- F42: SmartLink E-Commerce OAuth connectors (Shopee, Tokopedia, Lazada)
CREATE TABLE IF NOT EXISTS ecommerce_connectors (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  channel TEXT NOT NULL,
  shop_name TEXT NOT NULL DEFAULT '',
  shop_id TEXT NOT NULL DEFAULT '',
  client_id TEXT NOT NULL DEFAULT '',
  client_secret TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL DEFAULT '',
  api_base TEXT NOT NULL DEFAULT '',
  access_token TEXT NOT NULL DEFAULT '',
  refresh_token TEXT NOT NULL DEFAULT '',
  token_expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_sync_at TIMESTAMPTZ,
  last_status TEXT NOT NULL DEFAULT 'NEW',
  last_error TEXT NOT NULL DEFAULT '',
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ecommerce_connectors_company_idx ON ecommerce_connectors (company_id, channel);

CREATE TABLE IF NOT EXISTS ecommerce_oauth_states (
  state TEXT PRIMARY KEY,
  company_id UUID NOT NULL,
  connector_id UUID NOT NULL REFERENCES ecommerce_connectors(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ecommerce_oauth_states_connector_idx ON ecommerce_oauth_states (connector_id);
