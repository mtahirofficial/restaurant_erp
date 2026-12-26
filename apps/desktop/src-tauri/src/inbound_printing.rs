//! Projects printer settings and print job/attempt history without issuing physical prints.
use super::{
    ensure_remote_device, enter_projection_context, id, insert_audit_with_id,
    leave_projection_context, optional_id, optional_text, reference, scaled, text,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};

pub(super) fn reduce(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_device: &str,
    event_type: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    if event_type == "printer.configured" {
        return reduce_printer(tx, org, branch, origin_device, aggregate, p);
    }
    if event_type.starts_with("printing.") {
        return reduce_print_event(tx, org, branch, origin_device, event_type, aggregate, p);
    }
    Err(format!("Unsupported printing event {event_type}."))
}

fn reduce_printer(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_device: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let printer_id = id(p, "printerId")?;
    if printer_id != aggregate {
        return Err("Printer identity differs.".into());
    }
    let at = text(p, "occurredAt")?;
    let actor = id(p, "actorUserId")?;
    reference(tx, "users", org, actor)?;
    ensure_remote_device(tx, org, branch, origin_device, at)?;
    let existing: Option<(String, Option<String>, Option<f64>, Option<f64>)> = tx
        .query_row(
            "SELECT branch_id,device_id,julianday(updated_at),julianday(?1)
             FROM printer_devices WHERE organization_id=?2 AND id=?3",
            params![at, org, printer_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((b, d, old, new)) = existing {
        if b != branch || d.as_deref() != Some(origin_device) {
            return Err("Printer configuration belongs to another device.".into());
        }
        if !matches!((old, new), (Some(a), Some(b)) if b > a) {
            return Err("A newer or equally dated printer configuration exists.".into());
        }
    }
    let role = text(p, "printerRole")?;
    if !["kitchen", "invoice", "both"].contains(&role) {
        return Err("Invalid printer role.".into());
    }
    let width = scaled(p, "paperWidthMm", true)?;
    if width != 58 && width != 80 {
        return Err("Invalid paper width.".into());
    }
    let is_default = p["isDefault"].as_bool().ok_or("Invalid isDefault")?;
    let status = text(p, "status")?;
    if status != "active" && status != "inactive" {
        return Err("Invalid printer status.".into());
    }
    if is_default && status == "active" {
        tx.execute(
            "UPDATE printer_devices SET is_default=0,updated_at=?1,updated_by=?2
             WHERE organization_id=?3 AND branch_id=?4 AND device_id=?5
               AND printer_role=?6 AND is_default=1 AND id<>?7",
            params![at, actor, org, branch, origin_device, role, printer_id],
        )
        .map_err(|e| e.to_string())?;
    }
    let label = text(p, "label")?;
    // OS printer names/connection addresses are intentionally omitted from sync payloads.
    // Use a non-empty device-scoped placeholder for the NOT NULL unique column on remote copies.
    let placeholder_address = format!("synced:{printer_id}");
    tx.execute(
        "INSERT INTO printer_devices(id,organization_id,branch_id,device_id,name,connection_type,
         address,status,created_at,updated_at,is_default,paper_width_mm,printer_role,created_by,updated_by)
         VALUES(?1,?2,?3,?4,?5,'os_dialog',?6,?7,?8,?8,?9,?10,?11,?12,?12)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,status=excluded.status,
         is_default=excluded.is_default,paper_width_mm=excluded.paper_width_mm,
         printer_role=excluded.printer_role,updated_at=excluded.updated_at,updated_by=excluded.updated_by",
        params![
            printer_id,
            org,
            branch,
            origin_device,
            label,
            placeholder_address,
            status,
            at,
            is_default as i64,
            width,
            role,
            actor
        ],
    )
    .map_err(|e| e.to_string())?;
    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(actor),
        "printer.configured",
        "printer_device",
        printer_id,
        &json!({"label": label, "role": role}).to_string(),
        at,
    )
}

