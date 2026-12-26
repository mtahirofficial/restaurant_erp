//! Projects authorized stock transfer lifecycle events across branches and warehouses.
use super::{
    apply_movement, check_unit, ensure_remote_branch, ensure_remote_device, ensure_remote_user,
    enter_projection_context, id, insert_audit_with_id, leave_projection_context, optional_id,
    optional_text, reference, scaled, text,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::HashSet;

fn actor_ref(
    tx: &Transaction<'_>,
    org: &str,
    local_branch: &str,
    origin_branch: &str,
    user_id: &str,
    at: &str,
) -> Result<(), String> {
    if origin_branch == local_branch {
        reference(tx, "users", org, user_id)
    } else {
        ensure_remote_user(tx, org, user_id, at)
    }
}

fn ensure_transfer_endpoint(
    tx: &Transaction<'_>,
    org: &str,
    local_branch: &str,
    location_id: &str,
    endpoint_branch: Option<&str>,
    at: &str,
) -> Result<(), String> {
    if endpoint_branch == Some(local_branch) {
        let valid: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM stock_locations WHERE organization_id=?1 AND id=?2 AND branch_id=?3 AND status='active')",
                params![org, location_id, local_branch],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !valid {
            return Err("Transfer endpoint for this branch is missing or inactive.".into());
        }
        return Ok(());
    }
    let existing: Option<(Option<String>, String)> = tx
        .query_row(
            "SELECT branch_id,location_type FROM stock_locations WHERE organization_id=?1 AND id=?2",
            params![org, location_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((actual_branch, actual_type)) = existing {
        if actual_branch.as_deref() != endpoint_branch {
            return Err("Transfer location branch differs from event scope.".into());
        }
        if endpoint_branch.is_none() && actual_type != "warehouse" {
            return Err("Warehouse transfer endpoint must be a warehouse location.".into());
        }
        return Ok(());
    }
    // Create a metadata-only inactive stub so foreign keys hold without exposing
    // or authorizing access to another branch's or warehouse's stock balances.
    if let Some(remote_branch) = endpoint_branch {
        ensure_remote_branch(tx, org, remote_branch, at)?;
        tx.execute(
            "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at)
             VALUES(?1,?2,?3,?4,'Remote branch location','branch','inactive',?5,?5)",
            params![
                location_id,
                org,
                remote_branch,
                format!("REMOTE-{}", &location_id[..8]),
                at
            ],
        )
        .map_err(|e| e.to_string())?;
    } else {
        tx.execute(
            "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at)
             VALUES(?1,?2,NULL,?3,'Central warehouse','warehouse','inactive',?4,?4)",
            params![location_id, org, format!("WH-{}", &location_id[..8]), at],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn load_transfer(
    tx: &Transaction<'_>,
    org: &str,
    p: &Value,
) -> Result<(String, String, String, String, String, Option<String>), String> {
    let transfer_id = id(p, "transferId")?;
    let row: Option<(String, String, String, String, String, Option<String>)> = tx
        .query_row(
            "SELECT source_location_id,destination_location_id,transit_location_id,transfer_number,status,shipped_at
             FROM stock_transfers WHERE organization_id=?1 AND id=?2",
            params![org, transfer_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let row = row.ok_or("Stock transfer has not arrived yet.")?;
    if row.0 != id(p, "sourceLocationId")?
        || row.1 != id(p, "destinationLocationId")?
        || row.3 != text(p, "transferNumber")?
    {
        return Err("Stock transfer locations or number differ.".into());
    }
    if let Some(transit) = p.get("transitLocationId").filter(|v| !v.is_null()) {
        if transit.as_str() != Some(row.2.as_str()) {
            return Err("Stock transfer transit location differs.".into());
        }
    }
    Ok(row)
}

pub(super) fn reduce(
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
    let source_branch = optional_id(p, "sourceBranchId")?;
    let destination_branch = optional_id(p, "destinationBranchId")?;
    if source_branch != Some(branch) && destination_branch != Some(branch) {
        return Err("Stock transfer does not involve this branch.".into());
    }
    if id(p, "sourceLocationId")? == id(p, "destinationLocationId")? {
        return Err("Transfer source and destination must differ.".into());
    }
    match event_type {
        "transfer.created" => reduce_created(
            tx,
            org,
            branch,
            event_id,
            origin_branch,
            origin_device,
            aggregate,
            p,
            source_branch,
            destination_branch,
        ),
        "transfer.submitted" | "transfer.approved" | "transfer.cancelled" => {
            reduce_state(tx, org, branch, origin_branch, event_type, aggregate, p)
        }
        "transfer.dispatched" => {
            reduce_dispatched(tx, org, branch, event_id, origin_branch, aggregate, p, source_branch)
        }
        "transfer.receipt.created" => reduce_receipt(
            tx,
            org,
            branch,
            origin_branch,
            aggregate,
            p,
            destination_branch,
        ),
        "transfer.discrepancy.resolved" => {
            reduce_discrepancy_resolved(tx, org, branch, origin_branch, aggregate, p)
        }
        _ => Err(format!("Unsupported transfer event {event_type}.")),
    }
}

#[allow(clippy::too_many_arguments)]
fn reduce_created(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    event_id: &str,
    origin_branch: &str,
    origin_device: &str,
    aggregate: &str,
    p: &Value,
    source_branch: Option<&str>,
    destination_branch: Option<&str>,
) -> Result<(), String> {
    let transfer_id = id(p, "transferId")?;
    if transfer_id != aggregate {
        return Err("Transfer identity differs.".into());
    }
    let at = text(p, "occurredAt")?;
    let source_loc = id(p, "sourceLocationId")?;
    let dest_loc = id(p, "destinationLocationId")?;
    let transit_loc = id(p, "transitLocationId")?;
    let transfer_number = text(p, "transferNumber")?;
    ensure_transfer_endpoint(tx, org, branch, source_loc, source_branch, at)?;
    ensure_transfer_endpoint(tx, org, branch, dest_loc, destination_branch, at)?;
    let transit_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM stock_locations WHERE organization_id=?1 AND id=?2)",
            params![org, transit_loc],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if transit_exists {
        return Err("Transfer transit location already exists.".into());
    }
    let created_by = id(p, "createdBy")?;
    actor_ref(tx, org, branch, origin_branch, created_by, at)?;
    ensure_remote_device(tx, org, origin_branch, origin_device, at)?;
    tx.execute(
        "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at)
         VALUES(?1,?2,NULL,?3,?4,'transit','active',?5,?5)",
        params![
            transit_loc,
            org,
            format!("TRANSIT-{}", &transfer_id[..8]),
            format!("In transit {transfer_number}"),
            at
        ],
    )
    .map_err(|e| e.to_string())?;
    let notes = if p.get("notes").is_some() {
        optional_text(p, "notes")?
    } else {
        None
    };
    tx.execute(
        "INSERT INTO stock_transfers(id,organization_id,source_location_id,destination_location_id,
         transit_location_id,transfer_number,status,created_at,updated_at,created_by,device_id,
         notes,submitted_at,idempotency_key)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?10,?11,NULL,?12)",
        params![
            transfer_id,
            org,
            source_loc,
            dest_loc,
            transit_loc,
            transfer_number,
            text(p, "status")?,
            at,
            created_by,
            origin_device,
            notes,
            event_id
        ],
    )
    .map_err(|e| e.to_string())?;
    let lines = p["lines"].as_array().ok_or("Missing transfer lines")?;
    if lines.is_empty() {
        return Err("Transfer has no lines.".into());
    }
    for line in lines {
        let ing_id = id(line, "ingredientId")?;
        check_unit(tx, org, ing_id, id(line, "baseUnitId")?)?;
        tx.execute(
            "INSERT INTO stock_transfer_items(id,organization_id,stock_transfer_id,ingredient_id,
             shipped_quantity_scaled,source_cost_scaled,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,0,?6,?6)",
            params![
                id(line, "transferItemId")?,
                org,
                transfer_id,
                ing_id,
                scaled(line, "requestedQuantityScaled", true)?,
                at
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(created_by),
        "transfer.created",
        "stock_transfer",
        transfer_id,
        "{}",
        at,
    )
}

fn reduce_state(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_branch: &str,
    event_type: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let transfer_id = id(p, "transferId")?;
    if transfer_id != aggregate {
        return Err("Transfer identity differs.".into());
    }
    let (_, _, _, _, current_status, shipped_at) = load_transfer(tx, org, p)?;
    if current_status != text(p, "previousStatus")? {
        return Err("Transfer status differs from expected previous status.".into());
    }
    if event_type == "transfer.cancelled" && shipped_at.is_some() {
        return Err("A dispatched transfer cannot be cancelled.".into());
    }
    let at = text(p, "occurredAt")?;
    let changed_by = id(p, "changedBy")?;
    actor_ref(tx, org, branch, origin_branch, changed_by, at)?;
    let next_status = text(p, "status")?;
    match event_type {
        "transfer.submitted" => {
            tx.execute(
                "UPDATE stock_transfers SET status=?1,submitted_at=?2,updated_at=?2
                 WHERE organization_id=?3 AND id=?4",
                params![next_status, at, org, transfer_id],
            )
            .map_err(|e| e.to_string())?;
        }
        "transfer.approved" => {
            tx.execute(
                "UPDATE stock_transfers SET status=?1,approved_by=?2,updated_at=?3
                 WHERE organization_id=?4 AND id=?5",
                params![next_status, changed_by, at, org, transfer_id],
            )
            .map_err(|e| e.to_string())?;
        }
        _ => {
            tx.execute(
                "UPDATE stock_transfers SET status=?1,updated_at=?2
                 WHERE organization_id=?3 AND id=?4",
                params![next_status, at, org, transfer_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(changed_by),
        event_type,
        "stock_transfer",
        transfer_id,
        "{}",
        at,
    )
}

#[allow(clippy::too_many_arguments)]
fn reduce_dispatched(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    event_id: &str,
    origin_branch: &str,
    aggregate: &str,
    p: &Value,
    source_branch: Option<&str>,
) -> Result<(), String> {
    let transfer_id = id(p, "transferId")?;
    if transfer_id != aggregate {
        return Err("Transfer identity differs.".into());
    }
    let (source_loc, _, transit_loc, _, current_status, shipped_at) = load_transfer(tx, org, p)?;
    if current_status != "approved" || shipped_at.is_some() {
        return Err("Transfer is not ready for dispatch.".into());
    }
    if let Some(sb) = source_branch {
        if origin_branch != sb {
            return Err("Transfer dispatch must originate at the source branch.".into());
        }
    }
    let at = text(p, "dispatchedAt")?;
    let dispatched_by = id(p, "dispatchedBy")?;
    actor_ref(tx, org, branch, origin_branch, dispatched_by, at)?;
    let lines = p["lines"].as_array().ok_or("Missing dispatch lines")?;
    let moves = p["movementReferences"]
        .as_array()
        .ok_or("Missing dispatch movements")?;
    if lines.is_empty() || moves.len() != lines.len() * 2 {
        return Err("Dispatch ledger is incomplete.".into());
    }
    let mut seen_moves = HashSet::new();
    let is_source_local = source_branch == Some(branch);

    enter_projection_context(tx, org, transfer_id, "transfer.dispatched")?;
    let result = (|| -> Result<(), String> {
        for line in lines {
            let item_id = id(line, "transferItemId")?;
            let ing_id = id(line, "ingredientId")?;
            check_unit(tx, org, ing_id, id(line, "baseUnitId")?)?;
            let shipped: (String, i64) = tx
                .query_row(
                    "SELECT ingredient_id,shipped_quantity_scaled FROM stock_transfer_items
                     WHERE organization_id=?1 AND stock_transfer_id=?2 AND id=?3",
                    params![org, transfer_id, item_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|_| "Transfer line is missing.")?;
            let qty = scaled(line, "dispatchedQuantityScaled", true)?;
            let cost = scaled(line, "sourceCostScaled", false)?;
            if shipped.0 != ing_id
                || shipped.1 != qty
                || scaled(line, "inTransitQuantityScaled", true)? != qty
            {
                return Err("Dispatched quantity differs from transfer line.".into());
            }
            let matching: Vec<&Value> = moves
                .iter()
                .filter(|m| m.get("ingredientId").and_then(Value::as_str) == Some(ing_id))
                .collect();
            let out_move = matching.iter().find(|m| {
                m.get("locationId").and_then(Value::as_str) == Some(source_loc.as_str())
                    && m.get("quantityDeltaScaled").and_then(Value::as_i64) == Some(-qty)
            });
            let in_move = matching.iter().find(|m| {
                m.get("locationId").and_then(Value::as_str) == Some(transit_loc.as_str())
                    && m.get("quantityDeltaScaled").and_then(Value::as_i64) == Some(qty)
            });
            let (Some(out_m), Some(in_m)) = (out_move, in_move) else {
                return Err("Dispatch movements must include source and transit entries.".into());
            };
            if matching.len() != 2
                || scaled(out_m, "unitCostScaled", false)? != cost
                || scaled(in_m, "unitCostScaled", false)? != cost
                || id(out_m, "sourceId")? != transfer_id
                || id(in_m, "sourceId")? != transfer_id
                || text(out_m, "sourceType")? != "transfer_dispatch"
                || text(in_m, "sourceType")? != "transfer_dispatch"
            {
                return Err("Dispatch movement cost or source differs.".into());
            }
            let out_id = id(out_m, "movementId")?;
            let in_id = id(in_m, "movementId")?;
            if !seen_moves.insert(out_id) || !seen_moves.insert(in_id) {
                return Err("Duplicate movement in transfer dispatch.".into());
            }
            tx.execute(
                "UPDATE stock_transfer_items SET source_cost_scaled=?1,updated_at=?2
                 WHERE organization_id=?3 AND id=?4",
                params![cost, at, org, item_id],
            )
            .map_err(|e| e.to_string())?;
            if is_source_local {
                apply_movement(
                    tx,
                    org,
                    out_id,
                    &source_loc,
                    ing_id,
                    -qty,
                    cost,
                    "transfer_dispatch",
                    transfer_id,
                    text(out_m, "occurredAt")?,
                    None,
                    Some(event_id),
                    Some(scaled(line, "sourceQuantityBeforeScaled", false)?),
                    Some(scaled(line, "sourceQuantityAfterScaled", false)?),
                    None,
                    None,
                    None,
                )?;
            }
            apply_movement(
                tx,
                org,
                in_id,
                &transit_loc,
                ing_id,
                qty,
                cost,
                "transfer_dispatch",
                transfer_id,
                text(in_m, "occurredAt")?,
                None,
                Some(event_id),
                Some(0),
                Some(qty),
                Some(cost),
                Some(scaled(line, "inTransitValueMinor", false)?),
                Some(scaled(line, "dispatchedValueMinor", false)?),
            )?;
        }
        Ok(())
    })();
    leave_projection_context(tx, org, transfer_id, "transfer.dispatched")?;
    result?;

    tx.execute(
        "UPDATE stock_transfers SET status=?1,shipped_at=?2,dispatched_by=?3,updated_at=?2
         WHERE organization_id=?4 AND id=?5",
        params![text(p, "status")?, at, dispatched_by, org, transfer_id],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(dispatched_by),
        "transfer.dispatched",
        "stock_transfer",
        transfer_id,
        "{}",
        at,
    )
}

fn reduce_receipt(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_branch: &str,
    aggregate: &str,
    p: &Value,
    destination_branch: Option<&str>,
) -> Result<(), String> {
    let transfer_id = id(p, "transferId")?;
    if transfer_id != aggregate {
        return Err("Transfer identity differs.".into());
    }
    let (_, dest_loc, transit_loc, _, current_status, _) = load_transfer(tx, org, p)?;
    if !["in_transit", "dispatched", "partially_received", "discrepancy_review"]
        .contains(&current_status.as_str())
    {
        return Err("Transfer cannot receive stock from its current status.".into());
    }
    if let Some(db_id) = destination_branch {
        if origin_branch != db_id {
            return Err("Transfer receipt must originate at the destination branch.".into());
        }
    }
    let receipt_id = id(p, "receiptId")?;
    let at = text(p, "receivedAt")?;
    let received_by = id(p, "receivedBy")?;
    actor_ref(tx, org, branch, origin_branch, received_by, at)?;
    let is_dest_local = destination_branch == Some(branch);

    tx.execute(
        "INSERT INTO stock_transfer_receipts(id,organization_id,stock_transfer_id,receipt_number,
         received_at,received_by,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?5,?5)",
        params![
            receipt_id,
            org,
            transfer_id,
            text(p, "receiptNumber")?,
            at,
            received_by
        ],
    )
    .map_err(|e| e.to_string())?;

    let lines = p["lines"].as_array().ok_or("Missing transfer receipt lines")?;
    let moves = p["movementReferences"]
        .as_array()
        .ok_or("Missing transfer receipt movements")?;
    if lines.is_empty() {
        return Err("Transfer receipt has no lines.".into());
    }
    let mut expected_moves = 0usize;
    let mut seen_moves = HashSet::new();
    enter_projection_context(tx, org, transfer_id, "transfer.receipt.created")?;
    let result = (|| -> Result<(), String> {
        for line in lines {
            let item_id = id(line, "transferItemId")?;
            let ing_id = id(line, "ingredientId")?;
            check_unit(tx, org, ing_id, id(line, "baseUnitId")?)?;
            let item_row: (String, i64, i64) = tx
                .query_row(
                    "SELECT ingredient_id,shipped_quantity_scaled,source_cost_scaled
                     FROM stock_transfer_items WHERE organization_id=?1 AND stock_transfer_id=?2 AND id=?3",
                    params![org, transfer_id, item_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .map_err(|_| "Transfer line is missing.")?;
            let usable = scaled(line, "usableQuantityScaled", false)?;
            let damaged = scaled(line, "damagedQuantityScaled", false)?;
            let missing = scaled(line, "missingQuantityScaled", false)?;
            let physical = scaled(line, "physicallyReceivedQuantityScaled", false)?;
            let accounted = scaled(line, "accountedQuantityScaled", false)?;
            let cost = scaled(line, "sourceCostScaled", false)?;
            if item_row.0 != ing_id
                || item_row.2 != cost
                || usable.checked_add(damaged) != Some(physical)
                || physical.checked_add(missing) != Some(accounted)
                || accounted <= 0
            {
                return Err("Transfer receipt quantity or dispatch cost differs.".into());
            }
            let prior_accounted: i64 = tx
                .query_row(
                    "SELECT
                       COALESCE((SELECT SUM(received_quantity_scaled+missing_quantity_scaled)
                         FROM stock_transfer_receipt_items WHERE organization_id=?1 AND stock_transfer_item_id=?2),0)
                     + COALESCE((SELECT SUM(missing_quantity_scaled)
                         FROM stock_transfer_receipt_missing_items WHERE organization_id=?1 AND stock_transfer_item_id=?2),0)",
                    params![org, item_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if prior_accounted
                .checked_add(accounted)
                .is_none_or(|v| v > item_row.1)
            {
                return Err("Transfer receipt exceeds dispatched quantity.".into());
            }
            let notes = if line.get("notes").is_some() {
                optional_text(line, "notes")?
            } else {
                None
            };
            let reason = if line.get("discrepancyReason").is_some() {
                optional_text(line, "discrepancyReason")?
            } else {
                None
            };
            if physical > 0 {
                tx.execute(
                    "INSERT INTO stock_transfer_receipt_items(id,organization_id,stock_transfer_receipt_id,
                     stock_transfer_item_id,received_quantity_scaled,inventory_value_minor,
                     created_at,updated_at,damaged_quantity_scaled,missing_quantity_scaled,notes,discrepancy_reason)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?7,?8,?9,?10,?11)",
                    params![
                        id(line, "receiptItemId")?,
                        org,
                        receipt_id,
                        item_id,
                        physical,
                        scaled(line, "inventoryValueMinor", false)?,
                        at,
                        damaged,
                        missing,
                        notes,
                        reason
                    ],
                )
                .map_err(|e| e.to_string())?;
            } else if missing > 0 {
                tx.execute(
                    "INSERT INTO stock_transfer_receipt_missing_items(id,organization_id,
                     stock_transfer_receipt_id,stock_transfer_item_id,missing_quantity_scaled,
                     notes,discrepancy_reason,created_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                    params![
                        id(line, "receiptItemId")?,
                        org,
                        receipt_id,
                        item_id,
                        missing,
                        notes,
                        reason,
                        at
                    ],
                )
                .map_err(|e| e.to_string())?;
            }
            let matching: Vec<&Value> = moves
                .iter()
                .filter(|m| m.get("ingredientId").and_then(Value::as_str) == Some(ing_id))
                .collect();
            let out_move = matching.iter().find(|m| {
                m.get("locationId").and_then(Value::as_str) == Some(transit_loc.as_str())
                    && m.get("quantityDeltaScaled").and_then(Value::as_i64) == Some(-accounted)
            });
            let in_move = if usable > 0 {
                matching.iter().find(|m| {
                    m.get("locationId").and_then(Value::as_str) == Some(dest_loc.as_str())
                        && m.get("quantityDeltaScaled").and_then(Value::as_i64) == Some(usable)
                })
            } else {
                None
            };
            let Some(out_m) = out_move else {
                return Err("Missing transit deduction movement on transfer receipt.".into());
            };
            if (usable > 0 && in_move.is_none())
                || matching.iter().any(|m| {
                    m.get("unitCostScaled").and_then(Value::as_i64) != Some(cost)
                        || m.get("sourceId").and_then(Value::as_str) != Some(transfer_id)
                        || m.get("sourceType").and_then(Value::as_str) != Some("transfer_receipt")
                })
            {
                return Err("Transfer receipt movements are incomplete or inconsistent.".into());
            }
            let out_id = id(out_m, "movementId")?;
            if !seen_moves.insert(out_id) {
                return Err("Duplicate transit movement in transfer receipt.".into());
            }
            expected_moves += if usable > 0 { 2 } else { 1 };
            apply_movement(
                tx,
                org,
                out_id,
                &transit_loc,
                ing_id,
                -accounted,
                cost,
                "transfer_receipt",
                transfer_id,
                text(out_m, "occurredAt")?,
                None,
                Some(receipt_id),
                None,
                None,
                None,
                None,
                None,
            )?;
            if let Some(in_m) = in_move {
                let in_id = id(in_m, "movementId")?;
                if !seen_moves.insert(in_id) {
                    return Err("Duplicate destination movement in transfer receipt.".into());
                }
                if is_dest_local {
                    apply_movement(
                        tx,
                        org,
                        in_id,
                        &dest_loc,
                        ing_id,
                        usable,
                        cost,
                        "transfer_receipt",
                        transfer_id,
                        text(in_m, "occurredAt")?,
                        None,
                        Some(receipt_id),
                        Some(scaled(line, "destinationQuantityBeforeScaled", false)?),
                        Some(scaled(line, "destinationQuantityAfterScaled", false)?),
                        Some(scaled(line, "destinationWacAfterScaled", false)?),
                        Some(scaled(line, "destinationInventoryValueAfterMinor", false)?),
                        None,
                    )?;
                }
            }
        }
        Ok(())
    })();
    leave_projection_context(tx, org, transfer_id, "transfer.receipt.created")?;
    result?;
    if moves.len() != expected_moves {
        return Err("Unexpected transfer receipt movement references.".into());
    }

    let discrepancies = p["discrepancies"]
        .as_array()
        .ok_or("Missing transfer discrepancies")?;
    for d in discrepancies {
        let item_id = id(d, "transferItemId")?;
        if !lines
            .iter()
            .any(|l| l.get("transferItemId").and_then(Value::as_str) == Some(item_id))
        {
            return Err("Discrepancy references a line not in this receipt.".into());
        }
        let reported_by = id(d, "reportedBy")?;
        let reported_at = text(d, "reportedAt")?;
        actor_ref(tx, org, branch, origin_branch, reported_by, reported_at)?;
        let notes = if d.get("notes").is_some() {
            optional_text(d, "notes")?
        } else {
            None
        };
        let evidence = if d.get("evidenceReference").is_some() {
            optional_text(d, "evidenceReference")?
        } else {
            None
        };
        tx.execute(
            "INSERT INTO stock_transfer_discrepancies(id,organization_id,stock_transfer_id,
             stock_transfer_item_id,stock_transfer_receipt_id,discrepancy_type,quantity_scaled,
             estimated_cost_minor,notes,evidence_reference,status,reported_by,reported_at,
             created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?14)",
            params![
                id(d, "id")?,
                org,
                transfer_id,
                item_id,
                receipt_id,
                text(d, "discrepancyType")?,
                scaled(d, "quantityScaled", true)?,
                scaled(d, "estimatedCostMinor", false)?,
                notes,
                evidence,
                text(d, "status")?,
                reported_by,
                reported_at,
                at
            ],
        )
        .map_err(|e| e.to_string())?;
    }

    let is_final = p["isFinalReceipt"]
        .as_bool()
        .ok_or("Missing isFinalReceipt flag")?;
    let completed_at = if is_final { Some(at) } else { None };
    tx.execute(
        "UPDATE stock_transfers SET status=?1,received_by=?2,completed_at=?3,updated_at=?4
         WHERE organization_id=?5 AND id=?6",
        params![
            text(p, "resultingStatus")?,
            received_by,
            completed_at,
            at,
            org,
            transfer_id
        ],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(received_by),
        "transfer.received",
        "stock_transfer",
        transfer_id,
        &json!({"receiptId": receipt_id}).to_string(),
        at,
    )
}

fn reduce_discrepancy_resolved(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_branch: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let discrepancy_id = id(p, "discrepancyId")?;
    if discrepancy_id != aggregate {
        return Err("Discrepancy identity differs.".into());
    }
    let transfer_id = id(p, "transferId")?;
    let _ = load_transfer(tx, org, p)?;
    let corrections = p["correctionMovementIds"]
        .as_array()
        .ok_or("Missing correctionMovementIds")?;
    if !corrections.is_empty() {
        return Err("Correction movements require their actual movement events.".into());
    }
    let row: Option<(String, String, String)> = tx
        .query_row(
            "SELECT stock_transfer_id,stock_transfer_item_id,status
             FROM stock_transfer_discrepancies WHERE organization_id=?1 AND id=?2",
            params![org, discrepancy_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (existing_transfer, existing_item, status) =
        row.ok_or("Transfer discrepancy has not arrived yet.")?;
    if existing_transfer != transfer_id
        || existing_item != id(p, "transferItemId")?
        || status != "open"
    {
        return Err("Discrepancy differs or was already resolved.".into());
    }
    let resolved_by = id(p, "resolvedBy")?;
    let at = text(p, "resolvedAt")?;
    actor_ref(tx, org, branch, origin_branch, resolved_by, at)?;
    let notes = text(p, "resolutionNotes")?;
    let next_status = text(p, "status")?;
    tx.execute(
        "UPDATE stock_transfer_discrepancies SET status='resolved',resolution_notes=?1,
         resolved_by=?2,resolved_at=?3,updated_at=?3 WHERE organization_id=?4 AND id=?5",
        params![notes, resolved_by, at, org, discrepancy_id],
    )
    .map_err(|e| e.to_string())?;
    let completed_at = if next_status == "received" {
        Some(at)
    } else {
        None
    };
    tx.execute(
        "UPDATE stock_transfers SET status=?1,completed_at=COALESCE(?2,completed_at),updated_at=?3
         WHERE organization_id=?4 AND id=?5",
        params![next_status, completed_at, at, org, transfer_id],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(resolved_by),
        "transfer.discrepancy.resolved",
        "stock_transfer_discrepancy",
        discrepancy_id,
        &json!({"notes": notes}).to_string(),
        at,
    )
}
