use super::*;
use serde_json::json;
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

fn next_uuid() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{n:08x}-0000-4000-8000-{n:012x}")
}

const ORG: &str = "20000000-0000-4000-8000-000000000001";
const BRANCH_A: &str = "20000000-0000-4000-8000-000000000002";
const BRANCH_B: &str = "20000000-0000-4000-8000-000000000003";
const BRANCH_C: &str = "20000000-0000-4000-8000-000000000004";
const DEV_A1: &str = "20000000-0000-4000-8000-000000000005";
const DEV_A2: &str = "20000000-0000-4000-8000-000000000006";
const DEV_B1: &str = "20000000-0000-4000-8000-000000000007";
const DEV_C1: &str = "20000000-0000-4000-8000-000000000008";
const USER_A: &str = "20000000-0000-4000-8000-000000000009";
const USER_B: &str = "20000000-0000-4000-8000-000000000010";
const ROLE_ID: &str = "20000000-0000-4000-8000-000000000011";
const LOC_A: &str = "20000000-0000-4000-8000-000000000012";
const LOC_B: &str = "20000000-0000-4000-8000-000000000013";
const LOC_C: &str = "20000000-0000-4000-8000-000000000014";
const LOC_WH: &str = "20000000-0000-4000-8000-000000000015";
const UNIT_G: &str = "20000000-0000-4000-8000-000000000016";
const UNIT_KG: &str = "20000000-0000-4000-8000-000000000017";
const ING_BEEF: &str = "20000000-0000-4000-8000-000000000018";
const PROD: &str = "20000000-0000-4000-8000-000000000019";
const VAR_1: &str = "20000000-0000-4000-8000-000000000020";
const VAR_2: &str = "20000000-0000-4000-8000-000000000021";
const RECIPE_1: &str = "20000000-0000-4000-8000-000000000022";
const TABLE_A: &str = "20000000-0000-4000-8000-000000000023";
const CUST: &str = "20000000-0000-4000-8000-000000000024";
const SUP: &str = "20000000-0000-4000-8000-000000000025";
const AT: &str = "2026-12-24T10:00:00.000Z";
const AT2: &str = "2026-12-24T10:05:00.000Z";

