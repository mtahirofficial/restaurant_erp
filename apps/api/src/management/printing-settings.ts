import { Router, type Request, type Response, type NextFunction } from 'express';
import type { RowDataPacket } from 'mysql2';
import { assertBranchAccess, requirePermission, sendError } from '../auth/middleware.js';
import { uuid } from '../auth/security.js';
import { getMysqlPool } from '../db/mysql.js';
import { publishWebSyncEvent, webOriginDeviceId } from '../sync/web-publish.js';

export const printingSettingsRouter = Router();

printingSettingsRouter.get('/', async (req, res, next) => {
  const auth = req.auth!;
  if (
    !['printing.settings', 'printing.invoice', 'printing.invoice.reprint', 'printing.kitchen'].some(
      (p) => auth.permissions.includes(p),
    )
  )
    return sendError(res, 403, 'FORBIDDEN', 'Printing access is required.');
  try {
    const pool = getMysqlPool();
    const [all] = await pool.query<RowDataPacket[]>(
      "SELECT id,name FROM branches WHERE organization_id=? AND status='active' ORDER BY name",
      [auth.org],
    );
    const branches = (
      await Promise.all(
        all.map(async (branch) =>
          (await assertBranchAccess(auth, String(branch.id))) ? branch : null,
        ),
      )
    ).filter((branch): branch is RowDataPacket => branch !== null);
    const ids = branches.map((branch) => String(branch.id));
    const requested = typeof req.query.branchId === 'string' ? req.query.branchId : '';
    if (requested && !ids.includes(requested))
      return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
    const selected = requested ? [requested] : ids;
    const [printers] = selected.length
      ? await pool.query<RowDataPacket[]>(
          `SELECT id,branch_id,name,address,printer_role,paper_width_mm,is_default,status
       FROM printer_devices WHERE organization_id=? AND device_id IS NULL AND connection_type='os_dialog'
       AND branch_id IN (${selected.map(() => '?').join(',')}) ORDER BY is_default DESC,name`,
          [auth.org, ...selected],
        )
      : [[]];
    return res.json({ branches, printers });
  } catch (error) {
    return next(error);
  }
});

async function savePrinter(req: Request, res: Response, next: NextFunction) {
  const auth = req.auth!;
  const { branchId, name, printerName, role, paperWidthMm, isDefault, enabled } = req.body ?? {};
  const id = typeof req.params.id === 'string' ? req.params.id : uuid();
  if (
    typeof branchId !== 'string' ||
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 191 ||
    typeof printerName !== 'string' ||
    !printerName.trim() ||
    printerName.length > 191 ||
    !['kitchen', 'invoice', 'both'].includes(role) ||
    ![58, 80].includes(paperWidthMm) ||
    typeof isDefault !== 'boolean' ||
    typeof enabled !== 'boolean'
  )
    return sendError(
      res,
      400,
      'INVALID_PRINTER',
      'Enter a label, printer name, role and valid paper width.',
    );
  if (!(await assertBranchAccess(auth, branchId)))
    return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const [branch] = await connection.query<RowDataPacket[]>(
      'SELECT id FROM branches WHERE organization_id=? AND id=? FOR UPDATE',
      [auth.org, branchId],
    );
    if (!branch.length) {
      await connection.rollback();
      return sendError(res, 404, 'NOT_FOUND', 'Branch not found.');
    }
    if (req.params.id) {
      const [existing] = await connection.query<RowDataPacket[]>(
        "SELECT id FROM printer_devices WHERE organization_id=? AND branch_id=? AND id=? AND device_id IS NULL AND connection_type='os_dialog'",
        [auth.org, branchId, id],
      );
      if (!existing.length) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Printer setting not found.');
      }
    }
    const [duplicates] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM printer_devices WHERE organization_id=? AND branch_id=? AND device_id IS NULL AND connection_type='os_dialog' AND address=? AND id<>?",
      [auth.org, branchId, printerName.trim(), id],
    );
    if (duplicates.length) {
      await connection.rollback();
      return sendError(
        res,
        409,
        'DUPLICATE_PRINTER',
        'This printer is already configured for the branch.',
      );
    }
    const at = new Date();
    if (isDefault && enabled)
      await connection.query(
        `UPDATE printer_devices SET is_default=0,updated_by=?,updated_at=? WHERE organization_id=? AND branch_id=?
       AND device_id IS NULL AND connection_type='os_dialog' AND id<>? AND is_default=1
       AND (printer_role=? OR printer_role='both' OR ?='both')`,
        [auth.sub, at, auth.org, branchId, id, role, role],
      );
    if (req.params.id)
      await connection.query(
        `UPDATE printer_devices SET name=?,address=?,printer_role=?,paper_width_mm=?,is_default=?,status=?,updated_by=?,updated_at=?
       WHERE organization_id=? AND branch_id=? AND id=?`,
        [
          name.trim(),
          printerName.trim(),
          role,
          paperWidthMm,
          isDefault && enabled ? 1 : 0,
          enabled ? 'active' : 'inactive',
          auth.sub,
          at,
          auth.org,
          branchId,
          id,
        ],
      );
    else
      await connection.query(
        `INSERT INTO printer_devices(id,organization_id,branch_id,device_id,name,connection_type,address,status,created_at,updated_at,is_default,paper_width_mm,printer_role,created_by,updated_by)
       VALUES(?,?,?,NULL,?,'os_dialog',?,?,?,?,?,?,?,?,?)`,
        [
          id,
          auth.org,
          branchId,
          name.trim(),
          printerName.trim(),
          enabled ? 'active' : 'inactive',
          at,
          at,
          isDefault && enabled ? 1 : 0,
          paperWidthMm,
          role,
          auth.sub,
          auth.sub,
        ],
      );
    const auditId = uuid();
    await connection.query(
      'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [
        auditId,
        auth.org,
        auth.sub,
        'printer.configured',
        'printer_device',
        id,
        JSON.stringify({ label: name.trim(), role }),
        at,
        at,
        at,
      ],
    );
    const eventId = uuid();
    await publishWebSyncEvent(connection, {
      id: eventId,
      organizationId: auth.org,
      branchId,
      actorUserId: auth.sub,
      eventType: 'printer.configured',
      aggregateType: 'printer_device',
      aggregateId: id,
      occurredAt: at,
      payload: {
        contractVersion: 2,
        organizationId: auth.org,
        branchId,
        deviceId: webOriginDeviceId(auth.org, branchId),
        sourceTransactionId: id,
        eventId,
        idempotencyKey: eventId,
        occurredAt: at.toISOString(),
        printerId: id,
        label: name.trim(),
        printerRole: role,
        paperWidthMm,
        isDefault: Boolean(isDefault && enabled),
        status: enabled ? 'active' : 'inactive',
        actorUserId: auth.sub,
        auditId,
      },
    });
    await connection.commit();
    return res.json({ id });
  } catch (error) {
    await connection.rollback();
    return next(error);
  } finally {
    connection.release();
  }
}

printingSettingsRouter.post('/', requirePermission('printing.settings'), savePrinter);
printingSettingsRouter.patch('/:id', requirePermission('printing.settings'), savePrinter);
