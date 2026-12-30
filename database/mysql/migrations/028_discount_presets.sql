-- Additive migration: reusable organization-scoped discount presets.
-- Orders and customer invoices remain immutable and continue storing final discount_minor snapshots.
CREATE TABLE discount_presets (
  id CHAR(36) PRIMARY KEY,
  organization_id CHAR(36) NOT NULL,
  code VARCHAR(64) NOT NULL,
  name VARCHAR(191) NOT NULL,
  discount_type VARCHAR(16) NOT NULL CHECK (discount_type IN ('fixed', 'percent')),
  value BIGINT NOT NULL CHECK (value > 0),
  max_discount_minor BIGINT NULL CHECK (max_discount_minor IS NULL OR max_discount_minor > 0),
  is_active TINYINT NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, code),
  CHECK (discount_type <> 'percent' OR value <= 10000),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT
) ENGINE=InnoDB;

CREATE INDEX idx_discount_presets_org_active ON discount_presets(organization_id, is_active, name);
