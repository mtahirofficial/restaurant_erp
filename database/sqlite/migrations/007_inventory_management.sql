ALTER TABLE ingredients ADD COLUMN description TEXT;
ALTER TABLE ingredients ADD COLUMN minimum_stock_scaled INTEGER NOT NULL DEFAULT 0 CHECK(minimum_stock_scaled>=0);
ALTER TABLE ingredients ADD COLUMN reorder_level_scaled INTEGER NOT NULL DEFAULT 0 CHECK(reorder_level_scaled>=0);
ALTER TABLE ingredients ADD COLUMN purchase_unit_id TEXT REFERENCES units(id) ON DELETE RESTRICT;
ALTER TABLE unit_conversions ADD COLUMN factor_scaled INTEGER NOT NULL DEFAULT 0 CHECK(factor_scaled>=0);
ALTER TABLE recipes ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive'));
ALTER TABLE purchase_invoice_items ADD COLUMN purchase_quantity_scaled INTEGER NOT NULL DEFAULT 0 CHECK(purchase_quantity_scaled>=0);
ALTER TABLE purchase_invoice_items ADD COLUMN purchase_unit_id TEXT REFERENCES units(id) ON DELETE RESTRICT;
ALTER TABLE purchase_invoice_items ADD COLUMN conversion_factor_scaled INTEGER NOT NULL DEFAULT 1000000 CHECK(conversion_factor_scaled>0);
UPDATE purchase_invoice_items SET purchase_quantity_scaled=quantity_scaled;

CREATE INDEX idx_ingredients_name ON ingredients(organization_id,name);
CREATE INDEX idx_inventory_location_qty ON inventory_balances(organization_id,location_id,quantity_scaled);
CREATE INDEX idx_stock_movement_history ON stock_movements(organization_id,location_id,ingredient_id,occurred_at DESC);
CREATE INDEX idx_recipe_variant_effective ON recipes(organization_id,product_variant_id,status,effective_at DESC,version DESC);

DROP VIEW pos_order_requirements;
CREATE VIEW pos_order_requirements AS
SELECT o.id order_id,o.organization_id,o.stock_location_id,oi.id order_item_id,r.id recipe_id,r.version recipe_version,
 ri.ingredient_id,CAST((ri.quantity_scaled*oi.quantity*1000000+r.yield_quantity_scaled/2)/r.yield_quantity_scaled AS INTEGER) quantity_scaled,c.average_cost_scaled unit_cost_scaled,
 u.code unit_code,u.name unit_name
FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id
JOIN product_variants pv ON pv.organization_id=oi.organization_id AND pv.id=oi.product_variant_id
JOIN recipes r ON r.id=(SELECT r2.id FROM recipes r2 WHERE r2.organization_id=o.organization_id
 AND r2.product_variant_id=pv.id AND r2.status='active' AND r2.effective_at<=COALESCE(o.finalized_at,CURRENT_TIMESTAMP)
 ORDER BY r2.effective_at DESC,r2.version DESC LIMIT 1)
JOIN recipe_items ri ON ri.organization_id=r.organization_id AND ri.recipe_id=r.id
JOIN ingredients i ON i.organization_id=ri.organization_id AND i.id=ri.ingredient_id
JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
LEFT JOIN inventory_costs c ON c.organization_id=o.organization_id AND c.location_id=o.stock_location_id AND c.ingredient_id=ri.ingredient_id;

