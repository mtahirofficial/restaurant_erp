import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { formatScaledDecimal, parseScaledDecimal, roundHalfUp } from '@restaurant/business-logic';
import { createRecordId } from '../db/ids.js';
import { MaterializationIssue } from './dependencies.js';

export type Data = Record<string, unknown>;
export type MaterializationContext = {
  connection: PoolConnection;
  organizationId: string;
  branchId: string;
  deviceId: string;
  actorId: string;
  eventId: string;
  aggregateId: string;
  eventType: string;
  occurredAt: string;
};
export function issue(
  kind: 'pending' | 'conflict' | 'permanent',
  code: string,
  message: string,
): never {
  throw new MaterializationIssue(kind, code, message);
}
export function record(value: unknown): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return issue('permanent', 'INVALID_RECORD', 'A committed record is invalid.');
  return value as Data;
}
export function records(value: unknown): Data[] {
  if (!Array.isArray(value))
    return issue('permanent', 'INVALID_RECORDS', 'A committed record list is invalid.');
  return value.map(record);
}
export function str(value: unknown): string {
  if (typeof value !== 'string' || !value)
    return issue('permanent', 'INVALID_VALUE', 'A required value is missing.');
  return value;
}
export function nullable(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string')
    return issue('permanent', 'INVALID_VALUE', 'An optional value is invalid.');
  return value;
}
export function integer(value: unknown, signed = false): bigint {
  if (!Number.isSafeInteger(value) || (!signed && Number(value) < 0))
    return issue('permanent', 'INVALID_INTEGER', 'An exact integer is required.');
  return BigInt(value as number);
}
export function decimal(value: unknown, signed = false): string {
  return formatScaledDecimal(integer(value, signed));
}
export function timestamp(value: unknown): Date {
  const date = new Date(str(value));
  if (!Number.isFinite(date.getTime()))
    return issue('permanent', 'INVALID_DATE', 'A timestamp is invalid.');
  return date;
}
// Table and column names are supplied only by the materializer, never by event data.
export async function insert(ctx: MaterializationContext, table: string, values: Data) {
  const keys = Object.keys(values);
  await ctx.connection.query(
    `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
    Object.values(values),
  );
}
export async function update(ctx: MaterializationContext, table: string, id: string, values: Data) {
  const keys = Object.keys(values);
  await ctx.connection.query(
    `UPDATE ${table} SET ${keys.map((key) => `${key}=?`).join(',')} WHERE organization_id=? AND id=?`,
    [...Object.values(values), ctx.organizationId, id],
  );
}
export async function find(ctx: MaterializationContext, table: string, id: string, lock = false) {
  const [rows] = await ctx.connection.query<RowDataPacket[]>(
    `SELECT * FROM ${table} WHERE organization_id=? AND id=?${lock ? ' FOR UPDATE' : ''}`,
    [ctx.organizationId, id],
  );
  return rows[0];
}
export async function reference(ctx: MaterializationContext, table: string, id: unknown) {
  const row = await find(ctx, table, str(id));
  if (!row)
    return issue('pending', 'REFERENCE_MISSING', `Waiting for a referenced ${table} record.`);
  return row;
}
export async function location(ctx: MaterializationContext, id: unknown, branch?: unknown) {
  const row = await reference(ctx, 'stock_locations', id);
  if (branch !== undefined && (row.branch_id ?? null) !== (branch ?? null))
    return issue(
      'conflict',
      'LOCATION_SCOPE',
      'The stock location does not match its recorded branch.',
    );
  return row;
}
export async function verifyActor(ctx: MaterializationContext, actorId: string) {
  const [rows] = await ctx.connection.query<RowDataPacket[]>(
    `SELECT u.id FROM users u WHERE u.organization_id=? AND u.id=? AND u.status='active'
     AND (EXISTS(SELECT 1 FROM user_branch_access a WHERE a.organization_id=u.organization_id AND a.user_id=u.id AND a.branch_id=?)
       OR EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id AND r.organization_id=ur.organization_id
          WHERE ur.organization_id=u.organization_id AND ur.user_id=u.id AND LOWER(r.name)='owner'))`,
    [ctx.organizationId, actorId, ctx.branchId],
  );
  if (!rows.length)
    issue('conflict', 'ACTOR_SCOPE', 'The recorded actor is unavailable for this branch.');
}

export type Movement = {
  id: string;
  locationId: string;
  ingredientId: string;
  delta: bigint;
  cost: bigint;
  sourceType: string;
  sourceId: string;
  at: Date;
  reversalOfId?: string | null;
  expectedBefore?: bigint;
  expectedAfter?: bigint;
  expectedWac?: bigint;
  expectedValue?: bigint;
  valueDelta?: bigint;
};

/** The producer captures these values before its SQLite transaction commits. */
export function committedInventory(
  p: Data,
  movementId: string,
  locationId: string,
  ingredientId: string,
  delta: bigint,
) {
  if (!Array.isArray(p.inventoryResults))
    return issue(
      'permanent',
      'INVENTORY_SNAPSHOT_MISSING',
      'The event lacks a committed inventory result.',
    );
  const results = records(p.inventoryResults).filter((row) => row.movementId === movementId);
  const result = results[0];
  if (
    results.length !== 1 ||
    !result ||
    result.stockLocationId !== locationId ||
    result.ingredientId !== ingredientId
  )
    return issue(
      'permanent',
      'INVENTORY_SNAPSHOT_SCOPE',
      'The inventory result does not match its movement.',
    );
  const after = integer(result.quantityAfterScaled);
  const before = after - delta;
  if (before < 0n)
    return issue(
      'permanent',
      'INVENTORY_SNAPSHOT_QUANTITY',
      'The committed quantity is inconsistent.',
    );
  return {
    expectedBefore: before,
    expectedAfter: after,
    expectedWac: integer(result.wacAfterScaled),
    expectedValue: integer(result.inventoryValueAfterMinor),
  };
}

/** Replicate the posted movement at its recorded cost. Never invokes checkout or receiving. */
export async function applyMovement(ctx: MaterializationContext, movement: Movement) {
  const { connection, organizationId: org } = ctx;
  await location(ctx, movement.locationId);
  await reference(ctx, 'ingredients', movement.ingredientId);
  if (!movement.delta || movement.cost < 0n)
    issue('permanent', 'MOVEMENT_INVALID', 'Invalid committed movement.');
  const existing = await find(ctx, 'stock_movements', movement.id, true);
  if (existing) issue('conflict', 'MOVEMENT_EXISTS', 'A movement identity is already present.');
  const at = movement.at;
  await connection.query(
    'INSERT IGNORE INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity,updated_at) VALUES(?,?,?,?,0,?)',
    [createRecordId(), org, movement.locationId, movement.ingredientId, at],
  );
  await connection.query(
    'INSERT IGNORE INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity,average_cost_paisa,inventory_value_minor,updated_at) VALUES(?,?,?,?,0,0,0,?)',
    [createRecordId(), org, movement.locationId, movement.ingredientId, at],
  );
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT b.quantity balance_quantity,c.quantity cost_quantity,c.average_cost_paisa,c.inventory_value_minor
     FROM inventory_balances b JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
     WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=? FOR UPDATE`,
    [org, movement.locationId, movement.ingredientId],
  );
  const row = rows[0];
  if (!row) return issue('conflict', 'BALANCE_MISSING', 'Inventory balance is unavailable.');
  const before = parseScaledDecimal(String(row.balance_quantity));
  const oldCost = parseScaledDecimal(String(row.average_cost_paisa));
  const oldValue = BigInt(String(row.inventory_value_minor));
  const after = before + movement.delta;
  if (
    movement.delta < 0n &&
    ['sale', 'transfer_dispatch', 'transfer_receipt', 'adjustment', 'wastage'].includes(
      movement.sourceType,
    ) &&
    oldCost !== movement.cost
  )
    return issue('conflict', 'COST_CONFLICT', 'The cloud WAC differs from the committed movement.');
  if (
    before !== parseScaledDecimal(String(row.cost_quantity)) ||
    after < 0n ||
    (movement.expectedBefore !== undefined && before !== movement.expectedBefore) ||
    (movement.expectedAfter !== undefined && after !== movement.expectedAfter)
  )
    return issue(
      'conflict',
      'BALANCE_CONFLICT',
      'The cloud balance differs from the committed movement.',
    );
  const magnitude = movement.delta < 0n ? -movement.delta : movement.delta;
  const valueDelta =
    movement.valueDelta ??
    (movement.delta < 0n ? -1n : 1n) *
      roundHalfUp(magnitude * (movement.delta < 0n ? oldCost : movement.cost), 1_000_000_000_000n);
  const value = oldValue + valueDelta;
  if (value < 0n)
    return issue('conflict', 'VALUE_CONFLICT', 'The movement would make inventory value negative.');
  if (movement.delta > 0n && movement.expectedWac === undefined)
    return issue(
      'permanent',
      'INVENTORY_SNAPSHOT_MISSING',
      'The committed incoming WAC is unavailable.',
    );
  const wac = movement.expectedWac ?? (after === 0n ? 0n : oldCost);
  if (movement.expectedValue !== undefined && value !== movement.expectedValue)
    return issue(
      'conflict',
      'COST_CONFLICT',
      'The committed cost result differs from the cloud balance.',
    );
  await connection.query(
    'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
    [formatScaledDecimal(after), at, org, movement.locationId, movement.ingredientId],
  );
  await connection.query(
    'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
    [
      formatScaledDecimal(after),
      formatScaledDecimal(wac),
      value.toString(),
      at,
      org,
      movement.locationId,
      movement.ingredientId,
    ],
  );
  await insert(ctx, 'stock_movements', {
    id: movement.id,
    organization_id: org,
    location_id: movement.locationId,
    ingredient_id: movement.ingredientId,
    quantity_delta: formatScaledDecimal(movement.delta),
    unit_cost_paisa: formatScaledDecimal(movement.cost),
    source_type: movement.sourceType,
    source_id: movement.sourceId,
    reversal_of_id: movement.reversalOfId ?? null,
    occurred_at: at,
    created_at: at,
    updated_at: at,
  });
}
