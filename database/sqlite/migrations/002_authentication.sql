ALTER TABLE users ADD COLUMN username TEXT;
UPDATE users SET username=email WHERE username IS NULL;
CREATE UNIQUE INDEX uq_users_organization_username ON users(organization_id,username);
ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN locked_until TEXT;
ALTER TABLE users ADD COLUMN password_changed_at TEXT;
CREATE TABLE auth_sessions (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT NOT NULL,
 branch_id TEXT, device_id TEXT, token_family_id TEXT NOT NULL, refresh_token_hash TEXT NOT NULL UNIQUE,
 expires_at TEXT NOT NULL, last_used_at TEXT NOT NULL, revoked_at TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT
);
CREATE INDEX ix_auth_sessions_user ON auth_sessions(organization_id,user_id,revoked_at);
CREATE INDEX ix_auth_sessions_expiry ON auth_sessions(expires_at);
CREATE TABLE password_reset_tokens (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
 expires_at TEXT NOT NULL, consumed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT
);
CREATE INDEX ix_password_reset_user ON password_reset_tokens(organization_id,user_id,expires_at);
CREATE TABLE auth_login_attempts (
 id TEXT PRIMARY KEY, identifier_hash TEXT NOT NULL, address_hash TEXT NOT NULL,
 failed_count INTEGER NOT NULL DEFAULT 0, window_started_at TEXT NOT NULL, locked_until TEXT, updated_at TEXT NOT NULL,
 UNIQUE(identifier_hash,address_hash)
);
CREATE INDEX ix_auth_attempt_expiry ON auth_login_attempts(locked_until);
CREATE TABLE user_stock_location_access (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT NOT NULL,
 stock_location_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,stock_location_id) REFERENCES stock_locations(organization_id,id) ON DELETE RESTRICT,
 UNIQUE(organization_id,user_id,stock_location_id)
);
CREATE INDEX ix_user_stock_locations ON user_stock_location_access(organization_id,user_id);
INSERT OR IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 ('00000000-0000-4000-8000-000000000001','users.view','View users',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000002','users.create','Create users',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000003','users.update','Update users',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000004','users.delete','Deactivate users',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000005','roles.view','View roles',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000006','roles.manage','Manage roles and permission assignments',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000007','permissions.view','View permissions',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000008','branches.assign','Assign users to branches',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000009','devices.manage','Manage POS devices',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000010','pos.access','Access POS',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000011','pos.order.create','Create orders',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000012','pos.order.finalize','Finalize orders',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000013','pos.order.void','Void orders',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000014','pos.discount.apply','Apply discounts',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000015','inventory.view','View inventory',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000016','inventory.adjust','Adjust inventory',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000017','inventory.wastage.create','Record wastage',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000018','inventory.transfer.create','Create transfers',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000019','inventory.transfer.receive','Receive transfers',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000020','purchases.view','View purchases',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000021','purchases.create','Create purchases',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000022','purchases.approve','Approve purchases',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000023','reports.view','View reports',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000024','reports.export','Export reports',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000025','inventory.locations.assign','Assign users to stock locations',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
