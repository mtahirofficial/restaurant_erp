//! Projects committed inventory results without invoking local stock workflows.
use super::{id, reference, scaled, text};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::Value;

fn signed(p: &Value, key: &str) -> Result<i64, String> {
    let n = p
        .get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("Invalid {key}"))?;
    if !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&n) {
        return Err(format!("Out of range {key}"));
    }
    Ok(n)
}

fn scope(tx: &Transaction<'_>, org: &str, p: &Value) -> Result<(), String> {
    let location = id(p, "stockLocationId")?;
    let branch = id(p, "branchId")?;
    let valid: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM stock_locations WHERE organization_id=?1 AND id=?2 AND branch_id=?3)",
        params![org, location, branch], |r| r.get(0),
    ).map_err(|e| e.to_string())?;
    if !valid {
        return Err("Inventory location is outside the provisioned branch.".into());
    }
    Ok(())
}

fn balance(
    tx: &Transaction<'_>,
    org: &str,
    location: &str,
    ingredient: &str,
) -> Result<(i64, i64, i64), String> {
    let b: Option<i64> = tx.query_row(
        "SELECT quantity_scaled FROM inventory_balances WHERE organization_id=?1 AND location_id=?2 AND ingredient_id=?3",
        params![org,location,ingredient], |r| r.get(0),
    ).optional().map_err(|e| e.to_string())?;
    let c: Option<(i64,i64,i64)> = tx.query_row(
        "SELECT quantity_scaled,average_cost_scaled,inventory_value_minor FROM inventory_costs WHERE organization_id=?1 AND location_id=?2 AND ingredient_id=?3",
        params![org,location,ingredient], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
    ).optional().map_err(|e| e.to_string())?;
    match (b, c) {
        (Some(b), Some((q, w, v))) if b == q => Ok((q, w, v)),
        (None, None) => Ok((0, 0, 0)),
        _ => Err("Local inventory balance and cost records disagree.".into()),
    }
}

fn audit(
    tx: &Transaction<'_>,
    org: &str,
    p: &Value,
    aggregate: &str,
    action: &str,
    entity: &str,
    actor: &str,
    detail: &str,
    at: &str,
) -> Result<(), String> {
    tx.execute("INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
        VALUES(?1,?2,?3,?4,?5,?6,json(?7),?8,?8,?8)",
        params![id(p,"auditId")?,org,actor,action,entity,aggregate,detail,at]).map_err(|e| e.to_string())?;
    Ok(())
}