fn new_db(branch: &str, device: &str, loc: &str, code: &str, user: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "restaurant-9b3-{}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        next_uuid()
    ));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("restaurant.db");
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    let migrations =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../database/sqlite/migrations");
    let mut files: Vec<_> = fs::read_dir(migrations)
        .unwrap()
        .map(|f| f.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "sql"))
        .collect();
    files.sort();
    for file in files {
        db.execute_batch(&fs::read_to_string(file).unwrap())
            .unwrap();
    }
    db.execute(
        "INSERT INTO organizations(id,name,code,currency_code,status,created_at,updated_at) VALUES(?1,'Test','TEST','PKR','active',?2,?2)",
        params![ORG, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO branches(id,organization_id,code,name,status,created_at,updated_at) VALUES(?1,?2,?3,?3,'active',?4,?4)",
        params![branch, ORG, code, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at) VALUES(?1,?2,?3,?4,?4,'branch','active',?5,?5)",
        params![loc, ORG, branch, code, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at) VALUES(?1,?2,?3,?4,?4,'pos','active',?5,?5)",
        params![device, ORG, branch, code, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO provisioning_state(organization_id,branch_id,device_id,snapshot_version,schema_version,install_status,created_at,updated_at) VALUES(?1,?2,?3,'v1',1,'installed',?4,?4)",
        params![ORG, branch, device, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO sync_download_state(organization_id,branch_id,device_id,cloud_cursor,created_at,updated_at) VALUES(?1,?2,?3,0,?4,?4)",
        params![ORG, branch, device, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO users(id,organization_id,email,display_name,status,created_at,updated_at) VALUES(?1,?2,?3,'User','active',?4,?4)",
        params![user, ORG, format!("{code}@example.test"), AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO roles(id,organization_id,name,description,created_at,updated_at) VALUES(?1,?2,'owner','Owner',?3,?3)",
        params![ROLE_ID, ORG, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO user_roles(id,organization_id,user_id,role_id,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?5)",
        params![next_uuid(), ORG, user, ROLE_ID, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?5)",
        params![next_uuid(), ORG, user, branch, AT],
    )
    .unwrap();
    // Grant every permission in the DB to the test owner role.
    db.execute(
        "INSERT OR IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
         SELECT lower(hex(randomblob(16))),?1,id,?2,?2 FROM permissions",
        params![ROLE_ID, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?1,?2,'G','Gram','mass',?3,?3)",
        params![UNIT_G, ORG, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?1,?2,'KG','Kilogram','mass',?3,?3)",
        params![UNIT_KG, ORG, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,purchase_unit_id,is_active,created_at,updated_at) VALUES(?1,?2,'BEEF','Beef',?3,?4,1,?5,?5)",
        params![ING_BEEF, ORG, UNIT_G, UNIT_KG, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO products(id,organization_id,code,name,product_type,is_active,created_at,updated_at) VALUES(?1,?2,'P1','Burger','prepared',1,?3,?3)",
        params![PROD, ORG, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at) VALUES(?1,?2,?3,'B1','Regular',50000,1,?4,?4)",
        params![VAR_1, ORG, PROD, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at) VALUES(?1,?2,?3,'B2','Large',70000,1,?4,?4)",
        params![VAR_2, ORG, PROD, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,yield_quantity_scaled,status,effective_at,created_at,updated_at) VALUES(?1,?2,?3,1,'1',1000000,'active','2020-01-01T00:00:00.000Z',?4,?4)",
        params![RECIPE_1, ORG, VAR_1, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity_scaled,created_at,updated_at) VALUES(?1,?2,?3,?4,1000000,?5,?5)",
        params![next_uuid(), ORG, RECIPE_1, ING_BEEF, AT],
    )
    .unwrap();
    path
}

fn seed_stock(path: &Path, loc: &str, qty: i64, wac: i64, value: i64) {
    let db = Connection::open(path).unwrap();
    db.execute(
        "INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity_scaled,updated_at) VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5)",
        params![ORG, loc, ING_BEEF, qty, AT],
    )
    .unwrap();
    db.execute(
        "INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity_scaled,average_cost_scaled,inventory_value_minor,updated_at) VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,?7)",
        params![ORG, loc, ING_BEEF, qty, wac, value, AT],
    )
    .unwrap();
}

fn read_outbox(path: &Path, start_seq: i64) -> Vec<Value> {
    let db = Connection::open(path).unwrap();
    let mut stmt = db
        .prepare(
            "SELECT id,idempotency_key,event_type,aggregate_id,sequence_no,payload_version,payload,device_id
             FROM sync_outbox WHERE sequence_no>?1 ORDER BY sequence_no",
        )
        .unwrap();
    stmt.query_map(params![start_seq], |r| {
        let id: String = r.get(0)?;
        let idem: Option<String> = r.get(1)?;
        let kind: String = r.get(2)?;
        let agg: String = r.get(3)?;
        let seq: i64 = r.get(4)?;
        let ver: i64 = r.get(5)?;
        let payload: String = r.get(6)?;
        let dev: String = r.get(7)?;
        Ok(json!({
            "id": id,
            "idempotency_key": idem,
            "event_type": kind,
            "aggregate_id": agg,
            "sequence_no": seq,
            "payload_version": ver,
            "device_id": dev,
            "payload": serde_json::from_str::<Value>(&payload).unwrap()
        }))
    })
    .unwrap()
    .map(Result::unwrap)
    .collect()
}

fn count_i64(path: &Path, sql: &str) -> i64 {
    Connection::open(path)
        .unwrap()
        .query_row(sql, [], |r| r.get(0))
        .unwrap()
}

fn cleanup(path: PathBuf) {
    let _ = fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn real_sales_invoice_completion_void_and_printing_project_without_echo_or_duplicates() {
    let src = new_db(BRANCH_A, DEV_A1, LOC_A, "A1", USER_A);
    let dst = new_db(BRANCH_A, DEV_A2, LOC_A, "A2", USER_A);
    seed_stock(&src, LOC_A, 10_000_000, 10_000_000_000, 100_000);
    seed_stock(&dst, LOC_A, 10_000_000, 10_000_000_000, 100_000);

    for p in [&src, &dst] {
        let db = Connection::open(p).unwrap();
        db.execute(
            "INSERT INTO dining_tables(id,organization_id,branch_id,table_code,capacity,status,created_at,updated_at) VALUES(?1,?2,?3,'T1',4,'active',?4,?4)",
            params![TABLE_A, ORG, BRANCH_A, AT],
        )
        .unwrap();
        db.execute(
            "INSERT INTO customers(id,organization_id,code,name,phone,created_at,updated_at) VALUES(?1,?2,'C1','Ali','03001234567',?3,?3)",
            params![CUST, ORG, AT],
        )
        .unwrap();
    }

    let order_id = next_uuid();
    let item_1 = next_uuid();
    let item_2 = next_uuid();
    let pay_1 = next_uuid();
    let pay_2 = next_uuid();
    let ref_1 = next_uuid();
    let ref_2 = next_uuid();
    let kitchen_job_1 = next_uuid();
    let kitchen_att_1 = next_uuid();
    let kitchen_job_2 = next_uuid();
    let kitchen_att_2 = next_uuid();
    let inv_job_1 = next_uuid();
    let inv_att_1 = next_uuid();
    let inv_job_2 = next_uuid();
    let inv_att_2 = next_uuid();

    let db = Connection::open(&src).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    // 1. Draft created + updated
    db.execute(
        "INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?1,?2,?3)",
        params![
            next_uuid(),
            json!({
                "orderId": order_id, "organizationId": ORG, "branchId": BRANCH_A, "deviceId": DEV_A1,
                "userId": USER_A, "operation": "created", "orderNumber": "A1-001",
                "idempotencyKey": next_uuid(), "orderType": "dine_in",
                "tableId": TABLE_A, "customerId": CUST, "customerName": "Ali",
                "customerPhone": "03001234567", "deliveryAddress": null, "deliveryRecipient": null,
                "deliveryFeeMinor": 0, "discountMinor": 0, "subtotalMinor": 50000, "taxMinor": 0,
                "totalMinor": 50000, "stockLocationId": LOC_A, "outboxId": next_uuid(),
                "deliveryId": next_uuid(),
                "items": [{
                    "id": item_1, "variantId": VAR_1, "quantity": 1, "unitPriceMinor": 50000,
                    "lineTotalMinor": 50000, "productName": "Burger", "variantName": "Regular",
                    "notes": "No onions", "discountMinor": 0, "taxMinor": 0,
                    "taxRateName": null, "taxRateBasisPoints": 0, "modifiers": []
                }]
            })
            .to_string(),
            AT
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?1,?2,?3)",
        params![
            next_uuid(),
            json!({
                "orderId": order_id, "organizationId": ORG, "branchId": BRANCH_A, "deviceId": DEV_A1,
                "userId": USER_A, "operation": "updated", "orderNumber": "A1-001",
                "idempotencyKey": next_uuid(), "orderType": "dine_in",
                "tableId": TABLE_A, "customerId": CUST, "customerName": "Ali",
                "customerPhone": "03001234567", "deliveryAddress": null, "deliveryRecipient": null,
                "deliveryFeeMinor": 0, "discountMinor": 0, "subtotalMinor": 100000, "taxMinor": 0,
                "totalMinor": 100000, "stockLocationId": LOC_A, "outboxId": next_uuid(),
                "deliveryId": next_uuid(),
                "items": [
                    {
                        "id": item_1, "variantId": VAR_1, "quantity": 1, "unitPriceMinor": 50000,
                        "lineTotalMinor": 50000, "productName": "Burger", "variantName": "Regular",
                        "notes": "No onions", "discountMinor": 0, "taxMinor": 0,
                        "taxRateName": null, "taxRateBasisPoints": 0, "modifiers": []
                    },
                    {
                        "id": item_2, "variantId": VAR_1, "quantity": 1, "unitPriceMinor": 50000,
                        "lineTotalMinor": 50000, "productName": "Burger", "variantName": "Regular",
                        "notes": "Extra spicy", "discountMinor": 0, "taxMinor": 0,
                        "taxRateName": null, "taxRateBasisPoints": 0, "modifiers": []
                    }
                ]
            })
            .to_string(),
            AT2
        ],
    )
    .unwrap();
    // 2. Finalize order with split payment -> emits order.finalized + invoice.issued
    db.execute(
        "INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            next_uuid(),
            ORG,
            order_id,
            USER_A,
            json!([
                {"id": pay_1, "method": "cash", "amountMinor": 40000, "tenderedMinor": 50000},
                {"id": pay_2, "method": "card", "amountMinor": 60000, "tenderedMinor": 60000}
            ])
            .to_string(),
            AT2
        ],
    )
    .unwrap();
    let (invoice_id, invoice_num): (String, String) = db
        .query_row(
            "SELECT id,invoice_number FROM customer_invoices WHERE order_id=?1",
            params![order_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    // 3. Configure printer + kitchen print submitted + kitchen reprint failed
    db.execute(
        "INSERT INTO printer_config_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            next_uuid(),
            ORG,
            USER_A,
            DEV_A1,
            json!({
                "printerId": Value::Null, "branchId": BRANCH_A, "name": "Counter",
                "osPrinterName": "SECRET-OS-PRINTER", "printerRole": "both",
                "paperWidthMm": 80, "isDefault": 1, "enabled": 1
            })
            .to_string(),
            AT2
        ],
    )
    .unwrap();
    let printer_id: String = db
        .query_row(
            "SELECT id FROM printer_devices WHERE organization_id=?1 AND device_id=?2 LIMIT 1",
            params![ORG, DEV_A1],
            |r| r.get(0),
        )
        .unwrap();
    db.execute(
        "INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
         VALUES(?1,?2,?3,?4,?5,'pending',?6,?7,?7,?8,?9,NULL,?10,?11,0)",
        params![
            kitchen_job_1, ORG, BRANCH_A, order_id, printer_id,
            json!({"orderId": order_id, "orderItemId": item_1, "productName": "Burger", "quantity": 1, "printerName": "SECRET-OS-PRINTER", "reprintReason": null}).to_string(),
            AT2, item_1, next_uuid(), USER_A, DEV_A1
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,attempted_at,succeeded,error_message,created_at,updated_at,attempt_number,status,reprint_reason,attempted_by,device_id,error_code)
         VALUES(?1,?2,?3,?4,1,NULL,?4,?4,1,'submitted',NULL,?5,?6,NULL)",
        params![kitchen_att_1, ORG, kitchen_job_1, AT2, USER_A, DEV_A1],
    )
    .unwrap();
    db.execute(
        "INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
         VALUES(?1,?2,?3,?4,?5,'pending',?6,?7,?7,?8,?9,?10,?11,?12,0)",
        params![
            kitchen_job_2, ORG, BRANCH_A, order_id, printer_id,
            json!({"orderId": order_id, "orderItemId": item_1, "productName": "Burger", "quantity": 1, "printerName": "SECRET-OS-PRINTER", "reprintReason": "Lost ticket"}).to_string(),
            AT2, item_1, next_uuid(), kitchen_job_1, USER_A, DEV_A1
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,attempted_at,succeeded,error_message,created_at,updated_at,attempt_number,status,reprint_reason,attempted_by,device_id,error_code)
         VALUES(?1,?2,?3,?4,0,'Paper jam',?4,?4,1,'failed','Lost ticket',?5,?6,'os_submission_failed')",
        params![kitchen_att_2, ORG, kitchen_job_2, AT2, USER_A, DEV_A1],
    )
    .unwrap();
    // 4. Invoice print submitted + reprint cancelled
    db.execute(
        "INSERT INTO invoice_print_jobs(id,organization_id,invoice_id,printer_device_id,status,attempts,created_at,updated_at,idempotency_key,parent_job_id,created_by,device_id,invoice_number_snapshot,payload_snapshot)
         VALUES(?1,?2,?3,?4,'pending',0,?5,?5,?6,NULL,?7,?8,?9,?10)",
        params![
            inv_job_1, ORG, invoice_id, printer_id, AT2, next_uuid(), USER_A, DEV_A1, invoice_num,
            json!({"invoiceId": invoice_id, "invoiceNumber": invoice_num, "reprintReason": null, "snapshot": {"invoiceNumber": invoice_num, "totalMinor": 100000}}).to_string()
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO invoice_print_attempts(id,organization_id,invoice_print_job_id,attempted_at,succeeded,error_message,status,attempted_by,device_id,attempt_number,reprint_reason,created_at,updated_at,error_code)
         VALUES(?1,?2,?3,?4,1,NULL,'submitted',?5,?6,1,NULL,?4,?4,NULL)",
        params![inv_att_1, ORG, inv_job_1, AT2, USER_A, DEV_A1],
    )
    .unwrap();
    db.execute(
        "INSERT INTO invoice_print_jobs(id,organization_id,invoice_id,printer_device_id,status,attempts,created_at,updated_at,idempotency_key,parent_job_id,created_by,device_id,invoice_number_snapshot,payload_snapshot)
         VALUES(?1,?2,?3,?4,'pending',0,?5,?5,?6,?7,?8,?9,?10,?11)",
        params![
            inv_job_2, ORG, invoice_id, printer_id, AT2, next_uuid(), inv_job_1, USER_A, DEV_A1, invoice_num,
            json!({"invoiceId": invoice_id, "invoiceNumber": invoice_num, "reprintReason": "Customer copy", "snapshot": {"invoiceNumber": invoice_num, "totalMinor": 100000}}).to_string()
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO invoice_print_attempts(id,organization_id,invoice_print_job_id,attempted_at,succeeded,error_message,status,attempted_by,device_id,attempt_number,reprint_reason,created_at,updated_at,error_code)
         VALUES(?1,?2,?3,?4,0,NULL,'cancelled',?5,?6,1,'Customer copy',?4,?4,NULL)",
        params![inv_att_2, ORG, inv_job_2, AT2, USER_A, DEV_A1],
    )
    .unwrap();
    // 5. Void order with full split refund + inventory reversal
    db.execute(
        "INSERT INTO order_void_requests(id,organization_id,order_id,user_id,refunds_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            next_uuid(),
            ORG,
            order_id,
            USER_A,
            json!([
                {"id": ref_1, "paymentId": pay_1, "amountMinor": 40000, "method": "cash"},
                {"id": ref_2, "paymentId": pay_2, "amountMinor": 60000, "method": "card"}
            ])
            .to_string(),
            AT2
        ],
    )
    .unwrap();
    drop(db);

    let events = read_outbox(&src, 0);
    let types: Vec<_> = events.iter().filter_map(|e| e["event_type"].as_str()).collect();
    assert!(events.len() >= 13, "got {} events: {types:?}", events.len());

    // Replay every event twice onto Desktop A2; verify exact projection & zero echo.
    let mut prev_cursor = 0i64;
    for (idx, mut e) in events.into_iter().enumerate() {
        let cursor = (idx as i64) + 1;
        e["cloud_sequence"] = json!(cursor);
        apply(&dst, ORG, BRANCH_A, DEV_A2, prev_cursor, &e).unwrap_or_else(|err| {
            panic!("Event {} ({}) failed: {err}", cursor, e["event_type"])
        });
        // Replay exact same event idempotently.
        apply(&dst, ORG, BRANCH_A, DEV_A2, prev_cursor, &e).unwrap();
        prev_cursor = cursor;
    }

    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM orders"), 1);
    assert_eq!(
        count_i64(&dst, "SELECT COUNT(*) FROM orders WHERE status='voided' AND payment_status='refunded'"),
        1
    );
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM order_items"), 2);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM order_payments WHERE status='refunded'"), 2);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM order_refunds"), 2);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM order_item_recipe_snapshots"), 2);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM customer_invoices"), 1);
    assert_eq!(
        count_i64(&dst, "SELECT COUNT(*) FROM customer_invoices WHERE invoice_snapshot IS NOT NULL"),
        1
    );
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM stock_movements"), 2); // 1 sale + 1 reversal
    assert_eq!(
        count_i64(&dst, "SELECT quantity_scaled FROM inventory_balances WHERE location_id='20000000-0000-4000-8000-000000000012'"),
        10_000_000
    );
    assert_eq!(
        count_i64(&dst, "SELECT average_cost_scaled FROM inventory_costs WHERE location_id='20000000-0000-4000-8000-000000000012'"),
        10_000_000_000
    );
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM printer_devices"), 1);
    assert_eq!(
        count_i64(&dst, "SELECT COUNT(*) FROM printer_devices WHERE address LIKE '%SECRET%'"),
        0
    );
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM kitchen_print_jobs"), 2);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM kitchen_print_attempts"), 2);
    assert_eq!(
        count_i64(&dst, "SELECT COUNT(*) FROM kitchen_print_attempts WHERE reprint_reason='Lost ticket' AND status='failed'"),
        1
    );
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM invoice_print_jobs"), 2);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM invoice_print_attempts"), 2);
    assert_eq!(
        count_i64(&dst, "SELECT COUNT(*) FROM invoice_print_attempts WHERE reprint_reason='Customer copy' AND status='cancelled'"),
        1
    );
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM sync_outbox"), 0);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM sync_projection_context"), 0);

    // Confirm order.completed works on a separate finalized order.
    let order_c = next_uuid();
    let item_c = next_uuid();
    let pay_c = next_uuid();
    let seq_before = count_i64(&src, "SELECT MAX(sequence_no) FROM sync_outbox");
    let db = Connection::open(&src).unwrap();
    db.execute(
        "INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?1,?2,?3)",
        params![
            next_uuid(),
            json!({
                "orderId": order_c, "organizationId": ORG, "branchId": BRANCH_A, "deviceId": DEV_A1,
                "userId": USER_A, "operation": "created", "orderNumber": "A1-002",
                "idempotencyKey": next_uuid(), "orderType": "takeaway",
                "tableId": null, "customerId": null, "customerName": null,
                "customerPhone": null, "deliveryAddress": null, "deliveryRecipient": null,
                "deliveryFeeMinor": 0, "discountMinor": 0, "subtotalMinor": 50000, "taxMinor": 0,
                "totalMinor": 50000, "stockLocationId": LOC_A, "outboxId": next_uuid(),
                "deliveryId": next_uuid(),
                "items": [{
                    "id": item_c, "variantId": VAR_1, "quantity": 1, "unitPriceMinor": 50000,
                    "lineTotalMinor": 50000, "productName": "Burger", "variantName": "Regular",
                    "notes": null, "discountMinor": 0, "taxMinor": 0,
                    "taxRateName": null, "taxRateBasisPoints": 0, "modifiers": []
                }]
            })
            .to_string(),
            AT2
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            next_uuid(),
            ORG,
            order_c,
            USER_A,
            json!([{"id": pay_c, "method": "cash", "amountMinor": 50000, "tenderedMinor": 50000}]).to_string(),
            AT2
        ],
    )
    .unwrap();
    db.execute(
        "UPDATE orders SET status='completed',last_actor_user_id=?1,updated_at=?2 WHERE id=?3",
        params![USER_A, AT2, order_c],
    )
    .unwrap();
    drop(db);

    for (idx, mut e) in read_outbox(&src, seq_before).into_iter().enumerate() {
        let cursor = prev_cursor + (idx as i64) + 1;
        e["cloud_sequence"] = json!(cursor);
        apply(&dst, ORG, BRANCH_A, DEV_A2, prev_cursor, &e).unwrap();
        prev_cursor = cursor;
    }
    assert_eq!(
        count_i64(&dst, "SELECT COUNT(*) FROM orders WHERE status='completed'"),
        1
    );
    assert_eq!(
        count_i64(&dst, "SELECT quantity_scaled FROM inventory_balances WHERE location_id='20000000-0000-4000-8000-000000000012'"),
        9_000_000
    );
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM sync_outbox"), 0);
    cleanup(src);
    cleanup(dst);
}

