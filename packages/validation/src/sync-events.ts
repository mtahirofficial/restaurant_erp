import { SYNC_EVENT_TYPES, type SyncEventType } from '@restaurant/types';
export { SYNC_EVENT_TYPES, type SyncEventType };

export type SyncPayloadValidation = {
  valid: boolean;
  error: string | null;
  materializationReady: boolean;
};

const supported = new Set<string>(SYNC_EVENT_TYPES);
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const integer = (value: unknown, minimum = 0): value is number =>
  Number.isSafeInteger(value) && Number(value) >= minimum;
const signedInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Math.abs(Number(value)) <= Number.MAX_SAFE_INTEGER;
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const nullableText = (value: unknown): value is string | null => value === null || text(value);
const nullableUuid = (value: unknown): value is string | null => value === null || uuid(value);
const nullableInteger = (value: unknown): value is number | null =>
  value === null || integer(value);
const array = (value: unknown): value is unknown[] => Array.isArray(value);
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[a-f\d]{32}$|^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
function fields(value: unknown, requirements: Record<string, (item: unknown) => boolean>) {
  if (!object(value)) return 'payload must be an object';
  for (const [key, accepts] of Object.entries(requirements))
    if (!accepts(value[key])) return `payload.${key} is invalid`;
  return null;
}
function every(
  value: unknown,
  validate: (row: unknown) => string | null,
  allowEmpty = false,
): string | null {
  if (!array(value) || (!allowEmpty && value.length === 0)) return 'must be an array';
  for (let index = 0; index < value.length; index++) {
    const error = validate(value[index]);
    if (error) return `[${index}] ${error}`;
  }
  return null;
}

function validateInventoryResults(
  payload: Record<string, unknown>,
  eventType: string,
): string | null {
  if (payload.inventoryResults === undefined) return null; // Older v2 remains transportable.
  const error = every(
    payload.inventoryResults,
    (row) =>
      fields(row, {
        movementId: uuid,
        stockLocationId: uuid,
        ingredientId: uuid,
        quantityAfterScaled: integer,
        wacAfterScaled: integer,
        inventoryValueAfterMinor: integer,
      }),
    true,
  );
  if (error) return `inventoryResults ${error}`;
  const results = payload.inventoryResults as Array<Record<string, unknown>>;
  const movements = (
    eventType === 'order.finalized'
      ? payload.inventoryMovements
      : eventType === 'order.voided'
        ? payload.reversalMovements
        : payload.lines
  ) as Array<Record<string, unknown>>;
  if (
    !Array.isArray(movements) ||
    results.length !== movements.length ||
    new Set(results.map((row) => row.movementId)).size !== results.length
  )
    return 'inventoryResults must identify every committed movement once';
  for (const movement of movements) {
    const result = results.find((row) => row.movementId === movement.movementId);
    if (
      !result ||
      result.ingredientId !== movement.ingredientId ||
      result.stockLocationId !==
        (eventType === 'purchase.received' ? payload.stockLocationId : movement.stockLocationId)
    )
      return 'inventoryResults do not match the committed movements';
  }
  return null;
}
function validateSale(payload: Record<string, unknown>): string | null {
  const scope = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    finalizedAt: text,
    orderNumber: text,
    orderType: (x) => ['dine_in', 'takeaway', 'delivery'].includes(String(x)),
    subtotalMinor: integer,
    discountMinor: integer,
    taxMinor: integer,
    deliveryFeeMinor: integer,
    totalMinor: integer,
    serviceChargeMinor: integer,
    currencyCode: text,
    items: array,
    payments: array,
    recipeSnapshots: array,
    inventoryMovements: array,
    invoice: object,
  });
  if (scope) return scope;
  for (const [name, value, validate] of [
    [
      'items',
      payload.items,
      (item: unknown) =>
        fields(item, {
          id: uuid,
          productVariantId: uuid,
          skuSnapshot: nullableText,
          productNameSnapshot: text,
          variantNameSnapshot: text,
          quantity: integer,
          unitPriceMinor: integer,
          lineTotalMinor: integer,
          discountMinor: integer,
          taxMinor: integer,
          taxRateBasisPoints: integer,
          modifiers: array,
        }),
    ],
    [
      'payments',
      payload.payments,
      (item: unknown) =>
        fields(item, {
          id: uuid,
          amountMinor: (x) => integer(x, 1),
          method: text,
          status: text,
          tenderedMinor: integer,
          changeMinor: integer,
        }),
    ],
    [
      'recipeSnapshots',
      payload.recipeSnapshots,
      (item: unknown) =>
        fields(item, {
          id: uuid,
          orderItemId: uuid,
          recipeId: uuid,
          recipeVersion: (x) => integer(x, 1),
          ingredientId: uuid,
          quantityScaled: (x) => integer(x, 1),
          unitCostScaled: integer,
          unitCode: text,
          unitName: text,
        }),
    ],
    [
      'inventoryMovements',
      payload.inventoryMovements,
      (item: unknown) =>
        fields(item, {
          movementId: uuid,
          stockLocationId: uuid,
          ingredientId: uuid,
          quantityDeltaScaled: (x) => integer(x, -Number.MAX_SAFE_INTEGER) && Number(x) < 0,
          unitCostScaled: integer,
          sourceType: (x) => x === 'sale',
          sourceId: uuid,
          occurredAt: text,
        }),
    ],
  ] as const) {
    const error = every(
      value,
      validate,
      name === 'recipeSnapshots' || name === 'inventoryMovements',
    );
    if (error) return `payload.${name} ${error}`;
  }
  const invoice = payload.invoice as Record<string, unknown>;
  if (
    !uuid(invoice.id) ||
    !text(invoice.invoiceNumber) ||
    !integer(invoice.totalMinor) ||
    !text(invoice.issuedAt)
  )
    return 'payload.invoice is incomplete';
  const movements = payload.inventoryMovements as Array<Record<string, unknown>>;
  if (movements.some((movement) => movement.sourceId !== payload.sourceTransactionId))
    return 'sale movement source references must identify the finalized order';
  const payments = payload.payments as Array<Record<string, unknown>>;
  if (
    payments.reduce((total, payment) => total + Number(payment.amountMinor), 0) !==
    payload.totalMinor
  )
    return 'payment amounts must equal the committed order total';
  return null;
}
function validatePurchaseReceipt(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    receiptId: uuid,
    receiptAt: text,
    supplierId: uuid,
    purchaseOrderId: nullableText,
    stockLocationId: uuid,
    invoiceNumber: text,
    currencyCode: text,
    discountMinor: integer,
    taxMinor: integer,
    additionalChargesMinor: integer,
    totalMinor: integer,
  });
  if (error) return error;
  return every(payload.lines, (line) =>
    fields(line, {
      id: uuid,
      movementId: uuid,
      ingredientId: uuid,
      receivedQuantityScaled: (x) => integer(x, 1),
      baseUnitId: uuid,
      purchaseQuantityScaled: (x) => integer(x, 1),
      purchaseUnitId: nullableUuid,
      conversionFactorScaled: (x) => integer(x, 1),
      purchaseUnitPriceMinor: nullableInteger,
      lineDiscountMinor: nullableInteger,
      netLineMinor: nullableInteger,
      landedCostMinor: integer,
      unitCostScaled: integer,
      movementQuantityDeltaScaled: (x) => integer(x, 1),
      movementUnitCostScaled: integer,
    }),
  );
}

