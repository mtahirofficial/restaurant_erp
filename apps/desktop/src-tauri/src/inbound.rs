//! Applies supported applied cloud snapshots without running local business workflows.
use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{path::Path, time::Duration};
use tauri::Manager;
use uuid::Uuid;

#[path = "inbound_inventory.rs"]
mod inventory;

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Missing or invalid {key}"))
}
fn id<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    let result = text(value, key)?;
    Uuid::parse_str(result).map_err(|_| format!("Invalid {key}"))?;
    Ok(result)
}
fn optional_text<'a>(value: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match value.get(key) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        _ => Err(format!("Invalid {key}")),
    }
}
fn scaled(value: &Value, key: &str, positive: bool) -> Result<i64, String> {
    let n = value
        .get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("Invalid {key}"))?;
    // The shared JSON contract uses safe integers.
    if n < if positive { 1 } else { 0 } || n > 9_007_199_254_740_991 {
        return Err(format!("Out of range {key}"));
    }
    Ok(n)
}
fn decimal(n: i64) -> String {
    let fraction = format!("{:06}", n % 1_000_000);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        (n / 1_000_000).to_string()
    } else {
        format!("{}.{}", n / 1_000_000, fraction)
    }
}
fn reference(tx: &Transaction<'_>, table: &str, org: &str, key: &str) -> Result<(), String> {
    // Table names are fixed at each call site.
    let exists: bool = tx
        .query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE organization_id=?1 AND id=?2)"),
            params![org, key],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !exists {
        return Err(format!(
            "Missing local {table} reference; provisioning or review is required."
        ));
    }
    Ok(())
}
fn fresh(
    tx: &Transaction<'_>,
    table: &str,
    org: &str,
    key: &str,
    at: &str,
    creating: bool,
) -> Result<(), String> {
    let query = format!(
        "SELECT organization_id, julianday(updated_at), julianday(?1) FROM {table} WHERE id=?2"
    );
    let existing: Option<(String, Option<f64>, Option<f64>)> = tx
        .query_row(&query, params![at, key], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()
        .map_err(|e| e.to_string())?;
    match existing {
        Some((owner, old, new)) => {
            if owner != org || creating {
                return Err(format!("Conflicting {table} identity."));
            }
            if !matches!((old,new),(Some(a),Some(b)) if b>a) {
                return Err(format!("A newer or equally dated {table} record exists."));
            }
        }
        None if !creating => return Err(format!("Missing {table} record.")),
        None => {
            let valid: bool = tx
                .query_row("SELECT julianday(?1) IS NOT NULL", [at], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            if !valid {
                return Err("Invalid snapshot timestamp.".into());
            }
        }
    }
    Ok(())
}

fn reduce(
    tx: &Transaction<'_>,
    org: &str,
    event_type: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let s = &p["snapshot"];
    match event_type {
        "inventory.adjustment" | "inventory.wastage" | "inventory_count.finalized" => {
            inventory::reduce(tx, org, event_type, aggregate, p)?;
        }
        "customer.create" | "customer.update" => {
            let key = id(s, "id")?;
            if key != aggregate || text(p, "entityId")? != key {
                return Err("Customer identity differs.".into());
            }
            let at = text(s, "updatedAt")?;
            fresh(
                tx,
                "customers",
                org,
                key,
                at,
                event_type == "customer.create",
            )?;
            tx.execute("INSERT INTO customers(id,organization_id,code,name,phone,email,created_at,updated_at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(id) DO UPDATE SET
                code=excluded.code,name=excluded.name,phone=excluded.phone,email=excluded.email,updated_at=excluded.updated_at",
                params![key,org,text(s,"code")?,text(s,"name")?,optional_text(s,"phone")?,optional_text(s,"email")?,
                    text(s,"createdAt")?,at]).map_err(|e| e.to_string())?;
        }
        "ingredient.created" | "ingredient.updated" => {
            let key = id(s, "id")?;
            if key != aggregate || text(p, "entityId")? != key {
                return Err("Ingredient identity differs.".into());
            }
            let base = id(s, "baseUnitId")?;
            reference(tx, "units", org, base)?;
            let purchase = optional_text(s, "purchaseUnitId")?;
            if let Some(unit) = purchase {
                reference(tx, "units", org, unit)?;
            }
            let at = text(s, "updatedAt")?;
            fresh(
                tx,
                "ingredients",
                org,
                key,
                at,
                event_type == "ingredient.created",
            )?;
            let min = scaled(s, "minimumStockScaled", false)?;
            let reorder = scaled(s, "reorderLevelScaled", false)?;
            let active = s["active"].as_bool().ok_or("Invalid ingredient status")?;
            // Local-edit markers activate the outgoing SQLite trigger. A cloud
            // projection must not be emitted again as a new local edit.
            tx.execute("INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,purchase_unit_id,description,
                minimum_stock_scaled,reorder_level_scaled,is_active,created_at,updated_at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12) ON CONFLICT(id) DO UPDATE SET
                code=excluded.code,name=excluded.name,base_unit_id=excluded.base_unit_id,purchase_unit_id=excluded.purchase_unit_id,
                description=excluded.description,minimum_stock_scaled=excluded.minimum_stock_scaled,
                reorder_level_scaled=excluded.reorder_level_scaled,is_active=excluded.is_active,updated_at=excluded.updated_at,
                last_changed_by=NULL,last_changed_device_id=NULL,last_changed_operation=NULL",
                params![key,org,text(s,"code")?,text(s,"name")?,base,purchase,optional_text(s,"description")?,
                    min,reorder,active as i64,text(s,"createdAt")?,at]).map_err(|e| e.to_string())?;
        }
        "recipe.version.created" => {
            let key = id(s, "id")?;
            if key != aggregate || text(p, "entityId")? != key {
                return Err("Recipe identity differs.".into());
            }
            let variant = id(s, "productVariantId")?;
            reference(tx, "product_variants", org, variant)?;
            let at = text(p, "occurredAt")?;
            fresh(tx, "recipes", org, key, at, true)?;
            let yield_scaled = scaled(s, "yieldQuantityScaled", true)?;
            let status = text(s, "status")?;
            if !["active", "inactive"].contains(&status) {
                return Err("Invalid recipe status.".into());
            }
            tx.execute("INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,
                yield_quantity_scaled,status,effective_at,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
                params![key,org,variant,scaled(s,"version",true)?,decimal(yield_scaled),yield_scaled,status,
                    text(s,"effectiveAt")?,at]).map_err(|e| e.to_string())?;
            let items = s["items"].as_array().ok_or("Missing recipe items")?;
            if items.is_empty() {
                return Err("Missing recipe items.".into());
            }
            for item in items {
                let ingredient = id(item, "ingredientId")?;
                let base: String = tx
                    .query_row(
                        "SELECT base_unit_id FROM ingredients WHERE organization_id=?1 AND id=?2",
                        params![org, ingredient],
                        |r| r.get(0),
                    )
                    .map_err(|_| "Missing recipe ingredient.")?;
                if base != id(item, "baseUnitId")? {
                    return Err("Recipe ingredient unit differs.".into());
                }
                tx.execute("INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity_scaled,created_at,updated_at)
                    VALUES(?1,?2,?3,?4,?5,?6,?6)",params![id(item,"id")?,org,key,ingredient,scaled(item,"quantityScaled",true)?,at])
                    .map_err(|e| e.to_string())?;
            }
        }
        "unit_conversion.updated" => {
            let at = text(p, "occurredAt")?;
            let conversions = s["conversions"].as_array().ok_or("Missing conversions")?;
            if conversions.is_empty() || !conversions.iter().any(|c| c["id"] == aggregate) {
                return Err("Primary conversion is missing.".into());
            }
            for c in conversions {
                let key = id(c, "id")?;
                let from = id(c, "fromUnitId")?;
                let to = id(c, "toUnitId")?;
                reference(tx, "units", org, from)?;
                reference(tx, "units", org, to)?;
                let existing: Option<(String,String,String,Option<f64>,Option<f64>)> = tx.query_row(
                    "SELECT organization_id,from_unit_id,to_unit_id,julianday(updated_at),julianday(?1) FROM unit_conversions WHERE id=?2",
                    params![at,key],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))
                    .optional().map_err(|e| e.to_string())?;
                if let Some((owner, f, t, old, new)) = existing {
                    if owner != org
                        || f != from
                        || t != to
                        || !matches!((old,new),(Some(a),Some(b)) if b>a)
                    {
                        return Err("Conflicting conversion version.".into());
                    }
                }
                let factor = scaled(c, "factorScaled", true)?;
                tx.execute("INSERT INTO unit_conversions(id,organization_id,from_unit_id,to_unit_id,factor,factor_scaled,created_at,updated_at)
                    VALUES(?1,?2,?3,?4,?5,?6,?7,?7) ON CONFLICT(id) DO UPDATE SET
                    factor=excluded.factor,factor_scaled=excluded.factor_scaled,updated_at=excluded.updated_at",
                    params![key,org,from,to,decimal(factor),factor,at]).map_err(|e| e.to_string())?;
            }
        }
        "supplier.saved" => {
            let key = id(p, "supplierId")?;
            if key != aggregate {
                return Err("Supplier identity differs.".into());
            }
            let at = text(p, "occurredAt")?;
            let creating = match text(p, "changeType")? {
                "created" => true,
                "updated" => false,
                _ => return Err("Invalid supplier operation.".into()),
            };
            fresh(tx, "suppliers", org, key, at, creating)?;
            let status = text(p, "status")?;
            tx.execute("INSERT INTO suppliers(id,organization_id,code,name,phone,email,status,category,contact_person,address,
                tax_registration,notes,payment_terms_days,is_active,created_at,updated_at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15)
                ON CONFLICT(id) DO UPDATE SET code=excluded.code,name=excluded.name,phone=excluded.phone,email=excluded.email,
                status=excluded.status,category=excluded.category,contact_person=excluded.contact_person,address=excluded.address,
                tax_registration=excluded.tax_registration,notes=excluded.notes,payment_terms_days=excluded.payment_terms_days,
                is_active=excluded.is_active,updated_at=excluded.updated_at",
                params![key,org,text(p,"code")?,text(p,"name")?,optional_text(p,"phone")?,optional_text(p,"email")?,status,
                    optional_text(p,"category")?,optional_text(p,"contactPerson")?,optional_text(p,"address")?,
                    optional_text(p,"taxRegistration")?,optional_text(p,"notes")?,scaled(p,"paymentTermsDays",false)?,
                    (status=="active") as i64,at]).map_err(|e| e.to_string())?;
        }
        _ => {
            return Err(format!(
            "No safe desktop reducer is available for {event_type}; the cursor was not advanced."
        ))
        }
    }
    Ok(())
}