#[test]
fn real_purchasing_lifecycle_projects_landed_cost_discount_payment_and_return() {
    let src = new_db(BRANCH_A, DEV_A1, LOC_A, "A1", USER_A);
    let dst = new_db(BRANCH_A, DEV_A2, LOC_A, "A2", USER_A);
    let po_id = next_uuid();
    let po_line = next_uuid();
    let inv_id = next_uuid();
    let inv_line = next_uuid();
    let move_id = next_uuid();
    let pay_id = next_uuid();
    let ret_id = next_uuid();
    let ret_line = next_uuid();
    let ret_move = next_uuid();

    let db = Connection::open(&src).unwrap();
    db.execute(
        "INSERT INTO supplier_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            next_uuid(), ORG, USER_A, DEV_A1,
            json!({
                "supplierId": SUP, "eventId": next_uuid(), "code": "S1",
                "name": "Meat Co", "status": "active", "category": "meat",
                "contactPerson": "Owner", "phone": "0300", "email": null,
                "address": "Street 1", "taxRegistration": null, "notes": null, "paymentTermsDays": 7
            }).to_string(),
            AT
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO purchase_order_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            next_uuid(), ORG, USER_A, DEV_A1,
            json!({
                "orderId": po_id, "eventId": next_uuid(), "supplierId": SUP,
                "locationId": LOC_A, "orderNumber": "PO-101", "expectedAt": null, "notes": "Weekly",
                "items": [{
                    "id": po_line, "ingredientId": ING_BEEF, "quantityScaled": 4_000_000,
                    "purchaseQuantityScaled": 4_000_000, "purchaseUnitId": UNIT_G,
                    "conversionFactorScaled": 1_000_000, "unitCostScaled": 10_000_000_000i64
                }]
            }).to_string(),
            AT
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO purchase_approval_requests(id,organization_id,user_id,order_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![next_uuid(), ORG, USER_A, po_id, DEV_A1, AT],
    )
    .unwrap();
    // Receive 3 of 4 with discount 2000, tax 1000, charges 500 -> net 28000, landed 29500.
    db.execute(
        "INSERT INTO purchase_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            next_uuid(), ORG, USER_A, DEV_A1,
            json!({
                "invoiceId": inv_id, "eventId": next_uuid(), "supplierId": SUP,
                "locationId": LOC_A, "purchaseOrderId": po_id, "invoiceNumber": "PINV-101",
                "invoicedAt": AT, "totalMinor": 29500, "discountMinor": 2000,
                "taxMinor": 1000, "chargesMinor": 500,
                "items": [{
                    "id": inv_line, "movementId": move_id, "ingredientId": ING_BEEF,
                    "purchaseQuantityScaled": 3_000_000, "quantityScaled": 3_000_000,
                    "purchaseUnitId": UNIT_G, "conversionFactorScaled": 1_000_000,
                    "purchaseUnitPriceMinor": 10000, "lineDiscountMinor": 2000,
                    "netLineMinor": 28000, "unitCostScaled": 9_833_333_333i64, "lineTotalMinor": 29500
                }]
            }).to_string(),
            AT
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO supplier_payment_write_requests(id,organization_id,user_id,supplier_id,invoice_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            next_uuid(), ORG, USER_A, SUP, inv_id, DEV_A1,
            json!({
                "paymentId": pay_id, "eventId": next_uuid(), "amountMinor": 10000,
                "paidAt": AT, "method": "bank_transfer", "reference": "TRX-1", "notes": "Partial"
            }).to_string(),
            AT
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO supplier_return_write_requests(id,organization_id,user_id,supplier_id,location_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            next_uuid(), ORG, USER_A, SUP, LOC_A, DEV_A1,
            json!({
                "returnId": ret_id, "eventId": next_uuid(), "invoiceId": inv_id,
                "returnNumber": "RET-1", "reason": "Spoiled", "notes": null, "creditMinor": 9833,
                "items": [{
                    "id": ret_line, "invoiceItemId": inv_line, "ingredientId": ING_BEEF,
                    "quantityScaled": 1_000_000, "purchaseQuantityScaled": 1_000_000,
                    "purchaseUnitId": UNIT_G, "sourceUnitCostScaled": 9_833_333_333i64,
                    "creditMinor": 9833, "movementId": ret_move
                }]
            }).to_string(),
            AT
        ],
    )
    .unwrap();
    drop(db);

    let mut prev = 0i64;
    for (idx, mut e) in read_outbox(&src, 0).into_iter().enumerate() {
        let cursor = (idx as i64) + 1;
        e["cloud_sequence"] = json!(cursor);
        apply(&dst, ORG, BRANCH_A, DEV_A2, prev, &e)
            .unwrap_or_else(|err| panic!("Purchasing event {} failed: {err}", e["event_type"]));
        apply(&dst, ORG, BRANCH_A, DEV_A2, prev, &e).unwrap();
        prev = cursor;
    }

    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM suppliers WHERE name='Meat Co'"), 1);
    assert_eq!(
        count_i64(&dst, "SELECT COUNT(*) FROM purchase_orders WHERE status='partially_received'"),
        1
    );
    assert_eq!(
        count_i64(&dst, "SELECT line_discount_minor FROM purchase_invoice_items"),
        2000
    );
    assert_eq!(
        count_i64(&dst, "SELECT purchase_unit_price_minor FROM purchase_invoice_items"),
        10000
    );
    assert_eq!(count_i64(&dst, "SELECT net_line_minor FROM purchase_invoice_items"), 28000);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM supplier_payments"), 1);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM supplier_returns"), 1);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM stock_movements"), 2);
    assert_eq!(count_i64(&dst, "SELECT quantity_scaled FROM inventory_balances"), 2_000_000);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM sync_outbox"), 0);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM sync_projection_context"), 0);
    cleanup(src);
    cleanup(dst);
}

