-- Phase: Device approval pairing + consolidate roles to Owner and Cashier only.
-- Note: Consolidating/removing the Manager role is irreversible without restoring a pre-migration backup.

CREATE TABLE device_pairing_requests (
  id CHAR(36) PRIMARY KEY,
  organization_id CHAR(36) NOT NULL,
  device_id CHAR(36) NOT NULL,
  device_code VARCHAR(191) NOT NULL,
  device_name VARCHAR(191) NOT NULL,
  device_type VARCHAR(64) NOT NULL DEFAULT 'pos',
  request_token_hash CHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  branch_id CHAR(36) NULL,
  approved_device_id CHAR(36) NULL,
  reviewed_by CHAR(36) NULL,
  reviewed_at DATETIME(3) NULL,
  rejection_reason VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  CONSTRAINT chk_device_pairing_status CHECK (status IN ('pending','approved','rejected')),
  UNIQUE KEY uq_device_pairing_org_device (organization_id, device_id),
  KEY ix_device_pairing_org_status (organization_id, status, created_at),
  KEY ix_device_pairing_device_lookup (device_id, status),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, branch_id) REFERENCES branches(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, reviewed_by) REFERENCES users(organization_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Allow multiple approved POS devices per branch (foreign keys use organization_id_3 on (org, branch, id)).
ALTER TABLE devices DROP INDEX organization_id_2;

-- Ensure every organization has a Cashier role before migrating Manager users.
INSERT IGNORE INTO roles (id, organization_id, name, description, created_at, updated_at)
SELECT UUID(), o.id, 'Cashier', 'POS, operations, and reporting access (excluding Owner-only controls)', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)
FROM organizations o;

-- Transfer all existing Manager permissions (excluding the 4 Owner-only permissions) to Cashier.
INSERT IGNORE INTO role_permissions (id, role_id, permission_id, created_at, updated_at)
SELECT UUID(), cr.id, p.id, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)
FROM roles cr
JOIN roles mr ON mr.organization_id = cr.organization_id AND LOWER(mr.name) = 'manager'
JOIN role_permissions mrp ON mrp.role_id = mr.id
JOIN permissions p ON p.id = mrp.permission_id
WHERE LOWER(cr.name) = 'cashier'
  AND p.code NOT IN ('branches.assign', 'devices.manage', 'roles.manage', 'users.delete');

-- Ensure Cashier has the standard non-Owner-only permission set on fresh or minimal organizations too.
INSERT IGNORE INTO role_permissions (id, role_id, permission_id, created_at, updated_at)
SELECT UUID(), cr.id, p.id, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)
FROM roles cr
CROSS JOIN permissions p
WHERE LOWER(cr.name) = 'cashier'
  AND p.code NOT IN ('branches.assign', 'devices.manage', 'roles.manage', 'users.delete');

-- Preserve Owner-only boundary even if an existing role somehow carried an Owner-only permission.
DELETE rp FROM role_permissions rp
JOIN roles r ON r.id = rp.role_id
JOIN permissions p ON p.id = rp.permission_id
WHERE LOWER(r.name) = 'cashier'
  AND p.code IN ('branches.assign', 'devices.manage', 'roles.manage', 'users.delete');

-- Safely migrate existing Manager users to Cashier without altering users, passwords, or branch assignments.
INSERT IGNORE INTO user_roles (id, organization_id, user_id, role_id, created_at, updated_at)
SELECT UUID(), ur.organization_id, ur.user_id, cr.id, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)
FROM user_roles ur
JOIN roles mr ON mr.organization_id = ur.organization_id AND mr.id = ur.role_id AND LOWER(mr.name) = 'manager'
JOIN roles cr ON cr.organization_id = ur.organization_id AND LOWER(cr.name) = 'cashier';

-- Remove Manager role assignments, permission mappings, and role definition.
DELETE ur FROM user_roles ur
JOIN roles r ON r.organization_id = ur.organization_id AND r.id = ur.role_id
WHERE LOWER(r.name) = 'manager';

DELETE rp FROM role_permissions rp
JOIN roles r ON r.id = rp.role_id
WHERE LOWER(r.name) = 'manager';

DELETE FROM roles WHERE LOWER(name) = 'manager';
