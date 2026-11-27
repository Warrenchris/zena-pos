import React, { useEffect, useState } from 'react';
import {
  BanknotesIcon,
  CheckCircleIcon,
  PrinterIcon
} from '@heroicons/react/24/outline';
import useCurrency from '../hooks/useCurrency';
import { customersAPI } from '../services/api';
import Modal from './ui/Modal';
import Button from './ui/Button';

const createIdempotencyKey = () => (
  typeof window !== 'undefined' && window.crypto?.randomUUID
    ? window.crypto.randomUUID()
    : `cash-repayment-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
);

const formatReceiptDate = (value) => {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('en-KE');
};

export default function CustomerCreditRepaymentModal({
  isOpen,
  customer,
  account,
  onClose,
  onSuccess
}) {
  const { format: formatCurrency } = useCurrency();
  const [amount, setAmount] = useState('');
  const [paymentReference, setPaymentReference] = useState('');
  const [notes, setNotes] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState(null);
  const [awaitingOverpaymentConfirm, setAwaitingOverpaymentConfirm] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setAmount('');
      setPaymentReference('');
      setNotes('');
      setError('');
      setReceipt(null);
      setAwaitingOverpaymentConfirm(false);
      setIdempotencyKey(createIdempotencyKey());
    }
  }, [isOpen]);

  if (!isOpen || !customer || !account) return null;

  const numericAmount = Number(amount);
  const currentBalanceNum = Number(account.currentBalance || 0);
  const outstandingDebt = Math.max(0, currentBalanceNum);
  const amountIsValid = /^\d+(\.\d{1,2})?$/.test(amount.trim()) &&
    Number.isFinite(numericAmount) &&
    numericAmount > 0 &&
    numericAmount <= 99999999.99;
  const projectedBalance = amountIsValid ? Math.round((currentBalanceNum - numericAmount) * 100) / 100 : currentBalanceNum;
  const projectedPrepaidAmount = amountIsValid && projectedBalance < 0 ? Math.abs(projectedBalance) : 0;
  const exceedsOutstandingBalance = amountIsValid && numericAmount > outstandingDebt;

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');

    if (Number.isFinite(numericAmount) && numericAmount > 99999999.99) {
      setError('Repayment amount cannot exceed 99,999,999.99.');
      return;
    }

    if (!amountIsValid) {
      setError('Enter a valid amount greater than zero.');
      return;
    }

    if (exceedsOutstandingBalance && !awaitingOverpaymentConfirm) {
      setAwaitingOverpaymentConfirm(true);
      return;
    }

    if (!idempotencyKey) {
      setError('A secure request key could not be generated. Close and reopen this dialog.');
      return;
    }

    setIsSubmitting(true);
    try {
      const response = await customersAPI.recordCreditRepayment(
        customer.id,
        {
          amount: amount.trim(),
          paymentMethod: 'cash',
          paymentReference: paymentReference.trim() || null,
          notes: notes.trim() || null
        },
        idempotencyKey
      );
      const savedReceipt = response.data?.receipt;
      if (!savedReceipt?.paymentId) {
        throw new Error('The server did not return a valid repayment receipt.');
      }
      setReceipt({
        ...savedReceipt,
        previousBalance: response.data.previousBalance,
        newBalance: response.data.newBalance
      });
      if (typeof onSuccess === 'function') {
        onSuccess(response.data);
      }
    } catch (err) {
      // Keep the same idempotency key so a retry cannot record the cash twice.
      setError(err.response?.data?.error || err.message || 'Failed to record cash repayment.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePrint = () => {
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  const footer = receipt ? (
    <div className="flex flex-wrap justify-end gap-2 w-full">
      <Button variant="outline" leftIcon={PrinterIcon} onClick={handlePrint}>Print Receipt</Button>
      <Button variant="primary" onClick={onClose}>Done</Button>
    </div>
  ) : (
    <div className="flex flex-wrap justify-end gap-2 w-full">
      <Button variant="outline" onClick={onClose} disabled={isSubmitting}>Cancel</Button>
      {awaitingOverpaymentConfirm ? (
        <>
          <Button
            type="button"
            variant="outline"
            onClick={() => setAwaitingOverpaymentConfirm(false)}
            disabled={isSubmitting}
          >
            Edit Amount
          </Button>
          <Button
            type="submit"
            form="customer-credit-repayment-form"
            variant="primary"
            leftIcon={BanknotesIcon}
            loading={isSubmitting}
            disabled={!amountIsValid || isSubmitting}
          >
            Confirm Overpayment & Record
          </Button>
        </>
      ) : (
        <Button
          type="submit"
          form="customer-credit-repayment-form"
          variant="primary"
          leftIcon={BanknotesIcon}
          loading={isSubmitting}
          disabled={!amountIsValid || isSubmitting}
        >
          Record Cash Payment
        </Button>
      )}
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={isSubmitting ? () => {} : onClose}
      title={receipt ? 'Repayment Received' : 'Record Cash Repayment'}
      description={receipt ? 'A receipt has been created for this payment.' : 'Record money received against the customer’s credit account.'}
      size="md"
      footer={footer}
    >
      {receipt ? (
        <>
          <style>{`
            @media print {
              body * { visibility: hidden !important; }
              #credit-repayment-receipt,
              #credit-repayment-receipt * { visibility: visible !important; }
              #credit-repayment-receipt {
                position: fixed !important;
                inset: 0 auto auto 0 !important;
                width: 100% !important;
                max-width: 420px !important;
                margin: 0 !important;
                padding: 24px !important;
                border: 0 !important;
                box-shadow: none !important;
                background: #fff !important;
                color: #111 !important;
              }
            }
          `}</style>
          <div id="credit-repayment-receipt" className="mx-auto max-w-sm rounded-xl border border-border-default bg-surface p-5 text-text-primary">
            <div className="text-center border-b border-dashed border-border-default pb-4">
              <div className="mx-auto mb-2 flex h-11 w-11 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600">
                <CheckCircleIcon className="h-6 w-6" />
              </div>
              <p className="text-xs font-semibold uppercase tracking-widest text-text-secondary">Cash repayment receipt</p>
              <h4 className="mt-1 text-xl font-bold">{receipt.receiptNumber}</h4>
              <p className="mt-1 text-xs text-text-secondary">{formatReceiptDate(receipt.paidAt)}</p>
            </div>
            <div className="space-y-3 py-4 text-sm">
              <div className="flex justify-between gap-4"><span className="text-text-secondary">Customer</span><strong className="text-right">{receipt.customerName || customer.name}</strong></div>
              <div className="flex justify-between gap-4"><span className="text-text-secondary">Payment method</span><strong>Cash</strong></div>
              {receipt.paymentReference && <div className="flex justify-between gap-4"><span className="text-text-secondary">Reference</span><strong className="text-right break-all">{receipt.paymentReference}</strong></div>}
              <div className="flex justify-between gap-4"><span className="text-text-secondary">Payment ID</span><strong>{receipt.paymentId}</strong></div>
              <div className="border-t border-dashed border-border-default pt-3">
                <div className="flex justify-between items-baseline gap-4"><span className="font-semibold">Amount received</span><strong className="text-xl">{formatCurrency(receipt.amount)}</strong></div>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-text-secondary">Balance before</span>
                <span>
                  {Number(receipt.previousBalance) < 0
                    ? `${formatCurrency(Math.abs(receipt.previousBalance))} (Prepaid credit)`
                    : formatCurrency(receipt.previousBalance)}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-text-secondary">{Number(receipt.newBalance) < 0 ? 'Prepaid credit balance' : 'Balance after'}</span>
                <strong className={Number(receipt.newBalance) < 0 ? 'text-emerald-600 dark:text-emerald-400' : ''}>
                  {Number(receipt.newBalance) < 0
                    ? `${formatCurrency(Math.abs(receipt.newBalance))} (Prepaid credit)`
                    : formatCurrency(receipt.newBalance)}
                </strong>
              </div>
              {receipt.notes && <div className="border-t border-border-default pt-3"><p className="text-xs text-text-secondary">Notes</p><p className="mt-1 whitespace-pre-wrap">{receipt.notes}</p></div>}
            </div>
            <p className="border-t border-dashed border-border-default pt-3 text-center text-[11px] text-text-secondary">Thank you. Keep this receipt for your records.</p>
          </div>
        </>
      ) : (
        <form id="customer-credit-repayment-form" onSubmit={handleSubmit} className="space-y-4">
          <div className="rounded-xl border border-border-default bg-surface-2 p-4">
            <div className="text-xs text-text-secondary">Customer</div>
            <div className="font-semibold text-text-primary">{customer.name}</div>
            <div className="mt-3 flex justify-between gap-3 text-sm">
              <span className="text-text-secondary">{currentBalanceNum < 0 ? 'Prepaid credit' : 'Outstanding balance'}</span>
              <strong className={`font-mono ${currentBalanceNum < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-text-primary'}`}>
                {currentBalanceNum < 0 ? formatCurrency(Math.abs(currentBalanceNum)) : formatCurrency(currentBalanceNum)}
              </strong>
            </div>
          </div>

          {account.status !== 'active' && (
            <div role="status" className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-3 text-sm text-blue-800 dark:text-blue-200">
              This credit account is {account.status}. Repayments are accepted to settle balances or add prepaid credit without changing the account status.
            </div>
          )}

          <div>
            <label htmlFor="credit-repayment-amount" className="mb-1.5 block text-sm font-medium text-text-primary">Amount received *</label>
            <input
              id="credit-repayment-amount"
              type="number"
              inputMode="decimal"
              min="0.01"
              max="99999999.99"
              step="0.01"
              value={amount}
              onChange={(event) => {
                setAmount(event.target.value);
                setAwaitingOverpaymentConfirm(false);
                setError('');
              }}
              placeholder="0.00"
              required
              className="w-full rounded-xl border border-border-default bg-surface px-3 py-3 text-lg font-semibold text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
            {Number.isFinite(numericAmount) && numericAmount > 99999999.99 ? (
              <p role="alert" className="mt-1 text-xs font-medium text-red-600 dark:text-red-400">
                Repayment amount cannot exceed 99,999,999.99.
              </p>
            ) : (
              <p className="mt-1 text-xs text-text-secondary">
                {projectedPrepaidAmount > 0
                  ? `${formatCurrency(outstandingDebt)} clears debt and ${formatCurrency(projectedPrepaidAmount)} will be held as Prepaid credit.`
                  : 'Payments above the outstanding balance are held as customer Prepaid credit.'}
              </p>
            )}
          </div>

          {awaitingOverpaymentConfirm && exceedsOutstandingBalance && (
            <div role="alert" className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-sm space-y-1">
              <p className="font-semibold text-amber-900 dark:text-amber-200">
                Confirm overpayment as Prepaid credit
              </p>
              <p className="text-xs text-amber-800 dark:text-amber-300">
                You entered <strong>{formatCurrency(numericAmount)}</strong>, which exceeds the current outstanding balance of{' '}
                <strong>{formatCurrency(outstandingDebt)}</strong>.{' '}
                <strong>{formatCurrency(projectedPrepaidAmount)}</strong> will be held as Prepaid credit. Click{' '}
                <strong>Confirm Overpayment & Record</strong> below to proceed.
              </p>
            </div>
          )}

          <div>
            <label htmlFor="credit-repayment-reference" className="mb-1.5 block text-sm font-medium text-text-primary">Cash receipt reference <span className="font-normal text-text-secondary">(optional)</span></label>
            <input
              id="credit-repayment-reference"
              type="text"
              maxLength={100}
              value={paymentReference}
              onChange={(event) => setPaymentReference(event.target.value)}
              placeholder="Internal receipt or voucher reference"
              className="w-full rounded-xl border border-border-default bg-surface px-3 py-2.5 text-sm text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
          </div>

          <div>
            <label htmlFor="credit-repayment-notes" className="mb-1.5 block text-sm font-medium text-text-primary">Notes <span className="font-normal text-text-secondary">(optional)</span></label>
            <textarea
              id="credit-repayment-notes"
              rows={3}
              maxLength={2000}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Additional details about this cash payment"
              className="w-full resize-y rounded-xl border border-border-default bg-surface px-3 py-2.5 text-sm text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
          </div>

          {error && <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-700 dark:text-red-300">{error}</div>}

          <div className="rounded-lg bg-surface-2 px-3 py-2 text-xs text-text-secondary">
            Payment method: <strong className="text-text-primary">Cash</strong>. This receipt reduces the balance immediately, allocates open invoices in FIFO order, and holds any excess as Prepaid credit.
          </div>
        </form>
      )}
    </Modal>
  );
}