pub(super) fn reduce(
    tx: &Transaction<'_>,
    org: &str,
    event_type: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    scope(tx, org, p)?;
    let location = id(p, "stockLocationId")?;
    if event_type == "inventory_count.finalized" {
        return count(tx, org, aggregate, p, location);
    }
    let operation = id(p, "operationId")?;
    let expected_type = if event_type == "inventory.adjustment" {
        "adjustment"
    } else {
        "wastage"
    };
    if operation != aggregate
        || text(p, "sourceTransactionId")? != operation
        || text(p, "operationType")? != expected_type
    {
        return Err("Inventory operation identity differs.".into());
    }
    let ingredient = id(p, "ingredientId")?;
    reference(tx, "ingredients", org, ingredient)?;
    let base: String = tx
        .query_row(
            "SELECT base_unit_id FROM ingredients WHERE organization_id=?1 AND id=?2",
            params![org, ingredient],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if base != id(p, "baseUnitId")? {
        return Err("Inventory unit differs.".into());
    }
    let actor = id(p, "actorUserId")?;
    reference(tx, "users", org, actor)?;
    let at = text(p, "occurredAt")?;
    let delta = signed(p, "quantityDeltaScaled")?;
    let before = scaled(p, "quantityBeforeScaled", false)?;
    let after = scaled(p, "quantityAfterScaled", false)?;
    let wac_before = scaled(p, "wacBeforeScaled", false)?;
    let wac_after = scaled(p, "wacAfterScaled", false)?;
    let value_before = scaled(p, "inventoryValueBeforeMinor", false)?;
    let value_after = scaled(p, "inventoryValueAfterMinor", false)?;
    let value_change = signed(p, "inventoryValueChangeMinor")?;
    let cost = scaled(p, "unitCostScaled", false)?;
    if delta == 0
        || signed(p, "requestedQuantityDeltaScaled")? != delta
        || scaled(p, "quantityScaled", true)? != delta.abs()
        || text(p, "direction")? != (if delta > 0 { "increase" } else { "decrease" })
        || (expected_type == "wastage" && delta >= 0)
        || before.checked_add(delta) != Some(after)
        || value_before.checked_add(value_change) != Some(value_after)
    {
        return Err("Committed inventory quantities or values are inconsistent.".into());
    }
    if balance(tx, org, location, ingredient)? != (before, wac_before, value_before) {
        return Err(
            "Local stock differs from the committed inventory result; review is required.".into(),
        );
    }
    let reason = text(p, "reason")?;
    if expected_type == "adjustment" {
        tx.execute("INSERT INTO sync_projection_context(organization_id,aggregate_id,event_type) VALUES(?1,?2,?3)",
            params![org,operation,event_type]).map_err(|e| e.to_string())?;
        tx.execute("INSERT INTO stock_adjustments(id,organization_id,location_id,adjustment_number,reason,status,created_by,created_at,updated_at)
            VALUES(?1,?2,?3,'ADJ-'||substr(?1,1,8),?4,'finalized',?5,?6,?6)",
            params![operation,org,location,reason,actor,at]).map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM sync_projection_context WHERE organization_id=?1 AND aggregate_id=?2 AND event_type=?3",
            params![org,operation,event_type]).map_err(|e| e.to_string())?;
        tx.execute("INSERT INTO stock_adjustment_items(id,organization_id,stock_adjustment_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,created_at,updated_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?7)",
            params![id(p,"movementId")?,org,operation,ingredient,delta,cost,at]).map_err(|e| e.to_string())?;
    } else {
        tx.execute("INSERT INTO stock_wastage(id,organization_id,location_id,wastage_number,reason,status,created_at,updated_at)
            VALUES(?1,?2,?3,'WST-'||substr(?1,1,8),?4,'finalized',?5,?5)",
            params![operation,org,location,reason,at]).map_err(|e| e.to_string())?;
        tx.execute("INSERT INTO stock_wastage_items(id,organization_id,stock_wastage_id,ingredient_id,quantity_scaled,unit_cost_scaled,created_at,updated_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?7)",
            params![id(p,"movementId")?,org,operation,ingredient,-delta,cost,at]).map_err(|e| e.to_string())?;
    }
    tx.execute("INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity_scaled,updated_at)
        VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5)
        ON CONFLICT(location_id,ingredient_id) DO UPDATE SET quantity_scaled=excluded.quantity_scaled,updated_at=excluded.updated_at",
        params![org,location,ingredient,after,at]).map_err(|e| e.to_string())?;
    tx.execute("INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity_scaled,average_cost_scaled,inventory_value_minor,updated_at)
        VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,?7)
        ON CONFLICT(location_id,ingredient_id) DO UPDATE SET quantity_scaled=excluded.quantity_scaled,
        average_cost_scaled=excluded.average_cost_scaled,inventory_value_minor=excluded.inventory_value_minor,updated_at=excluded.updated_at",
        params![org,location,ingredient,after,wac_after,value_after,at]).map_err(|e| e.to_string())?;
    tx.execute("INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,source_type,source_id,occurred_at,created_at,updated_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9,?9)",
        params![id(p,"movementId")?,org,location,ingredient,delta,cost,expected_type,operation,at]).map_err(|e| e.to_string())?;
    let detail = serde_json::json!({"reason":reason}).to_string();
    audit(
        tx,
        org,
        p,
        operation,
        event_type,
        if expected_type == "adjustment" {
            "stock_adjustment"
        } else {
            "stock_wastage"
        },
        actor,
        &detail,
        at,
    )
}

