import { initializeLocalDatabase } from '../database';
import { createRecordId } from './runtime-id';
import { formatScaledDecimal, parseScaledDecimal } from '@restaurant/business-logic';
import type { OfflineGrant } from '../auth';

const id = createRecordId;
const now = () => new Date().toISOString();
function requirePermission(grant: OfflineGrant, permission: string) {
  if (!grant.permissions.includes(permission)) throw new Error(`Missing ${permission} permission.`);
  if (!grant.branches.some((branch) => branch.id === grant.branchId))
    throw new Error('No authorized branch is assigned to this session.');
}
const safe = (value: bigint) => {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Transfer quantity is outside supported precision.');
  return Number(value);
};

export async function loadStockTransfers(grant: OfflineGrant) {
  requirePermission(grant, 'transfers.view');
  const db = await initializeLocalDatabase();
  const locations = await db.select<
    {
      id: string;
      name: string;
      branch_id: string | null;
      location_type: string;
    }[]
  >(
    `SELECT id,name,branch_id,location_type FROM stock_locations WHERE organization_id=? AND status='active' AND (branch_id IN (${grant.branches.map(() => '?').join(',') || "''"}) OR (location_type='warehouse' AND ?=1)) ORDER BY name`,
    [
      grant.organizationId,
      ...grant.branches.map((b) => b.id),
      grant.permissions.includes('transfers.warehouse') ? 1 : 0,
    ],
  );
  const transfers = await db.select<Record<string, unknown>[]>(
    `SELECT t.id,t.transfer_number,t.status,t.source_location_id,t.destination_location_id,t.transit_location_id,t.created_at,t.submitted_at,t.shipped_at,t.completed_at,t.notes,sl.name source_name,dl.name destination_name,COALESCE((SELECT COUNT(*) FROM stock_transfer_discrepancies d WHERE d.stock_transfer_id=t.id AND d.status='open'),0) open_discrepancies FROM stock_transfers t JOIN stock_locations sl ON sl.organization_id=t.organization_id AND sl.id=t.source_location_id JOIN stock_locations dl ON dl.organization_id=t.organization_id AND dl.id=t.destination_location_id WHERE t.organization_id=? AND (t.source_location_id IN (${locations.map(() => '?').join(',') || "''"}) OR t.destination_location_id IN (${locations.map(() => '?').join(',') || "''"})) ORDER BY t.created_at DESC LIMIT 200`,
    [grant.organizationId, ...locations.map((l) => l.id), ...locations.map((l) => l.id)],
  );
  const items = await db.select<Record<string, unknown>[]>(
    `SELECT i.id,i.stock_transfer_id,i.ingredient_id,i.shipped_quantity_scaled,i.source_cost_scaled,g.name ingredient_name,u.name unit_name,COALESCE((SELECT SUM(r.received_quantity_scaled+r.missing_quantity_scaled) FROM stock_transfer_receipt_items r WHERE r.stock_transfer_item_id=i.id),0) accounted_quantity_scaled,COALESCE((SELECT SUM(r.received_quantity_scaled-r.damaged_quantity_scaled) FROM stock_transfer_receipt_items r WHERE r.stock_transfer_item_id=i.id),0) usable_quantity_scaled FROM stock_transfer_items i JOIN ingredients g ON g.organization_id=i.organization_id AND g.id=i.ingredient_id JOIN units u ON u.organization_id=g.organization_id AND u.id=g.base_unit_id WHERE i.organization_id=? ORDER BY g.name`,
    [grant.organizationId],
  );
  const discrepancies = await db.select<Record<string, unknown>[]>(
    `SELECT d.id,d.stock_transfer_id,d.discrepancy_type,d.quantity_scaled,d.estimated_cost_minor,d.notes,d.status,d.reported_at,d.resolution_notes,t.transfer_number,g.name ingredient_name FROM stock_transfer_discrepancies d JOIN stock_transfers t ON t.id=d.stock_transfer_id JOIN stock_transfer_items i ON i.id=d.stock_transfer_item_id JOIN ingredients g ON g.id=i.ingredient_id WHERE d.organization_id=? AND (t.source_location_id IN (${locations.map(() => '?').join(',') || "''"}) OR t.destination_location_id IN (${locations.map(() => '?').join(',') || "''"})) ORDER BY d.reported_at DESC LIMIT 200`,
    [grant.organizationId, ...locations.map((l) => l.id), ...locations.map((l) => l.id)],
  );
  const stock = await db.select<Record<string, unknown>[]>(
    `SELECT b.location_id,b.ingredient_id,b.quantity_scaled,COALESCE(c.average_cost_scaled,0) average_cost_scaled,g.name ingredient_name,u.name unit_name,l.name location_name FROM inventory_balances b JOIN ingredients g ON g.organization_id=b.organization_id AND g.id=b.ingredient_id JOIN units u ON u.organization_id=g.organization_id AND u.id=g.base_unit_id JOIN stock_locations l ON l.organization_id=b.organization_id AND l.id=b.location_id LEFT JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id WHERE b.organization_id=? AND b.location_id IN (${locations.map(() => '?').join(',') || "''"}) ORDER BY g.name`,
    [grant.organizationId, ...locations.map((l) => l.id)],
  );
  const pending = await db.select<{ n: number }[]>(
    'SELECT COUNT(*) n FROM sync_outbox WHERE organization_id=? AND device_id=? AND synced_at IS NULL',
    [grant.organizationId, grant.deviceId],
  );
  return { locations, transfers, items, discrepancies, stock, pending: pending[0]?.n ?? 0 };
}

