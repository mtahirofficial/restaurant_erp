ALTER TABLE ingredients
  ADD COLUMN description TEXT NULL,
  ADD COLUMN minimum_stock DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN reorder_level DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN purchase_unit_id CHAR(36) NULL,
  ADD CONSTRAINT fk_ingredients_purchase_unit FOREIGN KEY (organization_id,purchase_unit_id) REFERENCES units(organization_id,id) ON DELETE RESTRICT;
ALTER TABLE recipes ADD COLUMN status VARCHAR(32) NOT NULL DEFAULT 'active';
ALTER TABLE purchase_invoice_items
  ADD COLUMN purchase_quantity DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN purchase_unit_id CHAR(36) NULL,
  ADD COLUMN conversion_factor DECIMAL(20,10) NOT NULL DEFAULT 1,
  ADD CONSTRAINT fk_purchase_invoice_items_purchase_unit FOREIGN KEY (organization_id,purchase_unit_id) REFERENCES units(organization_id,id) ON DELETE RESTRICT;
UPDATE purchase_invoice_items SET purchase_quantity=quantity;
CREATE INDEX idx_ingredients_name ON ingredients(organization_id,name);
CREATE INDEX idx_inventory_location_quantity ON inventory_balances(organization_id,location_id,quantity);
CREATE INDEX idx_stock_movement_history ON stock_movements(organization_id,location_id,ingredient_id,occurred_at);
CREATE INDEX idx_recipe_variant_effective ON recipes(organization_id,product_variant_id,status,effective_at,version);

INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 (UUID(),'inventory.view','View inventory',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'inventory.cost.view','View inventory costs',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'ingredients.view','View ingredients',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'ingredients.create','Create ingredients',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'ingredients.update','Update ingredients',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'ingredients.delete','Deactivate ingredients',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'recipes.view','View recipes',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'recipes.create','Create recipes',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'recipes.update','Update recipes',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'stock.adjust','Adjust stock',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'stock.wastage.create','Record stock wastage',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'stock.count.create','Create inventory count',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'stock.count.finalize','Finalize inventory count',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3) FROM roles r JOIN permissions p
 WHERE LOWER(r.name)='owner' AND p.code IN ('inventory.view','inventory.cost.view','ingredients.view','ingredients.create','ingredients.update','ingredients.delete','recipes.view','recipes.create','recipes.update','stock.adjust','stock.wastage.create','stock.count.create','stock.count.finalize');
