-- Additive SQLite migration: align Desktop with product kitchen print toggle (default OFF)
-- and organization discount presets.
ALTER TABLE products
  ADD COLUMN kitchen_print_enabled INTEGER NOT NULL DEFAULT 0 CHECK (kitchen_print_enabled IN (0, 1));

CREATE TABLE IF NOT EXISTS discount_presets (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('fixed', 'percent')),
  value INTEGER NOT NULL CHECK (value > 0),
  max_discount_minor INTEGER NULL CHECK (max_discount_minor IS NULL OR max_discount_minor > 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, code),
  CHECK (discount_type <> 'percent' OR value <= 10000),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_discount_presets_org_active
  ON discount_presets(organization_id, is_active, name);
