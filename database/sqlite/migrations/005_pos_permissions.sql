INSERT OR IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 ('00000000-0000-4000-8000-000000000026','customers.create','Create POS customers',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000027','customers.update','Update POS customers',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
INSERT OR IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  r.id,p.id,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
 FROM roles r JOIN permissions p ON p.code IN ('customers.create','customers.update')
 WHERE lower(r.name)='owner' AND NOT EXISTS(SELECT 1 FROM role_permissions rp WHERE rp.role_id=r.id AND rp.permission_id=p.id);
