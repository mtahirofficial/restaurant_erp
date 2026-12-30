use rusqlite::{
    backup::Backup, params, params_from_iter, types::Value as SqlValue, Connection, OpenFlags,
    OptionalExtension,
};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::Manager;
use uuid::Uuid;

const SCHEMA_VERSION: i64 = 1;
const MAX_SNAPSHOT_BYTES: usize = 64 * 1024 * 1024;
static PROVISIONING_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Serialize, serde::Deserialize)]
struct SwapMarker {
    snapshot_id: String,
    snapshot_version: String,
    phase: String,
}

#[derive(Clone)]
struct Paths {
    active: PathBuf,
    staging: PathBuf,
    backup: PathBuf,
    marker: PathBuf,
}

fn paths(active: &Path) -> Result<Paths, String> {
    let parent = active
        .parent()
        .ok_or("Database path has no parent directory")?;
    let stem = active.file_name().ok_or("Database path has no filename")?;
    let stem = stem.to_string_lossy();
    Ok(Paths {
        active: active.to_path_buf(),
        staging: parent.join(format!("{stem}.provisioning-stage")),
        backup: parent.join(format!("{stem}.provisioning-backup")),
        marker: parent.join(format!("{stem}.provisioning-swap.json")),
    })
}

fn canonical(value: &Value) -> Result<String, String> {
    match value {
        Value::Array(values) => Ok(format!(
            "[{}]",
            values
                .iter()
                .map(canonical)
                .collect::<Result<Vec<_>, _>>()?
                .join(",")
        )),
        Value::Object(values) => {
            let mut keys = values.keys().collect::<Vec<_>>();
            keys.sort();
            let fields = keys
                .into_iter()
                .map(|key| {
                    let key_json = serde_json::to_string(key).map_err(|e| e.to_string())?;
                    Ok(format!("{}:{}", key_json, canonical(&values[key])?))
                })
                .collect::<Result<Vec<_>, String>>()?;
            Ok(format!("{{{}}}", fields.join(",")))
        }
        _ => serde_json::to_string(value).map_err(|e| e.to_string()),
    }
}

fn required_text<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("Snapshot is missing {key}"))
}

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn contains_secret(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().any(contains_secret),
        Value::Object(values) => values.iter().any(|(key, child)| {
            let lower = key.to_ascii_lowercase();
            [
                "password",
                "token",
                "secret",
                "authorization",
                "cookie",
                "credential",
                "privatekey",
                "private_key",
                "refresh",
            ]
            .iter()
            .any(|part| lower.contains(part))
                || contains_secret(child)
        }),
        _ => false,
    }
}