function validateEventIdentity(
  payload: Record<string, unknown>,
  aggregate: unknown,
): string | null {
  if (payload.eventId !== payload.idempotencyKey || payload.sourceTransactionId !== aggregate)
    return 'event identity must match its idempotency and source transaction IDs';
  return null;
}

function validateSupplierSaved(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    supplierId: uuid,
    changeType: (x) => x === 'created' || x === 'updated',
    code: text,
    name: text,
    status: text,
    category: nullableText,
    contactPerson: nullableText,
    phone: nullableText,
    email: nullableText,
    address: nullableText,
    taxRegistration: nullableText,
    notes: nullableText,
    paymentTermsDays: (x) => integer(x, 0),
    actorUserId: uuid,
    auditId: uuid,
  });
  return error ?? validateEventIdentity(payload, payload.supplierId);
}

function validatePurchaseOrderCreated(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    purchaseOrderId: uuid,
    orderNumber: text,
    supplierId: uuid,
    stockLocationId: uuid,
    expectedAt: nullableText,
    notes: nullableText,
    status: (x) => x === 'draft',
    currencyCode: text,
    createdBy: uuid,
    auditId: uuid,
    dependsOnEventId: (x) => x === null,
    lines: array,
  });
  if (error) return error;
  const identityError = validateEventIdentity(payload, payload.purchaseOrderId);
  if (identityError) return identityError;
  return every(payload.lines, (line) =>
    fields(line, {
      id: uuid,
      ingredientId: uuid,
      baseUnitId: uuid,
      orderedQuantityScaled: (x) => integer(x, 1),
      purchaseQuantityScaled: (x) => integer(x, 1),
      purchaseUnitId: nullableUuid,
      conversionFactorScaled: (x) => integer(x, 1),
      unitCostScaled: integer,
    }),
  );
}

function validatePurchaseOrderApproved(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    purchaseOrderId: uuid,
    orderNumber: text,
    supplierId: uuid,
    stockLocationId: uuid,
    previousStatus: (x) => x === 'draft',
    status: (x) => x === 'approved',
    approvedBy: uuid,
    auditId: uuid,
    dependsOnEventId: uuid,
  });
  return error ?? validateEventIdentity(payload, payload.purchaseOrderId);
}

function validateSupplierPayment(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    paymentId: uuid,
    supplierId: uuid,
    purchaseInvoiceId: nullableUuid,
    amountMinor: (x) => integer(x, 1),
    currencyCode: text,
    method: (x) => ['cash', 'bank_transfer', 'card', 'other'].includes(String(x)),
    paidAt: text,
    reference: nullableText,
    notes: nullableText,
    allocations: array,
    actorUserId: uuid,
    auditId: uuid,
    dependsOnEventId: nullableUuid,
  });
  if (error) return error;
  const identityError = validateEventIdentity(payload, payload.paymentId);
  if (identityError) return identityError;
  const allocationError = every(payload.allocations, (allocation) =>
    fields(allocation, { purchaseInvoiceId: uuid, amountMinor: (x) => integer(x, 1) }),
  );
  if (allocationError) return allocationError;
  const allocations = payload.allocations as Array<Record<string, unknown>>;
  const allocated = allocations.reduce((sum, x) => sum + BigInt(x.amountMinor as number), 0n);
  if (allocated > BigInt(payload.amountMinor as number))
    return 'payment allocations exceed payment amount';
  if (payload.purchaseInvoiceId === null && allocations.length !== 0)
    return 'unlinked payment cannot contain invoice allocations';
  if (
    payload.purchaseInvoiceId !== null &&
    allocations.some((x) => x.purchaseInvoiceId !== payload.purchaseInvoiceId)
  )
    return 'payment allocation must match its linked invoice';
  return null;
}