CREATE TABLE inventory_operation_requests (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, location_id TEXT NOT NULL, user_id TEXT NOT NULL,
 operation TEXT NOT NULL CHECK(operation IN ('adjustment','wastage')),
 ingredient_id TEXT NOT NULL, quantity_delta_scaled INTEGER NOT NULL CHECK(quantity_delta_scaled<>0),
 unit_cost_scaled INTEGER, reason TEXT NOT NULL, notes TEXT, occurred_at TEXT NOT NULL,
 FOREIGN KEY(organization_id,location_id) REFERENCES stock_locations(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,ingredient_id) REFERENCES ingredients(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT
);

CREATE TRIGGER validate_inventory_operation BEFORE INSERT ON inventory_operation_requests BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM stock_locations l WHERE l.organization_id=NEW.organization_id AND l.id=NEW.location_id AND l.status='active') THEN RAISE(ABORT,'INVENTORY_LOCATION_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM ingredients i WHERE i.organization_id=NEW.organization_id AND i.id=NEW.ingredient_id AND i.is_active=1) THEN RAISE(ABORT,'INGREDIENT_INVALID') END;
 SELECT CASE WHEN NEW.operation='wastage' AND NEW.quantity_delta_scaled>=0 THEN RAISE(ABORT,'WASTAGE_QUANTITY_INVALID') END;
 SELECT CASE WHEN NEW.operation='adjustment' AND NEW.unit_cost_scaled IS NULL THEN RAISE(ABORT,'ADJUSTMENT_COST_REQUIRED') END;
 SELECT CASE WHEN NEW.operation='adjustment' AND NEW.quantity_delta_scaled<0 AND COALESCE((SELECT quantity_scaled FROM inventory_balances WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0)<abs(NEW.quantity_delta_scaled) THEN RAISE(ABORT,'INSUFFICIENT_STOCK') END;
 SELECT CASE WHEN NEW.operation='wastage' AND COALESCE((SELECT quantity_scaled FROM inventory_balances WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0)<abs(NEW.quantity_delta_scaled) THEN RAISE(ABORT,'INSUFFICIENT_STOCK') END;
END;

CREATE TRIGGER commit_inventory_operation AFTER INSERT ON inventory_operation_requests BEGIN
 INSERT INTO stock_adjustments(id,organization_id,location_id,adjustment_number,reason,status,created_by,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,NEW.location_id,'ADJ-'||substr(NEW.id,1,8),NEW.reason,'finalized',NEW.user_id,NEW.occurred_at,NEW.occurred_at WHERE NEW.operation='adjustment';
 INSERT INTO stock_adjustment_items(id,organization_id,stock_adjustment_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.id,NEW.ingredient_id,NEW.quantity_delta_scaled,
  CASE WHEN NEW.quantity_delta_scaled<0 THEN COALESCE((SELECT average_cost_scaled FROM inventory_costs WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0) ELSE NEW.unit_cost_scaled END,NEW.occurred_at,NEW.occurred_at WHERE NEW.operation='adjustment';
 INSERT INTO stock_wastage(id,organization_id,location_id,wastage_number,reason,status,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,NEW.location_id,'WST-'||substr(NEW.id,1,8),NEW.reason,'finalized',NEW.occurred_at,NEW.occurred_at WHERE NEW.operation='wastage';
 INSERT INTO stock_wastage_items(id,organization_id,stock_wastage_id,ingredient_id,quantity_scaled,unit_cost_scaled,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.id,NEW.ingredient_id,-NEW.quantity_delta_scaled,COALESCE((SELECT average_cost_scaled FROM inventory_costs WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0),NEW.occurred_at,NEW.occurred_at WHERE NEW.operation='wastage';
 INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity_scaled,updated_at)
 VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.location_id,NEW.ingredient_id,0,NEW.occurred_at)
 ON CONFLICT(location_id,ingredient_id) DO NOTHING;
 INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity_scaled,average_cost_scaled,inventory_value_minor,updated_at)
 VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.location_id,NEW.ingredient_id,0,0,0,NEW.occurred_at)
 ON CONFLICT(location_id,ingredient_id) DO NOTHING;
 UPDATE inventory_balances SET quantity_scaled=quantity_scaled+NEW.quantity_delta_scaled,updated_at=NEW.occurred_at
 WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id;
 UPDATE inventory_costs SET
  inventory_value_minor=CASE WHEN NEW.quantity_delta_scaled>0 THEN inventory_value_minor+((NEW.quantity_delta_scaled*NEW.unit_cost_scaled+500000000000)/1000000000000)
    ELSE MAX(0,inventory_value_minor-((abs(NEW.quantity_delta_scaled)*average_cost_scaled+500000000000)/1000000000000)) END,
  quantity_scaled=quantity_scaled+NEW.quantity_delta_scaled,
  average_cost_scaled=CASE WHEN quantity_scaled+NEW.quantity_delta_scaled=0 THEN 0 WHEN NEW.quantity_delta_scaled>0
   THEN CAST((quantity_scaled*average_cost_scaled+NEW.quantity_delta_scaled*NEW.unit_cost_scaled+(quantity_scaled+NEW.quantity_delta_scaled)/2)/(quantity_scaled+NEW.quantity_delta_scaled) AS INTEGER) ELSE average_cost_scaled END,
  updated_at=NEW.occurred_at
 WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id;
 INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,source_type,source_id,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.location_id,NEW.ingredient_id,NEW.quantity_delta_scaled,
  CASE WHEN NEW.operation='wastage' OR NEW.quantity_delta_scaled<0 THEN COALESCE((SELECT unit_cost_scaled FROM stock_adjustment_items WHERE stock_adjustment_id=NEW.id UNION ALL SELECT unit_cost_scaled FROM stock_wastage_items WHERE stock_wastage_id=NEW.id LIMIT 1),NEW.unit_cost_scaled) ELSE NEW.unit_cost_scaled END,
  NEW.operation,NEW.id,NEW.occurred_at,NEW.occurred_at,NEW.occurred_at;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,d.id,'inventory',NEW.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'inventory.'||NEW.operation,
  json_object('operationId',NEW.id,'organizationId',NEW.organization_id,'locationId',NEW.location_id,'ingredientId',NEW.ingredient_id,'quantityDeltaScaled',NEW.quantity_delta_scaled,'reason',NEW.reason,'notes',NEW.notes),
  NEW.occurred_at,NEW.occurred_at,NEW.occurred_at FROM devices d WHERE d.organization_id=NEW.organization_id AND d.branch_id=(SELECT branch_id FROM stock_locations WHERE id=NEW.location_id) AND d.device_type='pos' AND d.status='active' LIMIT 1;
 DELETE FROM inventory_operation_requests WHERE id=NEW.id;
END;

CREATE TABLE inventory_count_finalize_requests (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, count_id TEXT NOT NULL, user_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
 FOREIGN KEY(organization_id,count_id) REFERENCES inventory_counts(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT
);
CREATE TRIGGER validate_inventory_count_finalize BEFORE INSERT ON inventory_count_finalize_requests BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM inventory_counts c WHERE c.organization_id=NEW.organization_id AND c.id=NEW.count_id AND c.status='draft') THEN RAISE(ABORT,'COUNT_NOT_DRAFT') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM inventory_count_items WHERE organization_id=NEW.organization_id AND inventory_count_id=NEW.count_id AND counted_quantity_scaled IS NULL) THEN RAISE(ABORT,'COUNT_ITEMS_MISSING') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM inventory_count_items ci JOIN inventory_counts c ON c.id=ci.inventory_count_id JOIN inventory_balances b ON b.organization_id=ci.organization_id AND b.location_id=c.location_id AND b.ingredient_id=ci.ingredient_id WHERE ci.inventory_count_id=NEW.count_id AND b.quantity_scaled<>ci.expected_quantity_scaled) THEN RAISE(ABORT,'COUNT_STOCK_CHANGED') END;
END;
CREATE TRIGGER commit_inventory_count_finalize AFTER INSERT ON inventory_count_finalize_requests BEGIN
 INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,notes,occurred_at)
 SELECT lower(hex(randomblob(16))),c.organization_id,c.location_id,NEW.user_id,'adjustment',ci.ingredient_id,
  ci.counted_quantity_scaled-ci.expected_quantity_scaled,COALESCE((SELECT average_cost_scaled FROM inventory_costs WHERE organization_id=ci.organization_id AND location_id=c.location_id AND ingredient_id=ci.ingredient_id),0),
  'Physical stock count', 'Count '||c.count_number,NEW.occurred_at
 FROM inventory_counts c JOIN inventory_count_items ci ON ci.organization_id=c.organization_id AND ci.inventory_count_id=c.id
 WHERE c.organization_id=NEW.organization_id AND c.id=NEW.count_id AND ci.counted_quantity_scaled<>ci.expected_quantity_scaled;
 UPDATE inventory_counts SET status='finalized',completed_at=NEW.occurred_at,updated_at=NEW.occurred_at WHERE organization_id=NEW.organization_id AND id=NEW.count_id;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),c.organization_id,d.id,'inventory_count',c.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'inventory_count.finalized',
  json_object('countId',c.id,'locationId',c.location_id,'items',json((SELECT json_group_array(json_object('ingredientId',ci.ingredient_id,'expectedScaled',ci.expected_quantity_scaled,'countedScaled',ci.counted_quantity_scaled)) FROM inventory_count_items ci WHERE ci.inventory_count_id=c.id))),
  NEW.occurred_at,NEW.occurred_at,NEW.occurred_at FROM inventory_counts c JOIN stock_locations l ON l.id=c.location_id JOIN devices d ON d.organization_id=c.organization_id AND d.branch_id=l.branch_id AND d.status='active' AND d.device_type='pos' WHERE c.organization_id=NEW.organization_id AND c.id=NEW.count_id LIMIT 1;
 DELETE FROM inventory_count_finalize_requests WHERE id=NEW.id;
END;

CREATE TRIGGER sync_ingredient_create AFTER INSERT ON ingredients BEGIN
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,d.id,'ingredient',NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'ingredient.created',
  json_object('id',NEW.id,'code',NEW.code,'name',NEW.name,'baseUnitId',NEW.base_unit_id,'purchaseUnitId',NEW.purchase_unit_id,'minimumStockScaled',NEW.minimum_stock_scaled,'reorderLevelScaled',NEW.reorder_level_scaled,'description',NEW.description),NEW.created_at,NEW.created_at,NEW.created_at
 FROM devices d WHERE d.organization_id=NEW.organization_id AND d.status='active' AND d.device_type='pos' ORDER BY d.id LIMIT 1;
END;
CREATE TRIGGER sync_ingredient_update AFTER UPDATE ON ingredients BEGIN
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,d.id,'ingredient',NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'ingredient.updated',
  json_object('id',NEW.id,'code',NEW.code,'name',NEW.name,'baseUnitId',NEW.base_unit_id,'purchaseUnitId',NEW.purchase_unit_id,'minimumStockScaled',NEW.minimum_stock_scaled,'reorderLevelScaled',NEW.reorder_level_scaled,'description',NEW.description,'active',NEW.is_active),NEW.updated_at,NEW.updated_at,NEW.updated_at
 FROM devices d WHERE d.organization_id=NEW.organization_id AND d.status='active' AND d.device_type='pos' ORDER BY d.id LIMIT 1;
END;
CREATE TRIGGER sync_recipe_create AFTER INSERT ON recipes BEGIN
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,d.id,'recipe',NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'recipe.version.created',
  json_object('id',NEW.id,'productVariantId',NEW.product_variant_id,'version',NEW.version,'yieldQuantity',NEW.yield_quantity,'status',NEW.status),NEW.created_at,NEW.created_at,NEW.created_at
 FROM devices d WHERE d.organization_id=NEW.organization_id AND d.status='active' AND d.device_type='pos' ORDER BY d.id LIMIT 1;
END;
CREATE TRIGGER sync_recipe_item_create AFTER INSERT ON recipe_items BEGIN
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,d.id,'recipe',NEW.recipe_id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'recipe.item.created',
  json_object('recipeId',NEW.recipe_id,'ingredientId',NEW.ingredient_id,'quantityScaled',NEW.quantity_scaled),NEW.created_at,NEW.created_at,NEW.created_at
 FROM devices d WHERE d.organization_id=NEW.organization_id AND d.status='active' AND d.device_type='pos' ORDER BY d.id LIMIT 1;
END;

CREATE TABLE recipe_version_write_requests(id TEXT PRIMARY KEY,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),created_at TEXT NOT NULL);
CREATE TRIGGER validate_recipe_version_write BEFORE INSERT ON recipe_version_write_requests BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM product_variants WHERE organization_id=json_extract(NEW.payload_json,'$.organizationId') AND id=json_extract(NEW.payload_json,'$.variantId') AND is_active=1) THEN RAISE(ABORT,'RECIPE_VARIANT_INVALID') END;
 SELECT CASE WHEN json_type(NEW.payload_json,'$.items')<>'array' OR json_array_length(NEW.payload_json,'$.items')=0 THEN RAISE(ABORT,'RECIPE_ITEMS_REQUIRED') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.items') j WHERE json_type(j.value,'$.id')<>'text' OR json_type(j.value,'$.ingredientId')<>'text' OR json_type(j.value,'$.quantityScaled')<>'integer' OR CAST(json_extract(j.value,'$.quantityScaled') AS INTEGER)<=0 OR NOT EXISTS(SELECT 1 FROM ingredients i WHERE i.organization_id=json_extract(NEW.payload_json,'$.organizationId') AND i.id=json_extract(j.value,'$.ingredientId') AND i.is_active=1)) THEN RAISE(ABORT,'RECIPE_ITEM_INVALID') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.items') a JOIN json_each(NEW.payload_json,'$.items') b ON json_extract(a.value,'$.ingredientId')=json_extract(b.value,'$.ingredientId') AND a.key<b.key) THEN RAISE(ABORT,'RECIPE_INGREDIENT_DUPLICATE') END;