fn validate_snapshot(
    snapshot: &Value,
    organization_id: &str,
    branch_id: &str,
    device_id: &str,
) -> Result<(String, String), String> {
    let object = snapshot
        .as_object()
        .ok_or("Snapshot must be a JSON object")?;
    if object.get("schemaVersion").and_then(Value::as_i64) != Some(SCHEMA_VERSION) {
        return Err("Unsupported provisioning schema version".into());
    }
    if required_text(object, "organizationId")? != organization_id
        || required_text(object, "branchId")? != branch_id
        || required_text(object, "deviceId")? != device_id
    {
        return Err("Snapshot organization, branch or device scope does not match this POS".into());
    }
    let snapshot_id = required_text(object, "snapshotId")?.to_owned();
    let snapshot_version = required_text(object, "snapshotVersion")?.to_owned();
    required_text(object, "syncCursor")?;
    if contains_secret(snapshot) {
        return Err("Snapshot contains sensitive authentication material".into());
    }
    let data = object
        .get("data")
        .and_then(Value::as_object)
        .ok_or("Snapshot data must be an object")?;
    for required in [
        "organization",
        "branch",
        "stockLocations",
        "device",
        "units",
        "products",
        "variants",
        "ingredients",
        "recipes",
        "recipeItems",
    ] {
        if !data.get(required).is_some_and(Value::is_array) {
            return Err(format!("Snapshot collection {required} is missing"));
        }
    }
    let rows = data.values().try_fold(0usize, |count, value| {
        let array = value
            .as_array()
            .ok_or("Snapshot collection must be an array")?;
        Ok::<usize, String>(count + array.len())
    })?;
    if object.get("rowCount").and_then(Value::as_u64) != Some(rows as u64) {
        return Err("Snapshot row count does not match its contents".into());
    }
    let mut body = object.clone();
    let integrity = body
        .remove("integrity")
        .and_then(|value| value.as_object().cloned())
        .ok_or("Snapshot integrity metadata is missing")?;
    if integrity.get("algorithm").and_then(Value::as_str) != Some("sha256") {
        return Err("Unsupported snapshot integrity algorithm".into());
    }
    let expected = integrity
        .get("digest")
        .and_then(Value::as_str)
        .ok_or("Snapshot digest is missing")?;
    let body_value = Value::Object(body);
    let canonical = canonical(&body_value)?;
    if canonical.len() > MAX_SNAPSHOT_BYTES || sha256(canonical.as_bytes()) != expected {
        return Err("Snapshot is oversized or its SHA-256 digest does not match".into());
    }
    for (collection_name, collection) in data {
        let mut seen = HashSet::new();
        for row in collection.as_array().ok_or("Invalid snapshot collection")? {
            let row = row.as_object().ok_or("Snapshot row must be an object")?;
            let mut identities = Vec::new();
            if let Some(id) = row.get("id").and_then(Value::as_str) {
                identities.push(format!("id:{id}"));
            }
            let unique_keys: &[&[&str]] = match collection_name.as_str() {
                "inventoryBalances" => &[&["location_id", "ingredient_id"]],
                "unitConversions" => &[&["from_unit_id", "to_unit_id"]],
                "recipeItems" => &[&["recipe_id", "ingredient_id"]],
                "recipes" => &[&["product_variant_id", "version"]],
                "userRoleAssignments" => &[&["user_id", "role_id"]],
                "rolePermissions" => &[&["role_id", "permission_id"]],
                "diningTables" => &[&["branch_id", "table_code"]],
                "branchSettings" => &[&["branch_id", "setting_key"]],
                "systemSettings" => &[&["organization_id", "setting_key"]],
                "authorizedUsers" => &[
                    &["organization_id", "username"],
                    &["organization_id", "email"],
                ],
                "stockLocations" | "products" | "variants" | "ingredients" | "suppliers" => {
                    &[&["organization_id", "code"]]
                }
                "categories" => &[&["organization_id", "name"]],
                "roles" => &[&["organization_id", "name"]],
                "permissions" => &[&["code"]],
                _ => &[],
            };
            for fields in unique_keys {
                if fields
                    .iter()
                    .all(|field| row.get(*field).is_some_and(|v| !v.is_null()))
                {
                    let key = fields
                        .iter()
                        .map(|field| row.get(*field).unwrap().to_string())
                        .collect::<Vec<_>>()
                        .join("|");
                    identities.push(format!("{}:{key}", fields.join("+")));
                }
            }
            for identity in identities {
                if !seen.insert(identity) {
                    return Err(format!(
                        "Snapshot collection {collection_name} has duplicate record identities"
                    ));
                }
            }
            if let Some(org) = row.get("organization_id").and_then(Value::as_str) {
                if org != organization_id {
                    return Err("Snapshot contains a record from another organization".into());
                }
            }
            if let Some(branch) = row.get("branch_id").and_then(Value::as_str) {
                if branch != branch_id {
                    return Err("Snapshot contains a record from another branch".into());
                }
            }
        }
    }
    let org = data
        .get("organization")
        .and_then(Value::as_array)
        .ok_or("Invalid organization data")?;
    let branch = data
        .get("branch")
        .and_then(Value::as_array)
        .ok_or("Invalid branch data")?;
    let device = data
        .get("device")
        .and_then(Value::as_array)
        .ok_or("Invalid device data")?;
    if org.len() != 1
        || org[0].get("id").and_then(Value::as_str) != Some(organization_id)
        || org[0].get("status").and_then(Value::as_str) != Some("active")
        || branch.len() != 1
        || branch[0].get("id").and_then(Value::as_str) != Some(branch_id)
        || branch[0].get("status").and_then(Value::as_str) != Some("active")
        || device.len() != 1
        || device[0].get("id").and_then(Value::as_str) != Some(device_id)
        || device[0].get("branch_id").and_then(Value::as_str) != Some(branch_id)
        || device[0].get("status").and_then(Value::as_str) != Some("active")
    {
        return Err("Snapshot identity records are missing or outside the authorized scope".into());
    }
    Ok((snapshot_id, snapshot_version))
}

fn decimal_scaled(value: &Value, scale: u32) -> Result<i64, String> {
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => return Err("Expected a decimal quantity".into()),
    };
    let negative = text.starts_with('-');
    let unsigned = text.trim_start_matches('-');
    let mut parts = unsigned.split('.');
    let whole = parts
        .next()
        .ok_or("Invalid decimal")?
        .parse::<i128>()
        .map_err(|_| "Invalid decimal")?;
    let fraction = parts.next().unwrap_or("");
    if parts.next().is_some()
        || fraction.len() > scale as usize
        || !fraction.chars().all(|c| c.is_ascii_digit())
    {
        return Err("Decimal exceeds supported SQLite quantity precision".into());
    }
    let factor = 10_i128.pow(scale);
    let mut fractional = fraction.to_owned();
    fractional.extend(std::iter::repeat('0').take(scale as usize - fractional.len()));
    let fraction_value = if fractional.is_empty() {
        0
    } else {
        fractional.parse::<i128>().map_err(|_| "Invalid decimal")?
    };
    let result = whole
        .checked_mul(factor)
        .and_then(|v| v.checked_add(fraction_value))
        .ok_or("Decimal overflow")?;
    let signed = if negative { -result } else { result };
    i64::try_from(signed).map_err(|_| "Decimal exceeds SQLite integer range".into())
}

fn json_to_sql(value: &Value) -> Result<SqlValue, String> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::Bool(value) => SqlValue::Integer(if *value { 1 } else { 0 }),
        Value::Number(value) => {
            if let Some(i) = value.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(u) = value.as_u64() {
                SqlValue::Integer(i64::try_from(u).map_err(|_| "Integer overflow")?)
            } else {
                return Err(
                    "Non-integer numeric values must be serialized as exact decimal strings".into(),
                );
            }
        }
        Value::String(value) => SqlValue::Text(value.clone()),
        Value::Array(_) | Value::Object(_) => {
            SqlValue::Text(serde_json::to_string(value).map_err(|e| e.to_string())?)
        }
    })
}