function validateSupplierReturn(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    returnId: uuid,
    returnNumber: text,
    supplierId: uuid,
    purchaseInvoiceId: uuid,
    invoiceNumber: text,
    purchaseOrderId: nullableUuid,
    stockLocationId: uuid,
    currencyCode: text,
    status: (x) => x === 'finalized',
    reason: text,
    notes: nullableText,
    creditMinor: integer,
    createdBy: uuid,
    auditId: uuid,
    dependsOnEventId: nullableUuid,
    lines: array,
  });
  if (error) return error;
  const identityError = validateEventIdentity(payload, payload.returnId);
  if (identityError) return identityError;
  const lineError = every(payload.lines, (line) =>
    fields(line, {
      id: uuid,
      purchaseInvoiceItemId: uuid,
      ingredientId: uuid,
      baseUnitId: uuid,
      returnedQuantityScaled: (x) => integer(x, 1),
      purchaseQuantityScaled: (x) => integer(x, 1),
      purchaseUnitId: nullableUuid,
      conversionFactorScaled: (x) => integer(x, 1),
      sourcePurchaseUnitPriceMinor: nullableInteger,
      sourceLineDiscountMinor: nullableInteger,
      sourceLandedCostMinor: integer,
      historicalUnitCostScaled: integer,
      lineCreditMinor: integer,
      movementId: uuid,
      movementQuantityDeltaScaled: (x) => signedInteger(x) && Number(x) < 0,
      movementUnitCostScaled: integer,
      quantityBeforeScaled: integer,
      quantityAfterScaled: integer,
      inventoryValueBeforeMinor: integer,
      inventoryValueAfterMinor: integer,
      inventoryValueChangeMinor: signedInteger,
    }),
  );
  if (lineError) return lineError;
  const lines = payload.lines as Array<Record<string, unknown>>;
  if (
    lines.some(
      (line) =>
        BigInt(line.quantityBeforeScaled as number) +
          BigInt(line.movementQuantityDeltaScaled as number) !==
        BigInt(line.quantityAfterScaled as number),
    )
  )
    return 'return inventory quantities are inconsistent';
  if (
    lines.some(
      (line) =>
        BigInt(line.inventoryValueAfterMinor as number) -
          BigInt(line.inventoryValueBeforeMinor as number) !==
        BigInt(line.inventoryValueChangeMinor as number),
    )
  )
    return 'return inventory value change is inconsistent';
  if (new Set(lines.map((line) => line.movementId)).size !== lines.length)
    return 'return movement references must be unique';
  const credit = lines.reduce((sum, line) => sum + BigInt(line.lineCreditMinor as number), 0n);
  if (credit !== BigInt(payload.creditMinor as number))
    return 'return line credits do not match return total';
  return null;
}
function validateInventoryOperation(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: text,
    occurredAt: text,
    operationId: uuid,
    operationType: (x) => x === 'adjustment' || x === 'wastage',
    stockLocationId: uuid,
    ingredientId: uuid,
    baseUnitId: uuid,
    direction: (x) => x === 'increase' || x === 'decrease',
    quantityBeforeScaled: integer,
    requestedQuantityDeltaScaled: signedInteger,
    quantityDeltaScaled: signedInteger,
    quantityAfterScaled: integer,
    quantityScaled: (x) => integer(x, 1),
    unitCostScaled: integer,
    inventoryValueBeforeMinor: integer,
    inventoryValueAfterMinor: integer,
    inventoryValueChangeMinor: signedInteger,
    wacBeforeScaled: integer,
    wacAfterScaled: integer,
    movementId: uuid,
    reason: text,
    notes: nullableText,
    actorUserId: uuid,
    auditId: uuid,
    dependsOnEventId: (x) => x === null,
  });
  if (error) return error;
  if (payload.sourceTransactionId !== payload.operationId)
    return 'source transaction must match operation ID';
  if (payload.eventId !== payload.idempotencyKey || payload.eventId !== payload.operationId)
    return 'inventory operation event identity must match its stable operation ID';
  if (
    BigInt(payload.quantityBeforeScaled as number) +
      BigInt(payload.quantityDeltaScaled as number) !==
    BigInt(payload.quantityAfterScaled as number)
  )
    return 'before, delta, and after quantities are inconsistent';
  if (payload.requestedQuantityDeltaScaled !== payload.quantityDeltaScaled)
    return 'committed quantity delta must match requested delta';
  if (
    BigInt(payload.inventoryValueAfterMinor as number) -
      BigInt(payload.inventoryValueBeforeMinor as number) !==
    BigInt(payload.inventoryValueChangeMinor as number)
  )
    return 'inventory value change is inconsistent';
  if (
    payload.operationType === 'wastage' &&
    (payload.direction !== 'decrease' || Number(payload.quantityDeltaScaled) >= 0)
  )
    return 'wastage must decrease stock';
  if (payload.direction === 'increase' && Number(payload.quantityDeltaScaled) <= 0)
    return 'increase must have a positive committed delta';
  if (payload.direction === 'decrease' && Number(payload.quantityDeltaScaled) >= 0)
    return 'decrease must have a negative committed delta';
  return null;
}
function validateInventoryCountFinalized(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: text,
    occurredAt: text,
    countId: uuid,
    countNumber: text,
    stockLocationId: uuid,
    status: (x) => x === 'finalized',
    startedAt: text,
    finalizedAt: text,
    finalizedBy: uuid,
    auditId: uuid,
    dependsOnEventId: (x) => x === null,
    lines: array,
    movementReferences: array,
  });
  if (error) return error;
  if (payload.sourceTransactionId !== payload.countId)
    return 'source transaction must match count ID';
  if (payload.eventId !== payload.idempotencyKey || payload.eventId !== payload.countId)
    return 'count event identity must match its stable count ID';
  const lineError = every(payload.lines, (line) =>
    fields(line, {
      countLineId: uuid,
      ingredientId: uuid,
      baseUnitId: uuid,
      systemQuantityScaled: integer,
      countedQuantityScaled: integer,
      varianceScaled: signedInteger,
      movementId: nullableUuid,
      movementUnitCostScaled: nullableInteger,
      inventoryValueChangeMinor: signedInteger,
      quantityAfterScaled: integer,
      wacAfterScaled: integer,
      inventoryValueAfterMinor: integer,
    }),
  );
  if (lineError) return `payload.lines ${lineError}`;
  const lines = payload.lines as Array<Record<string, unknown>>;
  if (
    lines.some(
      (line) =>
        BigInt(line.countedQuantityScaled as number) -
          BigInt(line.systemQuantityScaled as number) !==
        BigInt(line.varianceScaled as number),
    )
  )
    return 'count variance must equal counted quantity minus system quantity';
  if (lines.some((line) => (Number(line.varianceScaled) === 0) !== (line.movementId === null)))
    return 'count movement must exist exactly when a nonzero variance was committed';
  const movementError = every(
    payload.movementReferences,
    (movement) =>
      fields(movement, {
        movementId: uuid,
        stockLocationId: uuid,
        ingredientId: uuid,
        quantityDeltaScaled: (x) => signedInteger(x) && Number(x) !== 0,
        unitCostScaled: integer,
        sourceType: (x) => x === 'adjustment',
        sourceId: uuid,
        occurredAt: text,
      }),
    true,
  );
  if (movementError) return `payload.movementReferences ${movementError}`;
  const movements = payload.movementReferences as Array<Record<string, unknown>>;
  const expected = lines.filter((line) => line.movementId !== null);
  if (movements.length !== expected.length)
    return 'count movement references must match nonzero variance lines';
  for (const line of expected) {
    const movement = movements.find((item) => item.movementId === line.movementId);
    if (
      !movement ||
      movement.ingredientId !== line.ingredientId ||
      movement.stockLocationId !== payload.stockLocationId ||
      movement.quantityDeltaScaled !== line.varianceScaled ||
      movement.unitCostScaled !== line.movementUnitCostScaled
    )
      return 'count movement reference does not match its committed variance line';
  }
  return null;
}
function validateOrderVoided(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    orderNumber: text,
    voidedAt: text,
    voidedBy: uuid,
    invoiceId: uuid,
    refunds: array,
    originalInventoryMovements: array,
    reversalMovements: array,
  });
  if (error) return error;
  const refundError = every(payload.refunds, (refund) =>
    fields(refund, {
      id: uuid,
      paymentId: uuid,
      amountMinor: (x) => integer(x, 1),
      method: text,
      refundedAt: text,
    }),
  );
  if (refundError) return `payload.refunds ${refundError}`;
  return null;
}
function validateInvoiceIssued(payload: Record<string, unknown>): string | null {
  return fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    invoiceId: uuid,
    invoiceNumber: text,
    issuedAt: text,
    totalMinor: integer,
    dependsOnEventId: uuid,
    order: object,
    items: array,
    payments: array,
  });
}
function validateTransferDispatch(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: text,
    occurredAt: text,
    transferId: uuid,
    transferNumber: text,
    transitLocationId: uuid,
    sourceLocationId: uuid,
    destinationLocationId: uuid,
    approvedEventId: uuid,
    sourceBranchId: nullableUuid,
    destinationBranchId: nullableUuid,
    dispatchedAt: text,
    dispatchedBy: uuid,
    auditId: uuid,
    dependsOnEventId: uuid,
    lines: array,
    movementReferences: array,
  });
  if (error) return error;
  if (payload.sourceLocationId === payload.destinationLocationId)
    return 'source and destination must differ';
  const lines = every(payload.lines, (line) =>
    fields(line, {
      transferItemId: uuid,
      ingredientId: uuid,
      requestedQuantityScaled: (x) => integer(x, 1),
      dispatchedQuantityScaled: (x) => integer(x, 1),
      sourceQuantityBeforeScaled: integer,
      sourceQuantityAfterScaled: integer,
      sourceCostScaled: (x) => integer(x, 0),
      dispatchedValueMinor: integer,
      inTransitQuantityScaled: (x) => integer(x, 1),
      inTransitValueMinor: integer,
      baseUnitId: uuid,
    }),
  );
  if (lines) return `payload.lines ${lines}`;
  return every(payload.movementReferences, (movement) =>
    fields(movement, {
      movementId: uuid,
      locationId: uuid,
      ingredientId: uuid,
      quantityDeltaScaled: (x) => integer(x, -Number.MAX_SAFE_INTEGER) && Number(x) !== 0,
      unitCostScaled: integer,
      sourceType: (x) => x === 'transfer_dispatch',
      sourceId: uuid,
      occurredAt: text,
      syncEventId: uuid,
    }),
  );
}
function validateTransferReceipt(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: text,
    occurredAt: text,
    receiptId: uuid,
    receiptNumber: text,
    transferId: uuid,
    transferNumber: text,
    sourceLocationId: uuid,
    destinationLocationId: uuid,
    sourceBranchId: nullableUuid,
    destinationBranchId: nullableUuid,
    receivedAt: text,
    receivedBy: uuid,
    auditId: uuid,
    dependsOnEventId: uuid,
    previousReceiptEventId: nullableUuid,
    resultingStatus: text,
    isFinalReceipt: (x) => typeof x === 'boolean',
    lines: array,
    discrepancies: array,
    movementReferences: array,
  });
  if (error) return error;
  const lines = every(payload.lines, (line) =>
    fields(line, {
      receiptItemId: uuid,
      transferItemId: uuid,
      ingredientId: uuid,
      physicallyReceivedQuantityScaled: integer,
      usableQuantityScaled: integer,
      damagedQuantityScaled: integer,
      missingQuantityScaled: integer,
      accountedQuantityScaled: integer,
      sourceCostScaled: (x) => integer(x, 0),
      sourceValueMinor: integer,
      inventoryValueMinor: integer,
      destinationQuantityBeforeScaled: integer,
      destinationQuantityAfterScaled: integer,
      destinationWacAfterScaled: (x) => integer(x, 0),
      destinationInventoryValueAfterMinor: integer,
      notes: nullableText,
      discrepancyReason: nullableText,
      baseUnitId: uuid,
    }),
  );
  if (lines) return `payload.lines ${lines}`;
  const receiptLines = payload.lines as Array<Record<string, unknown>>;
  if (
    receiptLines.some(
      (line) =>
        Number(line.usableQuantityScaled) + Number(line.damagedQuantityScaled) !==
          line.physicallyReceivedQuantityScaled ||
        Number(line.physicallyReceivedQuantityScaled) + Number(line.missingQuantityScaled) !==
          line.accountedQuantityScaled,
    )
  )
    return 'receipt quantity totals are inconsistent';
  const discrepancyError = every(
    payload.discrepancies,
    (row) =>
      fields(row, {
        id: uuid,
        transferItemId: uuid,
        discrepancyType: text,
        quantityScaled: (x) => integer(x, 1),
        estimatedCostMinor: integer,
        notes: nullableText,
        evidenceReference: nullableText,
        status: text,
        reportedBy: uuid,
        reportedAt: text,
      }),
    true,
  );
  if (discrepancyError) return `payload.discrepancies ${discrepancyError}`;
  return every(
    payload.movementReferences,
    (movement) =>
      fields(movement, {
        movementId: uuid,
        locationId: uuid,
        ingredientId: uuid,
        quantityDeltaScaled: (x) => integer(x, -Number.MAX_SAFE_INTEGER) && Number(x) !== 0,
        unitCostScaled: (x) => integer(x, 0),
        sourceType: (x) => x === 'transfer_receipt',
        sourceId: uuid,
        occurredAt: text,
        syncEventId: uuid,
      }),
    true,
  );
}

