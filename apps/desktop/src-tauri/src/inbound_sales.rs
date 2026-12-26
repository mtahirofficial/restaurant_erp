//! Projects committed sales, draft orders, completion, voids, refunds, and invoices.
use super::{
    apply_movement, check_unit, committed_inventory_result, enter_projection_context, id,
    insert_audit_with_id, leave_projection_context, ensure_remote_device, optional_i64,
    optional_id, optional_text, reference, scaled, signed, text,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::HashSet;

fn verify_local_location(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    location_id: &str,
) -> Result<(), String> {
    let valid: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM stock_locations WHERE organization_id=?1 AND id=?2 AND branch_id=?3)",
            params![org, location_id, branch],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !valid {
        return Err("Order stock location is outside the provisioned branch.".into());
    }
    Ok(())
}

fn verify_table(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    table_id: &str,
) -> Result<(), String> {
    let valid: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM dining_tables WHERE organization_id=?1 AND branch_id=?2 AND id=?3)",
            params![org, branch, table_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !valid {
        return Err("Dining table is outside the provisioned branch.".into());
    }
    Ok(())
}

fn reconcile_order_items(
    tx: &Transaction<'_>,
    org: &str,
    order_id: &str,
    items: &[Value],
    at: &str,
    existing: bool,
) -> Result<(), String> {
    let mut incoming_ids = HashSet::new();
    for item in items {
        let item_id = id(item, "id")?;
        if !incoming_ids.insert(item_id.to_owned()) {
            return Err("Duplicate order item ID in cloud snapshot.".into());
        }
    }
    if existing {
        let mut stmt = tx
            .prepare("SELECT id FROM order_items WHERE organization_id=?1 AND order_id=?2")
            .map_err(|e| e.to_string())?;
        let old_ids: Vec<String> = stmt
            .query_map(params![org, order_id], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        drop(stmt);
        for old_id in old_ids {
            if !incoming_ids.contains(&old_id) {
                let printed: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM kitchen_print_jobs WHERE organization_id=?1 AND order_item_id=?2)",
                        params![org, old_id],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                if printed {
                    return Err("A removed draft item has kitchen print history.".into());
                }
                tx.execute(
                    "DELETE FROM order_item_modifiers WHERE organization_id=?1 AND order_item_id=?2",
                    params![org, old_id],
                )
                .map_err(|e| e.to_string())?;
                tx.execute(
                    "DELETE FROM order_items WHERE organization_id=?1 AND order_id=?2 AND id=?3",
                    params![org, order_id, old_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }
    for item in items {
        let item_id = id(item, "id")?;
        let variant_id = id(item, "productVariantId")?;
        reference(tx, "product_variants", org, variant_id)?;
        let prior_order: Option<String> = tx
            .query_row(
                "SELECT order_id FROM order_items WHERE organization_id=?1 AND id=?2",
                params![org, item_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(owner) = &prior_order {
            if !existing || owner != order_id {
                return Err("An order item identity is already assigned to another order.".into());
            }
        }
        let qty = scaled(item, "quantity", true)?;
        let unit_price = scaled(item, "unitPriceMinor", false)?;
        let line_total = scaled(item, "lineTotalMinor", false)?;
        let line_discount = optional_i64(item, "discountMinor")?.unwrap_or(0);
        let tax_minor = optional_i64(item, "taxMinor")?.unwrap_or(0);
        let tax_bps = optional_i64(item, "taxRateBasisPoints")?.unwrap_or(0);
        if line_discount < 0 || tax_minor < 0 || !(0..=10_000).contains(&tax_bps) {
            return Err("Invalid order item discount or tax.".into());
        }
        let product_name = text(item, "productNameSnapshot")?;
        let variant_name = text(item, "variantNameSnapshot")?;
        let sku = if item.get("skuSnapshot").is_some() {
            optional_text(item, "skuSnapshot")?
        } else {
            None
        };
        let tax_name = if item.get("taxRateNameSnapshot").is_some() {
            optional_text(item, "taxRateNameSnapshot")?
        } else {
            None
        };
        let notes = if item.get("notes").is_some() {
            optional_text(item, "notes")?
        } else {
            None
        };
        if prior_order.is_some() {
            tx.execute(
                "UPDATE order_items SET product_variant_id=?1,quantity=?2,unit_price_minor=?3,
                 line_total_minor=?4,product_name_snapshot=?5,variant_name_snapshot=?6,
                 sku_snapshot=COALESCE(?7,sku_snapshot),notes=?8,discount_minor=?9,tax_minor=?10,
                 tax_rate_name_snapshot=COALESCE(?11,tax_rate_name_snapshot),tax_rate_basis_points=?12,
                 updated_at=?13 WHERE organization_id=?14 AND order_id=?15 AND id=?16",
                params![
                    variant_id,
                    qty,
                    unit_price,
                    line_total,
                    product_name,
                    variant_name,
                    sku,
                    notes,
                    line_discount,
                    tax_minor,
                    tax_name,
                    tax_bps,
                    at,
                    org,
                    order_id,
                    item_id
                ],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM order_item_modifiers WHERE organization_id=?1 AND order_item_id=?2",
                params![org, item_id],
            )
            .map_err(|e| e.to_string())?;
        } else {
            tx.execute(
                "INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,
                 unit_price_minor,line_total_minor,created_at,updated_at,product_name_snapshot,
                 variant_name_snapshot,notes,discount_minor,tax_minor,tax_rate_name_snapshot,
                 tax_rate_basis_points,sku_snapshot)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
                params![
                    item_id,
                    org,
                    order_id,
                    variant_id,
                    qty,
                    unit_price,
                    line_total,
                    at,
                    product_name,
                    variant_name,
                    notes,
                    line_discount,
                    tax_minor,
                    tax_name,
                    tax_bps,
                    sku
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        let modifiers = item
            .get("modifiers")
            .and_then(Value::as_array)
            .ok_or("Missing order item modifiers array")?;
        for modifier in modifiers {
            let mod_id = id(modifier, "id")?;
            let mod_name = text(modifier, "nameSnapshot")?;
            let delta = signed(modifier, "priceDeltaMinor")?;
            tx.execute(
                "INSERT INTO order_item_modifiers(id,organization_id,order_item_id,name_snapshot,price_delta_minor,created_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?6)",
                params![mod_id, org, item_id, mod_name, delta, at],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub(super) fn reduce(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    event_id: &str,
    origin_device: &str,
    event_type: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    match event_type {
        "order.draft.saved" => reduce_draft(tx, org, branch, event_id, origin_device, aggregate, p),
        "order.finalized" => {
            reduce_finalized(tx, org, branch, event_id, origin_device, aggregate, p)
        }
        "order.completed" => reduce_completed(tx, org, branch, aggregate, p),
        "order.voided" => reduce_voided(tx, org, branch, event_id, aggregate, p),
        "invoice.issued" => reduce_invoice(tx, org, branch, aggregate, p),
        _ => Err(format!("Unsupported sales event {event_type}.")),
    }
}

fn reduce_draft(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    event_id: &str,
    origin_device: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let order_id = id(p, "orderId")?;
    if order_id != aggregate || id(p, "sourceTransactionId")? != order_id {
        return Err("Draft order identity differs.".into());
    }
    let s = &p["snapshot"];
    if id(s, "id")? != order_id || text(s, "status")? != "draft" {
        return Err("Draft order snapshot identity differs.".into());
    }
    let operation = text(p, "operation")?;
    if operation != "created" && operation != "updated" {
        return Err("Invalid draft order operation.".into());
    }
    let existing: Option<(String, String, String)> = tx
        .query_row(
            "SELECT branch_id,status,payment_status FROM orders WHERE organization_id=?1 AND id=?2",
            params![org, order_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((owner_branch, status, payment_status)) = &existing {
        if owner_branch != branch || status != "draft" || payment_status != "unpaid" {
            return Err("Existing order cannot be replaced by a draft snapshot.".into());
        }
        if operation == "created" {
            return Err("Draft order already exists.".into());
        }
    } else if operation == "updated" {
        return Err("Draft order to update has not arrived.".into());
    }
    let stock_location = optional_id(s, "stockLocationId")?;
    if let Some(loc) = stock_location {
        verify_local_location(tx, org, branch, loc)?;
    }
    let customer = optional_id(s, "customerId")?;
    if let Some(cid) = customer {
        reference(tx, "customers", org, cid)?;
    }
    let table_id = optional_id(s, "tableId")?;
    if let Some(tid) = table_id {
        verify_table(tx, org, branch, tid)?;
    }
    let actor = id(p, "actorUserId")?;
    reference(tx, "users", org, actor)?;
    let at = text(p, "occurredAt")?;
    ensure_remote_device(tx, org, branch, origin_device, at)?;
    let order_type = text(s, "orderType")?;
    if !["dine_in", "takeaway", "delivery"].contains(&order_type) {
        return Err("Invalid order type.".into());
    }
    let subtotal = optional_i64(s, "subtotalMinor")?.unwrap_or(0);
    let discount = optional_i64(s, "discountMinor")?.unwrap_or(0);
    let tax = optional_i64(s, "taxMinor")?.unwrap_or(0);
    let delivery_fee = optional_i64(s, "deliveryFeeMinor")?.unwrap_or(0);
    let service_charge = optional_i64(s, "serviceChargeMinor")?.unwrap_or(0);
    let total = optional_i64(s, "totalMinor")?.unwrap_or(0);
    if [subtotal, discount, tax, delivery_fee, service_charge, total]
        .iter()
        .any(|v| *v < 0)
    {
        return Err("Invalid draft order totals.".into());
    }
    let cust_name = if s.get("customerNameSnapshot").is_some() {
        optional_text(s, "customerNameSnapshot")?
    } else {
        None
    };
    let cust_phone = if s.get("customerPhoneSnapshot").is_some() {
        optional_text(s, "customerPhoneSnapshot")?
    } else {
        None
    };
    let delivery_addr = if s.get("deliveryAddressSnapshot").is_some() {
        optional_text(s, "deliveryAddressSnapshot")?
    } else {
        None
    };
    let order_number = text(s, "orderNumber")?;
    if existing.is_some() {
        tx.execute(
            "UPDATE orders SET order_number=?1,order_type=?2,customer_id=?3,dining_table_id=?4,
             stock_location_id=?5,subtotal_minor=?6,discount_minor=?7,tax_minor=?8,
             delivery_fee_minor=?9,service_charge_minor=?10,total_minor=?11,
             customer_name_snapshot=?12,customer_phone_snapshot=?13,delivery_address_snapshot=?14,
             last_actor_user_id=?15,updated_at=?16
             WHERE organization_id=?17 AND branch_id=?18 AND id=?19 AND status='draft'",
            params![
                order_number,
                order_type,
                customer,
                table_id,
                stock_location,
                subtotal,
                discount,
                tax,
                delivery_fee,
                service_charge,
                total,
                cust_name,
                cust_phone,
                delivery_addr,
                actor,
                at,
                org,
                branch,
                order_id
            ],
        )
        .map_err(|e| e.to_string())?;
    } else {
        tx.execute(
            "INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,
             customer_id,dining_table_id,subtotal_minor,tax_minor,total_minor,idempotency_key,
             created_at,updated_at,stock_location_id,created_by,discount_minor,delivery_fee_minor,
             payment_status,customer_name_snapshot,customer_phone_snapshot,delivery_address_snapshot,
             last_actor_user_id,service_charge_minor)
             VALUES(?1,?2,?3,?4,?5,?6,'draft',?7,?8,?9,?10,?11,?12,?13,?13,?14,?15,?16,?17,'unpaid',
             ?18,?19,?20,?15,?21)",
            params![
                order_id,
                org,
                branch,
                origin_device,
                order_number,
                order_type,
                customer,
                table_id,
                subtotal,
                tax,
                total,
                event_id,
                at,
                stock_location,
                actor,
                discount,
                delivery_fee,
                cust_name,
                cust_phone,
                delivery_addr,
                service_charge
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    let items = s["items"].as_array().ok_or("Missing draft order items")?;
    if items.is_empty() {
        return Err("Draft order has no items.".into());
    }
    reconcile_order_items(tx, org, order_id, items, at, existing.is_some())?;
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(actor),
        "order.draft.saved",
        "order",
        order_id,
        &json!({"orderNumber": order_number, "operation": operation}).to_string(),
        at,
    )
}

fn reduce_finalized(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    event_id: &str,
    origin_device: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let order_id = id(p, "sourceTransactionId")?;
    if order_id != aggregate {
        return Err("Sale order identity differs.".into());
    }
    let existing: Option<(String, String, String)> = tx
        .query_row(
            "SELECT branch_id,status,payment_status FROM orders WHERE organization_id=?1 AND id=?2",
            params![org, order_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((owner_branch, status, payment_status)) = &existing {
        if owner_branch != branch || status != "draft" || payment_status != "unpaid" {
            return Err("An existing finalized order cannot be replaced.".into());
        }
    }
    let stock_location = optional_id(p, "stockLocationId")?;
    if let Some(loc) = stock_location {
        verify_local_location(tx, org, branch, loc)?;
    }
    let customer = optional_id(p, "customerId")?;
    if let Some(cid) = customer {
        reference(tx, "customers", org, cid)?;
    }
    let table_id = optional_id(p, "tableId")?;
    if let Some(tid) = table_id {
        verify_table(tx, org, branch, tid)?;
    }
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
    let at = text(p, "finalizedAt")?;
    ensure_remote_device(tx, org, branch, origin_device, at)?;
    let order_type = text(p, "orderType")?;
    if !["dine_in", "takeaway", "delivery"].contains(&order_type) {
        return Err("Invalid order type.".into());
    }
    let order_number = text(p, "orderNumber")?;
    let subtotal = scaled(p, "subtotalMinor", false)?;
    let discount = scaled(p, "discountMinor", false)?;
    let tax = scaled(p, "taxMinor", false)?;
    let delivery_fee = scaled(p, "deliveryFeeMinor", false)?;
    let service_charge = scaled(p, "serviceChargeMinor", false)?;
    let total = scaled(p, "totalMinor", false)?;
    let payment_status = text(p, "paymentStatus")?;
    let cust_name = if p.get("customerNameSnapshot").is_some() {
        optional_text(p, "customerNameSnapshot")?
    } else {
        None
    };
    let cust_phone = if p.get("customerPhoneSnapshot").is_some() {
        optional_text(p, "customerPhoneSnapshot")?
    } else {
        None
    };
    let delivery_addr = if p.get("deliveryAddressSnapshot").is_some() {
        optional_text(p, "deliveryAddressSnapshot")?
    } else {
        None
    };

    enter_projection_context(tx, org, order_id, "order.finalized")?;
    if existing.is_some() {
        tx.execute(
            "UPDATE orders SET order_number=?1,order_type=?2,status='finalized',customer_id=?3,
             dining_table_id=?4,stock_location_id=?5,subtotal_minor=?6,discount_minor=?7,
             tax_minor=?8,delivery_fee_minor=?9,service_charge_minor=?10,total_minor=?11,
             payment_status=?12,customer_name_snapshot=?13,customer_phone_snapshot=?14,
             delivery_address_snapshot=?15,finalized_at=?16,last_actor_user_id=COALESCE(?17,last_actor_user_id),
             updated_at=?16 WHERE organization_id=?18 AND branch_id=?19 AND id=?20 AND status='draft'",
            params![
                order_number,
                order_type,
                customer,
                table_id,
                stock_location,
                subtotal,
                discount,
                tax,
                delivery_fee,
                service_charge,
                total,
                payment_status,
                cust_name,
                cust_phone,
                delivery_addr,
                at,
                created_by,
                org,
                branch,
                order_id
            ],
        )
        .map_err(|e| e.to_string())?;
    } else {
        tx.execute(
            "INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,
             customer_id,dining_table_id,subtotal_minor,tax_minor,total_minor,idempotency_key,
             finalized_at,created_at,updated_at,stock_location_id,created_by,discount_minor,
             delivery_fee_minor,payment_status,customer_name_snapshot,customer_phone_snapshot,
             delivery_address_snapshot,last_actor_user_id,service_charge_minor)
             VALUES(?1,?2,?3,?4,?5,?6,'finalized',?7,?8,?9,?10,?11,?12,?13,?13,?13,?14,?15,?16,?17,
             ?18,?19,?20,?21,?15,?22)",
            params![
                order_id,
                org,
                branch,
                origin_device,
                order_number,
                order_type,
                customer,
                table_id,
                subtotal,
                tax,
                total,
                event_id,
                at,
                stock_location,
                created_by,
                discount,
                delivery_fee,
                payment_status,
                cust_name,
                cust_phone,
                delivery_addr,
                service_charge
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    leave_projection_context(tx, org, order_id, "order.finalized")?;

    let items = p["items"].as_array().ok_or("Missing sale items")?;
    if items.is_empty() {
        return Err("Finalized order has no items.".into());
    }
    reconcile_order_items(tx, org, order_id, items, at, existing.is_some())?;

    if let Some(delivery) = p.get("delivery").filter(|v| !v.is_null()) {
        if order_type != "delivery" {
            return Err("Delivery details require a delivery order.".into());
        }
        let addr = text(delivery, "address")?;
        let recipient = text(delivery, "recipientName")?;
        let phone = text(delivery, "recipientPhone")?;
        let fee = scaled(delivery, "deliveryFeeMinor", false)?;
        let status = text(delivery, "status")?;
        tx.execute(
            "UPDATE orders SET delivery_address_snapshot=?1,customer_phone_snapshot=?2 WHERE organization_id=?3 AND id=?4",
            params![addr, phone, org, order_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO delivery_details(id,organization_id,order_id,address,recipient_name,recipient_phone,delivery_fee_minor,status,created_at,updated_at)
             VALUES(lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,?7,?8,?8)
             ON CONFLICT(order_id) DO UPDATE SET address=excluded.address,recipient_name=excluded.recipient_name,
             recipient_phone=excluded.recipient_phone,delivery_fee_minor=excluded.delivery_fee_minor,status=excluded.status,updated_at=excluded.updated_at",
            params![org, order_id, addr, recipient, phone, fee, status, at],
        )
        .map_err(|e| e.to_string())?;
    }

    let payments = p["payments"].as_array().ok_or("Missing sale payments")?;
    if payments.is_empty() {
        return Err("Finalized order has no payments.".into());
    }
    let mut payment_sum: i64 = 0;
    let mut payment_ids = HashSet::new();
    for payment in payments {
        let pay_id = id(payment, "id")?;
        if !payment_ids.insert(pay_id) {
            return Err("Duplicate payment ID in finalized order.".into());
        }
        let amount = scaled(payment, "amountMinor", true)?;
        payment_sum = payment_sum
            .checked_add(amount)
            .ok_or("Payment sum overflow")?;
        let paid_at = if payment.get("paidAt").is_some() {
            optional_text(payment, "paidAt")?
        } else {
            None
        };
        tx.execute(
            "INSERT INTO order_payments(id,organization_id,order_id,amount_minor,method,status,paid_at,created_at,updated_at,tendered_minor,change_minor)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?10)",
            params![
                pay_id,
                org,
                order_id,
                amount,
                text(payment, "method")?,
                text(payment, "status")?,
                paid_at,
                at,
                scaled(payment, "tenderedMinor", false)?,
                scaled(payment, "changeMinor", false)?
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    if payment_sum != total {
        return Err("Payment amounts do not match order total.".into());
    }

    let item_ids: HashSet<String> = items
        .iter()
        .map(|it| id(it, "id").map(str::to_owned))
        .collect::<Result<_, _>>()?;
    let snapshots = p["recipeSnapshots"]
        .as_array()
        .ok_or("Missing recipe snapshots")?;
    for snap in snapshots {
        let order_item_id = id(snap, "orderItemId")?;
        if !item_ids.contains(order_item_id) {
            return Err("Recipe snapshot references an unknown order item.".into());
        }
        let recipe_id = id(snap, "recipeId")?;
        let recipe_version = scaled(snap, "recipeVersion", true)?;
        let actual_version: i64 = tx
            .query_row(
                "SELECT version FROM recipes WHERE organization_id=?1 AND id=?2",
                params![org, recipe_id],
                |r| r.get(0),
            )
            .map_err(|_| "Missing recipe reference for sale snapshot.")?;
        if actual_version != recipe_version {
            return Err("Recipe version differs from committed sale snapshot.".into());
        }
        let ingredient_id = id(snap, "ingredientId")?;
        reference(tx, "ingredients", org, ingredient_id)?;
        tx.execute(
            "INSERT INTO order_item_recipe_snapshots(id,organization_id,order_item_id,recipe_id,ingredient_id,
             quantity_scaled,unit_cost_scaled,created_at,updated_at,recipe_version,unit_code_snapshot,unit_name_snapshot)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?10,?11)",
            params![
                id(snap, "id")?,
                org,
                order_item_id,
                recipe_id,
                ingredient_id,
                scaled(snap, "quantityScaled", true)?,
                scaled(snap, "unitCostScaled", false)?,
                at,
                recipe_version,
                text(snap, "unitCode")?,
                text(snap, "unitName")?
            ],
        )
        .map_err(|e| e.to_string())?;
    }

    let movements = p["inventoryMovements"]
        .as_array()
        .ok_or("Missing inventory movements")?;
    for m in movements {
        let loc_id = id(m, "stockLocationId")?;
        if Some(loc_id) != stock_location || id(m, "sourceId")? != order_id {
            return Err("Sale movement scope differs from order.".into());
        }
        if text(m, "sourceType")? != "sale" {
            return Err("Invalid sale movement source type.".into());
        }
        verify_local_location(tx, org, branch, loc_id)?;
        let delta = signed(m, "quantityDeltaScaled")?;
        if delta >= 0 {
            return Err("Sale movement must deduct stock.".into());
        }
        let move_id = id(m, "movementId")?;
        let ingredient_id = id(m, "ingredientId")?;
        let (exp_before, exp_after, exp_wac, exp_value) =
            committed_inventory_result(p, move_id, loc_id, ingredient_id, delta)?;
        apply_movement(
            tx,
            org,
            move_id,
            loc_id,
            ingredient_id,
            delta,
            scaled(m, "unitCostScaled", false)?,
            "sale",
            order_id,
            text(m, "occurredAt")?,
            None,
            None,
            Some(exp_before),
            Some(exp_after),
            Some(exp_wac),
            Some(exp_value),
            None,
        )?;
    }

    if let Some(actor) = created_by {
        tx.execute(
            "INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
             VALUES(lower(hex(randomblob(16))),?1,?2,'draft','finalized',?3,?4,?4,?4)",
            params![org, order_id, actor, at],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn reduce_invoice(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let invoice_id = id(p, "invoiceId")?;
    let order_id = id(p, "sourceTransactionId")?;
    if invoice_id != aggregate {
        return Err("Invoice identity differs.".into());
    }
    let existing_order: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT branch_id,status,total_minor FROM orders WHERE organization_id=?1 AND id=?2",
            params![org, order_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (order_branch, order_status, order_total) =
        existing_order.ok_or("Invoice order has not arrived yet.")?;
    let total = scaled(p, "totalMinor", false)?;
    if order_branch != branch
        || !["finalized", "completed", "voided"].contains(&order_status.as_str())
        || order_total != total
    {
        return Err("Invoice totals or order status differ.".into());
    }
    let order_snap = p["order"].as_object().ok_or("Invalid invoice order snapshot")?;
    if order_snap.get("id").and_then(Value::as_str) != Some(order_id) {
        return Err("Invoice order snapshot identity differs.".into());
    }
    let duplicate: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM customer_invoices WHERE organization_id=?1 AND (id=?2 OR order_id=?3))",
            params![org, invoice_id, order_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if duplicate {
        return Err("Customer invoice already exists for this order.".into());
    }
    let invoice_number = text(p, "invoiceNumber")?;
    let issued_at = text(p, "issuedAt")?;
    let items = p["items"].as_array().ok_or("Missing invoice items")?;
    let mapped_items: Vec<Value> = items
        .iter()
        .map(|item| {
            let mut obj = item.clone();
            if let Some(m) = obj.as_object_mut() {
                if let Some(v) = m.get("productNameSnapshot").cloned() {
                    m.insert("productName".into(), v);
                }
                if let Some(v) = m.get("variantNameSnapshot").cloned() {
                    m.insert("variantName".into(), v);
                }
                if let Some(v) = m.get("skuSnapshot").cloned() {
                    m.insert("sku".into(), v);
                }
                if let Some(v) = m.get("taxRateNameSnapshot").cloned() {
                    m.insert("taxRateName".into(), v);
                }
            }
            obj
        })
        .collect();
    let payments = p["payments"].as_array().ok_or("Missing invoice payments")?;
    let paid_minor: i64 = payments
        .iter()
        .filter(|pay| pay.get("status").and_then(Value::as_str) == Some("paid"))
        .try_fold(0i64, |acc, pay| {
            acc.checked_add(scaled(pay, "amountMinor", false)?)
                .ok_or_else(|| "Paid minor overflow".to_string())
        })?;
    let change_minor: i64 = payments.iter().try_fold(0i64, |acc, pay| {
        acc.checked_add(scaled(pay, "changeMinor", false)?)
            .ok_or_else(|| "Change minor overflow".to_string())
    })?;
    let outstanding = (total - paid_minor).max(0);
    let mut snapshot = p["order"].clone();
    if let Some(obj) = snapshot.as_object_mut() {
        obj.insert("organizationId".into(), json!(org));
        obj.insert("branchId".into(), json!(branch));
        obj.insert("orderId".into(), json!(order_id));
        obj.insert("invoiceNumber".into(), json!(invoice_number));
        obj.insert("issuedAt".into(), json!(issued_at));
        obj.insert("items".into(), json!(mapped_items));
        obj.insert("payments".into(), json!(payments));
        obj.insert("paidMinor".into(), json!(paid_minor.to_string()));
        obj.insert("outstandingMinor".into(), json!(outstanding.to_string()));
        obj.insert("changeMinor".into(), json!(change_minor.to_string()));
        obj.insert("paperWidthMm".into(), json!(80));
        obj.insert(
            "customer".into(),
            json!({
                "name": order_snap.get("customerNameSnapshot").cloned().unwrap_or(Value::Null),
                "phone": order_snap.get("customerPhoneSnapshot").cloned().unwrap_or(Value::Null),
            }),
        );
    }
    tx.execute(
        "INSERT INTO customer_invoices(id,organization_id,branch_id,order_id,invoice_number,total_minor,issued_at,created_at,updated_at,invoice_snapshot)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?7,?7,?8)",
        params![
            invoice_id,
            org,
            branch,
            order_id,
            invoice_number,
            total,
            issued_at,
            snapshot.to_string()
        ],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        invoice_id,
        None,
        "invoice.issued",
        "customer_invoice",
        invoice_id,
        &json!({"invoiceNumber": invoice_number, "orderId": order_id}).to_string(),
        issued_at,
    )
}

fn reduce_completed(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let order_id = id(p, "orderId")?;
    if order_id != aggregate || id(p, "sourceTransactionId")? != order_id {
        return Err("Order completion identity differs.".into());
    }
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT branch_id,status FROM orders WHERE organization_id=?1 AND id=?2",
            params![org, order_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (order_branch, status) = existing.ok_or("Order to complete has not arrived yet.")?;
    if order_branch != branch || status != "finalized" {
        return Err("Order is not finalized and cannot be completed.".into());
    }
    let actor = id(p, "actorUserId")?;
    reference(tx, "users", org, actor)?;
    let at = text(p, "occurredAt")?;
    enter_projection_context(tx, org, order_id, "order.completed")?;
    tx.execute(
        "UPDATE orders SET status='completed',last_actor_user_id=?1,updated_at=?2
         WHERE organization_id=?3 AND branch_id=?4 AND id=?5 AND status='finalized'",
        params![actor, at, org, branch, order_id],
    )
    .map_err(|e| e.to_string())?;
    leave_projection_context(tx, org, order_id, "order.completed")?;
    tx.execute(
        "INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
         VALUES(lower(hex(randomblob(16))),?1,?2,'finalized','completed',?3,?4,?4,?4)",
        params![org, order_id, actor, at],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(actor),
        "order.completed",
        "order",
        order_id,
        "{}",
        at,
    )
}

fn reduce_voided(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    event_id: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let order_id = id(p, "sourceTransactionId")?;
    if order_id != aggregate {
        return Err("Voided order identity differs.".into());
    }
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT branch_id,status FROM orders WHERE organization_id=?1 AND id=?2",
            params![org, order_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (order_branch, old_status) = existing.ok_or("Order to void has not arrived yet.")?;
    if order_branch != branch || !["finalized", "completed"].contains(&old_status.as_str()) {
        return Err("Order cannot be voided from its current status.".into());
    }
    let invoice_id = id(p, "invoiceId")?;
    let invoice_order: Option<String> = tx
        .query_row(
            "SELECT order_id FROM customer_invoices WHERE organization_id=?1 AND id=?2",
            params![org, invoice_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if invoice_order.as_deref() != Some(order_id) {
        return Err("Void invoice does not match order.".into());
    }
    let voided_by = id(p, "voidedBy")?;
    reference(tx, "users", org, voided_by)?;
    let at = text(p, "voidedAt")?;

    let mut stmt = tx
        .prepare(
            "SELECT id,amount_minor,method FROM order_payments
             WHERE organization_id=?1 AND order_id=?2 AND status='paid'",
        )
        .map_err(|e| e.to_string())?;
    let paid_payments: Vec<(String, i64, String)> = stmt
        .query_map(params![org, order_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);

    let refunds = p["refunds"].as_array().ok_or("Missing refunds")?;
    let mut seen_payments = HashSet::new();
    if refunds.len() != paid_payments.len() {
        return Err("Refunds do not match paid payments.".into());
    }
    for refund in refunds {
        let pay_id = id(refund, "paymentId")?;
        if !seen_payments.insert(pay_id) {
            return Err("Duplicate refund for payment.".into());
        }
        let amount = scaled(refund, "amountMinor", true)?;
        let method = text(refund, "method")?;
        let matches = paid_payments
            .iter()
            .any(|(pid, pamt, pmethod)| pid == pay_id && *pamt == amount && pmethod == method);
        if !matches {
            return Err("Refund amount or method differs from original payment.".into());
        }
        tx.execute(
            "INSERT INTO order_refunds(id,organization_id,order_id,payment_id,amount_minor,method,refunded_by,refunded_at,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
            params![
                id(refund, "id")?,
                org,
                order_id,
                pay_id,
                amount,
                method,
                voided_by,
                text(refund, "refundedAt")?,
                at
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE order_payments SET status='refunded',updated_at=?1 WHERE organization_id=?2 AND id=?3",
            params![at, org, pay_id],
        )
        .map_err(|e| e.to_string())?;
    }

    let mut stmt = tx
        .prepare(
            "SELECT id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled
             FROM stock_movements WHERE organization_id=?1 AND source_type='sale' AND source_id=?2",
        )
        .map_err(|e| e.to_string())?;
    let sale_moves: Vec<(String, String, String, i64, i64)> = stmt
        .query_map(params![org, order_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);

    let reversals = p["reversalMovements"]
        .as_array()
        .ok_or("Missing reversal movements")?;
    if reversals.len() != sale_moves.len() {
        return Err("Reversal movements do not match original sale movements.".into());
    }
    let mut seen_reversals = HashSet::new();
    for m in reversals {
        let rev_of = id(m, "reversalOfId")?;
        if !seen_reversals.insert(rev_of) {
            return Err("Duplicate reversal for sale movement.".into());
        }
        let loc_id = id(m, "stockLocationId")?;
        let ing_id = id(m, "ingredientId")?;
        let delta = signed(m, "quantityDeltaScaled")?;
        let cost = scaled(m, "unitCostScaled", false)?;
        if text(m, "sourceType")? != "sale_reversal" || id(m, "sourceId")? != order_id {
            return Err("Invalid reversal movement source.".into());
        }
        verify_local_location(tx, org, branch, loc_id)?;
        let original = sale_moves
            .iter()
            .find(|(oid, _, _, _, _)| oid == rev_of)
            .ok_or("Original sale movement for reversal is missing.")?;
        if original.1 != loc_id || original.2 != ing_id || original.3 != -delta || original.4 != cost
        {
            return Err("Reversal movement differs from original sale movement.".into());
        }
        let move_id = id(m, "movementId")?;
        let (exp_before, exp_after, exp_wac, exp_value) =
            committed_inventory_result(p, move_id, loc_id, ing_id, delta)?;
        apply_movement(
            tx,
            org,
            move_id,
            loc_id,
            ing_id,
            delta,
            cost,
            "sale_reversal",
            order_id,
            text(m, "occurredAt")?,
            Some(rev_of),
            None,
            Some(exp_before),
            Some(exp_after),
            Some(exp_wac),
            Some(exp_value),
            None,
        )?;
    }

    enter_projection_context(tx, org, order_id, "order.voided")?;
    tx.execute(
        "UPDATE orders SET status='voided',payment_status='refunded',last_actor_user_id=?1,updated_at=?2
         WHERE organization_id=?3 AND branch_id=?4 AND id=?5",
        params![voided_by, at, org, branch, order_id],
    )
    .map_err(|e| e.to_string())?;
    leave_projection_context(tx, org, order_id, "order.voided")?;
    tx.execute(
        "INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
         VALUES(lower(hex(randomblob(16))),?1,?2,?3,'voided',?4,?5,?5,?5)",
        params![org, order_id, old_status, voided_by, at],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        event_id,
        Some(voided_by),
        "order.voided",
        "order",
        order_id,
        &json!({"invoiceId": invoice_id}).to_string(),
        at,
    )?;
    // Suppress unused helper warning if check_unit is used by other modules.
    let _ = check_unit;
    Ok(())
}