fn columns(connection: &Connection, table: &str) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| e.to_string())?;
    let values = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| e.to_string())?;
    values
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn upsert_row(
    connection: &Connection,
    table: &str,
    mut row: Map<String, Value>,
    ignore: bool,
) -> Result<(), String> {
    let table_columns = columns(connection, table)?;
    let mut pairs = row
        .iter()
        .filter(|(name, _)| table_columns.iter().any(|column| column == *name))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect::<Vec<_>>();
    pairs.sort_by(|a, b| a.0.cmp(&b.0));
    if pairs.is_empty() {
        return Err(format!("No compatible columns for {table}"));
    }
    let names = pairs
        .iter()
        .map(|(name, _)| format!("\"{name}\""))
        .collect::<Vec<_>>()
        .join(",");
    let placeholders = std::iter::repeat("?")
        .take(pairs.len())
        .collect::<Vec<_>>()
        .join(",");
    let updates = pairs
        .iter()
        .filter(|(name, _)| name != "id")
        .map(|(name, _)| format!("\"{name}\"=excluded.\"{name}\""))
        .collect::<Vec<_>>()
        .join(",");
    let sql = if ignore || updates.is_empty() {
        format!("INSERT OR IGNORE INTO \"{table}\" ({names}) VALUES ({placeholders})")
    } else {
        format!("INSERT INTO \"{table}\" ({names}) VALUES ({placeholders}) ON CONFLICT DO UPDATE SET {updates}")
    };
    let values = pairs
        .iter()
        .map(|(_, value)| json_to_sql(value))
        .collect::<Result<Vec<_>, _>>()?;
    connection
        .execute(&sql, params_from_iter(values))
        .map_err(|e| format!("Could not provision {table}: {e}"))?;
    row.clear();
    Ok(())
}

fn put_rows(
    connection: &Connection,
    data: &Map<String, Value>,
    key: &str,
    table: &str,
    ignore: bool,
) -> Result<(), String> {
    let rows = data
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("Missing {key} collection"))?;
    for value in rows {
        let row = value
            .as_object()
            .ok_or_else(|| format!("Invalid {key} row"))?
            .clone();
        upsert_row(connection, table, row, ignore)?;
    }
    Ok(())
}