function validateTransferLifecycle(
  payload: Record<string, unknown>,
  eventType: string,
): string | null {
  const common = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: text,
    occurredAt: text,
    transferId: uuid,
    transferNumber: text,
    sourceLocationId: uuid,
    destinationLocationId: uuid,
    transitLocationId: uuid,
    sourceBranchId: nullableUuid,
    destinationBranchId: nullableUuid,
    status: text,
  });
  if (common) return common;
  if (payload.sourceLocationId === payload.destinationLocationId)
    return 'source and destination must differ';
  if (eventType === 'transfer.created') {
    const error = fields(payload, {
      createdBy: uuid,
      notes: nullableText,
      auditId: uuid,
      dependsOnEventId: (x) => x === null,
      lines: array,
    });
    if (error) return error;
    return every(payload.lines, (line) =>
      fields(line, {
        transferItemId: uuid,
        ingredientId: uuid,
        requestedQuantityScaled: (x) => integer(x, 1),
        baseUnitId: uuid,
      }),
    );
  }
  if (eventType === 'transfer.discrepancy.resolved') {
    const error = fields(payload, {
      discrepancyId: uuid,
      transferItemId: uuid,
      ingredientId: uuid,
      discrepancyType: text,
      quantityScaled: (x) => integer(x, 1),
      expectedQuantityScaled: integer,
      accountedQuantityScaled: integer,
      evidenceReference: nullableText,
      resolutionStatus: (x) => x === 'resolved',
      resolutionNotes: text,
      resolvedBy: uuid,
      resolvedAt: text,
      auditId: uuid,
      dependsOnEventId: uuid,
      correctionMovementIds: array,
    });
    if (error) return error;
    return every(
      payload.correctionMovementIds,
      (item) => (uuid(item) ? null : 'must be a UUID'),
      true,
    );
  }
  const error = fields(payload, {
    previousStatus: text,
    changedBy: uuid,
    auditId: uuid,
    dependsOnEventId: uuid,
  });
  if (error) return error;
  if (
    eventType === 'transfer.cancelled' &&
    (payload.dispatched !== false || !('cancellationReason' in payload))
  )
    return 'cancellation must be pre-dispatch and include its reason';
  return null;
}

