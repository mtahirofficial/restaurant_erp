export const SYNC_EVENT_TYPES = [
  'order.draft.saved',
  'order.finalized',
  'order.completed',
  'order.voided',
  'customer.create',
  'customer.update',
  'ingredient.created',
  'ingredient.updated',
  'recipe.version.created',
  'recipe.item.created',
  'unit_conversion.updated',
  'inventory.adjustment',
  'inventory.wastage',
  'inventory_count.finalized',
  'supplier.saved',
  'purchase_order.created',
  'purchase_order.approved',
  'purchase.received',
  'supplier_payment.created',
  'supplier_return.finalized',
  'transfer.created',
  'transfer.submitted',
  'transfer.approved',
  'transfer.dispatched',
  'transfer.receipt.created',
  'transfer.cancelled',
  'transfer.discrepancy.resolved',
  'invoice.issued',
  'printer.configured',
  'printing.kitchen.queued',
  'printing.invoice.queued',
  'printing.kitchen.submitted',
  'printing.kitchen.failed',
  'printing.kitchen.cancelled',
  'printing.invoice.submitted',
  'printing.invoice.failed',
  'printing.invoice.cancelled',
  'product.created',
  'recipe.status.updated',
  'branch.saved',
] as const;

export type SyncEventType = (typeof SYNC_EVENT_TYPES)[number];
export type ScaledInteger = number;
export type MinorCurrencyInteger = number;

export interface PrintOperationPayloadV2 {
  contractVersion: 2;
  organizationId: string;
  branchId: string;
  deviceId: string;
  sourceTransactionId: string;
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  printJobId: string;
  printAttemptId: string | null;
  printType: 'kitchen_item' | 'customer_invoice';
  operation:
    | 'requested'
    | 'retry_requested'
    | 'reprint_requested'
    | 'submitted_to_os'
    | 'submission_failed'
    | 'cancelled';
  attemptNumber: number;
  previousPrintJobId: string | null;
  previousAttemptId: string | null;
  reprintReason: string | null;
  jobStatus: 'pending' | 'submitted' | 'failed' | 'cancelled';
  attemptStatus: 'submitted' | 'failed' | 'cancelled' | null;
  physicalOutputConfirmed: false;
  printerSnapshot: {
    printerId: string;
    label: string;
    connectionType: string;
    printerRole: string;
    paperWidthMm: number;
  };
  orderId: string;
  orderNumber: string;
  orderItemId: string | null;
  itemSnapshot: Record<string, unknown> | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  invoiceSnapshot: Record<string, unknown> | null;
  errorCode: 'printer_unavailable' | 'os_submission_failed' | 'unknown' | null;
  errorDetails: string | null;
  actorUserId: string;
  auditId: string;
  dependencyEventIds: string[];
}

export interface PrinterConfiguredPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  printerId: string;
  label: string;
  printerRole: 'kitchen' | 'invoice' | 'both';
  paperWidthMm: 58 | 80;
  isDefault: boolean;
  status: 'active' | 'inactive';
  actorUserId: string;
  auditId: string;
}

/** Immutable committed snapshot for locally authored mutable master data. */
export interface MasterDataChangePayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  entityType: 'customer' | 'ingredient' | 'recipe' | 'unit_conversion';
  entityId: string;
  operation: 'created' | 'updated' | 'activated' | 'deactivated' | 'version_created';
  actorUserId: string;
  auditId: string;
  dependsOnEventIds: string[];
  snapshot: Record<string, unknown>;
}

export interface DraftOrderSavedPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  orderId: string;
  orderNumber: string;
  operation: 'created' | 'updated';
  status: 'draft';
  actorUserId: string;
  auditId: string;
  dependsOnEventIds: string[];
  snapshot: Record<string, unknown>;
}

export interface OrderCompletedPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  orderId: string;
  orderNumber: string;
  previousStatus: 'finalized';
  status: 'completed';
  actorUserId: string;
  auditId: string;
  dependsOnEventId: string;
}

export interface SyncPayloadScope {
  contractVersion: 2;
  organizationId: string;
  branchId: string;
  deviceId: string;
  sourceTransactionId: string;
}

/** Post-operation balances captured in the same SQLite transaction as the movement. */
export interface CommittedInventoryResultV2 {
  movementId: string;
  stockLocationId: string;
  ingredientId: string;
  quantityAfterScaled: ScaledInteger;
  wacAfterScaled: ScaledInteger;
  inventoryValueAfterMinor: MinorCurrencyInteger;
}

