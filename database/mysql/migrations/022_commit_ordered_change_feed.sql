-- Hold this row until commit when assigning a change cursor. InnoDB can commit
-- auto-increment inserts in a different order than their allocation order.
CREATE TABLE sync_change_feed_lock (
 id TINYINT NOT NULL PRIMARY KEY
) ENGINE=InnoDB;
INSERT INTO sync_change_feed_lock(id) VALUES(1);
