-- F38: SmartLink Tax (e-Faktur / e-Bupot / SPT) dan SmartLink e-Banking real-time.
CREATE TABLE IF NOT EXISTS smartlink_connectors (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  kind TEXT NOT NULL,                 -- TAX_EFAKTUR | TAX_BUPOT | TAX_SPT | EBANKING
  provider TEXT NOT NULL DEFAULT '',
  endpoint TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  bank_account_id UUID,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_sync_at TIMESTAMPTZ,
  last_status TEXT NOT NULL DEFAULT 'NEW',
  last_error TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS smartlink_connectors_company_idx ON smartlink_connectors (company_id, kind);

CREATE TABLE IF NOT EXISTS smartlink_jobs (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  connector_id UUID,
  kind TEXT NOT NULL,                 -- EFAKTUR | BUPOT | SPT_PPN | SPT_PPH21
  period TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'DRAFT',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  response TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS smartlink_jobs_company_idx ON smartlink_jobs (company_id, kind);