export interface SaleFinalizedPayloadV2 extends SyncPayloadScope {
  inventoryResults?: CommittedInventoryResultV2[];
  finalizedAt: string;
  orderNumber: string;
  orderType: 'dine_in' | 'takeaway' | 'delivery';
  stockLocationId: string | null;
  customerId: string | null;
  tableId: string | null;
  subtotalMinor: MinorCurrencyInteger;
  discountMinor: MinorCurrencyInteger;
  taxMinor: MinorCurrencyInteger;
  deliveryFeeMinor: MinorCurrencyInteger;
  totalMinor: MinorCurrencyInteger;
  serviceChargeMinor: MinorCurrencyInteger;
  currencyCode: string;
  paymentStatus: string;
  items: Array<{
    id: string;
    productVariantId: string;
    skuSnapshot: string | null;
    productNameSnapshot: string;
    variantNameSnapshot: string;
    quantity: number;
    unitPriceMinor: MinorCurrencyInteger;
    lineTotalMinor: MinorCurrencyInteger;
    discountMinor: MinorCurrencyInteger;
    taxMinor: MinorCurrencyInteger;
    taxRateBasisPoints: number;
    notes: string | null;
    modifiers: Array<{ id: string; nameSnapshot: string; priceDeltaMinor: MinorCurrencyInteger }>;
  }>;
  payments: Array<{
    id: string;
    amountMinor: MinorCurrencyInteger;
    method: string;
    status: string;
    paidAt: string | null;
    tenderedMinor: MinorCurrencyInteger;
    changeMinor: MinorCurrencyInteger;
  }>;
  recipeSnapshots: Array<{
    id: string;
    orderItemId: string;
    recipeId: string;
    recipeVersion: number;
    ingredientId: string;
    quantityScaled: ScaledInteger;
    unitCostScaled: ScaledInteger;
    unitCode: string;
    unitName: string;
  }>;
  inventoryMovements: Array<{
    movementId: string;
    stockLocationId: string;
    ingredientId: string;
    quantityDeltaScaled: ScaledInteger;
    unitCostScaled: ScaledInteger;
    sourceType: string;
    sourceId: string;
    occurredAt: string;
  }>;
  invoice: {
    id: string;
    invoiceNumber: string;
    totalMinor: MinorCurrencyInteger;
    issuedAt: string;
  };
  delivery: Record<string, unknown> | null;
}

export interface PurchaseReceiptPayloadV2 extends SyncPayloadScope {
  inventoryResults?: CommittedInventoryResultV2[];
  receiptId: string;
  receiptAt: string;
  supplierId: string;
  purchaseOrderId: string | null;
  stockLocationId: string;
  invoiceNumber: string;
  currencyCode: string;
  discountMinor: MinorCurrencyInteger;
  taxMinor: MinorCurrencyInteger;
  additionalChargesMinor: MinorCurrencyInteger;
  totalMinor: MinorCurrencyInteger;
  lines: Array<{
    id: string;
    movementId: string;
    ingredientId: string;
    receivedQuantityScaled: ScaledInteger;
    baseUnitId: string;
    purchaseQuantityScaled: ScaledInteger;
    purchaseUnitId: string | null;
    conversionFactorScaled: ScaledInteger;
    purchaseUnitPriceMinor: MinorCurrencyInteger | null;
    lineDiscountMinor: MinorCurrencyInteger | null;
    netLineMinor: MinorCurrencyInteger | null;
    landedCostMinor: MinorCurrencyInteger;
    unitCostScaled: ScaledInteger;
    movementQuantityDeltaScaled: ScaledInteger;
    movementUnitCostScaled: ScaledInteger;
  }>;
}

export interface SupplierSavedPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  supplierId: string;
  changeType: 'created' | 'updated';
  code: string;
  name: string;
  status: string;
  category: string | null;
  contactPerson: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  taxRegistration: string | null;
  notes: string | null;
  paymentTermsDays: number;
  actorUserId: string;
  auditId: string;
}

export interface PurchaseOrderCreatedPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  purchaseOrderId: string;
  orderNumber: string;
  supplierId: string;
  stockLocationId: string;
  expectedAt: string | null;
  notes: string | null;
  status: 'draft';
  currencyCode: string;
  createdBy: string;
  auditId: string;
  dependsOnEventId: null;
  lines: Array<{
    id: string;
    ingredientId: string;
    baseUnitId: string;
    orderedQuantityScaled: ScaledInteger;
    purchaseQuantityScaled: ScaledInteger;
    purchaseUnitId: string | null;
    conversionFactorScaled: ScaledInteger;
    unitCostScaled: ScaledInteger;
  }>;
}

export interface PurchaseOrderApprovedPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  purchaseOrderId: string;
  orderNumber: string;
  supplierId: string;
  stockLocationId: string;
  previousStatus: 'draft';
  status: 'approved';
  approvedBy: string;
  auditId: string;
  dependsOnEventId: string;
}

export interface SupplierPaymentCreatedPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  paymentId: string;
  supplierId: string;
  purchaseInvoiceId: string | null;
  amountMinor: MinorCurrencyInteger;
  currencyCode: string;
  method: string;
  paidAt: string;
  reference: string | null;
  notes: string | null;
  allocations: Array<{ purchaseInvoiceId: string; amountMinor: MinorCurrencyInteger }>;
  actorUserId: string;
  auditId: string;
  dependsOnEventId: string | null;
}

export interface SupplierReturnFinalizedPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  returnId: string;
  returnNumber: string;
  supplierId: string;
  purchaseInvoiceId: string;
  invoiceNumber: string;
  purchaseOrderId: string | null;
  stockLocationId: string;
  currencyCode: string;
  status: 'finalized';
  reason: string;
  notes: string | null;
  creditMinor: MinorCurrencyInteger;
  createdBy: string;
  auditId: string;
  dependsOnEventId: string | null;
  lines: Array<{
    id: string;
    purchaseInvoiceItemId: string;
    ingredientId: string;
    baseUnitId: string;
    returnedQuantityScaled: ScaledInteger;
    purchaseQuantityScaled: ScaledInteger;
    purchaseUnitId: string | null;
    conversionFactorScaled: ScaledInteger;
    sourcePurchaseUnitPriceMinor: MinorCurrencyInteger | null;
    sourceLineDiscountMinor: MinorCurrencyInteger | null;
    sourceLandedCostMinor: MinorCurrencyInteger;
    historicalUnitCostScaled: ScaledInteger;
    lineCreditMinor: MinorCurrencyInteger;
    movementId: string;
    movementQuantityDeltaScaled: ScaledInteger;
    movementUnitCostScaled: ScaledInteger;
    quantityBeforeScaled: ScaledInteger;
    quantityAfterScaled: ScaledInteger;
    inventoryValueBeforeMinor: MinorCurrencyInteger;
    inventoryValueAfterMinor: MinorCurrencyInteger;
    inventoryValueChangeMinor: number;
  }>;
}

export interface InventoryOperationPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  operationId: string;
  operationType: 'adjustment' | 'wastage';
  stockLocationId: string;
  ingredientId: string;
  baseUnitId: string;
  direction: 'increase' | 'decrease';
  quantityBeforeScaled: ScaledInteger;
  requestedQuantityDeltaScaled: ScaledInteger;
  quantityDeltaScaled: ScaledInteger;
  quantityAfterScaled: ScaledInteger;
  quantityScaled: ScaledInteger;
  unitCostScaled: ScaledInteger;
  inventoryValueBeforeMinor: MinorCurrencyInteger;
  inventoryValueAfterMinor: MinorCurrencyInteger;
  inventoryValueChangeMinor: number;
  wacBeforeScaled: ScaledInteger;
  wacAfterScaled: ScaledInteger;
  movementId: string;
  reason: string;
  notes: string | null;
  actorUserId: string;
  auditId: string;
  dependsOnEventId: null;
}

export interface InventoryCountFinalizedPayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  countId: string;
  countNumber: string;
  stockLocationId: string;
  status: 'finalized';
  startedAt: string;
  finalizedAt: string;
  finalizedBy: string;
  auditId: string;
  dependsOnEventId: null;
  lines: Array<{
    countLineId: string;
    ingredientId: string;
    baseUnitId: string;
    systemQuantityScaled: ScaledInteger;
    countedQuantityScaled: ScaledInteger;
    varianceScaled: ScaledInteger;
    movementId: string | null;
    movementUnitCostScaled: ScaledInteger | null;
    inventoryValueChangeMinor: number;
    quantityAfterScaled: ScaledInteger;
    wacAfterScaled: ScaledInteger;
    inventoryValueAfterMinor: MinorCurrencyInteger;
  }>;
  movementReferences: Array<{
    movementId: string;
    stockLocationId: string;
    ingredientId: string;
    quantityDeltaScaled: ScaledInteger;
    unitCostScaled: ScaledInteger;
    sourceType: 'adjustment';
    sourceId: string;
    occurredAt: string;
  }>;
}