#[test]
fn cross_branch_transfer_supports_partial_receipt_discrepancy_cancel_warehouse_and_blocks_branch_c() {
    let branch_a = new_db(BRANCH_A, DEV_A1, LOC_A, "A", USER_A);
    let branch_b = new_db(BRANCH_B, DEV_B1, LOC_B, "B", USER_B);
    let branch_c = new_db(BRANCH_C, DEV_C1, LOC_C, "C", USER_C_ID);
    seed_stock(&branch_a, LOC_A, 10_000_000, 10_000_000_000, 100_000);
    seed_stock(&branch_b, LOC_B, 2_000_000, 20_000_000_000, 40_000);

    // Seed Branch B and WH metadata on A so A can initiate transfers.
    {
        let db = Connection::open(&branch_a).unwrap();
        db.execute(
            "INSERT INTO branches(id,organization_id,code,name,status,created_at,updated_at) VALUES(?1,?2,'B','Branch B','active',?3,?3)",
            params![BRANCH_B, ORG, AT],
        )
        .unwrap();
        db.execute(
            "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at) VALUES(?1,?2,?3,'B','Branch B Loc','branch','active',?4,?4)",
            params![LOC_B, ORG, BRANCH_B, AT],
        )
        .unwrap();
        db.execute(
            "INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?5)",
            params![next_uuid(), ORG, USER_A, BRANCH_B, AT],
        )
        .unwrap();
        db.execute(
            "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at) VALUES(?1,?2,NULL,'WH','Central WH','warehouse','active',?3,?3)",
            params![LOC_WH, ORG, AT],
        )
        .unwrap();
    }
    seed_stock(&branch_a, LOC_WH, 5_000_000, 12_000_000_000, 60_000);

    // Branch A creates -> submits -> approves -> dispatches 4 units to Branch B.
    let tr_id = next_uuid();
    let tr_item = next_uuid();
    let transit_id = next_uuid();
    {
        let db = Connection::open(&branch_a).unwrap();
        db.execute(
            "INSERT INTO transfer_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, USER_A, DEV_A1,
                json!({
                    "transferId": tr_id, "transitId": transit_id, "eventId": next_uuid(),
                    "transferNumber": "TR-AB-1", "sourceId": LOC_A, "destinationId": LOC_B,
                    "notes": "Replenish B", "items": [{"itemId": tr_item, "ingredientId": ING_BEEF, "quantityScaled": 4_000_000}]
                }).to_string(),
                AT
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_submit_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![next_uuid(), ORG, USER_A, tr_id, DEV_A1, AT],
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_approval_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![next_uuid(), ORG, USER_A, tr_id, DEV_A1, AT],
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_dispatch_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                next_uuid(), ORG, USER_A,
                json!({"transferId": tr_id, "deviceId": DEV_A1, "eventId": next_uuid()}).to_string(),
                AT
            ],
        )
        .unwrap();
    }

    let mut cursor_b = 0i64;
    let a_events = read_outbox(&branch_a, 0);
    for (idx, mut e) in a_events.into_iter().enumerate() {
        let cursor = (idx as i64) + 1;
        e["cloud_sequence"] = json!(cursor);
        // Unauthorized Branch C must ALWAYS reject A->B transfer events.
        assert!(
            apply(&branch_c, ORG, BRANCH_C, DEV_C1, 0, &e).is_err(),
            "Branch C accepted {}",
            e["event_type"]
        );
        apply(&branch_b, ORG, BRANCH_B, DEV_B1, cursor_b, &e)
            .unwrap_or_else(|err| panic!("Branch B failed on {}: {err}", e["event_type"]));
        apply(&branch_b, ORG, BRANCH_B, DEV_B1, cursor_b, &e).unwrap();
        cursor_b = cursor;
    }

    // Branch B must NOT have Branch A's source stock balance leaked locally!
    assert_eq!(
        count_i64(&branch_b, &format!("SELECT COUNT(*) FROM inventory_balances WHERE location_id='{LOC_A}'")),
        0
    );
    assert_eq!(
        count_i64(&branch_b, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{transit_id}'")),
        4_000_000
    );
    // Branch B goes offline and performs partial receipt 1 (2 usable, 1 damaged) + resolves discrepancy.
    let rcpt_1 = next_uuid();
    let rcpt_2 = next_uuid();
    {
        let db = Connection::open(&branch_b).unwrap();
        db.execute(
            "INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                next_uuid(), ORG, USER_B,
                json!({
                    "transferId": tr_id, "receiptId": rcpt_1, "receiptNumber": "RCV-B-1",
                    "deviceId": DEV_B1, "eventId": next_uuid(),
                    "items": [{
                        "transferItemId": tr_item, "receiptItemId": next_uuid(),
                        "usableScaled": 2_000_000, "damagedScaled": 1_000_000, "missingScaled": 0,
                        "notes": "Crushed box", "reason": "transit damage"
                    }]
                }).to_string(),
                AT2
            ],
        )
        .unwrap();
        // Partial receipt 2 (1 missing only -> only usable entered stock across both receipts!)
        db.execute(
            "INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                next_uuid(), ORG, USER_B,
                json!({
                    "transferId": tr_id, "receiptId": rcpt_2, "receiptNumber": "RCV-B-2",
                    "deviceId": DEV_B1, "eventId": next_uuid(),
                    "items": [{
                        "transferItemId": tr_item, "receiptItemId": next_uuid(),
                        "usableScaled": 0, "damagedScaled": 0, "missingScaled": 1_000_000,
                        "notes": "Short 1", "reason": "missing"
                    }]
                }).to_string(),
                AT2
            ],
        )
        .unwrap();
        let disc_id: String = db
            .query_row(
                "SELECT id FROM stock_transfer_discrepancies WHERE stock_transfer_id=?1 AND discrepancy_type='missing'",
                params![tr_id],
                |r| r.get(0),
            )
            .unwrap();
        db.execute(
            "INSERT INTO transfer_resolution_requests(id,organization_id,user_id,discrepancy_id,device_id,resolution_notes,created_at) VALUES(?1,?2,?3,?4,?5,'Carrier credited',?6)",
            params![next_uuid(), ORG, USER_B, disc_id, DEV_B1, AT2],
        )
        .unwrap();
    }

    // Verify B's stock increased ONLY by the 2 usable units (2 + 2 = 4), WAC = (40000+20000)/4 = 15000!
    assert_eq!(
        count_i64(&branch_b, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{LOC_B}'")),
        4_000_000
    );
    assert_eq!(
        count_i64(&branch_b, &format!("SELECT average_cost_scaled FROM inventory_costs WHERE location_id='{LOC_B}'")),
        15_000_000_000
    );
    // Verify sync_outbox_enrich resolved dependsOnEventId from sync_inbox (NOT NULL!).
    let b_events = read_outbox(&branch_b, 0);
    assert_eq!(b_events.len(), 3);
    assert!(b_events[0]["payload"]["dependsOnEventId"].is_string());
    assert!(b_events[1]["payload"]["dependsOnEventId"].is_string());
    assert!(b_events[2]["payload"]["dependsOnEventId"].is_string());

    // Reverse direction: while Branch A's dispatch is still awaiting cloud application,
    // A must refuse inbound updates for that transfer instead of silently overwriting local state.
    let mut pending_check = b_events[0].clone();
    pending_check["cloud_sequence"] = json!(1);
    assert!(apply(&branch_a, ORG, BRANCH_A, DEV_A1, 0, &pending_check)
        .unwrap_err()
        .contains("awaiting cloud application"));
    // Once cloud marks Branch A's outbound transfer events applied, B's receipts & resolution project back onto A!
    {
        let db = Connection::open(&branch_a).unwrap();
        db.execute(
            "UPDATE sync_outbox SET sync_status='acknowledged',cloud_status='applied' WHERE aggregate_id=?1",
            params![tr_id],
        )
        .unwrap();
    }
    let mut cursor_a = 0i64;
    for (idx, mut e) in b_events.into_iter().enumerate() {
        let cursor = (idx as i64) + 1;
        e["cloud_sequence"] = json!(cursor);
        assert!(apply(&branch_c, ORG, BRANCH_C, DEV_C1, 0, &e).is_err());
        apply(&branch_a, ORG, BRANCH_A, DEV_A1, cursor_a, &e)
            .unwrap_or_else(|err| panic!("Branch A failed on {}: {err}", e["event_type"]));
        apply(&branch_a, ORG, BRANCH_A, DEV_A1, cursor_a, &e).unwrap();
        cursor_a = cursor;
    }
    assert_eq!(
        count_i64(&branch_a, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{transit_id}'")),
        0
    );
    assert_eq!(
        count_i64(&branch_a, &format!("SELECT COUNT(*) FROM stock_transfer_receipts WHERE stock_transfer_id='{tr_id}'")),
        2
    );
    assert_eq!(
        count_i64(&branch_a, &format!("SELECT COUNT(*) FROM stock_transfer_discrepancies WHERE stock_transfer_id='{tr_id}' AND status='resolved'")),
        1
    );
    assert_eq!(
        count_i64(&branch_a, &format!("SELECT COUNT(*) FROM inventory_balances WHERE location_id='{LOC_B}'")),
        0
    );

    // Pre-dispatch cancellation + central warehouse-to-branch transfer project cleanly onto B.
    let cancel_tr = next_uuid();
    let cancel_item = next_uuid();
    let wh_tr = next_uuid();
    let wh_item = next_uuid();
    let wh_transit = next_uuid();
    let a_seq = count_i64(&branch_a, "SELECT MAX(sequence_no) FROM sync_outbox");
    {
        let db = Connection::open(&branch_a).unwrap();
        db.execute(
            "INSERT INTO transfer_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, USER_A, DEV_A1,
                json!({
                    "transferId": cancel_tr, "transitId": next_uuid(),
                    "eventId": next_uuid(), "transferNumber": "TR-CANCEL-1",
                    "sourceId": LOC_A, "destinationId": LOC_B, "notes": "Cancelled",
                    "items": [{"itemId": cancel_item, "ingredientId": ING_BEEF, "quantityScaled": 1_000_000}]
                }).to_string(),
                AT2
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_cancel_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![next_uuid(), ORG, USER_A, cancel_tr, DEV_A1, AT2],
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, USER_A, DEV_A1,
                json!({
                    "transferId": wh_tr, "transitId": wh_transit,
                    "eventId": next_uuid(), "transferNumber": "TR-WH-1",
                    "sourceId": LOC_WH, "destinationId": LOC_B, "notes": "WH dispatch",
                    "items": [{"itemId": wh_item, "ingredientId": ING_BEEF, "quantityScaled": 2_000_000}]
                }).to_string(),
                AT2
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_submit_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![next_uuid(), ORG, USER_A, wh_tr, DEV_A1, AT2],
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_approval_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![next_uuid(), ORG, USER_A, wh_tr, DEV_A1, AT2],
        )
        .unwrap();
        db.execute(
            "INSERT INTO transfer_dispatch_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                next_uuid(), ORG, USER_A,
                json!({"transferId": wh_tr, "deviceId": DEV_A1, "eventId": next_uuid()}).to_string(),
                AT2
            ],
        )
        .unwrap();
    }
    for (idx, mut e) in read_outbox(&branch_a, a_seq).into_iter().enumerate() {
        let cursor = cursor_b + (idx as i64) + 1;
        e["cloud_sequence"] = json!(cursor);
        apply(&branch_b, ORG, BRANCH_B, DEV_B1, cursor_b, &e)
            .unwrap_or_else(|err| panic!("Branch B WH/cancel failed on {}: {err}", e["event_type"]));
        cursor_b = cursor;
    }
    assert_eq!(
        count_i64(&branch_b, &format!("SELECT COUNT(*) FROM stock_transfers WHERE id='{cancel_tr}' AND status='cancelled'")),
        1
    );
    assert_eq!(
        count_i64(&branch_b, &format!("SELECT COUNT(*) FROM stock_transfers WHERE id='{wh_tr}' AND status='in_transit'")),
        1
    );
    assert_eq!(
        count_i64(&branch_b, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{wh_transit}'")),
        2_000_000
    );
    assert_eq!(
        count_i64(&branch_b, &format!("SELECT COUNT(*) FROM inventory_balances WHERE location_id='{LOC_WH}'")),
        0
    );

    cleanup(branch_a);
    cleanup(branch_b);
    cleanup(branch_c);
}

const USER_C_ID: &str = "20000000-0000-4000-8000-000000000099";

#[test]
fn failed_sales_or_purchase_projection_rolls_back_and_preserves_cursor_and_outbox() {
    let src = new_db(BRANCH_A, DEV_A1, LOC_A, "A1", USER_A);
    let dst = new_db(BRANCH_A, DEV_A2, LOC_A, "A2", USER_A);
    seed_stock(&src, LOC_A, 5_000_000, 10_000_000_000, 50_000);
    seed_stock(&dst, LOC_A, 5_000_000, 10_000_000_000, 50_000);
    let pending_id = next_uuid();
    let other_agg = next_uuid();
    Connection::open(&dst)
        .unwrap()
        .execute(
            "INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
             VALUES(?1,?2,?3,'customer',?4,1,'customer.create','{}',?5,?5,?5)",
            params![pending_id, ORG, DEV_A2, other_agg, AT],
        )
        .unwrap();

    let order_id = next_uuid();
    let item_id = next_uuid();
    let pay_id = next_uuid();
    let db = Connection::open(&src).unwrap();
    db.execute(
        "INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?1,?2,?3)",
        params![
            next_uuid(),
            json!({
                "orderId": order_id, "organizationId": ORG, "branchId": BRANCH_A, "deviceId": DEV_A1,
                "userId": USER_A, "operation": "created", "orderNumber": "A1-FAIL",
                "idempotencyKey": next_uuid(), "orderType": "takeaway",
                "tableId": null, "customerId": null, "customerName": null, "customerPhone": null,
                "deliveryAddress": null, "deliveryRecipient": null, "deliveryFeeMinor": 0,
                "discountMinor": 0, "subtotalMinor": 50000, "taxMinor": 0, "totalMinor": 50000,
                "stockLocationId": LOC_A, "outboxId": next_uuid(),
                "deliveryId": next_uuid(),
                "items": [{
                    "id": item_id, "variantId": VAR_1, "quantity": 1, "unitPriceMinor": 50000,
                    "lineTotalMinor": 50000, "productName": "Burger", "variantName": "Regular",
                    "notes": null, "discountMinor": 0, "taxMinor": 0,
                    "taxRateName": null, "taxRateBasisPoints": 0, "modifiers": []
                }]
            })
            .to_string(),
            AT
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            next_uuid(), ORG, order_id, USER_A,
            json!([{"id": pay_id, "method": "cash", "amountMinor": 50000, "tenderedMinor": 50000}]).to_string(),
            AT
        ],
    )
    .unwrap();
    drop(db);

    Connection::open(&dst)
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_sale_move BEFORE INSERT ON stock_movements BEGIN SELECT RAISE(ABORT,'boom'); END;",
        )
        .unwrap();
    let mut sale_event = read_outbox(&src, 0)
        .into_iter()
        .find(|e| e["event_type"] == "order.finalized")
        .unwrap();
    sale_event["cloud_sequence"] = json!(1);
    assert!(apply(&dst, ORG, BRANCH_A, DEV_A2, 0, &sale_event).is_err());
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM orders"), 0);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM order_payments"), 0);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM sync_projection_context"), 0);
    assert_eq!(count_i64(&dst, "SELECT cloud_cursor FROM sync_download_state"), 0);
    assert_eq!(count_i64(&dst, "SELECT COUNT(*) FROM sync_outbox"), 1);
    assert_eq!(count_i64(&dst, "SELECT quantity_scaled FROM inventory_balances"), 5_000_000);
    cleanup(src);
    cleanup(dst);
}