function containsForbiddenPrintField(value: unknown): boolean {
  if (!object(value) && !Array.isArray(value)) return false;
  if (Array.isArray(value)) return value.some(containsForbiddenPrintField);
  return Object.entries(value).some(
    ([key, child]) =>
      ['printername', 'address', 'password', 'token', 'secret', 'credential'].includes(
        key.toLowerCase(),
      ) || containsForbiddenPrintField(child),
  );
}

function validatePrintOperation(
  payload: Record<string, unknown>,
  eventType: string,
): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    printJobId: uuid,
    printAttemptId: nullableUuid,
    printType: (x) => x === 'kitchen_item' || x === 'customer_invoice',
    operation: (x) =>
      [
        'requested',
        'retry_requested',
        'reprint_requested',
        'submitted_to_os',
        'submission_failed',
        'cancelled',
      ].includes(String(x)),
    attemptNumber: integer,
    previousPrintJobId: nullableUuid,
    previousAttemptId: nullableUuid,
    reprintReason: nullableText,
    jobStatus: (x) => ['pending', 'submitted', 'failed', 'cancelled'].includes(String(x)),
    attemptStatus: (x) => x === null || ['submitted', 'failed', 'cancelled'].includes(String(x)),
    physicalOutputConfirmed: (x) => x === false,
    printerSnapshot: object,
    orderId: uuid,
    orderNumber: text,
    orderItemId: nullableUuid,
    itemSnapshot: (x) => x === null || object(x),
    invoiceId: nullableUuid,
    invoiceNumber: nullableText,
    invoiceSnapshot: (x) => x === null || object(x),
    errorCode: (x) =>
      x === null || ['printer_unavailable', 'os_submission_failed', 'unknown'].includes(String(x)),
    errorDetails: nullableText,
    actorUserId: uuid,
    auditId: uuid,
    dependencyEventIds: array,
  });
  if (error) return error;
  const printerError = fields(payload.printerSnapshot, {
    printerId: uuid,
    label: text,
    connectionType: text,
    printerRole: text,
    paperWidthMm: (x) => x === 58 || x === 80,
  });
  if (printerError) return `printerSnapshot ${printerError}`;
  if (containsForbiddenPrintField(payload))
    return 'printer or credential secret fields are forbidden';
  const dependencyError = every(
    payload.dependencyEventIds,
    (item) => (uuid(item) ? null : 'must be a UUID'),
    true,
  );
  if (dependencyError) return 'dependencyEventIds must contain UUIDs';
  const kitchen = eventType.startsWith('printing.kitchen.');
  if (kitchen !== (payload.printType === 'kitchen_item'))
    return 'event type and print type disagree';
  if (kitchen) {
    if (!uuid(payload.orderItemId) || !object(payload.itemSnapshot))
      return 'kitchen print event must identify exactly one item snapshot';
    if (
      payload.invoiceId !== null ||
      payload.invoiceNumber !== null ||
      payload.invoiceSnapshot !== null
    )
      return 'kitchen print event cannot contain invoice snapshot';
    if (payload.itemSnapshot.orderItemId !== payload.orderItemId)
      return 'item snapshot identity does not match orderItemId';
  } else {
    if (
      !uuid(payload.invoiceId) ||
      !text(payload.invoiceNumber) ||
      !object(payload.invoiceSnapshot)
    )
      return 'invoice print event must include immutable invoice snapshot';
    if (payload.orderItemId !== null || payload.itemSnapshot !== null)
      return 'invoice print event cannot contain kitchen item snapshot';
    if (payload.invoiceSnapshot.invoiceNumber !== payload.invoiceNumber)
      return 'invoice snapshot number does not match invoiceNumber';
  }
  const queued = eventType.endsWith('.queued');
  if (queued) {
    if (
      payload.printAttemptId !== null ||
      payload.attemptStatus !== null ||
      payload.attemptNumber !== 0 ||
      payload.jobStatus !== 'pending'
    )
      return 'queued print event cannot contain an attempt and must remain pending';
    if (!['requested', 'retry_requested', 'reprint_requested'].includes(String(payload.operation)))
      return 'queued print operation is invalid';
  } else {
    if (!uuid(payload.printAttemptId) || !integer(payload.attemptNumber, 1))
      return 'print attempt identity and number are required';
    const expected = eventType.endsWith('.submitted')
      ? 'submitted'
      : eventType.endsWith('.failed')
        ? 'failed'
        : eventType.endsWith('.cancelled')
          ? 'cancelled'
          : null;
    if (!expected || payload.attemptStatus !== expected || payload.jobStatus !== expected)
      return 'print attempt status does not match event type';
    const operation =
      expected === 'submitted'
        ? 'submitted_to_os'
        : expected === 'failed'
          ? 'submission_failed'
          : 'cancelled';
    if (payload.operation !== operation) return 'print operation does not match attempt outcome';
    if (expected === 'failed' && (!text(payload.errorCode) || !text(payload.errorDetails)))
      return 'failed print submission requires classified sanitized error';
  }
  if ((payload.previousPrintJobId === null) !== (payload.reprintReason === null))
    return 'reprint job and reason must be supplied together';
  return null;
}