export interface OrderVoidedPayloadV2 extends SyncPayloadScope {
  inventoryResults?: CommittedInventoryResultV2[];
  orderNumber: string;
  voidedAt: string;
  voidedBy: string;
  invoiceId: string;
  refunds: Array<{
    id: string;
    paymentId: string;
    amountMinor: MinorCurrencyInteger;
    method: string;
    refundedAt: string;
  }>;
  originalInventoryMovements: Array<Record<string, unknown>>;
  reversalMovements: Array<Record<string, unknown>>;
}

export interface InvoiceIssuedPayloadV2 extends SyncPayloadScope {
  invoiceId: string;
  invoiceNumber: string;
  issuedAt: string;
  totalMinor: MinorCurrencyInteger;
  dependsOnEventId: string;
  order: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  payments: Array<Record<string, unknown>>;
}

export interface TransferBasePayloadV2 extends SyncPayloadScope {
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  transferId: string;
  transferNumber: string;
  sourceLocationId: string;
  destinationLocationId: string;
  transitLocationId: string;
  sourceBranchId: string | null;
  destinationBranchId: string | null;
  status: string;
}

export interface TransferCreatedPayloadV2 extends TransferBasePayloadV2 {
  createdBy: string;
  notes: string | null;
  auditId: string;
  dependsOnEventId: null;
  lines: Array<{
    transferItemId: string;
    ingredientId: string;
    requestedQuantityScaled: ScaledInteger;
    baseUnitId: string;
  }>;
}

export interface TransferStatePayloadV2 extends TransferBasePayloadV2 {
  previousStatus: string;
  changedBy: string;
  auditId: string;
  dependsOnEventId: string;
}

export interface TransferCancelledPayloadV2 extends TransferStatePayloadV2 {
  cancellationReason: string | null;
  dispatched: false;
}

export interface TransferDiscrepancyResolvedPayloadV2 extends TransferBasePayloadV2 {
  discrepancyId: string;
  transferItemId: string;
  ingredientId: string;
  discrepancyType: string;
  quantityScaled: ScaledInteger;
  expectedQuantityScaled: ScaledInteger;
  accountedQuantityScaled: ScaledInteger;
  evidenceReference: string | null;
  resolutionStatus: 'resolved';
  resolutionNotes: string;
  resolvedBy: string;
  resolvedAt: string;
  auditId: string;
  dependsOnEventId: string;
  correctionMovementIds: string[];
}

export interface TransferDispatchPayloadV2 extends TransferBasePayloadV2 {
  approvedEventId: string;
  dispatchedAt: string;
  dispatchedBy: string;
  auditId: string;
  sourceBranchId: string | null;
  destinationBranchId: string | null;
  dependsOnEventId: string;
  lines: Array<{
    transferItemId: string;
    ingredientId: string;
    requestedQuantityScaled: ScaledInteger;
    dispatchedQuantityScaled: ScaledInteger;
    sourceQuantityBeforeScaled: ScaledInteger;
    sourceQuantityAfterScaled: ScaledInteger;
    sourceCostScaled: ScaledInteger;
    dispatchedValueMinor: MinorCurrencyInteger;
    inTransitQuantityScaled: ScaledInteger;
    inTransitValueMinor: MinorCurrencyInteger;
    baseUnitId: string;
  }>;
  movementReferences: Array<{
    movementId: string;
    locationId: string;
    ingredientId: string;
    quantityDeltaScaled: ScaledInteger;
    unitCostScaled: ScaledInteger;
    sourceType: string;
    sourceId: string;
    occurredAt: string;
    syncEventId: string;
  }>;
}

