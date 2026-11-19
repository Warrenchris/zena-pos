import fs from 'fs';
import path from 'path';

const source = fs.readFileSync(path.join(__dirname, '../Billing.jsx'), 'utf8');

test('stacks subscription status alerts and keeps their actions within narrow screens', () => {
  expect(source).toContain('flex flex-col sm:flex-row sm:items-center sm:justify-between items-start gap-4');
  expect(source).toContain('flex min-w-0 items-start gap-3');
  expect(source).toContain("subscription?.status === 'suspended'");
  expect(source).toContain("subscription?.status === 'past_due'");
  expect(source).toContain('subscription?.cancelAtPeriodEnd');
});

test('allows subscription metadata and plan names to wrap without changing their values', () => {
  expect(source).toContain('flex flex-wrap items-center justify-between gap-x-3 gap-y-1');
  expect(source).toContain('text-right break-words');
  expect(source).toContain('tracking-tight break-words');
  expect(source).toContain("subscription?.currentPeriodEnd ? formatDateLong(subscription.currentPeriodEnd)");
  expect(source).toContain('Number(plan.priceMonthly || 0).toLocaleString()');
});

test('bounds renewal and cancellation dialogs to the viewport and provides touch-friendly actions', () => {
  expect(source).toContain('max-h-[calc(100dvh-1rem)] overflow-y-auto overscroll-contain');
  expect(source).toContain('flex flex-col-reverse sm:flex-row gap-3');
  expect(source).toContain('w-full sm:w-1/2 min-h-11');
  expect(source).toContain('min-h-11 p-3 rounded-xl border');
  expect(source).toContain('w-full min-h-11 px-3.5 py-2.5');
});

test('preserves existing subscription payment, cancellation, reactivation, and invoice flows', () => {
  expect(source).toContain('dispatch(renewSubscription({');
  expect(source).toContain('dispatch(cancelSubscription())');
  expect(source).toContain('dispatch(reactivateSubscription())');
  expect(source).toContain('billingService.downloadInvoicePdf(invoice.id)');
  expect(source).toContain('channel: paymentChannel');
  expect(source).toContain('planId: selectedPlan.id');
});
