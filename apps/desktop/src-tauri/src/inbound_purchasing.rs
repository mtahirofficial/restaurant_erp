//! Projects committed purchase orders, receipts, supplier payments, and returns.
use super::{
    apply_movement, authorized_location, check_unit, committed_inventory_result,
    ensure_remote_device, enter_projection_context, id, insert_audit_with_id,
    leave_projection_context, optional_i64, optional_id, optional_text, reference, scaled, signed,
    text,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(super) fn reduce(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_device: &str,
    event_type: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    match event_type {
        "purchase_order.created" => reduce_po_created(tx, org, branch, origin_device, aggregate, p),
        "purchase_order.approved" => reduce_po_approved(tx, org, branch, aggregate, p),
        "purchase.received" => reduce_receipt(tx, org, branch, origin_device, aggregate, p),
        "supplier_payment.created" => reduce_payment(tx, org, branch, aggregate, p),
        "supplier_return.finalized" => reduce_return(tx, org, branch, aggregate, p),
        _ => Err(format!("Unsupported purchasing event {event_type}.")),
    }
}

fn reduce_po_created(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_device: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let po_id = id(p, "purchaseOrderId")?;
    if po_id != aggregate || id(p, "sourceTransactionId")? != po_id {
        return Err("Purchase order identity differs.".into());
    }
    let supplier_id = id(p, "supplierId")?;
    reference(tx, "suppliers", org, supplier_id)?;
    let location_id = id(p, "stockLocationId")?;
    authorized_location(tx, org, branch, location_id)?;
    let created_by = id(p, "createdBy")?;
    reference(tx, "users", org, created_by)?;
    let at = text(p, "occurredAt")?;
    ensure_remote_device(tx, org, branch, origin_device, at)?;
    let expected_at = if p.get("expectedAt").is_some() {
        optional_text(p, "expectedAt")?
    } else {
        None
    };
    let notes = if p.get("notes").is_some() {
        optional_text(p, "notes")?
    } else {
        None
    };
    tx.execute(
        "INSERT INTO purchase_orders(id,organization_id,supplier_id,destination_location_id,
         order_number,status,ordered_at,created_at,updated_at,expected_at,notes,created_by,device_id)
         VALUES(?1,?2,?3,?4,?5,'draft',?6,?6,?6,?7,?8,?9,?10)",
        params![
            po_id,
            org,
            supplier_id,
            location_id,
            text(p, "orderNumber")?,
            at,
            expected_at,
            notes,
            created_by,
            origin_device
        ],
    )
    .map_err(|e| e.to_string())?;
    let lines = p["lines"].as_array().ok_or("Missing purchase order lines")?;
    if lines.is_empty() {
        return Err("Purchase order has no lines.".into());
    }
    for line in lines {
        let ing_id = id(line, "ingredientId")?;
        check_unit(tx, org, ing_id, id(line, "baseUnitId")?)?;
        let purchase_unit = optional_id(line, "purchaseUnitId")?;
        if let Some(uid) = purchase_unit {
            reference(tx, "units", org, uid)?;
        }
        tx.execute(
            "INSERT INTO purchase_order_items(id,organization_id,purchase_order_id,ingredient_id,
             quantity_scaled,unit_cost_scaled,created_at,updated_at,received_quantity_scaled,
             purchase_unit_id,purchase_quantity_scaled,conversion_factor_scaled)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?7,0,?8,?9,?10)",
            params![
                id(line, "id")?,
                org,
                po_id,
                ing_id,
                scaled(line, "orderedQuantityScaled", true)?,
                scaled(line, "unitCostScaled", false)?,
                at,
                purchase_unit,
                scaled(line, "purchaseQuantityScaled", true)?,
                scaled(line, "conversionFactorScaled", true)?
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(created_by),
        "purchase_order.created",
        "purchase_order",
        po_id,
        &json!({"status": "draft"}).to_string(),
        at,
    )
}