export interface TransferReceiptPayloadV2 extends SyncPayloadScope {
  receiptId: string;
  receiptNumber: string;
  transferId: string;
  transferNumber: string;
  sourceLocationId: string;
  destinationLocationId: string;
  sourceBranchId: string | null;
  destinationBranchId: string | null;
  receivedAt: string;
  receivedBy: string;
  eventId: string;
  idempotencyKey: string;
  auditId: string;
  dependsOnEventId: string;
  previousReceiptEventId: string | null;
  resultingStatus: string;
  isFinalReceipt: boolean;
  lines: Array<{
    receiptItemId: string;
    transferItemId: string;
    ingredientId: string;
    physicallyReceivedQuantityScaled: ScaledInteger;
    usableQuantityScaled: ScaledInteger;
    damagedQuantityScaled: ScaledInteger;
    missingQuantityScaled: ScaledInteger;
    accountedQuantityScaled: ScaledInteger;
    sourceCostScaled: ScaledInteger;
    sourceValueMinor: MinorCurrencyInteger;
    inventoryValueMinor: MinorCurrencyInteger;
    destinationQuantityBeforeScaled: ScaledInteger;
    destinationQuantityAfterScaled: ScaledInteger;
    destinationWacAfterScaled: ScaledInteger;
    destinationInventoryValueAfterMinor: MinorCurrencyInteger;
    notes: string | null;
    discrepancyReason: string | null;
    baseUnitId: string;
  }>;
  discrepancies: Array<{
    id: string;
    transferItemId: string;
    discrepancyType: string;
    quantityScaled: ScaledInteger;
    estimatedCostMinor: MinorCurrencyInteger;
    notes: string | null;
    evidenceReference: string | null;
    status: string;
    reportedBy: string;
    reportedAt: string;
  }>;
  movementReferences: Array<{
    movementId: string;
    locationId: string;
    ingredientId: string;
    quantityDeltaScaled: ScaledInteger;
    unitCostScaled: ScaledInteger;
    sourceType: string;
    sourceId: string;
    occurredAt: string;
    syncEventId: string;
  }>;
}

export interface ProductCreatedPayloadV2 {
  contractVersion: 2;
  organizationId: string;
  branchId: string;
  deviceId: string;
  sourceTransactionId: string;
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  entityType: 'product';
  entityId: string;
  operation: 'created';
  actorUserId: string;
  auditId: string;
  dependsOnEventIds: string[];
  snapshot: {
    id: string;
    code: string;
    name: string;
    productType: string;
    isActive: boolean;
    category: {
      id: string;
      name: string;
      sortOrder: number;
      createdAt: string;
      updatedAt: string;
    } | null;
    variant: {
      id: string;
      code: string;
      name: string;
      priceMinor: MinorCurrencyInteger;
      isActive: boolean;
    };
    createdAt: string;
    updatedAt: string;
  };
}

export interface RecipeStatusUpdatedPayloadV2 {
  contractVersion: 2;
  organizationId: string;
  branchId: string;
  deviceId: string;
  sourceTransactionId: string;
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  entityType: 'recipe';
  entityId: string;
  operation: 'status_updated';
  actorUserId: string;
  auditId: string;
  dependsOnEventIds: string[];
  snapshot: {
    id: string;
    status: 'active' | 'inactive';
    updatedAt: string;
  };
}

export interface BranchSavedPayloadV2 {
  contractVersion: 2;
  organizationId: string;
  branchId: string;
  deviceId: string;
  sourceTransactionId: string;
  eventId: string;
  idempotencyKey: string;
  occurredAt: string;
  entityType: 'branch';
  entityId: string;
  operation: 'created' | 'updated';
  actorUserId: string;
  auditId: string;
  dependsOnEventIds: string[];
  snapshot: {
    id: string;
    code: string;
    name: string;
    timezone: string;
    status: 'active' | 'inactive';
    stockLocationId: string | null;
    createdAt: string;
    updatedAt: string;
  };
}

export type MaterializationReadyPayloadV2 =
  | MasterDataChangePayloadV2
  | ProductCreatedPayloadV2
  | RecipeStatusUpdatedPayloadV2
  | BranchSavedPayloadV2
  | DraftOrderSavedPayloadV2
  | OrderCompletedPayloadV2
  | SaleFinalizedPayloadV2
  | OrderVoidedPayloadV2
  | InvoiceIssuedPayloadV2
  | PurchaseReceiptPayloadV2
  | SupplierSavedPayloadV2
  | PurchaseOrderCreatedPayloadV2
  | PurchaseOrderApprovedPayloadV2
  | SupplierPaymentCreatedPayloadV2
  | SupplierReturnFinalizedPayloadV2
  | InventoryOperationPayloadV2
  | InventoryCountFinalizedPayloadV2
  | TransferDispatchPayloadV2
  | TransferReceiptPayloadV2
  | TransferCreatedPayloadV2
  | TransferStatePayloadV2
  | TransferCancelledPayloadV2
  | TransferDiscrepancyResolvedPayloadV2;
