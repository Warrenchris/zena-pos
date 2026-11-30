import React, { useEffect, useState } from 'react';
import { CheckCircleIcon, CreditCardIcon, MagnifyingGlassIcon } from '@heroicons/react/24/outline';
import useCurrency from '../hooks/useCurrency';
import { customersAPI } from '../services/api';
import Modal from './ui/Modal';
import Button from './ui/Button';

const formatReceiptDate = (value) => {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('en-KE');
};

export default function CustomerCreditMpesaClaimModal({
  isOpen,
  customer,
  account,
  onClose,
  onSuccess
}) {
  const { format: formatCurrency } = useCurrency();
  const [transactionId, setTransactionId] = useState('');
  const [notes, setNotes] = useState('');
  const [overrideReason, setOverrideReason] = useState('');
  const [verifiedPayment, setVerifiedPayment] = useState(null);
  const [isLookingUp, setIsLookingUp] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState(null);

  useEffect(() => {
    if (isOpen) {
      setTransactionId('');
      setNotes('');
      setOverrideReason('');
      setVerifiedPayment(null);
      setError('');
      setReceipt(null);
    }
  }, [isOpen]);

  if (!isOpen || !customer || !account) return null;

  const normalizedReceipt = transactionId.trim().toUpperCase();
  const receiptIsValid = /^[A-Z0-9]{6,64}$/.test(normalizedReceipt);

  const handleLookup = async (event) => {
    event.preventDefault();
    setError('');
    setVerifiedPayment(null);
    if (!receiptIsValid) {
      setError('Enter a valid M-Pesa receipt code.');
      return;
    }
    setIsLookingUp(true);
    try {
      const response = await customersAPI.lookupMpesaCreditRepayment(customer.id, normalizedReceipt);
      const payment = response.data?.payment;
      if (!payment?.transactionId || !Number.isFinite(Number(payment.amount))) {
        throw new Error('The server did not return a valid confirmed payment.');
      }
      setVerifiedPayment(payment);
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Confirmed M-Pesa payment could not be found.');
    } finally {
      setIsLookingUp(false);
    }
  };

  const handleClaim = async (event) => {
    event.preventDefault();
    setError('');
    if (!verifiedPayment || verifiedPayment.transactionId !== normalizedReceipt) {
      setError('Look up and verify the receipt before claiming it.');
      return;
    }
    const requiresOverride = verifiedPayment.msisdnMatchesCustomer === false;
    if (requiresOverride && overrideReason.trim().length < 5) {
      setError('Sender phone does not match this customer. Enter a manager override reason (at least 5 characters).');
      return;
    }
    setIsSubmitting(true);
    try {
      const response = await customersAPI.claimMpesaCreditRepayment(
        customer.id,
        normalizedReceipt,
        {
          notes: notes.trim() || null,
          ...(requiresOverride ? { overrideReason: overrideReason.trim() } : {})
        }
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
      if (typeof onSuccess === 'function') onSuccess(response.data);
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to claim confirmed M-Pesa payment.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const footer = receipt ? (
    <div className="flex justify-end w-full">
      <Button variant="primary" onClick={onClose}>Done</Button>
    </div>
  ) : (
    <div className="flex flex-wrap justify-end gap-2 w-full">
      <Button variant="outline" onClick={onClose} disabled={isLookingUp || isSubmitting}>Cancel</Button>
      {verifiedPayment ? (
        <Button
          type="button"
          onClick={handleClaim}
          variant="primary"
          leftIcon={CreditCardIcon}
          loading={isSubmitting}
          disabled={isSubmitting || isLookingUp}
        >
          Claim Verified Repayment
        </Button>
      ) : (
        <Button
          type="button"
          onClick={handleLookup}
          variant="primary"
          leftIcon={MagnifyingGlassIcon}
          loading={isLookingUp}
          disabled={!receiptIsValid || isLookingUp || isSubmitting}
        >
          Find Confirmed Payment
        </Button>
      )}
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={isLookingUp || isSubmitting ? () => {} : onClose}
      title={receipt ? 'M-Pesa Repayment Received' : 'Claim M-Pesa Repayment'}
      description={receipt
        ? 'The confirmed Safaricom payment has been recorded against this credit account.'
        : 'Look up a confirmed C2B receipt, review its amount, then claim it against this account.'}
      size="md"
      footer={footer}
    >
      {receipt ? (
        <div className="mx-auto max-w-sm rounded-xl border border-border-default bg-surface p-5 text-text-primary">
          <div className="text-center border-b border-dashed border-border-default pb-4">
            <CheckCircleIcon className="mx-auto h-8 w-8 text-emerald-600" />
            <p className="mt-2 text-xs font-semibold uppercase tracking-widest text-text-secondary">M-Pesa repayment receipt</p>
            <h4 className="mt-1 text-xl font-bold">{receipt.receiptNumber}</h4>
            <p className="mt-1 text-xs text-text-secondary">{formatReceiptDate(receipt.paidAt)}</p>
          </div>
          <div className="space-y-3 py-4 text-sm">
            <div className="flex justify-between gap-4"><span className="text-text-secondary">Customer</span><strong>{customer.name}</strong></div>
            <div className="flex justify-between gap-4"><span className="text-text-secondary">M-Pesa receipt</span><strong>{receipt.paymentReference}</strong></div>
            <div className="flex justify-between gap-4"><span className="text-text-secondary">Amount received</span><strong>{formatCurrency(receipt.amount)}</strong></div>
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
          </div>
        </div>
      ) : (
        <form
          id="customer-credit-mpesa-claim-form"
          onSubmit={verifiedPayment ? handleClaim : handleLookup}
          className="space-y-4"
        >
          <div className="rounded-xl border border-border-default bg-surface-2 p-4">
            <div className="text-xs text-text-secondary">Customer</div>
            <div className="font-semibold text-text-primary">{customer.name}</div>
            <div className="mt-3 flex justify-between gap-3 text-sm">
              <span className="text-text-secondary">{Number(account.currentBalance) < 0 ? 'Prepaid credit' : 'Outstanding balance'}</span>
              <strong className={`font-mono ${Number(account.currentBalance) < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-text-primary'}`}>
                {Number(account.currentBalance) < 0 ? formatCurrency(Math.abs(account.currentBalance)) : formatCurrency(account.currentBalance)}
              </strong>
            </div>
          </div>
          <div>
            <label htmlFor="credit-mpesa-receipt" className="mb-1.5 block text-sm font-medium text-text-primary">M-Pesa receipt code *</label>
            <input
              id="credit-mpesa-receipt"
              type="text"
              autoComplete="off"
              maxLength={64}
              value={transactionId}
              onChange={(event) => {
                setTransactionId(event.target.value.toUpperCase().replace(/\s/g, ''));
                setVerifiedPayment(null);
                setError('');
              }}
              placeholder="e.g. QGH7XYZ123"
              required
              className="w-full rounded-xl border border-border-default bg-surface px-3 py-3 font-mono text-lg uppercase tracking-wider text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
            <p className="mt-1 text-xs text-text-secondary">Only Safaricom-confirmed C2B Paybill or Till receipts mapped to an authorized branch can be found.</p>
          </div>

          {verifiedPayment && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-semibold text-text-primary">Confirmed payment found</span>
                <span className="text-xs font-medium text-emerald-700 dark:text-emerald-300">Verified</span>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-sm text-text-secondary">Amount received</span>
                <strong className="text-xl font-semibold text-text-primary">{formatCurrency(verifiedPayment.amount)}</strong>
              </div>
              <div className="flex justify-between gap-3 text-xs text-text-secondary">
                <span>Sender</span><span>{verifiedPayment.msisdn || 'Not supplied'}</span>
              </div>
              <div className="flex justify-between gap-3 text-xs text-text-secondary">
                <span>Account reference</span><span>{verifiedPayment.billRefNumber || 'Not supplied'}</span>
              </div>
              <div className="flex justify-between gap-3 text-xs text-text-secondary">
                <span>Received</span><span>{formatReceiptDate(verifiedPayment.receivedAt)}</span>
              </div>
              <p className="border-t border-emerald-500/20 pt-2 text-xs text-text-secondary">
                This amount is taken from Safaricom&apos;s stored confirmation. It cannot be edited here.
                {Number(verifiedPayment.amount) > Math.max(0, Number(account.currentBalance || 0)) && (
                  <span className="mt-1 block font-semibold text-emerald-700 dark:text-emerald-300">
                    {formatCurrency(Math.max(0, Number(account.currentBalance || 0)))} clears debt and{' '}
                    {formatCurrency(Number(verifiedPayment.amount) - Math.max(0, Number(account.currentBalance || 0)))} will be held as Prepaid credit.
                  </span>
                )}
              </p>
            </div>
          )}

          {verifiedPayment && verifiedPayment.msisdnMatchesCustomer === false && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 space-y-2">
              <p className="text-xs font-semibold text-amber-800 dark:text-amber-300">
                Sender phone number does not match this customer&apos;s phone on file. A manager override reason is required to claim this payment.
              </p>
              <div>
                <label htmlFor="credit-mpesa-override-reason" className="mb-1 block text-xs font-medium text-text-primary">
                  Manager override reason *
                </label>
                <input
                  id="credit-mpesa-override-reason"
                  type="text"
                  maxLength={500}
                  value={overrideReason}
                  onChange={(event) => setOverrideReason(event.target.value)}
                  placeholder="e.g. Paid via spouse / company line confirmed by customer"
                  required
                  className="w-full rounded-lg border border-border-default bg-surface px-3 py-2 text-sm text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                />
              </div>
            </div>
          )}

          {verifiedPayment && (
            <div>
              <label htmlFor="credit-mpesa-notes" className="mb-1.5 block text-sm font-medium text-text-primary">Notes <span className="font-normal text-text-secondary">(optional)</span></label>
              <textarea
                id="credit-mpesa-notes"
                rows={3}
                maxLength={2000}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="Additional details"
                className="w-full resize-y rounded-xl border border-border-default bg-surface px-3 py-2.5 text-sm text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
              />
            </div>
          )}

          {account.status !== 'active' && (
            <div role="status" className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-3 text-sm text-blue-800 dark:text-blue-200">
              This credit account is {account.status}. M-Pesa repayments are accepted to settle balances or add prepaid credit without changing the account status.
            </div>
          )}
          {error && <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-700">{error}</div>}
          <div className="rounded-lg bg-surface-2 px-3 py-2 text-xs text-text-secondary">
            Looking up a receipt does not claim it. The payment is marked as used only when you confirm the repayment.
          </div>
        </form>
      )}
    </Modal>
  );
}