fn reduce_po_approved(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let po_id = id(p, "purchaseOrderId")?;
    if po_id != aggregate || id(p, "sourceTransactionId")? != po_id {
        return Err("Purchase order identity differs.".into());
    }
    let location_id = id(p, "stockLocationId")?;
    authorized_location(tx, org, branch, location_id)?;
    let supplier_id = id(p, "supplierId")?;
    let existing: Option<(String, String, String)> = tx
        .query_row(
            "SELECT status,supplier_id,destination_location_id FROM purchase_orders WHERE organization_id=?1 AND id=?2",
            params![org, po_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (status, existing_supplier, existing_loc) =
        existing.ok_or("Purchase order to approve has not arrived yet.")?;
    if status != "draft" || existing_supplier != supplier_id || existing_loc != location_id {
        return Err("Purchase order state or scope differs.".into());
    }
    let approved_by = id(p, "approvedBy")?;
    reference(tx, "users", org, approved_by)?;
    let at = text(p, "occurredAt")?;
    tx.execute(
        "UPDATE purchase_orders SET status='approved',approved_by=?1,updated_at=?2
         WHERE organization_id=?3 AND id=?4 AND status='draft'",
        params![approved_by, at, org, po_id],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(approved_by),
        "purchase_order.approved",
        "purchase_order",
        po_id,
        "{}",
        at,
    )
}

fn reduce_receipt(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_device: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let receipt_id = id(p, "receiptId")?;
    if receipt_id != aggregate || id(p, "sourceTransactionId")? != receipt_id {
        return Err("Purchase receipt identity differs.".into());
    }
    let supplier_id = id(p, "supplierId")?;
    reference(tx, "suppliers", org, supplier_id)?;
    let location_id = id(p, "stockLocationId")?;
    authorized_location(tx, org, branch, location_id)?;
    let po_id = optional_id(p, "purchaseOrderId")?;
    if let Some(pid) = po_id {
        let po: Option<(String, String, String)> = tx
            .query_row(
                "SELECT status,supplier_id,destination_location_id FROM purchase_orders WHERE organization_id=?1 AND id=?2",
                params![org, pid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let (status, po_sup, po_loc) =
            po.ok_or("Referenced purchase order has not arrived yet.")?;
        if !["approved", "partially_received"].contains(&status.as_str())
            || po_sup != supplier_id
            || po_loc != location_id
        {
            return Err("Purchase order cannot receive this invoice.".into());
        }
    }
    let at = text(p, "receiptAt")?;
    ensure_remote_device(tx, org, branch, origin_device, at)?;
    let created_by = if p.get("createdBy").is_some() {
        optional_id(p, "createdBy")?
    } else if p.get("actorUserId").is_some() {
        optional_id(p, "actorUserId")?
    } else {
        None
    };
    if let Some(actor) = created_by {
        reference(tx, "users", org, actor)?;
    }

    tx.execute(
        "INSERT INTO purchase_invoices(id,organization_id,supplier_id,destination_location_id,
         invoice_number,total_minor,status,invoiced_at,created_at,updated_at,purchase_order_id,
         discount_minor,tax_minor,charges_minor,created_by,device_id)
         VALUES(?1,?2,?3,?4,?5,?6,'received',?7,?7,?7,?8,?9,?10,?11,?12,?13)",
        params![
            receipt_id,
            org,
            supplier_id,
            location_id,
            text(p, "invoiceNumber")?,
            scaled(p, "totalMinor", false)?,
            at,
            po_id,
            scaled(p, "discountMinor", false)?,
            scaled(p, "taxMinor", false)?,
            scaled(p, "additionalChargesMinor", false)?,
            created_by,
            origin_device
        ],
    )
    .map_err(|e| e.to_string())?;

    let lines = p["lines"].as_array().ok_or("Missing purchase receipt lines")?;
    if lines.is_empty() {
        return Err("Purchase receipt has no lines.".into());
    }
    let mut seen_ingredients = HashSet::new();
    enter_projection_context(tx, org, receipt_id, "purchase.received")?;
    let line_result = (|| -> Result<(), String> {
        for line in lines {
            let ing_id = id(line, "ingredientId")?;
            if !seen_ingredients.insert(ing_id) {
                return Err("Repeated ingredient lines in purchase receipt require review.".into());
            }
            check_unit(tx, org, ing_id, id(line, "baseUnitId")?)?;
            let purchase_unit = optional_id(line, "purchaseUnitId")?;
            if let Some(uid) = purchase_unit {
                reference(tx, "units", org, uid)?;
            }
            let qty = scaled(line, "receivedQuantityScaled", true)?;
            let move_delta = scaled(line, "movementQuantityDeltaScaled", true)?;
            let unit_cost = scaled(line, "unitCostScaled", false)?;
            let move_cost = scaled(line, "movementUnitCostScaled", false)?;
            if qty != move_delta || unit_cost != move_cost {
                return Err("Receipt and movement quantities or costs differ.".into());
            }
            if let Some(pid) = po_id {
                let mut stmt = tx
                    .prepare(
                        "SELECT id,quantity_scaled,received_quantity_scaled FROM purchase_order_items
                         WHERE organization_id=?1 AND purchase_order_id=?2 AND ingredient_id=?3",
                    )
                    .map_err(|e| e.to_string())?;
                let matches: Vec<(String, i64, i64)> = stmt
                    .query_map(params![org, pid, ing_id], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .map_err(|e| e.to_string())?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?;
                drop(stmt);
                if matches.len() != 1 {
                    return Err("Purchase order line is missing or ambiguous.".into());
                }
                let (poi_id, ordered, already_received) = &matches[0];
                let next_received = already_received
                    .checked_add(qty)
                    .ok_or("Received quantity overflow")?;
                if next_received > *ordered {
                    return Err("Purchase receipt exceeds ordered quantity.".into());
                }
                tx.execute(
                    "UPDATE purchase_order_items SET received_quantity_scaled=?1,updated_at=?2
                     WHERE organization_id=?3 AND id=?4",
                    params![next_received, at, org, poi_id],
                )
                .map_err(|e| e.to_string())?;
            }
            let landed_cost = scaled(line, "landedCostMinor", false)?;
            let purchase_unit_price = optional_i64(line, "purchaseUnitPriceMinor")?;
            let line_discount = optional_i64(line, "lineDiscountMinor")?;
            let net_line = optional_i64(line, "netLineMinor")?;
            tx.execute(
                "INSERT INTO purchase_invoice_items(id,organization_id,purchase_invoice_id,
                 ingredient_id,quantity_scaled,unit_cost_scaled,line_total_minor,created_at,
                 updated_at,purchase_quantity_scaled,purchase_unit_id,conversion_factor_scaled,
                 purchase_unit_price_minor,line_discount_minor,net_line_minor)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?10,?11,?12,?13,?14)",
                params![
                    id(line, "id")?,
                    org,
                    receipt_id,
                    ing_id,
                    qty,
                    unit_cost,
                    landed_cost,
                    at,
                    scaled(line, "purchaseQuantityScaled", true)?,
                    purchase_unit,
                    scaled(line, "conversionFactorScaled", true)?,
                    purchase_unit_price,
                    line_discount,
                    net_line
                ],
            )
            .map_err(|e| e.to_string())?;
            let move_id = id(line, "movementId")?;
            let (exp_before, exp_after, exp_wac, exp_value) =
                committed_inventory_result(p, move_id, location_id, ing_id, qty)?;
            apply_movement(
                tx,
                org,
                move_id,
                location_id,
                ing_id,
                qty,
                move_cost,
                "purchase_receipt",
                receipt_id,
                at,
                None,
                None,
                Some(exp_before),
                Some(exp_after),
                Some(exp_wac),
                Some(exp_value),
                Some(landed_cost),
            )?;
        }
        Ok(())
    })();
    leave_projection_context(tx, org, receipt_id, "purchase.received")?;
    line_result?;

    if let Some(pid) = po_id {
        let has_remaining: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM purchase_order_items WHERE organization_id=?1 AND purchase_order_id=?2 AND received_quantity_scaled<quantity_scaled)",
                params![org, pid],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let next_status = if has_remaining {
            "partially_received"
        } else {
            "received"
        };
        tx.execute(
            "UPDATE purchase_orders SET status=?1,updated_at=?2 WHERE organization_id=?3 AND id=?4",
            params![next_status, at, org, pid],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn reduce_payment(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let payment_id = id(p, "paymentId")?;
    if payment_id != aggregate || id(p, "sourceTransactionId")? != payment_id {
        return Err("Supplier payment identity differs.".into());
    }
    let supplier_id = id(p, "supplierId")?;
    reference(tx, "suppliers", org, supplier_id)?;
    let amount = scaled(p, "amountMinor", true)?;
    let invoice_id = optional_id(p, "purchaseInvoiceId")?;
    let allocations = p["allocations"]
        .as_array()
        .ok_or("Missing supplier payment allocations")?;
    let mut allocated_sum: i64 = 0;
    for alloc in allocations {
        let alloc_inv = id(alloc, "purchaseInvoiceId")?;
        let alloc_amt = scaled(alloc, "amountMinor", true)?;
        allocated_sum = allocated_sum
            .checked_add(alloc_amt)
            .ok_or("Allocation sum overflow")?;
        let inv: Option<(String, String)> = tx
            .query_row(
                "SELECT supplier_id,destination_location_id FROM purchase_invoices WHERE organization_id=?1 AND id=?2",
                params![org, alloc_inv],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let (inv_sup, inv_loc) = inv.ok_or("Allocated purchase invoice has not arrived yet.")?;
        if inv_sup != supplier_id {
            return Err("Allocated invoice belongs to another supplier.".into());
        }
        authorized_location(tx, org, branch, &inv_loc)?;
    }
    if allocated_sum > amount {
        return Err("Supplier payment allocations exceed payment amount.".into());
    }
    if let Some(inv_id) = invoice_id {
        let inv: Option<(String, String, i64)> = tx
            .query_row(
                "SELECT supplier_id,destination_location_id,total_minor FROM purchase_invoices WHERE organization_id=?1 AND id=?2",
                params![org, inv_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let (inv_sup, inv_loc, inv_total) =
            inv.ok_or("Linked purchase invoice has not arrived yet.")?;
        if inv_sup != supplier_id {
            return Err("Payment invoice belongs to another supplier.".into());
        }
        authorized_location(tx, org, branch, &inv_loc)?;
        let prior_paid: i64 = tx
            .query_row(
                "SELECT COALESCE(SUM(amount_minor),0) FROM supplier_payments WHERE organization_id=?1 AND purchase_invoice_id=?2",
                params![org, inv_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let prior_returned: i64 = tx
            .query_row(
                "SELECT COALESCE(SUM(credit_minor),0) FROM supplier_returns WHERE organization_id=?1 AND purchase_invoice_id=?2",
                params![org, inv_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if prior_paid
            .checked_add(amount)
            .and_then(|v| v.checked_add(prior_returned))
            .is_none_or(|v| v > inv_total)
        {
            return Err("Supplier payment exceeds remaining invoice balance.".into());
        }
    }
    let method = text(p, "method")?;
    if !["cash", "bank_transfer", "card", "other"].contains(&method) {
        return Err("Invalid supplier payment method.".into());
    }
    let actor = id(p, "actorUserId")?;
    reference(tx, "users", org, actor)?;
    let paid_at = text(p, "paidAt")?;
    let reference_no = if p.get("reference").is_some() {
        optional_text(p, "reference")?
    } else {
        None
    };
    let notes = if p.get("notes").is_some() {
        optional_text(p, "notes")?
    } else {
        None
    };
    tx.execute(
        "INSERT INTO supplier_payments(id,organization_id,supplier_id,purchase_invoice_id,
         amount_minor,paid_at,reference,created_at,updated_at,method,notes)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?10)",
        params![
            payment_id,
            org,
            supplier_id,
            invoice_id,
            amount,
            paid_at,
            reference_no,
            text(p, "occurredAt")?,
            method,
            notes
        ],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(actor),
        "supplier_payment.created",
        "supplier_payment",
        payment_id,
        &json!({"invoiceId": invoice_id, "amountMinor": amount, "method": method}).to_string(),
        paid_at,
    )
}

fn reduce_return(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let return_id = id(p, "returnId")?;
    if return_id != aggregate || id(p, "sourceTransactionId")? != return_id {
        return Err("Supplier return identity differs.".into());
    }
    let supplier_id = id(p, "supplierId")?;
    reference(tx, "suppliers", org, supplier_id)?;
    let location_id = id(p, "stockLocationId")?;
    authorized_location(tx, org, branch, location_id)?;
    let invoice_id = id(p, "purchaseInvoiceId")?;
    let inv: Option<(String, String)> = tx
        .query_row(
            "SELECT supplier_id,destination_location_id FROM purchase_invoices WHERE organization_id=?1 AND id=?2",
            params![org, invoice_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (inv_sup, inv_loc) = inv.ok_or("Original purchase invoice has not arrived yet.")?;
    if inv_sup != supplier_id || inv_loc != location_id {
        return Err("Supplier return scope differs from original purchase invoice.".into());
    }
    let created_by = id(p, "createdBy")?;
    reference(tx, "users", org, created_by)?;
    let at = text(p, "occurredAt")?;
    let notes = if p.get("notes").is_some() {
        optional_text(p, "notes")?
    } else {
        None
    };
    tx.execute(
        "INSERT INTO supplier_returns(id,organization_id,supplier_id,source_location_id,
         return_number,status,returned_at,created_at,updated_at,purchase_invoice_id,
         reason,notes,credit_minor,created_by)
         VALUES(?1,?2,?3,?4,?5,'finalized',?6,?6,?6,?7,?8,?9,?10,?11)",
        params![
            return_id,
            org,
            supplier_id,
            location_id,
            text(p, "returnNumber")?,
            at,
            invoice_id,
            text(p, "reason")?,
            notes,
            scaled(p, "creditMinor", false)?,
            created_by
        ],
    )
    .map_err(|e| e.to_string())?;

    let lines = p["lines"].as_array().ok_or("Missing supplier return lines")?;
    if lines.is_empty() {
        return Err("Supplier return has no lines.".into());
    }
    for line in lines {
        let ing_id = id(line, "ingredientId")?;
        check_unit(tx, org, ing_id, id(line, "baseUnitId")?)?;
        let purchase_unit = optional_id(line, "purchaseUnitId")?;
        if let Some(uid) = purchase_unit {
            reference(tx, "units", org, uid)?;
        }
        let inv_item_id = id(line, "purchaseInvoiceItemId")?;
        let orig: Option<(String, i64)> = tx
            .query_row(
                "SELECT ingredient_id,quantity_scaled FROM purchase_invoice_items
                 WHERE organization_id=?1 AND purchase_invoice_id=?2 AND id=?3",
                params![org, invoice_id, inv_item_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let (orig_ing, orig_qty) = orig.ok_or("Original purchase invoice line is missing.")?;
        if orig_ing != ing_id {
            return Err("Supplier return line differs from original receipt line.".into());
        }
        let returned_qty = scaled(line, "returnedQuantityScaled", true)?;
        let prior_returned: i64 = tx
            .query_row(
                "SELECT COALESCE(SUM(quantity_scaled),0) FROM supplier_return_items
                 WHERE organization_id=?1 AND purchase_invoice_item_id=?2",
                params![org, inv_item_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if prior_returned
            .checked_add(returned_qty)
            .is_none_or(|v| v > orig_qty)
        {
            return Err("Supplier return exceeds original received quantity.".into());
        }
        let delta = signed(line, "movementQuantityDeltaScaled")?;
        if delta != -returned_qty {
            return Err("Supplier return movement delta disagrees with returned quantity.".into());
        }
        let before = scaled(line, "quantityBeforeScaled", false)?;
        let after = scaled(line, "quantityAfterScaled", false)?;
        let val_before = scaled(line, "inventoryValueBeforeMinor", false)?;
        let val_after = scaled(line, "inventoryValueAfterMinor", false)?;
        let val_change = signed(line, "inventoryValueChangeMinor")?;
        if before.checked_add(delta) != Some(after)
            || val_before.checked_add(val_change) != Some(val_after)
        {
            return Err("Supplier return inventory values are inconsistent.".into());
        }
        tx.execute(
            "INSERT INTO supplier_return_items(id,organization_id,supplier_return_id,ingredient_id,
             quantity_scaled,unit_cost_scaled,created_at,updated_at,purchase_invoice_item_id,
             purchase_unit_id,purchase_quantity_scaled,source_cost_minor)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?7,?8,?9,?10,?11)",
            params![
                id(line, "id")?,
                org,
                return_id,
                ing_id,
                returned_qty,
                scaled(line, "movementUnitCostScaled", false)?,
                at,
                inv_item_id,
                purchase_unit,
                scaled(line, "purchaseQuantityScaled", true)?,
                scaled(line, "lineCreditMinor", false)?
            ],
        )
        .map_err(|e| e.to_string())?;
        let (_, old_wac, _) = super::balance(tx, org, location_id, ing_id)?;
        let expected_at_wac =
            super::round_half_up_i128((-delta as i128) * (old_wac as i128), 1_000_000_000_000);
        let exp_wac = if after == 0 {
            Some(0)
        } else if (-(val_change as i128)) != expected_at_wac {
            Some(
                i64::try_from(super::round_half_up_i128(
                    (val_after as i128) * 1_000_000_000_000,
                    after as i128,
                ))
                .map_err(|_| "Supplier return WAC overflow.")?,
            )
        } else {
            None
        };
        apply_movement(
            tx,
            org,
            id(line, "movementId")?,
            location_id,
            ing_id,
            delta,
            scaled(line, "movementUnitCostScaled", false)?,
            "supplier_return",
            return_id,
            at,
            None,
            None,
            Some(before),
            Some(after),
            exp_wac,
            Some(val_after),
            Some(val_change),
        )?;
    }
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(created_by),
        "supplier_return.finalized",
        "supplier_return",
        return_id,
        &json!({"invoiceId": invoice_id, "creditMinor": scaled(p, "creditMinor", false)?})
            .to_string(),
        at,
    )
}
