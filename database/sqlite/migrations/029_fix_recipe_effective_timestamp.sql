-- Normalize ISO-8601 ('T' / 'Z' / fractional seconds) and SQLite CURRENT_TIMESTAMP
-- ('YYYY-MM-DD HH:MM:SS') when matching active recipes during offline POS checkout.
-- Previously, ASCII comparison treated '2026-12-29T10:00:00.000Z' > '2026-12-29 19:00:00',
-- causing false MISSING_RECIPE errors for any recipe created on the same UTC date.
DROP VIEW pos_order_requirements;
CREATE VIEW pos_order_requirements AS
SELECT o.id order_id,o.organization_id,o.stock_location_id,oi.id order_item_id,r.id recipe_id,r.version recipe_version,
 ri.ingredient_id,CAST((ri.quantity_scaled*oi.quantity*1000000+r.yield_quantity_scaled/2)/r.yield_quantity_scaled AS INTEGER) quantity_scaled,c.average_cost_scaled unit_cost_scaled,
 u.code unit_code,u.name unit_name
FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id
JOIN product_variants pv ON pv.organization_id=oi.organization_id AND pv.id=oi.product_variant_id
JOIN recipes r ON r.id=(SELECT r2.id FROM recipes r2 WHERE r2.organization_id=o.organization_id
 AND r2.product_variant_id=pv.id AND r2.status='active'
 AND julianday(r2.effective_at)<=julianday(COALESCE(o.finalized_at,CURRENT_TIMESTAMP))
 ORDER BY julianday(r2.effective_at) DESC,r2.version DESC LIMIT 1)
JOIN recipe_items ri ON ri.organization_id=r.organization_id AND ri.recipe_id=r.id
JOIN ingredients i ON i.organization_id=ri.organization_id AND i.id=ri.ingredient_id
JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
LEFT JOIN inventory_costs c ON c.organization_id=o.organization_id AND c.location_id=o.stock_location_id AND c.ingredient_id=ri.ingredient_id;
