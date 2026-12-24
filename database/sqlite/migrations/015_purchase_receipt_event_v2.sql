-- Materialization payload is built from the receipt's committed invoice lines
-- and stock ledger, in the same transaction that created them.
CREATE TRIGGER sync_purchase_receipt_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type='purchase.received'
BEGIN
 UPDATE sync_outbox SET payload_version=2,payload=json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,
  'branchId',(SELECT branch_id FROM devices WHERE id=NEW.device_id),'deviceId',NEW.device_id,
  'sourceTransactionId',NEW.aggregate_id,'receiptId',i.id,'receiptAt',i.invoiced_at,
  'supplierId',i.supplier_id,'purchaseOrderId',i.purchase_order_id,
  'stockLocationId',i.destination_location_id,'invoiceNumber',i.invoice_number,
  'discountMinor',i.discount_minor,'taxMinor',i.tax_minor,'additionalChargesMinor',i.charges_minor,
  'totalMinor',i.total_minor,'currencyCode',(SELECT currency_code FROM organizations WHERE id=i.organization_id),
  'lines',json((SELECT json_group_array(json_object(
   'id',li.id,'movementId',sm.id,'ingredientId',li.ingredient_id,'receivedQuantityScaled',li.quantity_scaled,
   'baseUnitId',g.base_unit_id,'purchaseQuantityScaled',li.purchase_quantity_scaled,
   'purchaseUnitId',li.purchase_unit_id,'conversionFactorScaled',li.conversion_factor_scaled,
   'purchaseUnitPriceMinor',li.purchase_unit_price_minor,'lineDiscountMinor',li.line_discount_minor,
   'netLineMinor',li.net_line_minor,'landedCostMinor',li.line_total_minor,'unitCostScaled',li.unit_cost_scaled,
   'movementQuantityDeltaScaled',sm.quantity_delta_scaled,'movementUnitCostScaled',sm.unit_cost_scaled
  )) FROM purchase_invoice_items li JOIN ingredients g ON g.organization_id=li.organization_id AND g.id=li.ingredient_id
   JOIN stock_movements sm ON sm.organization_id=li.organization_id AND sm.source_type='purchase_receipt'
    AND sm.source_id=li.purchase_invoice_id AND sm.ingredient_id=li.ingredient_id
  WHERE li.organization_id=i.organization_id AND li.purchase_invoice_id=i.id))
 ),updated_at=NEW.created_at
 FROM purchase_invoices i WHERE i.organization_id=NEW.organization_id AND i.id=NEW.aggregate_id AND sync_outbox.id=NEW.id;
END;