fn read_full_outbox(path: &Path) -> Vec<Value> {
    let db = Connection::open(path).unwrap();
    let mut stmt = db
        .prepare(
            "SELECT id,idempotency_key,event_type,aggregate_type,aggregate_id,sequence_no,payload_version,occurred_at,device_id,payload
             FROM sync_outbox ORDER BY sequence_no",
        )
        .unwrap();
    stmt.query_map([], |r| {
        let id: String = r.get(0)?;
        let idem: Option<String> = r.get(1)?;
        let kind: String = r.get(2)?;
        let agg_type: String = r.get(3)?;
        let agg: String = r.get(4)?;
        let seq: i64 = r.get(5)?;
        let ver: i64 = r.get(6)?;
        let at: String = r.get(7)?;
        let dev: String = r.get(8)?;
        let payload: String = r.get(9)?;
        Ok(json!({
            "id": id,
            "idempotencyKey": idem.unwrap_or_else(|| id.clone()),
            "eventType": kind,
            "aggregateType": agg_type,
            "aggregateId": agg,
            "sequence": seq,
            "payloadVersion": ver,
            "occurredAt": at,
            "deviceId": dev,
            "payload": serde_json::from_str::<Value>(&payload).unwrap()
        }))
    })
    .unwrap()
    .map(Result::unwrap)
    .collect()
}

