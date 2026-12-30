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
#[path = "inbound_printing.rs"]
mod printing;
#[path = "inbound_purchasing.rs"]
mod purchasing;
#[path = "inbound_sales.rs"]
mod sales;
#[path = "inbound_transfer.rs"]
mod transfer;

pub(super) fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Missing or invalid {key}"))
}
pub(super) fn id<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    let result = text(value, key)?;
    Uuid::parse_str(result).map_err(|_| format!("Invalid {key}"))?;
    Ok(result)
}
pub(super) fn optional_text<'a>(value: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match value.get(key) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        _ => Err(format!("Invalid {key}")),
    }
}
pub(super) fn optional_id<'a>(value: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if !s.is_empty() => {
            Uuid::parse_str(s).map_err(|_| format!("Invalid {key}"))?;
            Ok(Some(s))
        }
        _ => Err(format!("Invalid {key}")),
    }
}
pub(super) fn scaled(value: &Value, key: &str, positive: bool) -> Result<i64, String> {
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
pub(super) fn signed(value: &Value, key: &str) -> Result<i64, String> {
    let n = value
        .get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("Invalid {key}"))?;
    if !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&n) {
        return Err(format!("Out of range {key}"));
    }
    Ok(n)
}
pub(super) fn optional_i64(value: &Value, key: &str) -> Result<Option<i64>, String> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => {
            let v = n.as_i64().ok_or_else(|| format!("Invalid {key}"))?;
            if !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&v) {
                return Err(format!("Out of range {key}"));
            }
            Ok(Some(v))
        }
        _ => Err(format!("Invalid {key}")),
    }
}
pub(super) fn round_half_up_i128(numerator: i128, denominator: i128) -> i128 {
    (numerator + denominator / 2) / denominator
}
pub(super) fn decimal(n: i64) -> String {
    let fraction = format!("{:06}", n % 1_000_000);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        (n / 1_000_000).to_string()
    } else {
        format!("{}.{}", n / 1_000_000, fraction)
    }
}
pub(super) fn reference(
    tx: &Transaction<'_>,
    table: &str,
    org: &str,
    key: &str,
) -> Result<(), String> {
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
pub(super) fn check_unit(
    tx: &Transaction<'_>,
    org: &str,
    ingredient_id: &str,
    base_unit_id: &str,
) -> Result<(), String> {
    let actual: String = tx
        .query_row(
            "SELECT base_unit_id FROM ingredients WHERE organization_id=?1 AND id=?2",
            params![org, ingredient_id],
            |r| r.get(0),
        )
        .map_err(|_| "Missing local ingredients reference; provisioning or review is required.")?;
    if actual != base_unit_id {
        return Err("Ingredient base unit differs from local catalog.".into());
    }
    Ok(())
}
pub(super) fn authorized_location(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    location_id: &str,
) -> Result<(), String> {
    let valid: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM stock_locations WHERE organization_id=?1 AND id=?2
              AND (branch_id=?3 OR (branch_id IS NULL AND location_type='warehouse')))",
            params![org, location_id, branch],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !valid {
        return Err("Stock location is outside the authorized branch.".into());
    }
    Ok(())
}
pub(super) fn ensure_remote_branch(
    tx: &Transaction<'_>,
    org: &str,
    branch_id: &str,
    at: &str,
) -> Result<(), String> {
    let existing: Option<String> = tx
        .query_row(
            "SELECT organization_id FROM branches WHERE id=?1",
            params![branch_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match existing {
        Some(owner) if owner == org => Ok(()),
        Some(_) => Err("Branch identity conflicts with another organization.".into()),
        None => {
            tx.execute(
                "INSERT INTO branches(id,organization_id,code,name,status,created_at,updated_at)
                 VALUES(?1,?2,?3,'Remote branch','inactive',?4,?4)",
                params![branch_id, org, format!("REMOTE-{}", &branch_id[..8]), at],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        }
    }
}
pub(super) fn ensure_remote_device(
    tx: &Transaction<'_>,
    org: &str,
    branch_id: &str,
    device_id: &str,
    at: &str,
) -> Result<(), String> {
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT organization_id,branch_id FROM devices WHERE id=?1",
            params![device_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match existing {
        Some((owner, b)) if owner == org && b == branch_id => Ok(()),
        Some(_) => Err("Origin device identity conflicts with branch or organization.".into()),
        None => {
            ensure_remote_branch(tx, org, branch_id, at)?;
            // Use a unique device_type per remote device so UNIQUE(org,branch,device_type) holds,
            // and keep status='inactive' so a synced reference can never act as a local device.
            tx.execute(
                "INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,'Synced device',?5,'inactive',?6,?6)",
                params![
                    device_id,
                    org,
                    branch_id,
                    format!("REMOTE-{}", &device_id[..8]),
                    format!("remote:{device_id}"),
                    at
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        }
    }
}
pub(super) fn ensure_remote_user(
    tx: &Transaction<'_>,
    org: &str,
    user_id: &str,
    at: &str,
) -> Result<(), String> {
    let existing: Option<String> = tx
        .query_row(
            "SELECT organization_id FROM users WHERE id=?1",
            params![user_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match existing {
        Some(owner) if owner == org => Ok(()),
        Some(_) => Err("User identity conflicts with another organization.".into()),
        None => {
            tx.execute(
                "INSERT INTO users(id,organization_id,email,display_name,password_hash,status,created_at,updated_at)
                 VALUES(?1,?2,?3,'Remote branch user',NULL,'inactive',?4,?4)",
                params![
                    user_id,
                    org,
                    format!("remote-{}@synced.local", &user_id[..8]),
                    at
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        }
    }
}
pub(super) fn balance(
    tx: &Transaction<'_>,
    org: &str,
    location: &str,
    ingredient: &str,
) -> Result<(i64, i64, i64), String> {
    let b: Option<i64> = tx
        .query_row(
            "SELECT quantity_scaled FROM inventory_balances WHERE organization_id=?1 AND location_id=?2 AND ingredient_id=?3",
            params![org, location, ingredient],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let c: Option<(i64, i64, i64)> = tx
        .query_row(
            "SELECT quantity_scaled,average_cost_scaled,inventory_value_minor FROM inventory_costs WHERE organization_id=?1 AND location_id=?2 AND ingredient_id=?3",
            params![org, location, ingredient],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match (b, c) {
        (Some(b), Some((q, w, v))) if b == q => Ok((q, w, v)),
        (None, None) => Ok((0, 0, 0)),
        _ => Err("Local inventory balance and cost records disagree.".into()),
    }
}
pub(super) fn enter_projection_context(
    tx: &Transaction<'_>,
    org: &str,
    aggregate: &str,
    event_type: &str,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO sync_projection_context(organization_id,aggregate_id,event_type) VALUES(?1,?2,?3)",
        params![org, aggregate, event_type],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
pub(super) fn leave_projection_context(
    tx: &Transaction<'_>,
    org: &str,
    aggregate: &str,
    event_type: &str,
) -> Result<(), String> {
    tx.execute(
        "DELETE FROM sync_projection_context WHERE organization_id=?1 AND aggregate_id=?2 AND event_type=?3",
        params![org, aggregate, event_type],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
#[allow(clippy::too_many_arguments)]
pub(super) fn insert_audit_with_id(
    tx: &Transaction<'_>,
    org: &str,
    audit_id: &str,
    actor: Option<&str>,
    action: &str,
    entity_type: &str,
    entity_id: &str,
    detail: &str,
    at: &str,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,json(?7),?8,?8,?8)",
        params![audit_id, org, actor, action, entity_type, entity_id, detail, at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
pub(super) fn committed_inventory_result(
    p: &Value,
    movement_id: &str,
    location_id: &str,
    ingredient_id: &str,
    delta: i64,
) -> Result<(i64, i64, i64, i64), String> {
    let results = p
        .get("inventoryResults")
        .and_then(Value::as_array)
        .ok_or("Event lacks committed inventoryResults.")?;
    let matches: Vec<&Value> = results
        .iter()
        .filter(|row| row.get("movementId").and_then(Value::as_str) == Some(movement_id))
        .collect();
    if matches.len() != 1 {
        return Err("Committed inventory result is missing or duplicated.".into());
    }
    let row = matches[0];
    if id(row, "stockLocationId")? != location_id || id(row, "ingredientId")? != ingredient_id {
        return Err("Committed inventory result scope differs from movement.".into());
    }
    let after = scaled(row, "quantityAfterScaled", false)?;
    let before = after
        .checked_sub(delta)
        .ok_or("Committed inventory quantity overflow.")?;
    if before < 0 {
        return Err("Committed inventory before quantity would be negative.".into());
    }
    Ok((
        before,
        after,
        scaled(row, "wacAfterScaled", false)?,
        scaled(row, "inventoryValueAfterMinor", false)?,
    ))
}
#[allow(clippy::too_many_arguments)]
pub(super) fn apply_movement(
    tx: &Transaction<'_>,
    org: &str,
    movement_id: &str,
    location_id: &str,
    ingredient_id: &str,
    delta: i64,
    cost: i64,
    source_type: &str,
    source_id: &str,
    at: &str,
    reversal_of_id: Option<&str>,
    transfer_operation_ref: Option<&str>,
    expected_before: Option<i64>,
    expected_after: Option<i64>,
    expected_wac: Option<i64>,
    expected_value: Option<i64>,
    value_delta_override: Option<i64>,
) -> Result<(), String> {
    reference(tx, "stock_locations", org, location_id)?;
    reference(tx, "ingredients", org, ingredient_id)?;
    if delta == 0 || cost < 0 {
        return Err("Invalid committed stock movement.".into());
    }
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM stock_movements WHERE organization_id=?1 AND id=?2)",
            params![org, movement_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if exists {
        return Err("Stock movement identity is already present.".into());
    }
    let (before, old_wac, old_value) = balance(tx, org, location_id, ingredient_id)?;
    let after = before
        .checked_add(delta)
        .ok_or("Inventory balance overflow.")?;
    if after < 0 {
        return Err("Stock movement would make local balance negative.".into());
    }
    if delta < 0
        && [
            "sale",
            "transfer_dispatch",
            "transfer_receipt",
            "adjustment",
            "wastage",
        ]
        .contains(&source_type)
        && old_wac != cost
    {
        return Err("Local WAC differs from the committed movement cost.".into());
    }
    if let Some(exp_b) = expected_before {
        if before != exp_b {
            return Err("Local stock differs from the committed movement; review required.".into());
        }
    }
    if let Some(exp_a) = expected_after {
        if after != exp_a {
            return Err("Projected stock differs from the committed result; review required.".into());
        }
    }
    let computed_delta: i64 = match value_delta_override {
        Some(v) => v,
        None => {
            let mag = (delta as i128).abs();
            let unit_c = if delta < 0 {
                old_wac as i128
            } else {
                cost as i128
            };
            let rounded = round_half_up_i128(mag * unit_c, 1_000_000_000_000);
            let signed_val = if delta < 0 { -rounded } else { rounded };
            i64::try_from(signed_val).map_err(|_| "Inventory value change overflow.")?
        }
    };
    let next_value = old_value
        .checked_add(computed_delta)
        .ok_or("Inventory value overflow.")?;
    if next_value < 0 {
        return Err("Stock movement would make inventory value negative.".into());
    }
    if let Some(exp_v) = expected_value {
        if next_value != exp_v {
            return Err("Projected inventory value differs from committed result.".into());
        }
    }
    let next_wac = match expected_wac {
        Some(w) => w,
        None => {
            if delta > 0 {
                return Err("Committed incoming WAC is missing.".into());
            } else if after == 0 {
                0
            } else {
                old_wac
            }
        }
    };
    tx.execute(
        "INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity_scaled,updated_at)
         VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5)
         ON CONFLICT(location_id,ingredient_id) DO UPDATE SET
         quantity_scaled=excluded.quantity_scaled,updated_at=excluded.updated_at",
        params![org, location_id, ingredient_id, after, at],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity_scaled,average_cost_scaled,inventory_value_minor,updated_at)
         VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(location_id,ingredient_id) DO UPDATE SET
         quantity_scaled=excluded.quantity_scaled,average_cost_scaled=excluded.average_cost_scaled,
         inventory_value_minor=excluded.inventory_value_minor,updated_at=excluded.updated_at",
        params![org, location_id, ingredient_id, after, next_wac, next_value, at],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta_scaled,
         unit_cost_scaled,source_type,source_id,occurred_at,reversal_of_id,created_at,updated_at,transfer_operation_ref)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?9,?9,?11)",
        params![
            movement_id,
            org,
            location_id,
            ingredient_id,
            delta,
            cost,
            source_type,
            source_id,
            at,
            reversal_of_id,
            transfer_operation_ref
        ],
    )
    .map_err(|e| e.to_string())?;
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
    branch: &str,
    event_id: &str,
    origin_branch: &str,
    origin_device: &str,
    event_type: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let s = &p["snapshot"];
    match event_type {
        "inventory.adjustment" | "inventory.wastage" | "inventory_count.finalized" => {
            inventory::reduce(tx, org, event_type, aggregate, p)?;
        }
        "order.draft.saved" | "order.finalized" | "order.completed" | "order.voided"
        | "invoice.issued" => {
            sales::reduce(tx, org, branch, event_id, origin_device, event_type, aggregate, p)?;
        }
        "purchase_order.created"
        | "purchase_order.approved"
        | "purchase.received"
        | "supplier_payment.created"
        | "supplier_return.finalized" => {
            purchasing::reduce(tx, org, branch, origin_device, event_type, aggregate, p)?;
        }
        t if t.starts_with("transfer.") => {
            transfer::reduce(
                tx,
                org,
                branch,
                event_id,
                origin_branch,
                origin_device,
                event_type,
                aggregate,
                p,
            )?;
        }
        "printer.configured" => {
            printing::reduce(tx, org, branch, origin_device, event_type, aggregate, p)?;
        }
        t if t.starts_with("printing.") => {
            printing::reduce(tx, org, branch, origin_device, event_type, aggregate, p)?;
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
                tax_registration,notes,payment_terms_days,created_at,updated_at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?14)
                ON CONFLICT(id) DO UPDATE SET code=excluded.code,name=excluded.name,phone=excluded.phone,email=excluded.email,
                status=excluded.status,category=excluded.category,contact_person=excluded.contact_person,address=excluded.address,
                tax_registration=excluded.tax_registration,notes=excluded.notes,payment_terms_days=excluded.payment_terms_days,
                updated_at=excluded.updated_at",
                params![key,org,text(p,"code")?,text(p,"name")?,optional_text(p,"phone")?,optional_text(p,"email")?,status,
                    optional_text(p,"category")?,optional_text(p,"contactPerson")?,optional_text(p,"address")?,
                    optional_text(p,"taxRegistration")?,optional_text(p,"notes")?,scaled(p,"paymentTermsDays",false)?,
                    at]).map_err(|e| e.to_string())?;
        }
        "product.created" => {
            let key = id(s, "id")?;
            if key != aggregate || text(p, "entityId")? != key {
                return Err("Product identity differs.".into());
            }
            let at = text(s, "updatedAt")?;
            let created = text(s, "createdAt")?;
            fresh(tx, "products", org, key, at, true)?;
            let category_id: Option<String> = match s.get("category") {
                Some(cat) if cat.is_object() => {
                    let cid = id(cat, "id")?;
                    let cname = text(cat, "name")?;
                    let existing_by_name: Option<String> = tx
                        .query_row(
                            "SELECT id FROM product_categories WHERE organization_id=?1 AND name=?2",
                            params![org, cname],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| e.to_string())?;
                    if let Some(found) = existing_by_name {
                        Some(found)
                    } else {
                        let existing_by_id: bool = tx
                            .query_row(
                                "SELECT EXISTS(SELECT 1 FROM product_categories WHERE organization_id=?1 AND id=?2)",
                                params![org, cid],
                                |r| r.get(0),
                            )
                            .map_err(|e| e.to_string())?;
                        if !existing_by_id {
                            let sort_order = cat
                                .get("sortOrder")
                                .and_then(Value::as_i64)
                                .ok_or("Invalid category sortOrder")?;
                            tx.execute(
                                "INSERT INTO product_categories(id,organization_id,parent_id,name,sort_order,created_at,updated_at)
                                 VALUES(?1,?2,NULL,?3,?4,?5,?6)",
                                params![cid, org, cname, sort_order, text(cat, "createdAt")?, text(cat, "updatedAt")?],
                            )
                            .map_err(|e| e.to_string())?;
                        }
                        Some(cid.to_string())
                    }
                }
                None | Some(Value::Null) => None,
                _ => return Err("Invalid product category.".into()),
            };
            let is_active = s["isActive"].as_bool().ok_or("Invalid product isActive")?;
            tx.execute(
                "INSERT INTO products(id,organization_id,category_id,code,name,product_type,is_active,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![
                    key,
                    org,
                    category_id,
                    text(s, "code")?,
                    text(s, "name")?,
                    text(s, "productType")?,
                    is_active as i64,
                    created,
                    at
                ],
            )
            .map_err(|e| e.to_string())?;
            let variant = s.get("variant").filter(|v| v.is_object()).ok_or("Missing product variant")?;
            let vid = id(variant, "id")?;
            let v_active = variant["isActive"].as_bool().ok_or("Invalid variant isActive")?;
            let price_minor = scaled(variant, "priceMinor", false)?;
            tx.execute(
                "INSERT OR IGNORE INTO product_variants(id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![
                    vid,
                    org,
                    key,
                    text(variant, "code")?,
                    text(variant, "name")?,
                    price_minor,
                    v_active as i64,
                    created,
                    at
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        "recipe.status.updated" => {
            let key = id(s, "id")?;
            if key != aggregate || text(p, "entityId")? != key {
                return Err("Recipe identity differs.".into());
            }
            let status = text(s, "status")?;
            if !["active", "inactive"].contains(&status) {
                return Err("Invalid recipe status.".into());
            }
            let at = text(s, "updatedAt")?;
            fresh(tx, "recipes", org, key, at, false)?;
            tx.execute(
                "UPDATE recipes SET status=?1,updated_at=?2 WHERE organization_id=?3 AND id=?4",
                params![status, at, org, key],
            )
            .map_err(|e| e.to_string())?;
        }
        "branch.saved" => {
            let key = id(s, "id")?;
            if key != aggregate || text(p, "entityId")? != key {
                return Err("Branch identity differs.".into());
            }
            let creating = match text(p, "operation")? {
                "created" => true,
                "updated" => false,
                _ => return Err("Invalid branch operation.".into()),
            };
            let status = text(s, "status")?;
            if !["active", "inactive"].contains(&status) {
                return Err("Invalid branch status.".into());
            }
            let at = text(s, "updatedAt")?;
            let created = text(s, "createdAt")?;
            fresh(tx, "branches", org, key, at, creating)?;
            tx.execute(
                "INSERT INTO branches(id,organization_id,code,name,timezone,status,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
                 ON CONFLICT(id) DO UPDATE SET code=excluded.code,name=excluded.name,timezone=excluded.timezone,
                 status=excluded.status,updated_at=excluded.updated_at",
                params![key, org, text(s, "code")?, text(s, "name")?, text(s, "timezone")?, status, created, at],
            )
            .map_err(|e| e.to_string())?;
            if creating {
                if let Some(loc_id) = optional_id(s, "stockLocationId")? {
                    tx.execute(
                        "INSERT OR IGNORE INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at)
                         VALUES(?1,?2,?3,?4,?5,'branch',?6,?7,?8)",
                        params![loc_id, org, key, text(s, "code")?, text(s, "name")?, status, created, at],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }
        _ => {
            // `recipe.item.created` is intentionally left without a v2 reducer because
            // recipe items travel atomically inside `recipe.version.created`.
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
    let origin_device = id(p, "deviceId")?;
    if event["payload_version"].as_i64() != Some(2)
        || p["contractVersion"].as_i64() != Some(2)
        || text(p, "organizationId")? != org
        || origin_device != text(event, "device_id")?
        || sequence <= 0
    {
        return Err("Cloud event scope or version differs.".into());
    }
    if let Some(payload_event_id) = p.get("eventId").filter(|v| !v.is_null()) {
        if payload_event_id.as_str() != Some(event_id) {
            return Err("Cloud event identity differs from payload.".into());
        }
    }
    // Organization-wide master data may originate in any branch. Cross-branch
    // transfer events are allowed only when this branch is source or destination.
    let origin_branch = id(p, "branchId")?;
    let is_master = [
        "customer.create",
        "customer.update",
        "ingredient.created",
        "ingredient.updated",
        "recipe.version.created",
        "recipe.status.updated",
        "unit_conversion.updated",
        "supplier.saved",
        "product.created",
        "branch.saved",
    ]
    .contains(&event_type);
    let is_branch_transfer = event_type.starts_with("transfer.")
        && (p.get("sourceBranchId").and_then(Value::as_str) == Some(branch)
            || p.get("destinationBranchId").and_then(Value::as_str) == Some(branch));
    if origin_branch != branch && !is_master && !is_branch_transfer {
        return Err("Cloud event is outside this branch.".into());
    }
    let idempotency_key = p
        .get("idempotencyKey")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            event
                .get("idempotency_key")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(event_id);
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
    let related_aggregate = match event_type {
        "invoice.issued" | "transfer.discrepancy.resolved" => {
            p.get("sourceTransactionId").and_then(Value::as_str)
        }
        t if t.starts_with("printing.") => p.get("orderId").and_then(Value::as_str),
        _ => None,
    };
    let pending: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_outbox WHERE organization_id=?1
             AND (aggregate_id=?2 OR (?3 IS NOT NULL AND aggregate_id=?3))
             AND cloud_status<>'applied')",
            params![org, aggregate, related_aggregate],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if pending {
        return Err(
            "A local change is still awaiting cloud application; review this conflict.".into(),
        );
    }
    reduce(
        &tx,
        org,
        branch,
        event_id,
        origin_branch,
        origin_device,
        event_type,
        aggregate,
        p,
    )?;
    let at: String = tx
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    tx.execute("INSERT INTO sync_inbox(id,organization_id,device_id,event_id,received_at,created_at,updated_at,
        idempotency_key,payload_hash,event_type,sequence_no,payload_version,status,result_json,processing_state,cloud_sequence,applied_at)
        VALUES(?1,?2,?3,?1,?4,?4,?4,?5,?6,?7,?8,2,'processed',?9,'applied',?10,?4)",
        params![event_id,org,device,at,idempotency_key,hash,event_type,event["sequence_no"].as_i64(),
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
#[path = "inbound_tests.rs"]
mod inbound_9b3_tests;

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
        unsupported["event_type"] = json!("recipe.item.created");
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
