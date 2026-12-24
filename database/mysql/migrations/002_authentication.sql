ALTER TABLE users ADD COLUMN username VARCHAR(191) NULL AFTER email;
UPDATE users SET username=email WHERE username IS NULL;
ALTER TABLE users MODIFY username VARCHAR(191) NOT NULL;
ALTER TABLE users ADD UNIQUE KEY uq_users_organization_username (organization_id,username);
ALTER TABLE users ADD COLUMN failed_login_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN locked_until DATETIME(3) NULL;
ALTER TABLE users ADD COLUMN password_changed_at DATETIME(3) NULL;
CREATE TABLE auth_sessions (
 id CHAR(36) PRIMARY KEY, organization_id CHAR(36) NOT NULL, user_id CHAR(36) NOT NULL,
 branch_id CHAR(36) NULL, device_id CHAR(36) NULL, token_family_id CHAR(36) NOT NULL,
 refresh_token_hash CHAR(64) NOT NULL UNIQUE, expires_at DATETIME(3) NOT NULL,
 last_used_at DATETIME(3) NOT NULL, revoked_at DATETIME(3) NULL,
 created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT,
 INDEX ix_auth_sessions_user (organization_id,user_id,revoked_at),
 INDEX ix_auth_sessions_expiry (expires_at)
) ENGINE=InnoDB;
CREATE TABLE password_reset_tokens (
 id CHAR(36) PRIMARY KEY, organization_id CHAR(36) NOT NULL, user_id CHAR(36) NOT NULL,
 token_hash CHAR(64) NOT NULL UNIQUE, expires_at DATETIME(3) NOT NULL, consumed_at DATETIME(3) NULL,
 created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT,
 INDEX ix_password_reset_user (organization_id,user_id,expires_at)
) ENGINE=InnoDB;
CREATE TABLE auth_login_attempts (
 id CHAR(36) PRIMARY KEY, identifier_hash CHAR(64) NOT NULL, address_hash CHAR(64) NOT NULL,
 failed_count INT NOT NULL DEFAULT 0, window_started_at DATETIME(3) NOT NULL,
 locked_until DATETIME(3) NULL, updated_at DATETIME(3) NOT NULL,
 UNIQUE KEY uq_auth_attempt_identifier_address (identifier_hash,address_hash),
 INDEX ix_auth_attempt_expiry (locked_until)
) ENGINE=InnoDB;
CREATE TABLE user_stock_location_access (
 id CHAR(36) PRIMARY KEY, organization_id CHAR(36) NOT NULL, user_id CHAR(36) NOT NULL,
 stock_location_id CHAR(36) NOT NULL, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,stock_location_id) REFERENCES stock_locations(organization_id,id) ON DELETE RESTRICT,
 UNIQUE KEY uq_user_stock_location (organization_id,user_id,stock_location_id),
 INDEX ix_user_stock_locations (organization_id,user_id)
) ENGINE=InnoDB;
INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 (UUID(),'users.view','View users',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'users.create','Create users',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'users.update','Update users',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'users.delete','Deactivate users',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'roles.view','View roles',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'roles.manage','Manage roles and permission assignments',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'permissions.view','View permissions',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'branches.assign','Assign users to branches',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'devices.manage','Manage POS devices',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'pos.access','Access POS',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'pos.order.create','Create orders',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'pos.order.finalize','Finalize orders',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'pos.order.void','Void orders',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'pos.discount.apply','Apply discounts',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'inventory.view','View inventory',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'inventory.adjust','Adjust inventory',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'inventory.wastage.create','Record wastage',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'inventory.transfer.create','Create transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'inventory.transfer.receive','Receive transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.view','View purchases',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.create','Create purchases',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.approve','Approve purchases',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'reports.view','View reports',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'reports.export','Export reports',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at)
 VALUES(UUID(),'inventory.locations.assign','Assign users to stock locations',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