function validatePrinterConfigured(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    printerId: uuid,
    label: text,
    printerRole: (x) => ['kitchen', 'invoice', 'both'].includes(String(x)),
    paperWidthMm: (x) => x === 58 || x === 80,
    isDefault: (x) => typeof x === 'boolean',
    status: (x) => x === 'active' || x === 'inactive',
    actorUserId: uuid,
    auditId: uuid,
  });
  return (
    error ??
    (containsForbiddenPrintField(payload)
      ? 'printer name or credential fields are forbidden'
      : null)
  );
}

function validateMasterDataChange(
  payload: Record<string, unknown>,
  eventType: string,
): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    entityId: uuid,
    actorUserId: uuid,
    auditId: uuid,
    dependsOnEventIds: array,
    snapshot: object,
  });
  if (error) return error;
  if (!(payload.dependsOnEventIds as unknown[]).every(uuid)) return 'dependency IDs must be UUIDs';
  if (payload.sourceTransactionId !== payload.entityId)
    return 'source transaction must match master-data aggregate';
  if (eventType.startsWith('customer.')) {
    const operation = eventType === 'customer.create' ? 'created' : 'updated';
    if (payload.entityType !== 'customer' || payload.operation !== operation)
      return 'customer event identity does not match its operation';
    return fields(payload.snapshot, {
      id: uuid,
      code: text,
      name: text,
      phone: nullableText,
      email: nullableText,
      createdAt: text,
      updatedAt: text,
    });
  }
  if (eventType.startsWith('ingredient.')) {
    if (
      payload.entityType !== 'ingredient' ||
      !['created', 'updated', 'activated', 'deactivated'].includes(String(payload.operation))
    )
      return 'ingredient event identity does not match its operation';
    const snapshotError = fields(payload.snapshot, {
      id: uuid,
      code: text,
      name: text,
      baseUnitId: uuid,
      purchaseUnitId: nullableUuid,
      description: nullableText,
      minimumStockScaled: integer,
      reorderLevelScaled: integer,
      active: (x) => typeof x === 'boolean',
      createdAt: text,
      updatedAt: text,
    });
    if (snapshotError) return snapshotError;
    const active = (payload.snapshot as Record<string, unknown>).active;
    if (
      (payload.operation === 'activated' && active !== true) ||
      (payload.operation === 'deactivated' && active !== false)
    )
      return 'ingredient activation operation does not match persisted status';
    if (eventType === 'ingredient.created' && payload.operation !== 'created')
      return 'ingredient creation event has an invalid operation';
    if (eventType === 'ingredient.updated' && payload.operation === 'created')
      return 'ingredient update event cannot describe creation';
    return null;
  }
  if (eventType === 'recipe.version.created') {
    if (payload.entityType !== 'recipe' || payload.operation !== 'version_created')
      return 'recipe event identity does not match version creation';
    const snap = payload.snapshot;
    if (
      fields(snap, {
        id: uuid,
        productVariantId: uuid,
        version: (x) => integer(x, 1),
        status: (x) => x === 'active' || x === 'inactive',
        yieldQuantityScaled: integer,
        effectiveAt: text,
        items: array,
      })
    )
      return 'recipe snapshot is incomplete';
    return every((snap as Record<string, unknown>).items, (item) =>
      fields(item, {
        id: uuid,
        ingredientId: uuid,
        baseUnitId: uuid,
        quantityScaled: (x) => integer(x, 1),
      }),
    );
  }
  if (eventType === 'unit_conversion.updated') {
    if (payload.entityType !== 'unit_conversion' || payload.operation !== 'updated')
      return 'unit conversion event identity does not match update';
    return every(
      payload.snapshot && (payload.snapshot as Record<string, unknown>).conversions,
      (row) =>
        fields(row, {
          id: uuid,
          fromUnitId: uuid,
          toUnitId: uuid,
          factorScaled: (x) => integer(x, 1),
        }),
    );
  }
  return 'unsupported master-data event';
}

