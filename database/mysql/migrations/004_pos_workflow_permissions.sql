INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 (UUID(),'pos.order.complete','Complete orders',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'pos.order.void','Void and refund orders',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)
 FROM roles r JOIN permissions p ON p.code IN ('pos.order.complete','pos.order.void')
 WHERE LOWER(r.name)='owner';
