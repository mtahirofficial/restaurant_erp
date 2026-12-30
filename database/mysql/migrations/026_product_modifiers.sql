-- Minimal additive Product Modifier Catalog (DEF-05).
-- No inventory consumption rules are added for modifiers; existing recipe snapshots remain unchanged.
-- Historical order_item_modifiers rows remain untouched with modifier_id = NULL.

CREATE TABLE modifier_groups (
  id CHAR(36) PRIMARY KEY,
  organization_id CHAR(36) NOT NULL,
  name VARCHAR(191) NOT NULL,
  min_select INTEGER NOT NULL DEFAULT 0 CHECK (min_select >= 0),
  max_select INTEGER NULL,
  is_required TINYINT NOT NULL DEFAULT 0 CHECK (is_required IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, name),
  CHECK (max_select IS NULL OR max_select >= min_select),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT
) ENGINE=InnoDB;

CREATE TABLE modifiers (
  id CHAR(36) PRIMARY KEY,
  organization_id CHAR(36) NOT NULL,
  modifier_group_id CHAR(36) NOT NULL,
  name VARCHAR(191) NOT NULL,
  price_delta_minor BIGINT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (modifier_group_id, name),
  FOREIGN KEY (organization_id, modifier_group_id)
    REFERENCES modifier_groups(organization_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB;

CREATE TABLE product_modifier_groups (
  id CHAR(36) PRIMARY KEY,
  organization_id CHAR(36) NOT NULL,
  product_id CHAR(36) NOT NULL,
  modifier_group_id CHAR(36) NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE (product_id, modifier_group_id),
  FOREIGN KEY (organization_id, product_id)
    REFERENCES products(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, modifier_group_id)
    REFERENCES modifier_groups(organization_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB;

CREATE INDEX idx_modifiers_group_status ON modifiers(organization_id, modifier_group_id, status, sort_order);
CREATE INDEX idx_product_modifier_groups_product ON product_modifier_groups(organization_id, product_id, sort_order);

ALTER TABLE order_item_modifiers
  ADD COLUMN modifier_id CHAR(36) NULL,
  ADD CONSTRAINT fk_order_item_modifiers_modifier
    FOREIGN KEY (organization_id, modifier_id)
    REFERENCES modifiers(organization_id, id) ON DELETE RESTRICT;
