-- Forward-only materialization metadata. Existing event bodies and identities are unchanged.
ALTER TABLE sync_events ADD COLUMN actor_user_id CHAR(36) NULL,
 ADD CONSTRAINT fk_sync_event_actor FOREIGN KEY(actor_user_id) REFERENCES users(id) ON DELETE RESTRICT;
UPDATE sync_events e JOIN audit_logs a ON a.organization_id=e.organization_id
 AND a.entity_id=e.id AND a.entity_type='sync_event' AND a.action='sync.event.accepted'
 SET e.actor_user_id=a.actor_user_id WHERE e.actor_user_id IS NULL;

CREATE TABLE sync_event_dependencies (
 organization_id CHAR(36) NOT NULL,event_id CHAR(36) NOT NULL,depends_on_event_id CHAR(36) NOT NULL,
 PRIMARY KEY(organization_id,event_id,depends_on_event_id),
 INDEX idx_sync_dependency_parent(organization_id,depends_on_event_id),
 FOREIGN KEY(event_id) REFERENCES sync_events(id) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Assign the feed cursor at application time. Receipt order can differ from application order.
CREATE TABLE sync_applied_changes (
 change_sequence BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
 organization_id CHAR(36) NOT NULL,event_id CHAR(36) NOT NULL,
 UNIQUE KEY uq_sync_applied_event(organization_id,event_id),
 INDEX idx_sync_applied_scope(organization_id,change_sequence),
 FOREIGN KEY(event_id) REFERENCES sync_events(id) ON DELETE RESTRICT
) ENGINE=InnoDB;
INSERT INTO sync_applied_changes(organization_id,event_id)
 SELECT organization_id,id FROM sync_events WHERE materialization_status='applied'
 ORDER BY materialized_at,cloud_sequence;

-- Historical values are nullable when older cloud records did not capture them.
ALTER TABLE order_item_recipe_snapshots
 ADD COLUMN recipe_version INTEGER NULL,ADD COLUMN unit_code_snapshot VARCHAR(191) NULL,
 ADD COLUMN unit_name_snapshot VARCHAR(191) NULL;
ALTER TABLE order_payments ADD COLUMN change_minor BIGINT NULL;
CREATE TABLE order_refunds (
 id CHAR(36) PRIMARY KEY,organization_id CHAR(36) NOT NULL,order_id CHAR(36) NOT NULL,
 payment_id CHAR(36) NOT NULL,amount_minor BIGINT NOT NULL,method VARCHAR(191) NOT NULL,
 refunded_at DATETIME(3) NOT NULL,created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,
 FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE RESTRICT,
 FOREIGN KEY(payment_id) REFERENCES order_payments(id) ON DELETE RESTRICT,
 CHECK(amount_minor>0)
) ENGINE=InnoDB;
ALTER TABLE kitchen_print_jobs MODIFY printer_device_id CHAR(36) NULL,
 ADD COLUMN printer_snapshot JSON NULL;
ALTER TABLE invoice_print_jobs MODIFY printer_device_id CHAR(36) NULL,
 ADD COLUMN printer_snapshot JSON NULL;