END;
CREATE TRIGGER commit_recipe_version_write AFTER INSERT ON recipe_version_write_requests BEGIN
 INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,effective_at,created_at,updated_at,yield_quantity_scaled,status)
 VALUES(json_extract(NEW.payload_json,'$.recipeId'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.variantId'),
  (SELECT COALESCE(MAX(version),0)+1 FROM recipes WHERE organization_id=json_extract(NEW.payload_json,'$.organizationId') AND product_variant_id=json_extract(NEW.payload_json,'$.variantId')),
  '1',NEW.created_at,NEW.created_at,NEW.created_at,1000000,'active');
 INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity_scaled,created_at,updated_at)
 SELECT json_extract(j.value,'$.id'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.recipeId'),json_extract(j.value,'$.ingredientId'),CAST(json_extract(j.value,'$.quantityScaled') AS INTEGER),NEW.created_at,NEW.created_at
 FROM json_each(NEW.payload_json,'$.items') j;
 DELETE FROM recipe_version_write_requests WHERE id=NEW.id;
END;

CREATE TABLE unit_conversion_write_requests(id TEXT PRIMARY KEY,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),created_at TEXT NOT NULL);
CREATE TRIGGER validate_unit_conversion_write BEFORE INSERT ON unit_conversion_write_requests BEGIN
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.fromUnitId')=json_extract(NEW.payload_json,'$.toUnitId') OR CAST(json_extract(NEW.payload_json,'$.factorScaled') AS INTEGER)<=0 THEN RAISE(ABORT,'UNIT_CONVERSION_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM units a JOIN units b ON a.organization_id=b.organization_id AND a.dimension=b.dimension WHERE a.organization_id=json_extract(NEW.payload_json,'$.organizationId') AND a.id=json_extract(NEW.payload_json,'$.fromUnitId') AND b.id=json_extract(NEW.payload_json,'$.toUnitId')) THEN RAISE(ABORT,'UNIT_DIMENSION_MISMATCH') END;
END;
CREATE TRIGGER commit_unit_conversion_write AFTER INSERT ON unit_conversion_write_requests BEGIN
 INSERT INTO unit_conversions(id,organization_id,from_unit_id,to_unit_id,factor,created_at,updated_at,factor_scaled)
 VALUES(json_extract(NEW.payload_json,'$.id'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.fromUnitId'),json_extract(NEW.payload_json,'$.toUnitId'),json_extract(NEW.payload_json,'$.factorText'),NEW.created_at,NEW.created_at,CAST(json_extract(NEW.payload_json,'$.factorScaled') AS INTEGER))
 ON CONFLICT(organization_id,from_unit_id,to_unit_id) DO UPDATE SET factor=excluded.factor,factor_scaled=excluded.factor_scaled,updated_at=excluded.updated_at;
 INSERT INTO unit_conversions(id,organization_id,from_unit_id,to_unit_id,factor,created_at,updated_at,factor_scaled)
 VALUES(json_extract(NEW.payload_json,'$.reverseId'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.toUnitId'),json_extract(NEW.payload_json,'$.fromUnitId'),json_extract(NEW.payload_json,'$.reverseText'),NEW.created_at,NEW.created_at,CAST(json_extract(NEW.payload_json,'$.reverseScaled') AS INTEGER))
 ON CONFLICT(organization_id,from_unit_id,to_unit_id) DO UPDATE SET factor=excluded.factor,factor_scaled=excluded.factor_scaled,updated_at=excluded.updated_at;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),json_extract(NEW.payload_json,'$.organizationId'),d.id,'unit_conversion',json_extract(NEW.payload_json,'$.fromUnitId')||':'||json_extract(NEW.payload_json,'$.toUnitId'),COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'unit_conversion.updated',NEW.payload_json,NEW.created_at,NEW.created_at,NEW.created_at
 FROM devices d WHERE d.organization_id=json_extract(NEW.payload_json,'$.organizationId') AND d.status='active' AND d.device_type='pos' ORDER BY d.id LIMIT 1;
 DELETE FROM unit_conversion_write_requests WHERE id=NEW.id;
END;

INSERT OR IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 ('00000000-0000-4000-8000-000000000031','inventory.view','View inventory',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000032','inventory.cost.view','View inventory costs',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000033','ingredients.view','View ingredients',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000034','ingredients.create','Create ingredients',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000035','ingredients.update','Update ingredients',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000036','ingredients.delete','Deactivate ingredients',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000037','recipes.view','View recipes',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000038','recipes.create','Create recipes',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000039','recipes.update','Update recipes',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000040','stock.adjust','Adjust stock',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000041','stock.wastage.create','Record stock wastage',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000042','stock.count.create','Create inventory count',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000043','stock.count.finalize','Finalize inventory count',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
INSERT OR IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),r.id,p.id,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP FROM roles r JOIN permissions p
 WHERE lower(r.name)='owner' AND p.code IN ('inventory.view','inventory.cost.view','ingredients.view','ingredients.create','ingredients.update','ingredients.delete','recipes.view','recipes.create','recipes.update','stock.adjust','stock.wastage.create','stock.count.create','stock.count.finalize');
