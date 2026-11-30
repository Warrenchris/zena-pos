import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useDispatch } from 'react-redux';
import {
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  ArrowLeftIcon
} from '@heroicons/react/24/outline';
import PageHeader from '../components/ui/PageHeader';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Spinner from '../components/ui/Spinner';
import { formatDateLong } from '../utils/formatters';
import { fetchInvoiceStatusByReference } from '../store/slices/billingSlice';

export default function BillingComplete() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const [state, setState] = useState('confirming');
  const [statusData, setStatusData] = useState(null);
  const [missingReference, setMissingReference] = useState(false);
  const timeoutRef = useRef(null);
  const startedAtRef = useRef(Date.now());
  const attemptsRef = useRef(0);

  const txRef = searchParams.get('tx_ref') || '';

  const checkStatus = useCallback(async () => {
    if (!txRef) {
      setMissingReference(false);
      setState('missing');
      return;
    }

    attemptsRef.current += 1;
    const resultAction = await dispatch(fetchInvoiceStatusByReference(txRef));
    if (fetchInvoiceStatusByReference.fulfilled.match(resultAction)) {
      const data = resultAction.payload;
      setStatusData(data);
      if (data.status === 'paid') {
        setState('paid');
        return;
      }
      if (data.status === 'failed' || data.status === 'cancelled' || data.status === 'refunded') {
        setState('failed');
        return;
      }

      if (Date.now() - startedAtRef.current >= 60000) {
        setState('timeout');
        return;
      }

      const delay = attemptsRef.current < 5 ? 3000 : 5000;
      timeoutRef.current = window.setTimeout(checkStatus, delay);
      return;
    }

    if (resultAction.payload?.status === 404) {
      setMissingReference(true);
      setState('missing');
      return;
    }

    if (Date.now() - startedAtRef.current >= 60000) {
      setState('timeout');
      return;
    }

    const delay = attemptsRef.current < 5 ? 3000 : 5000;
    timeoutRef.current = window.setTimeout(checkStatus, delay);
  }, [dispatch, txRef]);

  useEffect(() => {
    startedAtRef.current = Date.now();
    attemptsRef.current = 0;
    checkStatus();
    return () => {
      if (timeoutRef.current) window.clearTimeout(timeoutRef.current);
    };
  }, [checkStatus]);

  const checkAgain = () => {
    startedAtRef.current = Date.now();
    attemptsRef.current = 0;
    setState('confirming');
    checkStatus();
  };

  return (
    <div className="max-w-2xl mx-auto pb-12">
      <PageHeader
        title="Card Payment"
        description="Confirming your Zana POS subscription renewal."
      />

      <Card variant="default" className="p-6 sm:p-8">
        {state === 'confirming' && (
          <div className="text-center py-8">
            <Spinner size="lg" label="Confirming card payment" />
            <h2 className="mt-5 text-h2 font-bold text-text-primary">Confirming payment</h2>
            <p className="mt-2 text-small text-text-secondary">
              Please wait while we verify your checkout with the payment gateway.
            </p>
          </div>
        )}

        {state === 'paid' && (
          <div className="text-center py-6">
            <CheckCircleIcon className="h-14 w-14 text-emerald-500 mx-auto" />
            <h2 className="mt-4 text-h2 font-bold text-text-primary">Payment confirmed</h2>
            <p className="mt-2 text-small text-text-secondary">
              {statusData?.amount !== undefined
                ? `${statusData.currency || 'KES'} ${Number(statusData.amount).toLocaleString()} paid successfully.`
                : 'Your subscription payment was successful.'}
            </p>
            {statusData?.currentPeriodEnd && (
              <p className="mt-2 text-small text-text-secondary">
                New period end: <strong className="text-text-primary">{formatDateLong(statusData.currentPeriodEnd)}</strong>
              </p>
            )}
            <Button
              variant="primary"
              size="md"
              className="mt-6"
              leftIcon={ArrowLeftIcon}
              onClick={() => navigate('/billing')}
            >
              Back to Billing
            </Button>
          </div>
        )}

        {state === 'timeout' && (
          <div className="text-center py-6">
            <ClockIcon className="h-14 w-14 text-amber-500 mx-auto" />
            <h2 className="mt-4 text-h2 font-bold text-text-primary">Still processing</h2>
            <p className="mt-2 text-small text-text-secondary">
              Confirmation can take a few minutes. You will receive an email receipt when it is confirmed.
              Please do not pay again.
            </p>
            <Button variant="primary" size="md" className="mt-6" onClick={checkAgain}>
              Check again
            </Button>
          </div>
        )}

        {state === 'failed' && (
          <div className="text-center py-6">
            <ExclamationTriangleIcon className="h-14 w-14 text-danger mx-auto" />
            <h2 className="mt-4 text-h2 font-bold text-text-primary">Payment not completed</h2>
            <p className="mt-2 text-small text-text-secondary">
              The payment was failed or cancelled. No additional payment has been confirmed.
            </p>
            <Button as={Link} to="/billing" variant="primary" size="md" className="mt-6">
              Retry from Billing
            </Button>
          </div>
        )}

        {state === 'missing' && (
          <div className="text-center py-6">
            <ExclamationTriangleIcon className="h-14 w-14 text-amber-500 mx-auto" />
            <h2 className="mt-4 text-h2 font-bold text-text-primary">
              {missingReference ? 'Payment reference not found' : 'Payment reference missing'}
            </h2>
            <p className="mt-2 text-small text-text-secondary">
              We could not identify this invoice for your organization. Return to Billing to review your invoices.
            </p>
            <Button as={Link} to="/billing" variant="primary" size="md" className="mt-6">
              Back to Billing
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
}