fn apply(
    path: &Path,
    org: &str,
    branch: &str,
    device: &str,
    previous: i64,
    event: &Value,
) -> Result<(), String> {
    let event_id = id(event, "id")?;
    let event_type = text(event, "event_type")?;
    let aggregate = id(event, "aggregate_id")?;
    let p = &event["payload"];
    let sequence = event["cloud_sequence"]
        .as_i64()
        .or_else(|| event["cloud_sequence"].as_str()?.parse().ok())
        .ok_or("Invalid cloud cursor")?;
    if event["payload_version"].as_i64() != Some(2)
        || p["contractVersion"].as_i64() != Some(2)
        || text(p, "organizationId")? != org
        || id(p, "eventId")? != event_id
        || id(p, "deviceId")? != text(event, "device_id")?
        || sequence <= 0
    {
        return Err("Cloud event scope or version differs.".into());
    }
    // Only organization-wide master data may originate in another branch.
    let origin_branch = id(p, "branchId")?;
    if origin_branch != branch
        && ![
            "customer.create",
            "customer.update",
            "ingredient.created",
            "ingredient.updated",
            "recipe.version.created",
            "unit_conversion.updated",
            "supplier.saved",
        ]
        .contains(&event_type)
    {
        return Err("Cloud event is outside this branch.".into());
    }
    let hash = hex::encode(Sha256::digest(
        serde_json::to_vec(event).map_err(|e| e.to_string())?,
    ));
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA foreign_keys=ON;")
        .map_err(|e| e.to_string())?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let cursor: i64 = tx.query_row("SELECT d.cloud_cursor FROM sync_download_state d
        JOIN provisioning_state p ON p.organization_id=d.organization_id AND p.branch_id=d.branch_id AND p.device_id=d.device_id
        JOIN devices v ON v.id=d.device_id AND v.organization_id=d.organization_id AND v.branch_id=d.branch_id
        WHERE d.organization_id=?1 AND d.branch_id=?2 AND d.device_id=?3 AND p.install_status='installed' AND v.status='active'",
        params![org,branch,device],|r| r.get(0)).map_err(|_| "This device is not provisioned for this branch.")?;
    let recorded: Option<(i64, String)> = tx
        .query_row(
            "SELECT cloud_sequence,payload_hash FROM sync_inbox
        WHERE organization_id=?1 AND device_id=?2 AND event_id=?3 AND status='processed'",
            params![org, device, event_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((seq, prior_hash)) = recorded {
        if seq == sequence && prior_hash == hash && cursor >= sequence {
            return Ok(());
        }
        return Err("Cloud event identity was reused with different content.".into());
    }
    if cursor != previous || sequence <= cursor {
        return Err("Cloud cursor changed; reload changes.".into());
    }
    let pending: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_outbox WHERE organization_id=?1 AND aggregate_id=?2
        AND cloud_status<>'applied')",
            params![org, aggregate],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if pending {
        return Err(
            "A local change is still awaiting cloud application; review this conflict.".into(),
        );
    }
    reduce(&tx, org, event_type, aggregate, p)?;
    let at: String = tx
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    tx.execute("INSERT INTO sync_inbox(id,organization_id,device_id,event_id,received_at,created_at,updated_at,
        idempotency_key,payload_hash,event_type,sequence_no,payload_version,status,result_json,processing_state,cloud_sequence,applied_at)
        VALUES(?1,?2,?3,?1,?4,?4,?4,?5,?6,?7,?8,2,'processed',?9,'applied',?10,?4)",
        params![event_id,org,device,at,text(p,"idempotencyKey")?,hash,event_type,event["sequence_no"].as_i64(),
            serde_json::to_string(event).map_err(|e| e.to_string())?,sequence]).map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE sync_download_state SET cloud_cursor=?1,last_download_at=?2,updated_at=?2
        WHERE organization_id=?3 AND branch_id=?4 AND device_id=?5 AND cloud_cursor=?6",
        params![sequence, at, org, branch, device, previous],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn apply_cloud_change(
    app: tauri::AppHandle,
    organization_id: String,
    branch_id: String,
    device_id: String,
    previous_cursor: String,
    event: Value,
) -> Result<(), String> {
    let path = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("restaurant.db");
    let previous = previous_cursor
        .parse::<i64>()
        .map_err(|_| "Invalid local cursor")?;
    apply(
        &path,
        &organization_id,
        &branch_id,
        &device_id,
        previous,
        &event,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        fs,
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    const ORG: &str = "10000000-0000-4000-8000-000000000001";
    const BRANCH: &str = "10000000-0000-4000-8000-000000000002";
    const DEVICE: &str = "10000000-0000-4000-8000-000000000003";
    const OTHER: &str = "10000000-0000-4000-8000-000000000004";
    const CUSTOMER: &str = "10000000-0000-4000-8000-000000000005";
    const EVENT: &str = "10000000-0000-4000-8000-000000000006";
    const AT: &str = "2026-12-22T10:00:00.000Z";

    fn database() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "restaurant-inbound-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("restaurant.db");
        let db = Connection::open(&path).unwrap();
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
        db.execute("INSERT INTO organizations(id,name,code,created_at,updated_at) VALUES(?1,'Test','TEST',?2,?2)",params![ORG,AT]).unwrap();
        db.execute("INSERT INTO branches(id,organization_id,code,name,created_at,updated_at) VALUES(?1,?2,'B','Branch',?3,?3)",params![BRANCH,ORG,AT]).unwrap();
        db.execute("INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at)
            VALUES(?1,?2,?3,'D','Device','pos','active',?4,?4)",params![DEVICE,ORG,BRANCH,AT]).unwrap();
        db.execute("INSERT INTO provisioning_state(organization_id,branch_id,device_id,snapshot_version,schema_version,install_status,created_at,updated_at)
            VALUES(?1,?2,?3,'test',1,'installed',?4,?4)",params![ORG,BRANCH,DEVICE,AT]).unwrap();
        db.execute("INSERT INTO sync_download_state(organization_id,branch_id,device_id,cloud_cursor,created_at,updated_at)
            VALUES(?1,?2,?3,0,?4,?4)",params![ORG,BRANCH,DEVICE,AT]).unwrap();
        path
    }
    fn event() -> Value {
        json!({"id":EVENT,"event_type":"customer.create","aggregate_id":CUSTOMER,"sequence_no":1,
            "payload_version":2,"cloud_sequence":7,"device_id":OTHER,
            "payload":{"contractVersion":2,"organizationId":ORG,"branchId":BRANCH,"deviceId":OTHER,
              "eventId":EVENT,"idempotencyKey":EVENT,"entityId":CUSTOMER,"operation":"created",
              "snapshot":{"id":CUSTOMER,"code":"C1","name":"Customer","phone":null,"email":null,
                "createdAt":AT,"updatedAt":AT}}})
    }
    fn count(path: &Path, sql: &str) -> i64 {
        Connection::open(path)
            .unwrap()
            .query_row(sql, [], |r| r.get(0))
            .unwrap()
    }
    const USER: &str = "10000000-0000-4000-8000-000000000008";
    const INGREDIENT: &str = "10000000-0000-4000-8000-000000000009";
    const LOCATION: &str = "10000000-0000-4000-8000-000000000010";
    const UNIT: &str = "10000000-0000-4000-8000-000000000011";
    const ADJUST: &str = "10000000-0000-4000-8000-000000000012";
    const WASTE: &str = "10000000-0000-4000-8000-000000000013";
    const COUNT: &str = "10000000-0000-4000-8000-000000000014";
    const LINE: &str = "10000000-0000-4000-8000-000000000015";
    const REQUEST: &str = "10000000-0000-4000-8000-000000000016";

    fn inventory_fixture(path: &Path) {
        let db = Connection::open(path).unwrap();
        db.execute("INSERT INTO users(id,organization_id,email,display_name,created_at,updated_at) VALUES(?1,?2,'test@example.test','Test',?3,?3)",params![USER,ORG,AT]).unwrap();
        db.execute("INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?1,?2,'kg','Kilogram','mass',?3,?3)",params![UNIT,ORG,AT]).unwrap();
        db.execute("INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,created_at,updated_at) VALUES(?1,?2,'ING','Ingredient',?3,?4,?4)",params![INGREDIENT,ORG,UNIT,AT]).unwrap();
        db.execute("INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,created_at,updated_at) VALUES(?1,?2,?3,'LOC','Branch stock','branch',?4,?4)",params![LOCATION,ORG,BRANCH,AT]).unwrap();
    }
    fn produced(path: &Path, sql: &str, cursor: i64) -> Value {
        let db = Connection::open(path).unwrap();
        let (id, kind, aggregate, sequence, payload, device): (
            String,
            String,
            String,
            i64,
            String,
            String,
        ) = db
            .query_row(sql, [], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })
            .unwrap();
        json!({"id":id,"event_type":kind,"aggregate_id":aggregate,"sequence_no":sequence,
            "payload_version":2,"cloud_sequence":cursor,"device_id":device,
            "payload":serde_json::from_str::<Value>(&payload).unwrap()})
    }
    fn cleanup(path: PathBuf) {
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn applied_change_and_cursor_are_atomic_and_replay_is_idempotent() {
        let path = database();
        let e = event();
        apply(&path, ORG, BRANCH, DEVICE, 0, &e).unwrap();
        apply(&path, ORG, BRANCH, DEVICE, 0, &e).unwrap();
        assert_eq!(count(&path, "SELECT COUNT(*) FROM customers"), 1);
        assert_eq!(
            count(&path, "SELECT cloud_cursor FROM sync_download_state"),
            7
        );
        assert_eq!(count(&path, "SELECT COUNT(*) FROM sync_inbox"), 1);
        assert_eq!(count(&path, "SELECT COUNT(*) FROM sync_outbox"), 0);
        cleanup(path);
    }
    #[test]
    fn failed_inbox_write_rolls_back_the_snapshot_and_cursor() {
        let path = database();
        Connection::open(&path).unwrap().execute_batch(
            "CREATE TRIGGER test_fail BEFORE INSERT ON sync_inbox BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
        assert!(apply(&path, ORG, BRANCH, DEVICE, 0, &event()).is_err());
        assert_eq!(count(&path, "SELECT COUNT(*) FROM customers"), 0);
        assert_eq!(
            count(&path, "SELECT cloud_cursor FROM sync_download_state"),
            0
        );
        cleanup(path);
    }

    #[test]
    fn ingredient_update_does_not_echo_into_the_local_outbox() {
        let path = database();
        let db = Connection::open(&path).unwrap();
        db.execute("INSERT INTO users(id,organization_id,email,display_name,created_at,updated_at) VALUES(?1,?2,'test@example.test','Test',?3,?3)",params![OTHER,ORG,AT]).unwrap();
        db.execute("INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?1,?2,'kg','Kilogram','mass',?3,?3)",params![OTHER,ORG,AT]).unwrap();
        db.execute("INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,created_at,updated_at,last_changed_by,last_changed_device_id,last_changed_operation) VALUES(?1,?2,'I1','Old',?3,?4,?4,?5,?6,'updated')",params![CUSTOMER,ORG,OTHER,AT,OTHER,DEVICE]).unwrap();
        db.execute("UPDATE sync_outbox SET cloud_status='applied'", [])
            .unwrap();
        let outbox_before = count(&path, "SELECT COUNT(*) FROM sync_outbox");
        let mut e = event();
        e["event_type"] = json!("ingredient.updated");
        e["payload"]["operation"] = json!("updated");
        e["payload"]["snapshot"] = json!({"id":CUSTOMER,"code":"I1","name":"New","baseUnitId":OTHER,
            "purchaseUnitId":null,"description":null,"minimumStockScaled":0,"reorderLevelScaled":0,
            "active":true,"createdAt":AT,"updatedAt":"2026-12-22T11:00:00.000Z"});
        apply(&path, ORG, BRANCH, DEVICE, 0, &e).unwrap();
        assert_eq!(
            count(&path, "SELECT COUNT(*) FROM sync_outbox"),
            outbox_before
        );
        assert_eq!(
            count(&path, "SELECT COUNT(*) FROM ingredients WHERE name='New'"),
            1
        );
        drop(db);
        cleanup(path);
    }
    #[test]
    fn wrong_scope_pending_local_change_and_unsupported_event_do_not_advance() {
        let path = database();
        assert!(apply(&path, ORG, OTHER, DEVICE, 0, &event()).is_err());
        let db = Connection::open(&path).unwrap();
        db.execute("INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
            VALUES(?1,?2,?3,'customer',?4,1,'customer.update','{}',?5,?5,?5)",params![OTHER,ORG,DEVICE,CUSTOMER,AT]).unwrap();
        assert!(apply(&path, ORG, BRANCH, DEVICE, 0, &event()).is_err());
        db.execute("UPDATE sync_outbox SET cloud_status='applied'", [])
            .unwrap();
        let mut unsupported = event();
        unsupported["event_type"] = json!("order.finalized");
        assert!(apply(&path, ORG, BRANCH, DEVICE, 0, &unsupported).is_err());
        assert_eq!(
            count(&path, "SELECT cloud_cursor FROM sync_download_state"),
            0
        );
        drop(db);
        cleanup(path);
    }

    #[test]
    fn real_inventory_events_project_once_and_count_does_not_post_stock_twice() {
        let source = database();
        let target = database();
        inventory_fixture(&source);
        inventory_fixture(&target);
        // A second device at the same branch receives the source device's changes.
        let mut local = Connection::open(&target).unwrap();
        local.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let tx = local.transaction().unwrap();
        tx.execute_batch("PRAGMA defer_foreign_keys=ON;").unwrap();
        tx.execute(
            "UPDATE devices SET id=?1 WHERE id=?2",
            params![OTHER, DEVICE],
        )
        .unwrap();
        tx.execute(
            "UPDATE provisioning_state SET device_id=?1 WHERE device_id=?2",
            params![OTHER, DEVICE],
        )
        .unwrap();
        tx.execute(
            "UPDATE sync_download_state SET device_id=?1 WHERE device_id=?2",
            params![OTHER, DEVICE],
        )
        .unwrap();
        tx.commit().unwrap();
        drop(local);
        let db = Connection::open(&source).unwrap();
        db.execute("INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,occurred_at,device_id)
            VALUES(?1,?2,?3,?4,'adjustment',?5,5000000,2000000,'Opening correction',?6,?7)",
            params![ADJUST,ORG,LOCATION,USER,INGREDIENT,AT,DEVICE]).unwrap();
        db.execute("INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,reason,occurred_at,device_id)
            VALUES(?1,?2,?3,?4,'wastage',?5,-1000000,'Waste',?6,?7)",
            params![WASTE,ORG,LOCATION,USER,INGREDIENT,AT,DEVICE]).unwrap();
        db.execute("INSERT INTO inventory_counts(id,organization_id,location_id,count_number,status,started_at,created_at,updated_at)
            VALUES(?1,?2,?3,'COUNT-1','draft',?4,?4,?4)",params![COUNT,ORG,LOCATION,AT]).unwrap();
        db.execute("INSERT INTO inventory_count_items(id,organization_id,inventory_count_id,ingredient_id,expected_quantity_scaled,counted_quantity_scaled,created_at,updated_at)
            VALUES(?1,?2,?3,?4,4000000,3500000,?5,?5)",params![LINE,ORG,COUNT,INGREDIENT,AT]).unwrap();
        db.execute("INSERT INTO inventory_count_finalize_requests(id,organization_id,count_id,user_id,occurred_at,device_id)
            VALUES(?1,?2,?3,?4,?5,?6)",params![REQUEST,ORG,COUNT,USER,AT,DEVICE]).unwrap();
        let mut previous = 0;
        for cursor in 1..=4 {
            let e = produced(&source, &format!("SELECT id,event_type,aggregate_id,sequence_no,payload,device_id FROM sync_outbox WHERE sequence_no={cursor}"), cursor);
            apply(&target, ORG, BRANCH, OTHER, previous, &e).unwrap();
            apply(&target, ORG, BRANCH, OTHER, previous, &e).unwrap();
            previous = cursor;
        }
        assert_eq!(
            count(&target, "SELECT quantity_scaled FROM inventory_balances"),
            3_500_000
        );
        assert_eq!(count(&target, "SELECT COUNT(*) FROM stock_movements"), 3);
        assert_eq!(
            count(
                &target,
                "SELECT COUNT(*) FROM inventory_counts WHERE status='finalized'"
            ),
            1
        );
        assert_eq!(
            count(
                &target,
                "SELECT COUNT(*) FROM stock_adjustments WHERE inventory_count_id IS NOT NULL"
            ),
            1
        );
        assert_eq!(
            count(
                &target,
                "SELECT COUNT(*) FROM audit_logs WHERE action='inventory.adjustment'"
            ),
            2
        );
        assert_eq!(
            count(&target, "SELECT COUNT(*) FROM sync_projection_context"),
            0
        );
        assert_eq!(count(&target, "SELECT COUNT(*) FROM sync_outbox"), 0);
        drop(db);
        cleanup(source);
        cleanup(target);
    }

    #[test]
    fn inventory_projection_rolls_back_on_movement_failure_and_stale_balance() {
        let source = database();
        let target = database();
        inventory_fixture(&source);
        inventory_fixture(&target);
        let db = Connection::open(&source).unwrap();
        db.execute("INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,occurred_at,device_id)
            VALUES(?1,?2,?3,?4,'adjustment',?5,5000000,2000000,'Correction',?6,?7)",
            params![ADJUST,ORG,LOCATION,USER,INGREDIENT,AT,DEVICE]).unwrap();
        let mut e = produced(&source,"SELECT id,event_type,aggregate_id,sequence_no,payload,device_id FROM sync_outbox WHERE sequence_no=1",1);
        let local = Connection::open(&target).unwrap();
        local.execute_batch("CREATE TRIGGER fail_projection BEFORE INSERT ON stock_movements BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
        assert!(apply(&target, ORG, BRANCH, DEVICE, 0, &e).is_err());
        assert_eq!(count(&target, "SELECT COUNT(*) FROM stock_adjustments"), 0);
        assert_eq!(count(&target, "SELECT COUNT(*) FROM inventory_balances"), 0);
        assert_eq!(
            count(&target, "SELECT cloud_cursor FROM sync_download_state"),
            0
        );
        assert_eq!(
            count(&target, "SELECT COUNT(*) FROM sync_projection_context"),
            0
        );
        local
            .execute_batch("DROP TRIGGER fail_projection;")
            .unwrap();
        e["payload"]["quantityBeforeScaled"] = json!(1);
        e["payload"]["quantityAfterScaled"] = json!(5_000_001);
        assert!(apply(&target, ORG, BRANCH, DEVICE, 0, &e).is_err());
        drop(local);
        drop(db);
        cleanup(source);
        cleanup(target);
    }
}