function validateDraftOrder(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    orderId: uuid,
    orderNumber: text,
    operation: (x) => x === 'created' || x === 'updated',
    status: (x) => x === 'draft',
    actorUserId: uuid,
    auditId: uuid,
    dependsOnEventIds: array,
    snapshot: object,
  });
  if (error) return error;
  if (
    payload.sourceTransactionId !== payload.orderId ||
    !(payload.dependsOnEventIds as unknown[]).every(uuid)
  )
    return 'draft order identity or dependency is invalid';
  const snapshot = payload.snapshot as Record<string, unknown>;
  if (snapshot.id !== payload.orderId || snapshot.status !== 'draft')
    return 'draft snapshot identity is invalid';
  return every(snapshot.items, (item) =>
    fields(item, {
      id: uuid,
      productVariantId: uuid,
      productNameSnapshot: text,
      variantNameSnapshot: text,
      quantity: (x) => integer(x, 1),
      unitPriceMinor: integer,
      lineTotalMinor: integer,
      modifiers: array,
    }),
  );
}

function validateOrderCompleted(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    orderId: uuid,
    orderNumber: text,
    previousStatus: (x) => x === 'finalized',
    status: (x) => x === 'completed',
    actorUserId: uuid,
    auditId: uuid,
    dependsOnEventId: uuid,
  });
  return (
    error ?? (payload.sourceTransactionId !== payload.orderId ? 'order identity mismatch' : null)
  );
}

export function isSupportedSyncEventType(value: unknown): value is SyncEventType {
  return typeof value === 'string' && supported.has(value);
}

/** v1 is a frozen legacy envelope contract; v2 is strict and materialization-oriented. */
function validateProductCreated(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    entityType: (x) => x === 'product',
    entityId: uuid,
    operation: (x) => x === 'created',
    actorUserId: uuid,
    auditId: uuid,
    dependsOnEventIds: array,
    snapshot: object,
  });
  if (error) return error;
  const depError = every(
    payload.dependsOnEventIds,
    (x) => (uuid(x) ? null : 'must be a UUID'),
    true,
  );
  if (depError) return `dependsOnEventIds ${depError}`;
  const s = payload.snapshot as Record<string, unknown>;
  const snapError = fields(s, {
    id: uuid,
    code: text,
    name: text,
    productType: text,
    isActive: isBoolean,
    category: (x) => x === null || object(x),
    variant: object,
    createdAt: text,
    updatedAt: text,
  });
  if (snapError) return `snapshot ${snapError}`;
  if (s.category !== null) {
    const catError = fields(s.category, {
      id: uuid,
      name: text,
      sortOrder: (x) => integer(x, 0),
      createdAt: text,
      updatedAt: text,
    });
    if (catError) return `snapshot.category ${catError}`;
  }
  const varError = fields(s.variant, {
    id: uuid,
    code: text,
    name: text,
    priceMinor: (x) => integer(x, 0),
    isActive: isBoolean,
  });
  if (varError) return `snapshot.variant ${varError}`;
  if (s.id !== payload.entityId || payload.sourceTransactionId !== payload.entityId)
    return 'product snapshot identity mismatch';
  return null;
}

