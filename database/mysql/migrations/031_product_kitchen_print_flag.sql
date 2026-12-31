-- Additive migration: per-product Kitchen Print toggle.
-- Default OFF (0) for all existing and new products; Owner enables manually per product.
ALTER TABLE products
  ADD COLUMN kitchen_print_enabled TINYINT NOT NULL DEFAULT 0 CHECK (kitchen_print_enabled IN (0, 1));