fn count(
    tx: &Transaction<'_>,
    org: &str,
    aggregate: &str,
    p: &Value,
    location: &str,
) -> Result<(), String> {
    let count_id = id(p, "countId")?;
    if count_id != aggregate
        || text(p, "sourceTransactionId")? != count_id
        || text(p, "status")? != "finalized"
    {
        return Err("Count identity or status differs.".into());
    }
    let actor = id(p, "finalizedBy")?;
    reference(tx, "users", org, actor)?;
    let at = text(p, "finalizedAt")?;
    tx.execute("INSERT INTO inventory_counts(id,organization_id,location_id,count_number,status,started_at,completed_at,created_at,updated_at)
        VALUES(?1,?2,?3,?4,'finalized',?5,?6,?5,?6)",
        params![count_id,org,location,text(p,"countNumber")?,text(p,"startedAt")?,at]).map_err(|e| e.to_string())?;
    let lines = p["lines"].as_array().ok_or("Missing count lines")?;
    let moves = p["movementReferences"]
        .as_array()
        .ok_or("Missing count movement references")?;
    if lines.is_empty() {
        return Err("Count has no lines.".into());
    }
    let mut referenced = 0;
    for line in lines {
        let ingredient = id(line, "ingredientId")?;
        let base: String = tx
            .query_row(
                "SELECT base_unit_id FROM ingredients WHERE organization_id=?1 AND id=?2",
                params![org, ingredient],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if base != id(line, "baseUnitId")? {
            return Err("Count unit differs.".into());
        }
        let expected = scaled(line, "systemQuantityScaled", false)?;
        let counted = scaled(line, "countedQuantityScaled", false)?;
        let variance = signed(line, "varianceScaled")?;
        let after = scaled(line, "quantityAfterScaled", false)?;
        if expected.checked_add(variance) != Some(counted)
            || counted != after
            || balance(tx, org, location, ingredient)?
                != (
                    after,
                    scaled(line, "wacAfterScaled", false)?,
                    scaled(line, "inventoryValueAfterMinor", false)?,
                )
        {
            return Err("Count result differs from local inventory.".into());
        }
        if variance != 0 {
            let movement = id(line, "movementId")?;
            let m = moves
                .iter()
                .find(|m| m["movementId"] == movement)
                .ok_or("Missing count movement")?;
            if id(m, "stockLocationId")? != location
                || id(m, "ingredientId")? != ingredient
                || signed(m, "quantityDeltaScaled")? != variance
                || text(m, "sourceType")? != "adjustment"
                || scaled(m, "unitCostScaled", false)?
                    != scaled(line, "movementUnitCostScaled", false)?
            {
                return Err("Count movement differs.".into());
            }
            let source = id(m, "sourceId")?;
            let valid: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM stock_movements WHERE id=?1 AND organization_id=?2
                AND location_id=?3 AND ingredient_id=?4 AND source_type='adjustment' AND source_id=?5
                AND quantity_delta_scaled=?6 AND unit_cost_scaled=?7)",
                params![movement,org,location,ingredient,source,variance,scaled(m,"unitCostScaled",false)?], |r| r.get(0)).map_err(|e| e.to_string())?;
            if !valid {
                return Err("Waiting for the count's committed adjustment.".into());
            }
            let changed = tx.execute("UPDATE stock_adjustments SET inventory_count_id=?1 WHERE id=?2 AND organization_id=?3 AND inventory_count_id IS NULL",
                params![count_id,source,org]).map_err(|e| e.to_string())?;
            if changed != 1 {
                return Err("Count adjustment is already linked.".into());
            }
            referenced += 1;
        } else if !line["movementId"].is_null() {
            return Err("Unexpected count movement.".into());
        }
        tx.execute("INSERT INTO inventory_count_items(id,organization_id,inventory_count_id,ingredient_id,expected_quantity_scaled,counted_quantity_scaled,created_at,updated_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?7)",
            params![id(line,"countLineId")?,org,count_id,ingredient,expected,counted,at]).map_err(|e| e.to_string())?;
    }
    if referenced != moves.len() {
        return Err("Unexpected count movement references.".into());
    }
    let detail = serde_json::json!({"countNumber":text(p,"countNumber")?}).to_string();
    audit(
        tx,
        org,
        p,
        count_id,
        "inventory_count.finalized",
        "inventory_count",
        actor,
        &detail,
        at,
    )
}