export async function createStockTransfer(
  grant: OfflineGrant,
  input: {
    sourceId: string;
    destinationId: string;
    notes: string;
    items: Array<{ ingredientId: string; quantity: string }>;
  },
) {
  requirePermission(grant, 'transfers.create');
  if (input.sourceId === input.destinationId) throw new Error('Choose two different locations.');
  const db = await initializeLocalDatabase();
  const items = input.items.map((item) => ({
    itemId: id(),
    ingredientId: item.ingredientId,
    quantityScaled: safe(parseScaledDecimal(item.quantity)),
  }));
  if (!items.length || new Set(items.map((x) => x.ingredientId)).size !== items.length)
    throw new Error('Add ingredients once each; duplicate lines are not allowed.');
  for (const item of items) {
    const rows = await db.select<{ quantity_scaled: number }[]>(
      'SELECT quantity_scaled FROM inventory_balances WHERE organization_id=? AND location_id=? AND ingredient_id=?',
      [grant.organizationId, input.sourceId, item.ingredientId],
    );
    if (BigInt(rows[0]?.quantity_scaled ?? 0) < BigInt(item.quantityScaled))
      throw new Error(`Insufficient source stock for ${item.ingredientId}.`);
  }
  const transferId = id(),
    transitId = id(),
    eventId = id(),
    at = now();
  await db.execute(
    'INSERT INTO transfer_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      grant.userId,
      grant.deviceId,
      JSON.stringify({
        transferId,
        transitId,
        eventId,
        transferNumber: `TR-${transferId.slice(0, 8).toUpperCase()}`,
        sourceId: input.sourceId,
        destinationId: input.destinationId,
        notes: input.notes.trim() || null,
        items,
      }),
      at,
    ],
  );
  return transferId;
}

export async function submitStockTransfer(grant: OfflineGrant, transferId: string) {
  requirePermission(grant, 'transfers.submit');
  const db = await initializeLocalDatabase();
  await db.execute(
    'INSERT INTO transfer_submit_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [id(), grant.organizationId, grant.userId, transferId, grant.deviceId, now()],
  );
}

export async function approveStockTransfer(grant: OfflineGrant, transferId: string) {
  requirePermission(grant, 'transfers.approve');
  const db = await initializeLocalDatabase();
  await db.execute(
    'INSERT INTO transfer_approval_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [id(), grant.organizationId, grant.userId, transferId, grant.deviceId, now()],
  );
}
export async function dispatchStockTransfer(grant: OfflineGrant, transferId: string) {
  requirePermission(grant, 'transfers.dispatch');
  const db = await initializeLocalDatabase(),
    at = now();
  await db.execute(
    'INSERT INTO transfer_dispatch_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      grant.userId,
      JSON.stringify({ transferId, deviceId: grant.deviceId, eventId: id() }),
      at,
    ],
  );
}
export async function receiveStockTransferLocal(
  grant: OfflineGrant,
  transferId: string,
  items: Array<{
    transferItemId: string;
    usable: string;
    damaged: string;
    missing: string;
    notes: string;
    reason: string;
  }>,
) {
  requirePermission(grant, 'transfers.receive');
  const db = await initializeLocalDatabase();
  const receiptItems = items.map((line) => ({
    transferItemId: line.transferItemId,
    receiptItemId: id(),
    usableScaled: safe(parseScaledDecimal(line.usable || '0')),
    damagedScaled: safe(parseScaledDecimal(line.damaged || '0')),
    missingScaled: safe(parseScaledDecimal(line.missing || '0')),
    notes: line.notes.trim() || null,
    reason: line.reason.trim() || null,
  }));
  if (receiptItems.some((i) => i.usableScaled + i.damagedScaled + i.missingScaled <= 0))
    throw new Error(
      'Record a positive usable, damaged, or missing quantity on each included line.',
    );
  const receiptId = id(),
    at = now();
  await db.execute(
    'INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      grant.userId,
      JSON.stringify({
        transferId,
        receiptId,
        receiptNumber: `RCV-${receiptId.slice(0, 8).toUpperCase()}`,
        deviceId: grant.deviceId,
        eventId: id(),
        items: receiptItems,
      }),
      at,
    ],
  );
  return receiptId;
}
export async function cancelStockTransfer(grant: OfflineGrant, transferId: string) {
  requirePermission(grant, 'transfers.cancel');
  const db = await initializeLocalDatabase();
  await db.execute(
    'INSERT INTO transfer_cancel_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [id(), grant.organizationId, grant.userId, transferId, grant.deviceId, now()],
  );
}
export async function resolveTransferDiscrepancy(
  grant: OfflineGrant,
  discrepancyId: string,
  notes: string,
) {
  requirePermission(grant, 'transfers.discrepancy.resolve');
  if (!notes.trim()) throw new Error('Document the discrepancy resolution.');
  const db = await initializeLocalDatabase();
  await db.execute(
    'INSERT INTO transfer_resolution_requests(id,organization_id,user_id,discrepancy_id,device_id,resolution_notes,created_at) VALUES(?,?,?,?,?,?,?)',
    [id(), grant.organizationId, grant.userId, discrepancyId, grant.deviceId, notes.trim(), now()],
  );
}
export function displayQuantity(value: unknown) {
  return formatScaledDecimal(BigInt(Number(value ?? 0)));
}
