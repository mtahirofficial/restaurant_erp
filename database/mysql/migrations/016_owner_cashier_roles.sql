-- Establish the two standard roles without deleting existing users or role history.
INSERT IGNORE INTO roles(id,organization_id,name,description,created_at,updated_at)
SELECT UUID(),o.id,'Cashier','POS order and payment access',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)
FROM organizations o;

INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)
FROM roles r CROSS JOIN permissions p WHERE LOWER(r.name)='owner';

INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)
FROM roles r JOIN permissions p ON p.code IN (
  'pos.access','pos.order.create','pos.order.finalize','pos.order.complete',
  'customers.create','customers.update','printing.kitchen','printing.invoice',
  'sync.upload','sync.pull','sync.provision'
) WHERE LOWER(r.name)='cashier';
