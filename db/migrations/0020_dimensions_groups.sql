CREATE TABLE IF NOT EXISTS branches (
  id         UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL DEFAULT '',
  address    TEXT NOT NULL DEFAULT '',
  is_active  BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_branches_company ON branches(company_id);

CREATE TABLE IF NOT EXISTS departments (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  parent_id   UUID REFERENCES departments(id),
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_departments_company ON departments(company_id);

CREATE TABLE IF NOT EXISTS projects (
  id             UUID PRIMARY KEY,
  company_id     UUID NOT NULL REFERENCES companies(id),
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  parent_id      UUID REFERENCES projects(id),
  contract_no    TEXT NOT NULL DEFAULT '',
  contact_name   TEXT NOT NULL DEFAULT '',
  manager_name   TEXT NOT NULL DEFAULT '',
  start_date     DATE NULL,
  end_date       DATE NULL,
  completion_pct NUMERIC(20,4) NOT NULL DEFAULT 0,
  customer_name  TEXT NOT NULL DEFAULT '',
  address        TEXT NOT NULL DEFAULT '',
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_projects_company ON projects(company_id);

ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS branch_id UUID;
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS department_id UUID;
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS project_id UUID;
CREATE INDEX IF NOT EXISTS idx_journal_lines_branch ON journal_lines(branch_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_department ON journal_lines(department_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_project ON journal_lines(project_id);

CREATE TABLE IF NOT EXISTS access_groups (
  id                UUID PRIMARY KEY,
  company_id        UUID NOT NULL REFERENCES companies(id),
  name              TEXT NOT NULL,
  allow_over_budget BOOLEAN NOT NULL DEFAULT false,
  is_active         BOOLEAN NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_access_groups_company ON access_groups(company_id);

CREATE TABLE IF NOT EXISTS group_permissions (
  id         UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  group_id   UUID NOT NULL REFERENCES access_groups(id) ON DELETE CASCADE,
  permission TEXT NOT NULL,
  allowed    BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (company_id, group_id, permission)
);
CREATE INDEX IF NOT EXISTS idx_group_permissions_group ON group_permissions(group_id);

CREATE TABLE IF NOT EXISTS user_groups (
  company_id UUID NOT NULL REFERENCES companies(id),
  user_id    UUID NOT NULL REFERENCES users(id),
  group_id   UUID NOT NULL REFERENCES access_groups(id),
  PRIMARY KEY (company_id, user_id, group_id)
);

CREATE TABLE IF NOT EXISTS user_branches (
  company_id UUID NOT NULL REFERENCES companies(id),
  user_id    UUID NOT NULL REFERENCES users(id),
  branch_id  UUID NOT NULL REFERENCES branches(id),
  PRIMARY KEY (company_id, user_id, branch_id)
);

CREATE TABLE IF NOT EXISTS approval_settings (
  company_id UUID PRIMARY KEY REFERENCES companies(id),
  enabled    BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id                 UUID PRIMARY KEY,
  company_id         UUID NOT NULL REFERENCES companies(id),
  entity_type        TEXT NOT NULL,
  entity_id          TEXT NULL,
  payload            JSONB NOT NULL DEFAULT '{}'::jsonb,
  status             TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  requested_by       UUID REFERENCES users(id),
  requested_by_email TEXT NOT NULL DEFAULT '',
  decided_by         UUID REFERENCES users(id),
  decided_by_email   TEXT NULL,
  decided_at        TIMESTAMPTZ NULL,
  decision_note      TEXT NOT NULL DEFAULT '',
  journal_id         UUID NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_approval_requests_company ON approval_requests(company_id);

ALTER TABLE memberships ADD COLUMN IF NOT EXISTS group_id UUID;

ALTER TABLE memberships DROP CONSTRAINT IF EXISTS memberships_role_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_role_check CHECK (role IN ('OWNER','ADMIN','VIEWER','OPERATOR'));
