import type { Database } from 'sql.js';
import { roundHalfUp, weightedAverageCost } from '@restaurant/business-logic';
import { createRecordId } from './ids.js';
import { sqliteAll, sqliteGet, sqliteRun, sqliteTransaction } from './sqlite.js';

interface ItemRow {
  id: string;
  ingredient_id: string;
  shipped_quantity_scaled: number;
  source_cost_scaled: number;
}
interface BalanceRow {
  quantity_scaled: number;
  average_cost_scaled: number;
  inventory_value_minor: number;
}
const valueFor = (quantity: bigint, cost: bigint) =>
  roundHalfUp(quantity * cost, 1_000_000_000_000n);
const int = (value: bigint) => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER))
    throw new RangeError('SQLite scaled integer exceeds safe range');
  return Number(value);
};
const readBalance = (db: Database, locationId: string, ingredientId: string) =>
  sqliteGet<BalanceRow>(
    db,
    `SELECT b.quantity_scaled,c.average_cost_scaled,c.inventory_value_minor FROM inventory_balances b
   JOIN inventory_costs c ON c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
   WHERE b.location_id=? AND b.ingredient_id=?`,
    [locationId, ingredientId],
  );
const writeMovement = (
  db: Database,
  org: string,
  location: string,
  ingredient: string,
  quantity: bigint,
  cost: bigint,
  sourceId: string,
  now: string,
) =>
  sqliteRun(
    db,
    `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,source_type,source_id,occurred_at,created_at,updated_at)
   VALUES(?,?,?,?,?,?,'stock_transfer',?,?,?,?)`,
    [
      createRecordId(),
      org,
      location,
      ingredient,
      int(quantity),
      int(cost),
      sourceId,
      now,
      now,
      now,
    ],
  );

/** Ship all lines together. A dedicated empty transit location per transfer preserves per-transfer source cost. */
export function shipStockTransfer(db: Database, transferId: string): void {
  sqliteTransaction(db, () => {
    const transfer = sqliteGet<{
      id: string;
      organization_id: string;
      source_location_id: string;
      destination_location_id: string;
      transit_location_id: string;
      status: string;
    }>(
      db,
      'SELECT id,organization_id,source_location_id,destination_location_id,transit_location_id,status FROM stock_transfers WHERE id=?',
      [transferId],
    );
    if (!transfer || transfer.status !== 'draft')
      throw new Error('Transfer must exist in draft status before shipment');
    const locationTypes = sqliteAll<{ id: string; location_type: string }>(
      db,
      'SELECT id,location_type FROM stock_locations WHERE id IN (?,?,?)',
      [transfer.source_location_id, transfer.destination_location_id, transfer.transit_location_id],
    );
    if (
      locationTypes.find((x) => x.id === transfer.transit_location_id)?.location_type !== 'transit'
    )
      throw new Error('Transfer requires a transit stock location');
    const items = sqliteAll<ItemRow>(
      db,
      'SELECT id,ingredient_id,shipped_quantity_scaled,source_cost_scaled FROM stock_transfer_items WHERE stock_transfer_id=? ORDER BY ingredient_id',
      [transferId],
    );
    if (items.length === 0) throw new Error('Cannot ship an empty transfer');
    const planned = items.map((item) => {
      const source = readBalance(db, transfer.source_location_id, item.ingredient_id);
      const transit = readBalance(db, transfer.transit_location_id, item.ingredient_id);
      if (!source || !transit)
        throw new Error(`Missing inventory projection for ${item.ingredient_id}`);
      if (BigInt(source.quantity_scaled) < BigInt(item.shipped_quantity_scaled))
        throw new Error(`INSUFFICIENT_STOCK:${item.ingredient_id}`);
      if (BigInt(transit.quantity_scaled) !== 0n)
        throw new Error('Transit location must be empty at shipment');
      if (BigInt(transit.inventory_value_minor) !== 0n)
        throw new Error('Transit location value must be zero at shipment');
      return { item, cost: BigInt(source.average_cost_scaled) };
    });
    const now = new Date().toISOString();
    for (const { item, cost } of planned) {
      const qty = BigInt(item.shipped_quantity_scaled),
        value = valueFor(qty, cost);
      sqliteRun(
        db,
        'UPDATE inventory_balances SET quantity_scaled=quantity_scaled-?,updated_at=? WHERE location_id=? AND ingredient_id=? AND quantity_scaled>=?',
        [int(qty), now, transfer.source_location_id, item.ingredient_id, int(qty)],
      );
      sqliteRun(
        db,
        'UPDATE inventory_costs SET quantity_scaled=quantity_scaled-?,inventory_value_minor=MAX(0,inventory_value_minor-?),updated_at=? WHERE location_id=? AND ingredient_id=? AND quantity_scaled>=?',
        [int(qty), int(value), now, transfer.source_location_id, item.ingredient_id, int(qty)],
      );
      sqliteRun(
        db,
        'UPDATE inventory_balances SET quantity_scaled=?,updated_at=? WHERE location_id=? AND ingredient_id=?',
        [int(qty), now, transfer.transit_location_id, item.ingredient_id],
      );
      sqliteRun(
        db,
        'UPDATE inventory_costs SET quantity_scaled=?,average_cost_scaled=?,inventory_value_minor=?,updated_at=? WHERE location_id=? AND ingredient_id=?',
        [int(qty), int(cost), int(value), now, transfer.transit_location_id, item.ingredient_id],
      );
      sqliteRun(
        db,
        'UPDATE stock_transfer_items SET source_cost_scaled=?,updated_at=? WHERE id=?',
        [int(cost), now, item.id],
      );
      writeMovement(
        db,
        transfer.organization_id,
        transfer.source_location_id,
        item.ingredient_id,
        -qty,
        cost,
        transferId,
        now,
      );
      writeMovement(
        db,
        transfer.organization_id,
        transfer.transit_location_id,
        item.ingredient_id,
        qty,
        cost,
        transferId,
        now,
      );
    }
    sqliteRun(
      db,
      "UPDATE stock_transfers SET status='in_transit',shipped_at=?,updated_at=? WHERE id=?",
      [now, now, transferId],
    );
  });
}

