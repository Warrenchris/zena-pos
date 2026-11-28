import { useEffect, useMemo, useRef, useState } from 'react';
import { ExclamationTriangleIcon, XMarkIcon } from '@heroicons/react/24/outline';
import useCurrency from '../hooks/useCurrency';
import { customersAPI } from '../services/api';

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const createIdempotencyKey = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `wo-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
};

/**
 * Modal for manager/admin bad-debt write-off on a customer credit account.
 * Writes append-only ADJUSTMENT ledger entries in FIFO invoice order without
 * recording fake cash or M-Pesa collections.
 */
export default function CustomerWriteOffModal({ isOpen, customer, account, onClose, onSuccess }) {
  const { format: formatCurrency, getCode } = useCurrency();
  const currencySymbol = getCode?.()?.symbol || 'KSh';
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [confirmedIrreversible, setConfirmedIrreversible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const idempotencyKeyRef = useRef('');

  const outstandingDebt = useMemo(
    () => roundMoney(Math.max(0, Number(account?.currentBalance || 0))),
    [account?.currentBalance]
  );

  useEffect(() => {
    if (!isOpen) return;
    setAmount(outstandingDebt > 0 ? outstandingDebt.toFixed(2) : '');
    setReason('');
    setConfirmedIrreversible(false);
    setError('');
    setSubmitting(false);
    idempotencyKeyRef.current = createIdempotencyKey();
  }, [isOpen, customer?.id, outstandingDebt]);

  if (!isOpen) return null;

  const parsedAmount = roundMoney(amount);
  const trimmedReason = reason.trim();
  const amountValid = Number.isFinite(parsedAmount) && parsedAmount > 0 && parsedAmount <= outstandingDebt;
  const reasonValid = trimmedReason.length >= 5 && trimmedReason.length <= 500;
  const remainingAfterWriteOff = amountValid
    ? roundMoney(Math.max(0, outstandingDebt - parsedAmount))
    : outstandingDebt;

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');

    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setError('Enter a valid write-off amount greater than zero.');
      return;
    }
    if (parsedAmount > outstandingDebt) {
      setError(`Write-off amount cannot exceed the current outstanding debt (${formatCurrency(outstandingDebt)}).`);
      return;
    }
    if (!reasonValid) {
      setError('Provide a write-off reason between 5 and 500 characters.');
      return;
    }
    if (!confirmedIrreversible) {
      setError('Confirm that this bad-debt write-off creates a permanent ledger adjustment.');
      return;
    }

    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = createIdempotencyKey();
    }

    setSubmitting(true);
    try {
      const response = await customersAPI.writeOffCreditAccount(
        customer.id,
        {
          amount: parsedAmount,
          reason: trimmedReason
        },
        {
          headers: {
            'Idempotency-Key': idempotencyKeyRef.current
          }
        }
      );

      onSuccess?.(response.data);
      onClose?.();
    } catch (err) {
      const message =
        err.response?.data?.error ||
        err.response?.data?.message ||
        'Failed to record bad-debt write-off.';
      setError(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="customer-writeoff-title"
    >
      <div className="w-full max-w-lg rounded-2xl border border-border-default bg-surface shadow-2xl">
        <div className="flex items-center justify-between border-b border-border-default px-5 py-4">
          <div>
            <h3 id="customer-writeoff-title" className="text-lg font-semibold text-text-primary">
              Write Off Bad Debt
            </h3>
            <p className="text-xs text-text-secondary">
              {customer?.name || 'Customer'} · Current receivable: {formatCurrency(outstandingDebt)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg p-2 text-text-secondary hover:bg-surface-2 disabled:opacity-50"
            aria-label="Close write-off modal"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5">
          <div className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
            <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              Writing off bad debt reduces open invoices oldest-first via append-only ADJUSTMENT ledger entries. It does not count as cash or M-Pesa collected revenue.
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
            >
              {error}
            </div>
          )}

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label htmlFor="writeoff-amount" className="text-xs font-semibold text-text-primary">
                Write-Off Amount ({currencySymbol})
              </label>
              <button
                type="button"
                onClick={() => setAmount(outstandingDebt.toFixed(2))}
                className="text-xs font-medium text-primary hover:underline"
              >
                Full balance ({formatCurrency(outstandingDebt)})
              </button>
            </div>
            <input
              id="writeoff-amount"
              type="number"
              step="0.01"
              min="0.01"
              max={outstandingDebt}
              value={amount}
              onChange={(event) => {
                setAmount(event.target.value);
                idempotencyKeyRef.current = createIdempotencyKey();
              }}
              className="w-full rounded-xl border border-border-default bg-surface-2 px-3 py-2.5 text-sm text-text-primary focus:border-primary focus:outline-none"
              placeholder="0.00"
              required
            />
            {amountValid && (
              <p className="mt-1 text-xs text-text-secondary">
                Projected remaining balance: <strong>{formatCurrency(remainingAfterWriteOff)}</strong>
              </p>
            )}
          </div>

          <div>
            <label htmlFor="writeoff-reason" className="mb-1 block text-xs font-semibold text-text-primary">
              Write-Off Reason
            </label>
            <textarea
              id="writeoff-reason"
              rows={3}
              minLength={5}
              maxLength={500}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                idempotencyKeyRef.current = createIdempotencyKey();
              }}
              className="w-full rounded-xl border border-border-default bg-surface-2 px-3 py-2 text-sm text-text-primary focus:border-primary focus:outline-none"
              placeholder="e.g., Uncollectible receivable past 180 days after final demand"
              required
            />
            <p className="mt-1 text-[11px] text-text-muted">
              Minimum 5 characters ({trimmedReason.length}/500).
            </p>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border-default bg-surface-2 p-3 text-xs text-text-secondary">
            <input
              type="checkbox"
              checked={confirmedIrreversible}
              onChange={(event) => setConfirmedIrreversible(event.target.checked)}
              className="mt-0.5 rounded border-border-default text-primary focus:ring-primary"
            />
            <span>
              I confirm this amount is uncollectible and should be written off via append-only ledger adjustments across open FIFO invoices.
            </span>
          </label>

          <div className="flex items-center justify-end gap-3 border-t border-border-default pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-xl border border-border-default bg-surface px-4 py-2 text-sm font-semibold text-text-primary hover:bg-surface-2 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || outstandingDebt <= 0}
              className="rounded-xl bg-amber-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? 'Writing off…' : 'Confirm Write-Off'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
