-- Enforce append-only stock_movements on UPDATE.
-- DELETE immutability is already enforced by prevent_stock_movement_delete in 001_core.sql.
-- Corrections must continue using reversal or adjustment movements.
CREATE TRIGGER prevent_stock_movement_update
BEFORE UPDATE ON stock_movements
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Stock movements are immutable; post a reversal or adjustment';
