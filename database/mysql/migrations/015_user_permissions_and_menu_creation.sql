-- Direct grants supplement permissions inherited from roles.
CREATE TABLE user_permissions (
  id CHAR(36) PRIMARY KEY,
  organization_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  permission_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_user_permission (organization_id,user_id,permission_id),
  FOREIGN KEY (organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE RESTRICT
) ENGINE=InnoDB;

INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at)
VALUES(UUID(),'products.create','Create menu products and their initial variant',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)
FROM roles r JOIN permissions p ON p.code IN (
  'products.create','users.view','users.create','users.update','roles.view','roles.manage',
  'permissions.view','branches.assign','recipes.view','recipes.create','recipes.update'
) WHERE LOWER(r.name)='owner';
