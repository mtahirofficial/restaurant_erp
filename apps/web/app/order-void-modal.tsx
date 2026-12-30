'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { formatMinor, workspaceRequest, type WorkspaceRow } from './workspace-data';

export function OrderVoidModal({
  order,
  currency,
  onClose,
  onVoided,
}: {
  order: WorkspaceRow;
  currency: string;
  onClose: () => void;
  onVoided: (message: string) => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const trimmed = reason.trim();
    if (!trimmed) {
      setError('Enter a reason for voiding and refunding this order.');
      return;
    }
    if (
      !window.confirm(
        `Void order ${String(order.order_number)} and refund ${formatMinor(order.total_minor, currency)}? Original sale inventory deductions will be reversed via append-only movements.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await workspaceRequest(
        `pos/orders/${encodeURIComponent(String(order.id))}/void`,
        'POST',
        { branchId: String(order.branch_id), reason: trimmed },
      );
      const count = Array.isArray(res.refunds) ? res.refunds.length : 0;
      onVoided(
        res.alreadyVoided
          ? `Order ${String(order.order_number)} was already voided and refunded.`
          : `Order ${String(order.order_number)} voided (${count} payment(s) refunded, stock reversed).`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not void order.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="void-title">
      <div className="modal-card">
        <h2 id="void-title">Void & refund order</h2>
        <p className="ops-meta">
          <strong>{String(order.order_number)}</strong> · {String(order.branch)} ·{' '}
          {String(order.order_type).replace(/_/g, ' ')}
        </p>
        <p>
          Refund total: <strong>{formatMinor(order.total_minor, currency)}</strong> (
          {String(order.payment_status)})
        </p>
        <p className="ops-meta">
          This marks all paid payments as refunded, restores deducted ingredients via append-only{' '}
          <code>sale_reversal</code> movements, and keeps the original invoice immutable.
        </p>
        <form onSubmit={(e) => void submit(e)}>
          <label style={{ display: 'grid', gap: 5, fontSize: 13, fontWeight: 600 }}>
            Reason (required)
            <textarea
              required
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Customer cancelled before pickup"
              disabled={busy}
            />
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions" style={{ marginTop: 14 }}>
            <button type="submit" className="danger-button" disabled={busy}>
              {busy ? 'Voiding…' : 'Confirm void & refund'}
            </button>
            <button type="button" className="secondary" onClick={onClose} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