fn provision_data(
    connection: &Connection,
    snapshot: &Value,
    organization_id: &str,
    branch_id: &str,
    device_id: &str,
    mode: &str,
) -> Result<(), String> {
    let data = snapshot["data"]
        .as_object()
        .ok_or("Snapshot data is missing")?;
    connection
        .execute_batch("PRAGMA foreign_keys=ON;")
        .map_err(|e| e.to_string())?;
    let tx = connection
        .unchecked_transaction()
        .map_err(|e| e.to_string())?;
    tx.execute_batch("PRAGMA defer_foreign_keys=ON;")
        .map_err(|e| e.to_string())?;
    let check_scope: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM organizations WHERE id<>?1",
            [organization_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if check_scope > 0 {
        return Err("Local database already contains another organization".into());
    }
    let cursor_scope: Option<String> = tx
        .query_row(
            "SELECT branch_id FROM sync_download_state WHERE organization_id=?1 AND device_id=?2",
            params![organization_id, device_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if cursor_scope
        .as_deref()
        .is_some_and(|stored| stored != branch_id)
    {
        return Err("Local sync cursor belongs to another branch; provisioning is blocked".into());
    }
    let foreign_orders: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM orders WHERE organization_id=?1 AND branch_id<>?2",
            params![organization_id, branch_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if foreign_orders != 0 {
        return Err(
            "Local operational orders belong to another branch; provisioning is blocked".into(),
        );
    }
    if mode == "fresh" {
        let count: i64 = tx.query_row("SELECT (SELECT COUNT(*) FROM orders)+(SELECT COUNT(*) FROM stock_movements)+(SELECT COUNT(*) FROM purchase_orders)+(SELECT COUNT(*) FROM purchase_invoices)+(SELECT COUNT(*) FROM supplier_payments)+(SELECT COUNT(*) FROM supplier_returns)+(SELECT COUNT(*) FROM stock_adjustments)+(SELECT COUNT(*) FROM stock_wastage)+(SELECT COUNT(*) FROM inventory_counts)+(SELECT COUNT(*) FROM stock_transfers)+(SELECT COUNT(*) FROM kitchen_print_jobs)+(SELECT COUNT(*) FROM invoice_print_jobs)", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        let pending: i64 = tx.query_row("SELECT COUNT(*) FROM sync_outbox WHERE synced_at IS NULL OR cloud_status<>'applied'", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        if count != 0 || pending != 0 {
            return Err("Fresh provisioning requires a local database with no business records or pending outbox events".into());
        }
    } else if mode == "replacement" {
        let pending_other_device: i64 = tx.query_row("SELECT COUNT(*) FROM sync_outbox WHERE (synced_at IS NULL OR cloud_status<>'applied') AND device_id<>?1", [device_id], |r| r.get(0)).map_err(|e| e.to_string())?;
        if pending_other_device != 0 {
            return Err("Replacement provisioning cannot safely transfer pending events owned by another device".into());
        }
        let prior: Option<(String, String)> = tx
            .query_row(
                "SELECT organization_id,branch_id FROM provisioning_state LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((org, branch)) = prior {
            if org != organization_id || branch != branch_id {
                return Err(
                    "Replacement provisioning cannot change the database organization or branch"
                        .into(),
                );
            }
        }
    } else {
        return Err("Provisioning mode must be fresh or replacement".into());
    }
    let pending_events: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM sync_outbox WHERE synced_at IS NULL OR cloud_status<>'applied'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let preserve_local_changes = pending_events > 0;

    for (key, table, ignore) in [
        ("organization", "organizations", false),
        ("branch", "branches", false),
        ("stockLocations", "stock_locations", false),
        ("authorizedUsers", "users", false),
        ("roles", "roles", false),
        ("permissions", "permissions", true),
        ("userBranchAccess", "user_branch_access", false),
        ("userRoleAssignments", "user_roles", false),
        ("device", "devices", false),
        ("units", "units", false),
        ("categories", "product_categories", false),
        ("products", "products", false),
        ("variants", "product_variants", false),
        ("suppliers", "suppliers", false),
        ("customers", "customers", false),
        ("diningTables", "dining_tables", false),
        ("taxRates", "tax_rates", false),
        ("branchSettings", "branch_settings", false),
        ("systemSettings", "system_settings", false),
        ("printerConfigurations", "printer_devices", false),
    ] {
        put_rows(&tx, data, key, table, ignore || preserve_local_changes)?;
    }

    // Map MySQL permission UUIDs to SQLite's local permission IDs by unique permission code.
    let mut cloud_perm_code_by_id = std::collections::HashMap::<String, String>::new();
    for value in data
        .get("permissions")
        .and_then(Value::as_array)
        .ok_or("Missing permissions collection")?
    {
        let row = value.as_object().ok_or("Invalid permissions row")?;
        if let (Some(pid), Some(code)) = (
            row.get("id").and_then(Value::as_str),
            row.get("code").and_then(Value::as_str),
        ) {
            cloud_perm_code_by_id.insert(pid.to_owned(), code.to_owned());
        }
    }
    let mut local_perm_id_by_code = std::collections::HashMap::<String, String>::new();
    {
        let mut stmt = tx
            .prepare("SELECT id,code FROM permissions")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let local_id: String = row.get(0).map_err(|e| e.to_string())?;
            let code: String = row.get(1).map_err(|e| e.to_string())?;
            local_perm_id_by_code.insert(code, local_id);
        }
    }
    for value in data
        .get("rolePermissions")
        .and_then(Value::as_array)
        .ok_or("Missing rolePermissions collection")?
    {
        let mut row = value
            .as_object()
            .ok_or("Invalid rolePermissions row")?
            .clone();
        if let Some(cloud_pid) = row.get("permission_id").and_then(Value::as_str) {
            if let Some(local_pid) = cloud_perm_code_by_id
                .get(cloud_pid)
                .and_then(|code| local_perm_id_by_code.get(code))
            {
                row.insert("permission_id".into(), Value::String(local_pid.clone()));
            }
        }
        upsert_row(&tx, "role_permissions", row, true)?;
    }

    for value in data
        .get("ingredients")
        .and_then(Value::as_array)
        .ok_or("Missing ingredients")?
    {
        let mut row = value.as_object().ok_or("Invalid ingredient")?.clone();
        if let Some(quantity) = row.remove("minimum_stock") {
            row.insert(
                "minimum_stock_scaled".into(),
                Value::from(decimal_scaled(&quantity, 6)?),
            );
        }
        if let Some(quantity) = row.remove("reorder_level") {
            row.insert(
                "reorder_level_scaled".into(),
                Value::from(decimal_scaled(&quantity, 6)?),
            );
        }
        upsert_row(&tx, "ingredients", row, preserve_local_changes)?;
    }

    for value in data
        .get("unitConversions")
        .and_then(Value::as_array)
        .ok_or("Missing unitConversions")?
    {
        let mut row = value.as_object().ok_or("Invalid unit conversion")?.clone();
        let factor = row
            .remove("factor")
            .ok_or("Unit conversion factor is missing")?;
        row.insert(
            "factor_scaled".into(),
            Value::from(decimal_scaled(&factor, 6)?),
        );
        upsert_row(&tx, "unit_conversions", row, preserve_local_changes)?;
    }
    for value in data
        .get("recipes")
        .and_then(Value::as_array)
        .ok_or("Missing recipes")?
    {
        let mut row = value.as_object().ok_or("Invalid recipe")?.clone();
        if let Some(yield_value) = row.get("yield_quantity") {
            row.insert(
                "yield_quantity_scaled".into(),
                Value::from(decimal_scaled(yield_value, 6)?),
            );
        }
        upsert_row(&tx, "recipes", row, preserve_local_changes)?;
    }
    for value in data
        .get("recipeItems")
        .and_then(Value::as_array)
        .ok_or("Missing recipeItems")?
    {
        let mut row = value.as_object().ok_or("Invalid recipe item")?.clone();
        if let Some(quantity) = row.remove("quantity") {
            row.insert(
                "quantity_scaled".into(),
                Value::from(decimal_scaled(&quantity, 6)?),
            );
        }
        upsert_row(&tx, "recipe_items", row, preserve_local_changes)?;
    }
    for value in data
        .get("inventoryBalances")
        .and_then(Value::as_array)
        .ok_or("Missing inventoryBalances")?
    {
        let row = value.as_object().ok_or("Invalid inventory balance")?;
        if row.get("organization_id").and_then(Value::as_str) != Some(organization_id) {
            return Err("Inventory balance belongs to another organization".into());
        }
        let location = row
            .get("location_id")
            .and_then(Value::as_str)
            .ok_or("Balance location is missing")?;
        let ingredient = row
            .get("ingredient_id")
            .and_then(Value::as_str)
            .ok_or("Balance ingredient is missing")?;
        let allowed_location: i64 = tx.query_row("SELECT COUNT(*) FROM stock_locations WHERE organization_id=?1 AND id=?2 AND branch_id=?3 AND location_type='branch'", params![organization_id,location,branch_id], |r| r.get(0)).map_err(|e| e.to_string())?;
        if allowed_location != 1 {
            return Err("Opening inventory references an unauthorized stock location".into());
        }
        let quantity = decimal_scaled(row.get("quantity").ok_or("Balance quantity missing")?, 6)?;
        let cost = decimal_scaled(
            row.get("average_cost_paisa")
                .ok_or("Balance cost missing")?,
            6,
        )?;
        let value_minor = row
            .get("inventory_value_minor")
            .ok_or("Balance value missing")?;
        let id = Uuid::new_v5(
            &Uuid::NAMESPACE_URL,
            format!("{location}:{ingredient}").as_bytes(),
        )
        .to_string();
        let timestamp = row.get("updated_at").cloned().unwrap_or(Value::String(
            snapshot["snapshotVersion"]
                .as_str()
                .unwrap_or("")
                .to_owned(),
        ));
        let mut balance = Map::new();
        balance.insert("id".into(), Value::String(id.clone()));
        balance.insert(
            "organization_id".into(),
            Value::String(organization_id.into()),
        );
        balance.insert("location_id".into(), Value::String(location.into()));
        balance.insert("ingredient_id".into(), Value::String(ingredient.into()));
        balance.insert("quantity_scaled".into(), Value::from(quantity));
        balance.insert("updated_at".into(), timestamp.clone());
        upsert_row(&tx, "inventory_balances", balance, true)?;
        let mut costing = Map::new();
        costing.insert("id".into(), Value::String(id));
        costing.insert(
            "organization_id".into(),
            Value::String(organization_id.into()),
        );
        costing.insert("location_id".into(), Value::String(location.into()));
        costing.insert("ingredient_id".into(), Value::String(ingredient.into()));
        costing.insert("quantity_scaled".into(), Value::from(quantity));
        costing.insert("average_cost_scaled".into(), Value::from(cost));
        costing.insert("inventory_value_minor".into(), value_minor.clone());
        costing.insert("updated_at".into(), timestamp);
        upsert_row(&tx, "inventory_costs", costing, true)?;
    }
    let snapshot_id = snapshot["snapshotId"]
        .as_str()
        .ok_or("Snapshot ID missing")?;
    let snapshot_version = snapshot["snapshotVersion"]
        .as_str()
        .ok_or("Snapshot version missing")?;
    let cursor = snapshot["syncCursor"]
        .as_str()
        .ok_or("Snapshot cursor missing")?;
    let at = snapshot_version;
    tx.execute("INSERT INTO provisioning_state(organization_id,branch_id,device_id,snapshot_version,schema_version,installed_at,install_status,last_error,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,'installed',NULL,?6,?6) ON CONFLICT(organization_id,device_id) DO UPDATE SET branch_id=excluded.branch_id,snapshot_version=excluded.snapshot_version,schema_version=excluded.schema_version,installed_at=excluded.installed_at,install_status='installed',last_error=NULL,updated_at=excluded.updated_at", params![organization_id,branch_id,device_id,snapshot_version,SCHEMA_VERSION,at]).map_err(|e| e.to_string())?;
    tx.execute("INSERT INTO sync_download_state(organization_id,branch_id,device_id,cloud_cursor,last_download_at,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?5,?5) ON CONFLICT(organization_id,device_id) DO UPDATE SET branch_id=excluded.branch_id,cloud_cursor=MAX(sync_download_state.cloud_cursor,excluded.cloud_cursor),last_download_at=excluded.last_download_at,updated_at=excluded.updated_at", params![organization_id,branch_id,device_id,cursor.parse::<i64>().map_err(|_| "Invalid cloud cursor")?,at]).map_err(|e| e.to_string())?;
    let install_receipt = serde_json::json!({"snapshotId":snapshot_id,"integrity":snapshot["integrity"]["digest"],"rowCount":snapshot["rowCount"]});
    tx.execute("INSERT OR REPLACE INTO provisioning_stage(organization_id,device_id,snapshot_version,record_type,record_id,payload,created_at) VALUES(?1,?2,?3,'snapshot_manifest',?4,?5,?6)", params![organization_id,device_id,snapshot_version,snapshot_id,serde_json::to_string(&install_receipt).map_err(|e| e.to_string())?,at]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn database_is_verified(path: &Path, snapshot_version: &str) -> bool {
    let Ok(connection) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return false;
    };
    let integrity: Result<String, _> =
        connection.query_row("PRAGMA integrity_check", [], |row| row.get(0));
    if !matches!(integrity, Ok(ref value) if value == "ok") {
        return false;
    }
    let foreign_key_issues: Result<i64, _> =
        connection.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
            row.get(0)
        });
    if foreign_key_issues.unwrap_or(1) != 0 {
        return false;
    }
    let installed: Result<i64, _> = connection.query_row("SELECT COUNT(*) FROM provisioning_state WHERE snapshot_version=?1 AND install_status='installed'", [snapshot_version], |row| row.get(0));
    installed.unwrap_or(0) == 1
}

fn write_marker(path: &Path, marker: &SwapMarker) -> Result<(), String> {
    let temporary = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec(marker).map_err(|e| e.to_string())?;
    let mut file = File::create(&temporary).map_err(|e| e.to_string())?;
    file.write_all(&bytes).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    fs::rename(temporary, path).map_err(|e| e.to_string())?;
    Ok(())
}

fn remove_sidecars(path: &Path) {
    let base = path.to_string_lossy();
    for suffix in ["-wal", "-shm"] {
        let _ = fs::remove_file(format!("{base}{suffix}"));
    }
}

fn recover_activation(paths: &Paths) -> Result<(), String> {
    if !paths.marker.exists() {
        return Ok(());
    }
    let marker: SwapMarker =
        serde_json::from_slice(&fs::read(&paths.marker).map_err(|e| e.to_string())?)
            .map_err(|_| "Provisioning swap marker is corrupt; database startup is blocked")?;
    if database_is_verified(&paths.active, &marker.snapshot_version) {
        let _ = fs::remove_file(&paths.backup);
        let _ = fs::remove_file(&paths.staging);
        remove_sidecars(&paths.active);
        fs::remove_file(&paths.marker).map_err(|e| e.to_string())?;
        return Ok(());
    }
    if paths.backup.exists() {
        let _ = fs::remove_file(&paths.active);
        remove_sidecars(&paths.active);
        fs::rename(&paths.backup, &paths.active).map_err(|e| e.to_string())?;
        remove_sidecars(&paths.active);
        let _ = fs::remove_file(&paths.staging);
        fs::remove_file(&paths.marker).map_err(|e| e.to_string())?;
        return Ok(());
    }
    if paths.active.exists() {
        // A prepared marker with the original database still present means activation never began.
        if marker.phase == "prepared" {
            let _ = fs::remove_file(&paths.staging);
            fs::remove_file(&paths.marker).map_err(|e| e.to_string())?;
            return Ok(());
        }
        return Err("Provisioning activation is ambiguous and no verified backup is available; startup is blocked".into());
    }
    Err(
        "Provisioning activation has neither a usable database nor a backup; startup is blocked"
            .into(),
    )
}

pub(crate) fn install_files(
    active: &Path,
    snapshot: &Value,
    org: &str,
    branch: &str,
    device: &str,
    mode: &str,
) -> Result<String, String> {
    let (snapshot_id, version) = validate_snapshot(snapshot, org, branch, device)?;
    let paths = paths(active)?;
    fs::create_dir_all(active.parent().ok_or("Invalid database path")?)
        .map_err(|e| e.to_string())?;
    recover_activation(&paths)?;
    if !paths.active.exists() {
        return Err("Operational database has not been initialized by the Tauri SQL plugin".into());
    }
    let current = Connection::open_with_flags(&paths.active, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let already: Result<i64, _> = current.query_row("SELECT COUNT(*) FROM provisioning_state WHERE organization_id=?1 AND branch_id=?2 AND device_id=?3 AND snapshot_version=?4 AND install_status='installed'", params![org,branch,device,version], |r| r.get(0));
    if already.unwrap_or(0) == 1 {
        return Ok("already_installed".into());
    }
    drop(current);
    let _ = fs::remove_file(&paths.staging);
    remove_sidecars(&paths.staging);
    // The staging database is copied with SQLite's online backup API, which includes committed WAL content.
    let mut staging_connection = Connection::open(&paths.staging)
        .map_err(|e| format!("Could not open provisioning staging database: {e}"))?;
    // Re-run the backup with explicit connection ownership (the temporary destination above is discarded).
    let source = Connection::open_with_flags(&paths.active, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("Could not open active database for staging copy: {e}"))?;
    {
        let backup_result =
            Backup::new(&source, &mut staging_connection).map_err(|e| e.to_string())?;
        backup_result
            .run_to_completion(128, Duration::from_millis(5), None)
            .map_err(|e| e.to_string())?;
    }
    drop(source);
    staging_connection
        .execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE;")
        .map_err(|e| e.to_string())?;
    provision_data(&staging_connection, snapshot, org, branch, device, mode)?;
    let fk_issues: i64 = staging_connection
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    let integrity: String = staging_connection
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if fk_issues != 0 || integrity != "ok" {
        return Err("Staged database failed foreign-key or integrity verification".into());
    }
    drop(staging_connection);
    if !database_is_verified(&paths.staging, &version) {
        return Err("Staged provisioning state did not verify".into());
    }
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(&paths.staging)
        .and_then(|file| file.sync_all())
        .map_err(|e| format!("Could not flush verified staging database: {e}"))?;
    let active_connection = Connection::open(&paths.active).map_err(|e| e.to_string())?;
    active_connection
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;")
        .map_err(|e| e.to_string())?;
    drop(active_connection);
    let marker = SwapMarker {
        snapshot_id,
        snapshot_version: version.clone(),
        phase: "prepared".into(),
    };
    write_marker(&paths.marker, &marker)
        .map_err(|e| format!("Could not persist provisioning swap marker: {e}"))?;
    remove_sidecars(&paths.active);
    if paths.backup.exists() {
        fs::remove_file(&paths.backup)
            .map_err(|e| format!("Could not remove stale provisioning backup: {e}"))?;
    }
    fs::rename(&paths.active, &paths.backup)
        .map_err(|e| format!("Could not move active database to recovery backup: {e}"))?;
    if let Err(error) = fs::rename(&paths.staging, &paths.active) {
        let _ = recover_activation(&paths);
        return Err(format!(
            "Could not activate verified staging database: {error}"
        ));
    }
    if !database_is_verified(&paths.active, &version) {
        recover_activation(&paths)?;
        return Err("Activated database failed verification; previous database restored".into());
    }
    let _ = fs::remove_file(&paths.backup);
    remove_sidecars(&paths.active);
    fs::remove_file(&paths.marker).map_err(|e| e.to_string())?;
    Ok("installed".into())
}

#[tauri::command]
pub fn install_provisioning_snapshot(
    app: tauri::AppHandle,
    snapshot: Value,
    organization_id: String,
    branch_id: String,
    device_id: String,
    mode: String,
) -> Result<String, String> {
    let _guard = PROVISIONING_LOCK
        .lock()
        .map_err(|_| "Provisioning lock is unavailable".to_owned())?;
    // tauri-plugin-sql resolves `sqlite:restaurant.db` under AppConfig.
    // Use the same location so the plugin reopens the installed database.
    let path = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("restaurant.db");
    install_files(
        &path,
        &snapshot,
        &organization_id,
        &branch_id,
        &device_id,
        &mode,
    )
}

pub fn recover_app_data_database(path: &Path) -> Result<(), String> {
    recover_activation(&paths(path)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        fs::read_dir,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn temp_path(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "restaurant-provision-{name}-{}-{nonce}",
            std::process::id()
        ))
    }

    fn initialized_db(path: &Path) -> Connection {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let connection = Connection::open(path).unwrap();
        connection.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let migrations =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../database/sqlite/migrations");
        let mut files = read_dir(migrations)
            .unwrap()
            .map(Result::unwrap)
            .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "sql"))
            .collect::<Vec<_>>();
        files.sort_by_key(|entry| entry.file_name());
        for file in files {
            connection
                .execute_batch(&fs::read_to_string(file.path()).unwrap())
                .unwrap();
        }
        connection
    }

    fn snapshot(data: Value, organization: &str, branch: &str, device: &str) -> Value {
        let row_count = data
            .as_object()
            .unwrap()
            .values()
            .map(|value| value.as_array().unwrap().len())
            .sum::<usize>();
        let mut body = json!({"snapshotId":"70000000-0000-4000-8000-000000000001","snapshotVersion":"2026-12-13T00:00:00.000Z","schemaVersion":1,"organizationId":organization,"branchId":branch,"deviceId":device,"syncCursor":"0","rowCount":row_count,"data":data});
        let digest = sha256(canonical(&body).unwrap().as_bytes());
        body.as_object_mut().unwrap().insert(
            "integrity".into(),
            json!({"algorithm":"sha256","digest":digest}),
        );
        body
    }

    fn minimal_snapshot() -> (Value, String, String, String) {
        let org = "71000000-0000-4000-8000-000000000001";
        let branch = "71000000-0000-4000-8000-000000000002";
        let device = "71000000-0000-4000-8000-000000000003";
        let at = "2026-12-13T00:00:00.000Z";
        let data = json!({
            "organization":[{"id":org,"name":"ERP","code":"ERP","currency_code":"PKR","status":"active","created_at":at,"updated_at":at}],
            "branch":[{"id":branch,"organization_id":org,"code":"B1","name":"Branch","timezone":"Asia/Karachi","status":"active","created_at":at,"updated_at":at}],
            "stockLocations":[{"id":"71000000-0000-4000-8000-000000000004","organization_id":org,"branch_id":branch,"code":"B1-STOCK","name":"Stock","location_type":"branch","status":"active","created_at":at,"updated_at":at}],
            "device":[{"id":device,"organization_id":org,"branch_id":branch,"device_code":"POS1","name":"POS","device_type":"pos","status":"active","created_at":at,"updated_at":at}],
            "authorizedUsers":[],"roles":[],"permissions":[],"userBranchAccess":[],"userRoleAssignments":[],"rolePermissions":[],
            "units":[],"unitConversions":[],"ingredients":[],"categories":[],"products":[],"variants":[],"recipes":[],"recipeItems":[],
            "suppliers":[],"customers":[],"diningTables":[],"taxRates":[],"inventoryBalances":[],"branchSettings":[],"systemSettings":[],"printerConfigurations":[]
        });
        (
            snapshot(data, org, branch, device),
            org.into(),
            branch.into(),
            device.into(),
        )
    }

    #[test]
    fn canonical_serialization_sorts_object_keys() {
        let value: Value = serde_json::from_str(r#"{"z":1,"a":{"y":2,"b":3}}"#).unwrap();
        assert_eq!(canonical(&value).unwrap(), r#"{"a":{"b":3,"y":2},"z":1}"#);
    }

    #[test]
    fn fresh_provisioning_uses_staging_and_activates_only_verified_database() {
        let dir = temp_path("fresh");
        let active = dir.join("restaurant.db");
        let db = initialized_db(&active);
        drop(db);
        let (snapshot, org, branch, device) = minimal_snapshot();
        assert_eq!(
            install_files(&active, &snapshot, &org, &branch, &device, "fresh").unwrap(),
            "installed"
        );
        assert!(database_is_verified(&active, "2026-12-13T00:00:00.000Z"));
        let installed = Connection::open(&active).unwrap();
        assert_eq!(
            installed
                .query_row(
                    "SELECT COUNT(*) FROM stock_locations WHERE branch_id=?1",
                    [&branch],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
        assert_eq!(
            install_files(&active, &snapshot, &org, &branch, &device, "fresh").unwrap(),
            "already_installed"
        );
        drop(installed);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_hash_scope_and_foreign_key_failure_leave_active_database_unchanged() {
        let dir = temp_path("invalid");
        let active = dir.join("restaurant.db");
        let db = initialized_db(&active);
        drop(db);
        let before = fs::read(&active).unwrap();
        let (snapshot, org, branch, device) = minimal_snapshot();
        let mut bad_hash = snapshot.clone();
        bad_hash["data"]["organization"][0]["name"] = json!("tampered");
        assert!(install_files(&active, &bad_hash, &org, &branch, &device, "fresh").is_err());
        assert!(install_files(&active, &snapshot, &org, "other-branch", &device, "fresh").is_err());
        let mut bad_fk = snapshot.clone();
        bad_fk["data"]["ingredients"] = json!([{"id":"72000000-0000-4000-8000-000000000001","organization_id":org,"code":"BAD","name":"Bad","base_unit_id":"missing","is_active":1,"created_at":"2026-12-13T00:00:00.000Z","updated_at":"2026-12-13T00:00:00.000Z"}]);
        bad_fk["rowCount"] = json!(bad_fk["rowCount"].as_u64().unwrap() + 1);
        let mut body = bad_fk.as_object().unwrap().clone();
        body.remove("integrity");
        bad_fk["integrity"]["digest"] =
            json!(sha256(canonical(&Value::Object(body)).unwrap().as_bytes()));
        assert!(install_files(&active, &bad_fk, &org, &branch, &device, "fresh").is_err());
        assert_eq!(fs::read(&active).unwrap(), before);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn replacement_preserves_pending_outbox_and_existing_local_rows() {
        let dir = temp_path("pending");
        let active = dir.join("restaurant.db");
        let db = initialized_db(&active);
        let (snapshot, org, branch, device) = minimal_snapshot();
        db.execute("INSERT INTO organizations(id,name,code,currency_code,status,created_at,updated_at) VALUES(?1,'ERP','ERP','PKR','active','x','x')", [&org]).unwrap();
        db.execute("INSERT INTO branches(id,organization_id,code,name,timezone,status,created_at,updated_at) VALUES(?1,?2,'B1','Branch','Asia/Karachi','active','x','x')", params![branch,org]).unwrap();
        db.execute("INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at) VALUES(?1,?2,?3,'POS1','POS','pos','active','x','x')", params![device,org,branch]).unwrap();
        db.execute("INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) VALUES('73000000-0000-4000-8000-000000000001',?1,?2,'legacy','legacy-1',1,'legacy.pending','{}','x','x','x')", params![org,device]).unwrap();
        db.execute("INSERT INTO provisioning_state(organization_id,branch_id,device_id,snapshot_version,schema_version,install_status,created_at,updated_at) VALUES(?1,?2,?3,'old',1,'installed','x','x')", params![org,branch,device]).unwrap();
        drop(db);
        assert_eq!(
            install_files(&active, &snapshot, &org, &branch, &device, "replacement").unwrap(),
            "installed"
        );
        let installed = Connection::open(&active).unwrap();
        assert_eq!(installed.query_row("SELECT COUNT(*) FROM sync_outbox WHERE synced_at IS NULL OR cloud_status<>'applied'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(
            installed
                .query_row("SELECT COUNT(*) FROM customers", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(installed);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn startup_recovery_restores_backup_after_interrupted_swap_and_finishes_verified_candidate() {
        let dir = temp_path("recovery");
        fs::create_dir_all(&dir).unwrap();
        let active = dir.join("restaurant.db");
        let paths = paths(&active).unwrap();
        let original = initialized_db(&paths.backup);
        drop(original);
        write_marker(
            &paths.marker,
            &SwapMarker {
                snapshot_id: "x".into(),
                snapshot_version: "new".into(),
                phase: "prepared".into(),
            },
        )
        .unwrap();
        recover_activation(&paths).unwrap();
        assert!(paths.active.exists());
        assert!(!paths.marker.exists());
        let (snapshot, org, branch, device) = minimal_snapshot();
        let candidate = initialized_db(&paths.staging);
        drop(candidate);
        let c = Connection::open(&paths.staging).unwrap();
        provision_data(&c, &snapshot, &org, &branch, &device, "fresh").unwrap();
        drop(c);
        fs::rename(&paths.staging, &paths.active).unwrap();
        let old = initialized_db(&paths.backup);
        drop(old);
        write_marker(
            &paths.marker,
            &SwapMarker {
                snapshot_id: snapshot["snapshotId"].as_str().unwrap().into(),
                snapshot_version: "2026-12-13T00:00:00.000Z".into(),
                phase: "prepared".into(),
            },
        )
        .unwrap();
        recover_activation(&paths).unwrap();
        assert!(database_is_verified(
            &paths.active,
            "2026-12-13T00:00:00.000Z"
        ));
        assert!(!paths.backup.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
