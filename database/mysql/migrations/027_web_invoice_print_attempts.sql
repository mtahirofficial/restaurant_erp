-- Additive migration: allow Web/browser invoice print attempt rows to be recorded
-- without requiring a registered Desktop POS device (matching kitchen_print_attempts.device_id).
ALTER TABLE invoice_print_attempts
  MODIFY device_id CHAR(36) NULL;