fn write_json(path: &Path, value: &Value) {
    fs::write(path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn seed_common_e2e_refs(path: &Path, include_table_and_customer: bool, include_remote_b: bool) {
    let db = Connection::open(path).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    if include_table_and_customer {
        db.execute(
            "INSERT INTO dining_tables(id,organization_id,branch_id,table_code,capacity,status,created_at,updated_at) VALUES(?1,?2,?3,'T1',4,'active',?4,?4)",
            params![TABLE_A, ORG, BRANCH_A, AT],
        )
        .unwrap();
        db.execute(
            "INSERT INTO customers(id,organization_id,code,name,phone,created_at,updated_at) VALUES(?1,?2,'C1','Ali','03001234567',?3,?3)",
            params![CUST, ORG, AT],
        )
        .unwrap();
    }
    if include_remote_b {
        db.execute(
            "INSERT INTO branches(id,organization_id,code,name,status,created_at,updated_at) VALUES(?1,?2,'B','Branch B','active',?3,?3)",
            params![BRANCH_B, ORG, AT],
        )
        .unwrap();
        db.execute(
            "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at) VALUES(?1,?2,?3,'LOC-B','Branch B Stock','branch','active',?4,?4)",
            params![LOC_B, ORG, BRANCH_B, AT],
        )
        .unwrap();
        db.execute(
            "INSERT OR IGNORE INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?5)",
            params![next_uuid(), ORG, USER_A, BRANCH_B, AT],
        )
        .unwrap();
    }
}

#[test]
#[ignore]
fn e2e_bidirectional_sqlite_bridge() {
    let dir = PathBuf::from(std::env::var("SYNC_E2E_DIR").expect("SYNC_E2E_DIR required"));
    let step = std::env::var("SYNC_E2E_STEP").expect("SYNC_E2E_STEP required");
    fs::create_dir_all(&dir).unwrap();

    if step == "produce_a" {
        let a_path = new_db(BRANCH_A, DEV_A1, LOC_A, "A1", USER_A);
        let a2_path = new_db(BRANCH_A, DEV_A2, LOC_A, "A2", USER_A);
        let b_path = new_db(BRANCH_B, DEV_B1, LOC_B, "B1", USER_B);
        let c_path = new_db(BRANCH_C, DEV_C1, LOC_C, "C1", USER_A);

        seed_stock(&a_path, LOC_A, 10_000_000, 10_000_000_000, 100_000);
        seed_stock(&a2_path, LOC_A, 10_000_000, 10_000_000_000, 100_000);
        seed_stock(&b_path, LOC_B, 2_000_000, 10_000_000_000, 20_000);
        seed_common_e2e_refs(&a_path, true, true);
        seed_common_e2e_refs(&a2_path, true, false);

        let order_void = next_uuid();
        let item_void = next_uuid();
        let pay_void = next_uuid();
        let ref_void = next_uuid();
        let order_done = next_uuid();
        let item_done = next_uuid();
        let pay_done = next_uuid();
        let po_id = next_uuid();
        let po_line = next_uuid();
        let inv_id = next_uuid();
        let inv_line = next_uuid();
        let inv_move = next_uuid();
        let sup_pay = next_uuid();
        let tr_id = next_uuid();
        let tr_item = next_uuid();
        let tr_transit = next_uuid();

        let db = Connection::open(&a_path).unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        // 1. Order 1: draft -> finalized (invoice) -> printed -> voided (refund + reversal)
        db.execute(
            "INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?1,?2,?3)",
            params![
                next_uuid(),
                json!({
                    "orderId": order_void, "organizationId": ORG, "branchId": BRANCH_A, "deviceId": DEV_A1,
                    "userId": USER_A, "operation": "created", "orderNumber": "E2E-VOID-1",
                    "idempotencyKey": next_uuid(), "orderType": "dine_in",
                    "tableId": TABLE_A, "customerId": CUST, "customerName": "Ali",
                    "customerPhone": "03001234567", "deliveryAddress": null, "deliveryRecipient": null,
                    "deliveryFeeMinor": 0, "discountMinor": 0, "subtotalMinor": 50000, "taxMinor": 0,
                    "totalMinor": 50000, "stockLocationId": LOC_A, "outboxId": next_uuid(),
                    "deliveryId": next_uuid(),
                    "items": [{
                        "id": item_void, "variantId": VAR_1, "quantity": 1, "unitPriceMinor": 50000,
                        "lineTotalMinor": 50000, "productName": "Burger", "variantName": "Regular",
                        "notes": "No onions", "discountMinor": 0, "taxMinor": 0,
                        "taxRateName": null, "taxRateBasisPoints": 0, "modifiers": []
                    }]
                }).to_string(),
                AT
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, order_void, USER_A,
                json!([{"id": pay_void, "method": "cash", "amountMinor": 50000, "tenderedMinor": 50000}]).to_string(),
                AT
            ],
        ).unwrap();
        let (invoice_id, invoice_num): (String, String) = db
            .query_row(
                "SELECT id,invoice_number FROM customer_invoices WHERE order_id=?1",
                params![order_void],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        db.execute(
            "INSERT INTO printer_config_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, USER_A, DEV_A1,
                json!({
                    "printerId": Value::Null, "branchId": BRANCH_A, "name": "Counter",
                    "osPrinterName": "SECRET-E2E-PRINTER", "printerRole": "both",
                    "paperWidthMm": 80, "isDefault": 1, "enabled": 1
                }).to_string(),
                AT2
            ],
        ).unwrap();
        let printer_id: String = db
            .query_row(
                "SELECT id FROM printer_devices WHERE organization_id=?1 AND device_id=?2 LIMIT 1",
                params![ORG, DEV_A1],
                |r| r.get(0),
            )
            .unwrap();
        let k_job = next_uuid();
        let i_job = next_uuid();
        db.execute(
            "INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
             VALUES(?1,?2,?3,?4,?5,'pending',?6,?7,?7,?8,?9,NULL,?10,?11,0)",
            params![
                k_job, ORG, BRANCH_A, order_void, printer_id,
                json!({"orderId": order_void, "orderItemId": item_void, "productName": "Burger", "quantity": 1, "printerName": "SECRET-E2E-PRINTER", "reprintReason": null}).to_string(),
                AT2, item_void, next_uuid(), USER_A, DEV_A1
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,attempted_at,succeeded,error_message,created_at,updated_at,attempt_number,status,reprint_reason,attempted_by,device_id,error_code)
             VALUES(?1,?2,?3,?4,1,NULL,?4,?4,1,'submitted',NULL,?5,?6,NULL)",
            params![next_uuid(), ORG, k_job, AT2, USER_A, DEV_A1],
        ).unwrap();
        db.execute(
            "INSERT INTO invoice_print_jobs(id,organization_id,invoice_id,printer_device_id,status,attempts,created_at,updated_at,idempotency_key,parent_job_id,created_by,device_id,invoice_number_snapshot,payload_snapshot)
             VALUES(?1,?2,?3,?4,'pending',0,?5,?5,?6,NULL,?7,?8,?9,?10)",
            params![
                i_job, ORG, invoice_id, printer_id, AT2, next_uuid(), USER_A, DEV_A1, invoice_num,
                json!({"invoiceId": invoice_id, "invoiceNumber": invoice_num, "reprintReason": null, "snapshot": {"invoiceNumber": invoice_num, "totalMinor": 50000}}).to_string()
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO invoice_print_attempts(id,organization_id,invoice_print_job_id,attempted_at,succeeded,error_message,status,attempted_by,device_id,attempt_number,reprint_reason,created_at,updated_at,error_code)
             VALUES(?1,?2,?3,?4,1,NULL,'submitted',?5,?6,1,NULL,?4,?4,NULL)",
            params![next_uuid(), ORG, i_job, AT2, USER_A, DEV_A1],
        ).unwrap();
        db.execute(
            "INSERT INTO order_void_requests(id,organization_id,order_id,user_id,refunds_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, order_void, USER_A,
                json!([{"id": ref_void, "paymentId": pay_void, "amountMinor": 50000, "method": "cash"}]).to_string(),
                AT2
            ],
        ).unwrap();
        // 2. Order 2: draft -> finalized -> completed
        db.execute(
            "INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?1,?2,?3)",
            params![
                next_uuid(),
                json!({
                    "orderId": order_done, "organizationId": ORG, "branchId": BRANCH_A, "deviceId": DEV_A1,
                    "userId": USER_A, "operation": "created", "orderNumber": "E2E-DONE-1",
                    "idempotencyKey": next_uuid(), "orderType": "takeaway",
                    "tableId": null, "customerId": null, "customerName": null,
                    "customerPhone": null, "deliveryAddress": null, "deliveryRecipient": null,
                    "deliveryFeeMinor": 0, "discountMinor": 0, "subtotalMinor": 50000, "taxMinor": 0,
                    "totalMinor": 50000, "stockLocationId": LOC_A, "outboxId": next_uuid(),
                    "deliveryId": next_uuid(),
                    "items": [{
                        "id": item_done, "variantId": VAR_1, "quantity": 1, "unitPriceMinor": 50000,
                        "lineTotalMinor": 50000, "productName": "Burger", "variantName": "Regular",
                        "notes": null, "discountMinor": 0, "taxMinor": 0,
                        "taxRateName": null, "taxRateBasisPoints": 0, "modifiers": []
                    }]
                }).to_string(),
                AT
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, order_done, USER_A,
                json!([{"id": pay_done, "method": "card", "amountMinor": 50000, "tenderedMinor": 50000}]).to_string(),
                AT
            ],
        ).unwrap();
        db.execute(
            "UPDATE orders SET status='completed',last_actor_user_id=?1,updated_at=?2 WHERE id=?3",
            params![USER_A, AT2, order_done],
        ).unwrap();
        // 3. Purchasing: supplier -> PO -> approve -> receive (+3.0 @ 10000) -> payment
        db.execute(
            "INSERT INTO supplier_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, USER_A, DEV_A1,
                json!({
                    "supplierId": SUP, "eventId": next_uuid(), "code": "SUP-E2E",
                    "name": "E2E Meat Co", "status": "active", "category": "Food",
                    "contactPerson": "Usman", "phone": "03009998888", "email": null,
                    "address": null, "taxRegistration": null, "notes": null, "paymentTermsDays": 15
                }).to_string(),
                AT
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO purchase_order_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, USER_A, DEV_A1,
                json!({
                    "orderId": po_id, "eventId": next_uuid(), "orderNumber": "PO-E2E-1",
                    "supplierId": SUP, "locationId": LOC_A, "expectedAt": null, "notes": null,
                    "items": [{
                        "id": po_line, "ingredientId": ING_BEEF, "quantityScaled": 3_000_000,
                        "purchaseQuantityScaled": 3_000_000, "purchaseUnitId": UNIT_G,
                        "conversionFactorScaled": 1_000_000, "unitCostScaled": 10_000_000_000i64
                    }]
                }).to_string(),
                AT
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO purchase_approval_requests(id,organization_id,user_id,order_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![next_uuid(), ORG, USER_A, po_id, DEV_A1, AT],
        ).unwrap();
        db.execute(
            "INSERT INTO purchase_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, USER_A, DEV_A1,
                json!({
                    "invoiceId": inv_id, "eventId": next_uuid(), "supplierId": SUP,
                    "locationId": LOC_A, "purchaseOrderId": po_id, "invoiceNumber": "PINV-E2E-1",
                    "invoicedAt": AT, "totalMinor": 30000, "discountMinor": 0, "taxMinor": 0, "chargesMinor": 0,
                    "items": [{
                        "id": inv_line, "movementId": inv_move, "ingredientId": ING_BEEF,
                        "purchaseQuantityScaled": 3_000_000, "quantityScaled": 3_000_000,
                        "purchaseUnitId": UNIT_G, "conversionFactorScaled": 1_000_000,
                        "purchaseUnitPriceMinor": 10000, "lineDiscountMinor": 0,
                        "netLineMinor": 30000, "unitCostScaled": 10_000_000_000i64,
                        "lineTotalMinor": 30000
                    }]
                }).to_string(),
                AT
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO supplier_payment_write_requests(id,organization_id,user_id,supplier_id,invoice_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                next_uuid(), ORG, USER_A, SUP, inv_id, DEV_A1,
                json!({
                    "paymentId": sup_pay, "eventId": next_uuid(), "amountMinor": 10000,
                    "paidAt": AT, "method": "cash", "reference": "CASH-E2E", "notes": null
                }).to_string(),
                AT
            ],
        ).unwrap();
        // 4. Transfer A -> B (4.0 beef) dispatched offline (sets status='in_transit'!)
        db.execute(
            "INSERT INTO transfer_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                next_uuid(), ORG, USER_A, DEV_A1,
                json!({
                    "transferId": tr_id, "transitId": tr_transit,
                    "eventId": next_uuid(), "transferNumber": "TR-E2E-1",
                    "sourceId": LOC_A, "destinationId": LOC_B, "notes": "E2E branch transfer",
                    "items": [{"itemId": tr_item, "ingredientId": ING_BEEF, "quantityScaled": 4_000_000}]
                }).to_string(),
                AT
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO transfer_submit_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![next_uuid(), ORG, USER_A, tr_id, DEV_A1, AT],
        ).unwrap();
        db.execute(
            "INSERT INTO transfer_approval_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![next_uuid(), ORG, USER_A, tr_id, DEV_A1, AT],
        ).unwrap();
        db.execute(
            "INSERT INTO transfer_dispatch_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                next_uuid(), ORG, USER_A,
                json!({
                    "transferId": tr_id, "deviceId": DEV_A1, "eventId": next_uuid(),
                    "items": [{"transferItemId": tr_item, "quantityScaled": 4_000_000}]
                }).to_string(),
                AT
            ],
        ).unwrap();
        drop(db);

        fs::copy(&a_path, dir.join("desktop_a.db")).unwrap();
        fs::copy(&a2_path, dir.join("desktop_a2.db")).unwrap();
        fs::copy(&b_path, dir.join("desktop_b.db")).unwrap();
        fs::copy(&c_path, dir.join("desktop_c.db")).unwrap();
        write_json(&dir.join("a_outbox.json"), &Value::Array(read_full_outbox(&a_path)));
        write_json(
            &dir.join("meta.json"),
            &json!({
                "org": ORG, "branchA": BRANCH_A, "branchB": BRANCH_B, "branchC": BRANCH_C,
                "devA1": DEV_A1, "devA2": DEV_A2, "devB1": DEV_B1, "devC1": DEV_C1,
                "userA": USER_A, "userB": USER_B, "locA": LOC_A, "locB": LOC_B, "locC": LOC_C,
                "unitG": UNIT_G, "unitKg": UNIT_KG, "ingBeef": ING_BEEF,
                "prod": PROD, "var1": VAR_1, "recipe1": RECIPE_1,
                "tableA": TABLE_A, "cust": CUST, "sup": SUP,
                "orderVoid": order_void, "orderDone": order_done,
                "trId": tr_id, "trItem": tr_item, "trTransit": tr_transit,
                "at": AT
            }),
        );
        cleanup(a_path);
        cleanup(a2_path);
        cleanup(b_path);
        cleanup(c_path);
    } else if step == "project_b_and_receive" {
        let meta = read_json(&dir.join("meta.json"));
        let tr_id = meta["trId"].as_str().unwrap();
        let tr_item = meta["trItem"].as_str().unwrap();
        let tr_transit = meta["trTransit"].as_str().unwrap();
        let a2_path = dir.join("desktop_a2.db");
        let b_path = dir.join("desktop_b.db");
        let c_path = dir.join("desktop_c.db");

        // Project A2 changes downloaded from MySQL /changes onto Desktop A2.
        let mut cursor_a2 = 0i64;
        let a2_changes = read_json(&dir.join("a2_changes.json"));
        for e in a2_changes.as_array().unwrap() {
            let seq = e["cloud_sequence"]
                .as_i64()
                .or_else(|| e["cloud_sequence"].as_str().and_then(|s| s.parse().ok()))
                .unwrap();
            apply(&a2_path, ORG, BRANCH_A, DEV_A2, cursor_a2, e)
                .unwrap_or_else(|err| panic!("A2 failed on {} ({seq}): {err}", e["event_type"]));
            apply(&a2_path, ORG, BRANCH_A, DEV_A2, cursor_a2, e).unwrap();
            cursor_a2 = seq;
        }
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM orders WHERE status='voided' AND payment_status='refunded'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM orders WHERE status='completed'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM customer_invoices WHERE invoice_snapshot IS NOT NULL"), 2);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM suppliers WHERE id='20000000-0000-4000-8000-000000000025'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM purchase_invoices WHERE invoice_number='PINV-E2E-1'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM supplier_payments WHERE amount_minor=10000"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM printer_devices WHERE address NOT LIKE '%SECRET%'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM kitchen_print_attempts WHERE status='submitted'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM invoice_print_attempts WHERE status='submitted'"), 1);
        assert_eq!(count_i64(&a2_path, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{LOC_A}'")), 8_000_000);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM sync_outbox"), 0);

        // Unauthorized Branch C must receive NO branch-A/transfer events from /changes,
        // and direct apply() on C must also reject A's sale and transfer events.
        let c_changes = read_json(&dir.join("c_changes.json"));
        for e in c_changes.as_array().unwrap() {
            let et = e["event_type"].as_str().unwrap();
            assert!(!et.starts_with("order.") && !et.starts_with("transfer.") && !et.starts_with("printing."), "C leaked {et}");
        }
        for e in a2_changes.as_array().unwrap() {
            let et = e["event_type"].as_str().unwrap();
            if et.starts_with("order.") || et.starts_with("transfer.") {
                assert!(apply(&c_path, ORG, BRANCH_C, DEV_C1, 0, e).is_err(), "C accepted {et}");
            }
        }

        // Project B changes downloaded from MySQL /changes onto Desktop B.
        let mut cursor_b = 0i64;
        let b_changes = read_json(&dir.join("b_changes.json"));
        for e in b_changes.as_array().unwrap() {
            let seq = e["cloud_sequence"]
                .as_i64()
                .or_else(|| e["cloud_sequence"].as_str().and_then(|s| s.parse().ok()))
                .unwrap();
            apply(&b_path, ORG, BRANCH_B, DEV_B1, cursor_b, e)
                .unwrap_or_else(|err| panic!("B failed on {} ({seq}): {err}", e["event_type"]));
            apply(&b_path, ORG, BRANCH_B, DEV_B1, cursor_b, e).unwrap();
            cursor_b = seq;
        }
        assert_eq!(count_i64(&b_path, "SELECT COUNT(*) FROM orders"), 0);
        assert_eq!(count_i64(&b_path, &format!("SELECT COUNT(*) FROM inventory_balances WHERE location_id='{LOC_A}'")), 0);
        assert_eq!(count_i64(&b_path, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{tr_transit}'")), 4_000_000);

        // B goes offline: partial receipt 1 (2 usable + 1 damaged), partial receipt 2 (1 missing), resolve discrepancy.
        let db = Connection::open(&b_path).unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        db.execute(
            "INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                next_uuid(), ORG, USER_B,
                json!({
                    "transferId": tr_id, "receiptId": next_uuid(), "receiptNumber": "RCV-E2E-1",
                    "deviceId": DEV_B1, "eventId": next_uuid(),
                    "items": [{
                        "transferItemId": tr_item, "receiptItemId": next_uuid(),
                        "usableScaled": 2_000_000, "damagedScaled": 1_000_000, "missingScaled": 0,
                        "notes": "Damaged box", "reason": "transit damage"
                    }]
                }).to_string(),
                AT2
            ],
        ).unwrap();
        db.execute(
            "INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                next_uuid(), ORG, USER_B,
                json!({
                    "transferId": tr_id, "receiptId": next_uuid(), "receiptNumber": "RCV-E2E-2",
                    "deviceId": DEV_B1, "eventId": next_uuid(),
                    "items": [{
                        "transferItemId": tr_item, "receiptItemId": next_uuid(),
                        "usableScaled": 0, "damagedScaled": 0, "missingScaled": 1_000_000,
                        "notes": "Missing 1", "reason": "missing"
                    }]
                }).to_string(),
                AT2
            ],
        ).unwrap();
        let disc_id: String = db
            .query_row(
                "SELECT id FROM stock_transfer_discrepancies WHERE stock_transfer_id=?1 AND discrepancy_type='missing'",
                params![tr_id],
                |r| r.get(0),
            )
            .unwrap();
        db.execute(
            "INSERT INTO transfer_resolution_requests(id,organization_id,user_id,discrepancy_id,device_id,resolution_notes,created_at) VALUES(?1,?2,?3,?4,?5,'Carrier credited',?6)",
            params![next_uuid(), ORG, USER_B, disc_id, DEV_B1, AT2],
        ).unwrap();
        drop(db);
        assert_eq!(count_i64(&b_path, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{LOC_B}'")), 4_000_000);
        write_json(&dir.join("b_outbox.json"), &Value::Array(read_full_outbox(&b_path)));
    } else if step == "project_a_reverse" {
        let meta = read_json(&dir.join("meta.json"));
        let tr_id = meta["trId"].as_str().unwrap();
        let tr_transit = meta["trTransit"].as_str().unwrap();
        let a_path = dir.join("desktop_a.db");
        let a1_changes = read_json(&dir.join("a1_changes.json"));
        let events = a1_changes.as_array().unwrap();
        assert_eq!(events.len(), 3);
        let outbox_before = count_i64(&a_path, "SELECT COUNT(*) FROM sync_outbox");

        // Must refuse while A's own transfer events remain pending cloud application.
        assert!(apply(&a_path, ORG, BRANCH_A, DEV_A1, 0, &events[0])
            .unwrap_err()
            .contains("awaiting cloud application"));
        // Mark A's uploaded events cloud-applied (matching sync client post-application state).
        {
            let db = Connection::open(&a_path).unwrap();
            db.execute(
                "UPDATE sync_outbox SET sync_status='acknowledged',cloud_status='applied' WHERE aggregate_id=?1",
                params![tr_id],
            ).unwrap();
        }
        let mut cursor_a = 0i64;
        for e in events {
            let seq = e["cloud_sequence"]
                .as_i64()
                .or_else(|| e["cloud_sequence"].as_str().and_then(|s| s.parse().ok()))
                .unwrap();
            apply(&a_path, ORG, BRANCH_A, DEV_A1, cursor_a, e)
                .unwrap_or_else(|err| panic!("A1 reverse failed on {} ({seq}): {err}", e["event_type"]));
            apply(&a_path, ORG, BRANCH_A, DEV_A1, cursor_a, e).unwrap();
            cursor_a = seq;
        }
        assert_eq!(count_i64(&a_path, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{tr_transit}'")), 0);
        assert_eq!(count_i64(&a_path, &format!("SELECT COUNT(*) FROM stock_transfer_receipts WHERE stock_transfer_id='{tr_id}'")), 2);
        assert_eq!(count_i64(&a_path, &format!("SELECT COUNT(*) FROM stock_transfer_discrepancies WHERE stock_transfer_id='{tr_id}' AND status='resolved'")), 1);
        assert_eq!(count_i64(&a_path, &format!("SELECT COUNT(*) FROM inventory_balances WHERE location_id='{LOC_B}'")), 0);
        assert_eq!(count_i64(&a_path, "SELECT COUNT(*) FROM sync_outbox"), outbox_before);
    } else if step == "project_web_changes" {
        let a2_path = dir.join("desktop_a2.db");
        let c_path = dir.join("desktop_c.db");
        let web_meta = read_json(&dir.join("web_meta.json"));
        let web_order_id = web_meta["orderId"].as_str().unwrap();
        let web_invoice_id = web_meta["invoiceId"].as_str().unwrap();
        let expected_balance = web_meta["expectedBalanceScaled"].as_i64().unwrap();
        let cursor_before = count_i64(&a2_path, "SELECT cloud_cursor FROM sync_download_state");
        let outbox_before = count_i64(&a2_path, "SELECT COUNT(*) FROM sync_outbox");
        let events_val = read_json(&dir.join("web_changes.json"));
        let events = events_val.as_array().unwrap();
        assert_eq!(events.len(), 5, "Expected draft create, draft update, finalized, invoice, completed");

        let mut cursor = cursor_before;
        for e in events {
            let seq = e["cloud_sequence"]
                .as_i64()
                .or_else(|| e["cloud_sequence"].as_str().and_then(|s| s.parse().ok()))
                .unwrap();
            apply(&a2_path, ORG, BRANCH_A, DEV_A2, cursor, e)
                .unwrap_or_else(|err| panic!("Desktop A2 rejected Web event {} ({seq}): {err}", e["event_type"]));
            // Replay must be idempotent and never duplicate orders, items, payments, invoices or stock movements.
            apply(&a2_path, ORG, BRANCH_A, DEV_A2, cursor, e).unwrap();
            cursor = seq;
        }
        assert_eq!(count_i64(&a2_path, &format!("SELECT COUNT(*) FROM orders WHERE id='{web_order_id}' AND status='completed' AND payment_status='paid'")), 1);
        assert_eq!(count_i64(&a2_path, &format!("SELECT COUNT(*) FROM order_items WHERE order_id='{web_order_id}' AND quantity=2 AND notes='No onion'")), 1);
        assert_eq!(count_i64(&a2_path, &format!("SELECT COUNT(*) FROM order_payments WHERE order_id='{web_order_id}'")), 2);
        assert_eq!(count_i64(&a2_path, &format!("SELECT COUNT(*) FROM customer_invoices WHERE id='{web_invoice_id}' AND order_id='{web_order_id}'")), 1);
        assert_eq!(count_i64(&a2_path, &format!("SELECT COUNT(*) FROM stock_movements WHERE source_type='sale' AND source_id='{web_order_id}'")), 1);
        assert_eq!(count_i64(&a2_path, &format!("SELECT COUNT(*) FROM delivery_details WHERE order_id='{web_order_id}'")), 1);
        assert_eq!(count_i64(&a2_path, &format!("SELECT quantity_scaled FROM inventory_balances WHERE location_id='{LOC_A}'")), expected_balance);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM sync_outbox"), outbox_before);
        // Unauthorized Branch C must reject Web Branch-A sales events.
        for e in events {
            assert!(apply(&c_path, ORG, BRANCH_C, DEV_C1, 0, e).is_err(), "Branch C accepted Web event {}", e["event_type"]);
        }
    } else if step == "project_9b4_web_events" {
        let a2_path = dir.join("desktop_9b4.db");
        let meta = read_json(&dir.join("meta_9b4.json"));
        let events_val = read_json(&dir.join("events_9b4.json"));
        let events = events_val.as_array().unwrap();
        let db = Connection::open(&a2_path).unwrap();
        let migrations =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../database/sqlite/migrations");
        let mut files: Vec<_> = fs::read_dir(migrations)
            .unwrap()
            .map(|f| f.unwrap().path())
            .filter(|p| p.extension().is_some_and(|e| e == "sql"))
            .collect();
        files.sort();
        for file in files {
            db.execute_batch(&fs::read_to_string(&file).unwrap())
                .unwrap();
        }
        let org = meta["org"].as_str().unwrap();
        let branch = meta["branchA"].as_str().unwrap();
        let dev = meta["devA2"].as_str().unwrap();
        let user = meta["userA"].as_str().unwrap();
        let unit = meta["unitG"].as_str().unwrap();
        let loc = meta["locA"].as_str().unwrap();
        let prod = meta["prod"].as_str().unwrap();
        let variant = meta["var1"].as_str().unwrap();
        let ing_base = meta["ingBeef"].as_str().unwrap();
        let at = meta["at"].as_str().unwrap();
        db.execute("INSERT INTO organizations(id,name,code,created_at,updated_at) VALUES(?1,'Test','TEST',?2,?2)", params![org, at]).unwrap();
        db.execute("INSERT INTO branches(id,organization_id,code,name,created_at,updated_at) VALUES(?1,?2,'A','Branch A',?3,?3)", params![branch, org, at]).unwrap();
        db.execute("INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at) VALUES(?1,?2,?3,'A2','A2','pos','active',?4,?4)", params![dev, org, branch, at]).unwrap();
        db.execute("INSERT INTO users(id,organization_id,email,display_name,created_at,updated_at) VALUES(?1,?2,'u@test.local','User',?3,?3)", params![user, org, at]).unwrap();
        db.execute("INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?1,?2,'g','Gram','mass',?3,?3)", params![unit, org, at]).unwrap();
        db.execute("INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,created_at,updated_at) VALUES(?1,?2,?3,'LA','Stock A','branch',?4,?4)", params![loc, org, branch, at]).unwrap();
        db.execute("INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,created_at,updated_at) VALUES(?1,?2,'BEEF','Beef',?3,?4,?4)", params![ing_base, org, unit, at]).unwrap();
        db.execute("INSERT INTO products(id,organization_id,code,name,product_type,created_at,updated_at) VALUES(?1,?2,'P1','Burger','prepared',?3,?3)", params![prod, org, at]).unwrap();
        db.execute("INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,created_at,updated_at) VALUES(?1,?2,?3,'V1','Classic',50000,?4,?4)", params![variant, org, prod, at]).unwrap();
        db.execute("INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity_scaled,updated_at) VALUES(?1,?2,?3,?4,10000000,?5)", params![next_uuid(), org, loc, ing_base, at]).unwrap();
        db.execute("INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity_scaled,average_cost_scaled,inventory_value_minor,updated_at) VALUES(?1,?2,?3,?4,10000000,10000000000,100000,?5)", params![next_uuid(), org, loc, ing_base, at]).unwrap();
        db.execute("INSERT INTO provisioning_state(organization_id,branch_id,device_id,snapshot_version,schema_version,install_status,created_at,updated_at) VALUES(?1,?2,?3,'v1',1,'installed',?4,?4)", params![org, branch, dev, at]).unwrap();
        db.execute("INSERT INTO sync_download_state(organization_id,branch_id,device_id,cloud_cursor,created_at,updated_at) VALUES(?1,?2,?3,0,?4,?4)", params![org, branch, dev, at]).unwrap();
        drop(db);

        let mut cursor = 0i64;
        for e in events {
            let seq = e["cloud_sequence"]
                .as_i64()
                .or_else(|| e["cloud_sequence"].as_str().and_then(|s| s.parse().ok()))
                .unwrap();
            apply(&a2_path, org, branch, dev, cursor, e)
                .unwrap_or_else(|err| panic!("9B.4 Rust apply failed on {} ({seq}): {err}", e["event_type"]));
            apply(&a2_path, org, branch, dev, cursor, e).unwrap();
            cursor = seq;
        }
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM ingredients WHERE code='ONION'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM suppliers WHERE code='SUPWEB'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM customers WHERE name='Web Guest'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM recipes WHERE version=2"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM printer_devices WHERE address NOT LIKE '%SECRET%'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM kitchen_print_jobs"), 2);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM kitchen_print_attempts"), 3);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM kitchen_print_attempts WHERE status='failed'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM kitchen_print_attempts WHERE status='submitted' AND reprint_reason='Rider copy'"), 1);
        assert_eq!(count_i64(&a2_path, "SELECT COUNT(*) FROM sync_outbox"), 0);
        // Ensure recipe.item.created stays rejected so cursor never advances.
        let bad = json!({"id":next_uuid(),"event_type":"recipe.item.created","aggregate_id":next_uuid(),"sequence_no":1,"payload_version":2,"cloud_sequence":cursor+1,"device_id":dev,"payload":{"contractVersion":2,"organizationId":org,"branchId":branch,"deviceId":dev}});
        assert!(apply(&a2_path, org, branch, dev, cursor, &bad).is_err());
        assert_eq!(count_i64(&a2_path, "SELECT cloud_cursor FROM sync_download_state"), cursor);
    } else {
        panic!("Unknown SYNC_E2E_STEP: {step}");
    }
}