fn reduce_print_event(
    tx: &Transaction<'_>,
    org: &str,
    branch: &str,
    origin_device: &str,
    event_type: &str,
    aggregate: &str,
    p: &Value,
) -> Result<(), String> {
    let kitchen = event_type.starts_with("printing.kitchen.");
    let job_id = id(p, "printJobId")?;
    if job_id != aggregate {
        return Err("Print job identity differs.".into());
    }
    let at = text(p, "occurredAt")?;
    let actor = id(p, "actorUserId")?;
    reference(tx, "users", org, actor)?;
    ensure_remote_device(tx, org, branch, origin_device, at)?;

    let order_id = id(p, "orderId")?;
    let order_row: Option<(String, String)> = tx
        .query_row(
            "SELECT branch_id,order_number FROM orders WHERE organization_id=?1 AND id=?2",
            params![org, order_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (order_branch, order_number) = order_row.ok_or("Print job order has not arrived yet.")?;
    if order_branch != branch || order_number != text(p, "orderNumber")? {
        return Err("Print job order differs from the authorized branch.".into());
    }

    let printer_snap = p["printerSnapshot"]
        .as_object()
        .ok_or("Missing printer snapshot")?;
    let printer_id = printer_snap
        .get("printerId")
        .and_then(Value::as_str)
        .ok_or("Missing printer ID")?;
    let printer_row: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT branch_id,device_id FROM printer_devices WHERE organization_id=?1 AND id=?2",
            params![org, printer_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (printer_branch, printer_device) =
        printer_row.ok_or("Referenced printer configuration has not arrived yet.")?;
    if printer_branch != branch || printer_device.as_deref() != Some(origin_device) {
        return Err("Printer belongs to another device or branch.".into());
    }

    let order_item_id = if kitchen {
        let item_id = id(p, "orderItemId")?;
        let item_order: Option<String> = tx
            .query_row(
                "SELECT order_id FROM order_items WHERE organization_id=?1 AND id=?2",
                params![org, item_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if item_order.as_deref() != Some(order_id) {
            return Err("Kitchen print item belongs to another order.".into());
        }
        Some(item_id)
    } else {
        None
    };

    let invoice_id = if !kitchen {
        let inv_id = id(p, "invoiceId")?;
        let inv_row: Option<(String, String)> = tx
            .query_row(
                "SELECT order_id,invoice_number FROM customer_invoices WHERE organization_id=?1 AND id=?2",
                params![org, inv_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let (inv_order, inv_num) = inv_row.ok_or("Invoice for print job has not arrived yet.")?;
        if inv_order != order_id || inv_num != text(p, "invoiceNumber")? {
            return Err("Invoice print job differs from original invoice.".into());
        }
        Some(inv_id)
    } else {
        None
    };

    let jobs_table = if kitchen {
        "kitchen_print_jobs"
    } else {
        "invoice_print_jobs"
    };
    let existing_job: Option<(String, Option<String>, Option<String>, i64)> = if kitchen {
        tx.query_row(
            "SELECT status,device_id,order_item_id,COALESCE(attempt_count,0) FROM kitchen_print_jobs WHERE organization_id=?1 AND id=?2",
            params![org, job_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
    } else {
        tx.query_row(
            "SELECT status,device_id,invoice_id,COALESCE(attempts,0) FROM invoice_print_jobs WHERE organization_id=?1 AND id=?2",
            params![org, job_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
    };

    let reprint_reason = if p.get("reprintReason").is_some() {
        optional_text(p, "reprintReason")?
    } else {
        None
    };

    if event_type.ends_with(".queued") {
        if existing_job.is_some() {
            return Err(format!("Duplicate {jobs_table} entry."));
        }
        let parent_job = optional_id(p, "previousPrintJobId")?;
        if let Some(pid) = parent_job {
            let valid_parent: bool = if kitchen {
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM kitchen_print_jobs WHERE organization_id=?1 AND id=?2 AND order_id=?3)",
                    params![org, pid, order_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?
            } else {
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM invoice_print_jobs WHERE organization_id=?1 AND id=?2 AND invoice_id=?3)",
                    params![org, pid, invoice_id.unwrap()],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?
            };
            if !valid_parent {
                return Err("Previous print job belongs to another document.".into());
            }
        }
        enter_projection_context(tx, org, job_id, event_type)?;
        let res = if kitchen {
            let mut stored_payload = p["itemSnapshot"].clone();
            if let Some(obj) = stored_payload.as_object_mut() {
                if let Some(reason) = reprint_reason {
                    obj.insert("reprintReason".into(), json!(reason));
                }
            }
            tx.execute(
                "INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,
                 status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,
                 created_by,device_id,attempt_count)
                 VALUES(?1,?2,?3,?4,?5,'pending',?6,?7,?7,?8,?9,?10,?11,?12,0)",
                params![
                    job_id,
                    org,
                    branch,
                    order_id,
                    printer_id,
                    stored_payload.to_string(),
                    at,
                    order_item_id.unwrap(),
                    text(p, "idempotencyKey")?,
                    parent_job,
                    actor,
                    origin_device
                ],
            )
            .map_err(|e| e.to_string())
        } else {
            let inv_id = invoice_id.unwrap();
            let inv_num = text(p, "invoiceNumber")?;
            let wrapped = json!({
                "invoiceId": inv_id,
                "invoiceNumber": inv_num,
                "reprintReason": reprint_reason,
                "snapshot": p["invoiceSnapshot"],
            });
            tx.execute(
                "INSERT INTO invoice_print_jobs(id,organization_id,invoice_id,printer_device_id,
                 status,attempts,created_at,updated_at,idempotency_key,parent_job_id,created_by,
                 device_id,invoice_number_snapshot,payload_snapshot)
                 VALUES(?1,?2,?3,?4,'pending',0,?5,?5,?6,?7,?8,?9,?10,?11)",
                params![
                    job_id,
                    org,
                    inv_id,
                    printer_id,
                    at,
                    text(p, "idempotencyKey")?,
                    parent_job,
                    actor,
                    origin_device,
                    inv_num,
                    wrapped.to_string()
                ],
            )
            .map_err(|e| e.to_string())
        };
        leave_projection_context(tx, org, job_id, event_type)?;
        res?;
        return insert_audit_with_id(
            tx,
            org,
            id(p, "auditId")?,
            Some(actor),
            if kitchen {
                "printing.kitchen.requested"
            } else {
                "printing.invoice.requested"
            },
            if kitchen {
                "kitchen_print_job"
            } else {
                "invoice_print_job"
            },
            job_id,
            &json!({"parentJobId": parent_job, "reprintReason": reprint_reason}).to_string(),
            at,
        );
    }

    let (job_status, job_device, job_doc, current_attempts) =
        existing_job.ok_or("Print job has not arrived yet.")?;
    let expected_doc = if kitchen { order_item_id } else { invoice_id };
    if job_device.as_deref() != Some(origin_device) || job_doc.as_deref() != expected_doc {
        return Err("Print attempt scope differs from its job.".into());
    }
    let attempt_id = id(p, "printAttemptId")?;
    let attempt_number = scaled(p, "attemptNumber", true)?;
    if job_status != "pending" && attempt_number <= current_attempts {
        return Err("Print job already has a recorded outcome.".into());
    }
    if attempt_number != current_attempts + 1 {
        return Err("Print attempt sequence does not match the job history.".into());
    }
    let attempt_status = text(p, "attemptStatus")?;
    let error_code = if p.get("errorCode").is_some() {
        optional_text(p, "errorCode")?
    } else {
        None
    };
    let error_details = if p.get("errorDetails").is_some() {
        optional_text(p, "errorDetails")?
    } else {
        None
    };
    let succeeded = (attempt_status == "submitted") as i64;
    let submitted_at = if attempt_status == "submitted" {
        Some(at)
    } else {
        None
    };

    enter_projection_context(tx, org, job_id, event_type)?;
    let res = (|| -> Result<(), String> {
        if kitchen {
            tx.execute(
                "INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,
                 attempted_at,succeeded,error_message,created_at,updated_at,attempt_number,
                 status,reprint_reason,attempted_by,device_id,error_code)
                 VALUES(?1,?2,?3,?4,?5,?6,?4,?4,?7,?8,?9,?10,?11,?12)",
                params![
                    attempt_id,
                    org,
                    job_id,
                    at,
                    succeeded,
                    error_details,
                    attempt_number,
                    attempt_status,
                    reprint_reason,
                    actor,
                    origin_device,
                    error_code
                ],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE kitchen_print_jobs SET status=?1,attempt_count=?2,last_attempt_at=?3,
                 submitted_at=?4,error_code=?5,error_details=?6,updated_at=?3
                 WHERE organization_id=?7 AND id=?8",
                params![
                    attempt_status,
                    attempt_number,
                    at,
                    submitted_at,
                    error_code,
                    error_details,
                    org,
                    job_id
                ],
            )
            .map_err(|e| e.to_string())?;
        } else {
            tx.execute(
                "INSERT INTO invoice_print_attempts(id,organization_id,invoice_print_job_id,
                 attempted_at,succeeded,error_message,status,attempted_by,device_id,attempt_number,
                 reprint_reason,created_at,updated_at,error_code)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?4,?4,?12)",
                params![
                    attempt_id,
                    org,
                    job_id,
                    at,
                    succeeded,
                    error_details,
                    attempt_status,
                    actor,
                    origin_device,
                    attempt_number,
                    reprint_reason,
                    error_code
                ],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE invoice_print_jobs SET status=?1,attempts=?2,last_attempt_at=?3,
                 submitted_at=?4,error_code=?5,error_details=?6,updated_at=?3
                 WHERE organization_id=?7 AND id=?8",
                params![
                    attempt_status,
                    attempt_number,
                    at,
                    submitted_at,
                    error_code,
                    error_details,
                    org,
                    job_id
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    leave_projection_context(tx, org, job_id, event_type)?;
    res?;

    insert_audit_with_id(
        tx,
        org,
        id(p, "auditId")?,
        Some(actor),
        event_type,
        if kitchen {
            "kitchen_print_job"
        } else {
            "invoice_print_job"
        },
        job_id,
        &json!({"errorCode": error_code, "error": error_details, "reason": reprint_reason})
            .to_string(),
        at,
    )
}