/** Record one partial receipt; over-receipt is rejected before any transit/destination balance changes. */
export function receiveStockTransfer(
  db: Database,
  input: {
    transferId: string;
    receiptNumber: string;
    receivedBy: string;
    items: Array<{ transferItemId: string; quantityScaled: bigint }>;
  },
): string {
  return sqliteTransaction(db, () => {
    const transfer = sqliteGet<{
      organization_id: string;
      destination_location_id: string;
      transit_location_id: string;
      status: string;
    }>(
      db,
      'SELECT organization_id,destination_location_id,transit_location_id,status FROM stock_transfers WHERE id=?',
      [input.transferId],
    );
    if (!transfer || !['in_transit', 'partially_received'].includes(transfer.status))
      throw new Error('Transfer is not awaiting receipt');
    if (input.items.length === 0) throw new Error('Receipt must contain at least one item');
    const planned = input.items.map((receipt) => {
      if (receipt.quantityScaled <= 0n) throw new RangeError('Received quantity must be positive');
      const item = sqliteGet<ItemRow>(
        db,
        'SELECT id,ingredient_id,shipped_quantity_scaled,source_cost_scaled FROM stock_transfer_items WHERE id=? AND stock_transfer_id=?',
        [receipt.transferItemId, input.transferId],
      );
      if (!item) throw new Error('Receipt item does not belong to this transfer');
      const row = sqliteGet<{ received: number; received_value: number }>(
        db,
        'SELECT COALESCE(SUM(received_quantity_scaled),0) AS received,COALESCE(SUM(inventory_value_minor),0) AS received_value FROM stock_transfer_receipt_items WHERE stock_transfer_item_id=?',
        [item.id],
      );
      const remaining = BigInt(item.shipped_quantity_scaled) - BigInt(row?.received ?? 0);
      if (receipt.quantityScaled > remaining) throw new Error(`OVER_RECEIPT:${item.ingredient_id}`);
      const transit = readBalance(db, transfer.transit_location_id, item.ingredient_id);
      const destination = readBalance(db, transfer.destination_location_id, item.ingredient_id);
      if (!transit || !destination || BigInt(transit.quantity_scaled) < receipt.quantityScaled)
        throw new Error(`TRANSIT_STOCK_MISMATCH:${item.ingredient_id}`);
      const cost = BigInt(item.source_cost_scaled);
      const receivedTotal = BigInt(row?.received ?? 0) + receipt.quantityScaled;
      const targetValue = valueFor(BigInt(item.shipped_quantity_scaled), cost);
      const priorValue = BigInt(row?.received_value ?? 0);
      const allocatedValue =
        receivedTotal === BigInt(item.shipped_quantity_scaled)
          ? targetValue - priorValue
          : valueFor(receipt.quantityScaled, cost);
      if (allocatedValue < 0n) throw new Error('TRANSFER_VALUE_MISMATCH');
      return { receipt, item, destination, cost, allocatedValue };
    });
    const now = new Date().toISOString(),
      receiptId = createRecordId();
    sqliteRun(
      db,
      'INSERT INTO stock_transfer_receipts(id,organization_id,stock_transfer_id,receipt_number,received_at,received_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [
        receiptId,
        transfer.organization_id,
        input.transferId,
        input.receiptNumber,
        now,
        input.receivedBy,
        now,
        now,
      ],
    );
    for (const { receipt, item, destination, cost, allocatedValue } of planned) {
      const qty = receipt.quantityScaled,
        destQty = BigInt(destination.quantity_scaled);
      const nextDestinationCost = weightedAverageCost(
        destQty,
        BigInt(destination.average_cost_scaled),
        qty,
        cost,
      );
      const value = allocatedValue,
        destinationValue = BigInt(destination.inventory_value_minor) + value;
      sqliteRun(
        db,
        'UPDATE inventory_balances SET quantity_scaled=quantity_scaled-?,updated_at=? WHERE location_id=? AND ingredient_id=? AND quantity_scaled>=?',
        [int(qty), now, transfer.transit_location_id, item.ingredient_id, int(qty)],
      );
      sqliteRun(
        db,
        'UPDATE inventory_costs SET quantity_scaled=quantity_scaled-?,inventory_value_minor=MAX(0,inventory_value_minor-?),updated_at=? WHERE location_id=? AND ingredient_id=? AND quantity_scaled>=?',
        [int(qty), int(value), now, transfer.transit_location_id, item.ingredient_id, int(qty)],
      );
      sqliteRun(
        db,
        'UPDATE inventory_balances SET quantity_scaled=quantity_scaled+?,updated_at=? WHERE location_id=? AND ingredient_id=?',
        [int(qty), now, transfer.destination_location_id, item.ingredient_id],
      );
      sqliteRun(
        db,
        'UPDATE inventory_costs SET quantity_scaled=quantity_scaled+?,average_cost_scaled=?,inventory_value_minor=?,updated_at=? WHERE location_id=? AND ingredient_id=?',
        [
          int(qty),
          int(nextDestinationCost),
          int(destinationValue),
          now,
          transfer.destination_location_id,
          item.ingredient_id,
        ],
      );
      writeMovement(
        db,
        transfer.organization_id,
        transfer.transit_location_id,
        item.ingredient_id,
        -qty,
        cost,
        input.transferId,
        now,
      );
      writeMovement(
        db,
        transfer.organization_id,
        transfer.destination_location_id,
        item.ingredient_id,
        qty,
        cost,
        input.transferId,
        now,
      );
      sqliteRun(
        db,
        'INSERT INTO stock_transfer_receipt_items(id,organization_id,stock_transfer_receipt_id,stock_transfer_item_id,received_quantity_scaled,inventory_value_minor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [
          createRecordId(),
          transfer.organization_id,
          receiptId,
          item.id,
          int(qty),
          int(value),
          now,
          now,
        ],
      );
    }
    const totals = sqliteAll<{ shipped: number; received: number }>(
      db,
      `SELECT SUM(i.shipped_quantity_scaled) shipped,
      (SELECT COALESCE(SUM(ri.received_quantity_scaled),0) FROM stock_transfer_receipt_items ri JOIN stock_transfer_items ti ON ti.id=ri.stock_transfer_item_id WHERE ti.stock_transfer_id=?) received
      FROM stock_transfer_items i WHERE i.stock_transfer_id=?`,
      [input.transferId, input.transferId],
    )[0]!;
    const done = BigInt(totals.received) === BigInt(totals.shipped);
    sqliteRun(db, 'UPDATE stock_transfers SET status=?,updated_at=? WHERE id=?', [
      done ? 'received' : 'partially_received',
      now,
      input.transferId,
    ]);
    return receiptId;
  });
}
