import { useEffect, useState } from 'react';
import { ExclamationTriangleIcon, PhoneIcon, XMarkIcon } from '@heroicons/react/24/outline';
import useCurrency from '../hooks/useCurrency';
import { customersAPI } from '../services/api';

const MAX_CREDIT_LIMIT = 99999999.99;
const STRICT_DECIMAL_PATTERN = /^\d+(\.\d{1,2})?$/;
const STRICT_INTEGER_PATTERN = /^\d+$/;

/**
 * Modal for authorizing and initializing a customer credit account
 * (`POST /api/customers/:id/credit-account`, requires `credit.limit.manage`).
 */
export default function CustomerCreditInitModal({ isOpen, customer, onClose, onSuccess, onConflict }) {
  const { format: formatCurrency, getCode } = useCurrency();
  const currencySymbol = getCode?.()?.symbol || 'KSh';
  const [creditLimit, setCreditLimit] = useState('0.00');
  const [paymentTermsDays, setPaymentTermsDays] = useState('30');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setCreditLimit('0.00');
    setPaymentTermsDays('30');
    setSubmitting(false);
    setError('');
  }, [isOpen, customer?.id]);

  if (!isOpen) return null;

  const hasPhone = Boolean(customer?.phone && String(customer.phone).trim());
  const isInactive = customer?.active === false;

  const trimmedLimit = String(creditLimit).trim();
  const limitFormatValid = STRICT_DECIMAL_PATTERN.test(trimmedLimit);
  const parsedLimit = limitFormatValid ? Number(trimmedLimit) : NaN;

  const trimmedTerms = String(paymentTermsDays).trim();
  const termsFormatValid = STRICT_INTEGER_PATTERN.test(trimmedTerms);
  const parsedTerms = termsFormatValid ? Number.parseInt(trimmedTerms, 10) : NaN;

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');

    if (isInactive) {
      setError('This customer is inactive and ineligible for credit authorization. Reactivate the customer profile first.');
      return;
    }

    if (!limitFormatValid || !Number.isFinite(parsedLimit) || parsedLimit < 0) {
      setError('Enter a valid credit limit (up to 2 decimal places, 0 or greater).');
      return;
    }
    if (parsedLimit > MAX_CREDIT_LIMIT) {
      setError('Credit limit cannot exceed 99,999,999.99.');
      return;
    }

    if (!termsFormatValid || !Number.isInteger(parsedTerms) || parsedTerms < 1 || parsedTerms > 365) {
      setError('Payment terms must be a whole number between 1 and 365 days.');
      return;
    }

    setSubmitting(true);
    try {
      const response = await customersAPI.initializeCreditAccount(customer.id, {
        creditLimit: parsedLimit,
        paymentTermsDays: parsedTerms
      });
      onSuccess?.(response.data);
      onClose?.();
    } catch (err) {
      const status = err.response?.status;
      const code = err.response?.data?.code;
      const serverMsg = err.response?.data?.error || err.response?.data?.message;
      if (status === 409) {
        const existingAccount = err.response?.data?.account;
        if (code === 'ACCOUNT_ALREADY_EXISTS' || existingAccount) {
          const limitText = existingAccount && existingAccount.creditLimit !== undefined && existingAccount.creditLimit !== null
            ? formatCurrency(existingAccount.creditLimit)
            : null;
          const termsText = existingAccount && existingAccount.paymentTermsDays !== undefined && existingAccount.paymentTermsDays !== null
            ? `${existingAccount.paymentTermsDays} days`
            : null;
          const details = [limitText ? `limit: ${limitText}` : null, termsText ? `terms: ${termsText}` : null]
            .filter(Boolean)
            .join(', ');
          setError(
            details
              ? `This customer already has a credit account (${details}). The customer card has been refreshed.`
              : 'This customer already has a credit account. The customer card has been refreshed.'
          );
          onConflict?.(err.response?.data);
        } else {
          setError(serverMsg || 'A conflicting credit account state prevented initialization. Refresh and try again.');
        }
      } else if (code === 'CUSTOMER_INACTIVE' || code === 'CUSTOMER_INELIGIBLE') {
        setError(serverMsg || 'Customer is inactive or ineligible for a credit account.');
      } else {
        setError(serverMsg || 'Failed to initialize customer credit account.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="credit-init-title"
    >
      <div className="w-full max-w-md rounded-2xl border border-border-default bg-surface shadow-2xl">
        <div className="flex items-center justify-between border-b border-border-default px-5 py-4">
          <div>
            <h3 id="credit-init-title" className="text-lg font-semibold text-text-primary">
              Authorize Credit Account
            </h3>
            <p className="text-xs text-text-secondary">
              {customer?.name || 'Customer'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg p-2 text-text-secondary hover:bg-surface-2 disabled:opacity-50"
            aria-label="Close credit initialization modal"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} noValidate className="space-y-4 p-5">
          <div className="rounded-xl border border-border-default bg-surface-2 px-3.5 py-2.5 text-xs">
            <div className="font-semibold text-text-primary">{customer?.name || 'Unknown Customer'}</div>
            <div className="mt-1 flex items-center gap-1.5 text-text-secondary">
              <PhoneIcon className="h-3.5 w-3.5 shrink-0" />
              <span>{hasPhone ? customer.phone : 'No phone number on file'}</span>
            </div>
          </div>

          {!hasPhone && (
            <div
              role="note"
              className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300"
            >
              <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                This customer has no phone number on file. M-Pesa repayment claims for this customer will require a manager override.
              </div>
            </div>
          )}

          {isInactive && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300"
            >
              <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                This customer is inactive and ineligible for a credit account. Reactivate the customer profile first.
              </div>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
            >
              {error}
            </div>
          )}

          <div>
            <label htmlFor="init-credit-limit" className="mb-1 block text-xs font-semibold text-text-primary">
              Credit Limit ({currencySymbol})
            </label>
            <input
              id="init-credit-limit"
              type="text"
              inputMode="decimal"
              value={creditLimit}
              onChange={(event) => {
                setCreditLimit(event.target.value);
                if (error) setError('');
              }}
              className="w-full rounded-xl border border-border-default bg-surface-2 px-3 py-2.5 text-sm text-text-primary focus:border-primary focus:outline-none"
              placeholder="0.00"
              disabled={isInactive || submitting}
              required
            />
            <p className="mt-1 text-[11px] text-text-muted">
              0 is allowed for prepaid only accounts (up to 99,999,999.99, max 2 decimal places).
            </p>
          </div>

          <div>
            <label htmlFor="init-payment-terms" className="mb-1 block text-xs font-semibold text-text-primary">
              Payment Terms (days)
            </label>
            <input
              id="init-payment-terms"
              type="text"
              inputMode="numeric"
              value={paymentTermsDays}
              onChange={(event) => {
                setPaymentTermsDays(event.target.value);
                if (error) setError('');
              }}
              className="w-full rounded-xl border border-border-default bg-surface-2 px-3 py-2.5 text-sm text-text-primary focus:border-primary focus:outline-none"
              placeholder="30"
              disabled={isInactive || submitting}
              required
            />
            <p className="mt-1 text-[11px] text-text-muted">
              Whole days between 1 and 365 (default 30 days).
            </p>
          </div>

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
              disabled={submitting || isInactive}
              className="rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? 'Authorizing…' : 'Authorize Credit Account'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
