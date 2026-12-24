-- Web checkout is attributed to an authenticated employee and branch.
-- Existing device orders retain their device foreign key and default channel.
ALTER TABLE orders
  DROP FOREIGN KEY orders_ibfk_2,
  MODIFY COLUMN device_id CHAR(36) NULL,
  ADD COLUMN checkout_channel VARCHAR(16) NOT NULL DEFAULT 'device',
  ADD COLUMN web_checkout_key CHAR(36) NULL,
  ADD COLUMN web_checkout_hash CHAR(64) NULL,
  ADD UNIQUE KEY uq_orders_web_checkout (organization_id,branch_id,web_checkout_key),
  ADD CONSTRAINT fk_orders_pos_device FOREIGN KEY (organization_id,branch_id,device_id)
    REFERENCES devices(organization_id,branch_id,id) ON DELETE RESTRICT,
  ADD CONSTRAINT chk_orders_checkout_channel CHECK (
    (checkout_channel='device' AND ((web_checkout_key IS NULL AND web_checkout_hash IS NULL)
      OR (web_checkout_key IS NOT NULL AND web_checkout_hash IS NOT NULL)))
    OR (checkout_channel='web' AND web_checkout_key IS NOT NULL AND web_checkout_hash IS NOT NULL)
  );