function validateRecipeStatusUpdated(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    entityType: (x) => x === 'recipe',
    entityId: uuid,
    operation: (x) => x === 'status_updated',
    actorUserId: uuid,
    auditId: uuid,
    dependsOnEventIds: array,
    snapshot: object,
  });
  if (error) return error;
  const depError = every(
    payload.dependsOnEventIds,
    (x) => (uuid(x) ? null : 'must be a UUID'),
    true,
  );
  if (depError) return `dependsOnEventIds ${depError}`;
  const s = payload.snapshot as Record<string, unknown>;
  const snapError = fields(s, {
    id: uuid,
    status: (x) => x === 'active' || x === 'inactive',
    updatedAt: text,
  });
  if (snapError) return `snapshot ${snapError}`;
  if (s.id !== payload.entityId || payload.sourceTransactionId !== payload.entityId)
    return 'recipe snapshot identity mismatch';
  return null;
}

function validateBranchSaved(payload: Record<string, unknown>): string | null {
  const error = fields(payload, {
    contractVersion: (x) => x === 2,
    organizationId: uuid,
    branchId: uuid,
    deviceId: uuid,
    sourceTransactionId: uuid,
    eventId: uuid,
    idempotencyKey: uuid,
    occurredAt: text,
    entityType: (x) => x === 'branch',
    entityId: uuid,
    operation: (x) => x === 'created' || x === 'updated',
    actorUserId: uuid,
    auditId: uuid,
    dependsOnEventIds: array,
    snapshot: object,
  });
  if (error) return error;
  const depError = every(
    payload.dependsOnEventIds,
    (x) => (uuid(x) ? null : 'must be a UUID'),
    true,
  );
  if (depError) return `dependsOnEventIds ${depError}`;
  const s = payload.snapshot as Record<string, unknown>;
  const snapError = fields(s, {
    id: uuid,
    code: text,
    name: text,
    timezone: text,
    status: (x) => x === 'active' || x === 'inactive',
    stockLocationId: nullableUuid,
    createdAt: text,
    updatedAt: text,
  });
  if (snapError) return `snapshot ${snapError}`;
  if (s.id !== payload.entityId || payload.sourceTransactionId !== payload.entityId)
    return 'branch snapshot identity mismatch';
  return null;
}

export function validateSyncPayloadContract(
  eventType: unknown,
  payloadVersion: unknown,
  payload: unknown,
): SyncPayloadValidation {
  if (!isSupportedSyncEventType(eventType))
    return { valid: false, error: 'Unsupported event type', materializationReady: false };
  if (!object(payload))
    return { valid: false, error: 'Payload must be an object', materializationReady: false };
  if (payloadVersion === 1) return { valid: true, error: null, materializationReady: false };
  if (payloadVersion !== 2)
    return { valid: false, error: 'Unsupported payload version', materializationReady: false };
  let error: string | null;
  switch (eventType) {
    case 'customer.create':
    case 'customer.update':
    case 'ingredient.created':
    case 'ingredient.updated':
    case 'recipe.version.created':
    case 'unit_conversion.updated':
      error = validateMasterDataChange(payload, eventType);
      break;
    case 'order.draft.saved':
      error = validateDraftOrder(payload);
      break;
    case 'order.completed':
      error = validateOrderCompleted(payload);
      break;
    case 'order.finalized':
      error = validateSale(payload);
      break;
    case 'purchase.received':
      error = validatePurchaseReceipt(payload);
      break;
    case 'supplier.saved':
      error = validateSupplierSaved(payload);
      break;
    case 'purchase_order.created':
      error = validatePurchaseOrderCreated(payload);
      break;
    case 'purchase_order.approved':
      error = validatePurchaseOrderApproved(payload);
      break;
    case 'supplier_payment.created':
      error = validateSupplierPayment(payload);
      break;
    case 'supplier_return.finalized':
      error = validateSupplierReturn(payload);
      break;
    case 'inventory.adjustment':
    case 'inventory.wastage':
      error = validateInventoryOperation(payload);
      if (!error && payload.operationType !== eventType.slice('inventory.'.length))
        error = 'event type does not match operation type';
      break;
    case 'inventory_count.finalized':
      error = validateInventoryCountFinalized(payload);
      break;
    case 'order.voided':
      error = validateOrderVoided(payload);
      break;
    case 'invoice.issued':
      error = validateInvoiceIssued(payload);
      break;
    case 'transfer.dispatched':
      error = validateTransferDispatch(payload);
      break;
    case 'transfer.receipt.created':
      error = validateTransferReceipt(payload);
      break;
    case 'transfer.created':
    case 'transfer.submitted':
    case 'transfer.approved':
    case 'transfer.cancelled':
    case 'transfer.discrepancy.resolved':
      error = validateTransferLifecycle(payload, eventType);
      break;
    case 'printer.configured':
      error = validatePrinterConfigured(payload);
      break;
    case 'printing.kitchen.queued':
    case 'printing.kitchen.submitted':
    case 'printing.kitchen.failed':
    case 'printing.kitchen.cancelled':
    case 'printing.invoice.queued':
    case 'printing.invoice.submitted':
    case 'printing.invoice.failed':
    case 'printing.invoice.cancelled':
      error = validatePrintOperation(payload, eventType);
      break;
    case 'product.created':
      error = validateProductCreated(payload);
      break;
    case 'recipe.status.updated':
      error = validateRecipeStatusUpdated(payload);
      break;
    case 'branch.saved':
      error = validateBranchSaved(payload);
      break;
    default:
      error = 'Payload version 2 is not defined for this event type';
  }
  const needsInventoryResults = ['order.finalized', 'order.voided', 'purchase.received'].includes(
    eventType,
  );
  if (!error && needsInventoryResults) error = validateInventoryResults(payload, eventType);
  return {
    valid: error === null,
    error,
    materializationReady:
      error === null && (!needsInventoryResults || Array.isArray(payload.inventoryResults)),
  };
}
