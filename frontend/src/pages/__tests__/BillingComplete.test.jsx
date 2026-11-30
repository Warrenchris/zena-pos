import React from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import BillingComplete from '../BillingComplete';
import billingReducer, { fetchInvoiceStatusByReference } from '../../store/slices/billingSlice';
import billingService from '../../services/billing.service';

jest.mock('../../services/billing.service', () => ({
  __esModule: true,
  default: {
    getInvoiceStatusByReference: jest.fn(),
  }
}));

function renderPage(initialEntry) {
  const store = configureStore({
    reducer: { billing: billingReducer },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ immutableCheck: false, serializableCheck: false })
  });
  return {
    store,
    ...render(
      <Provider store={store}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/billing/complete" element={<BillingComplete />} />
            <Route path="/billing" element={<div>Billing page</div>} />
          </Routes>
        </MemoryRouter>
      </Provider>
    )
  };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

test('shows confirming then paid only from the backend result', async () => {
  billingService.getInvoiceStatusByReference
    .mockResolvedValueOnce({
      status: 'pending',
      paymentChannel: 'card',
      amount: '2500.00',
      currency: 'KES'
    })
    .mockResolvedValueOnce({
      status: 'paid',
      paymentChannel: 'card',
      amount: '2500.00',
      currency: 'KES',
      paidAt: '2026-11-30T12:00:00Z',
      currentPeriodEnd: '2026-12-30T12:00:00Z'
    });

  renderPage('/billing/complete?tx_ref=INV-100&status=successful');
  expect(screen.getByText('Confirming payment')).toBeInTheDocument();

  await act(async () => {
    await Promise.resolve();
  });
  expect(billingService.getInvoiceStatusByReference).toHaveBeenCalledTimes(1);

  await act(async () => {
    jest.advanceTimersByTime(3000);
    await Promise.resolve();
  });

  expect(await screen.findByText('Payment confirmed')).toBeInTheDocument();
  expect(billingService.getInvoiceStatusByReference).toHaveBeenCalledTimes(2);
});

test('forged successful status stays confirming while backend remains pending', async () => {
  billingService.getInvoiceStatusByReference.mockResolvedValue({
    status: 'pending',
    paymentChannel: 'card',
    amount: '2500.00',
    currency: 'KES'
  });

  renderPage('/billing/complete?tx_ref=INV-100&status=successful');

  await act(async () => {
    await Promise.resolve();
  });

  expect(screen.getByText('Confirming payment')).toBeInTheDocument();
  expect(screen.queryByText('Payment confirmed')).not.toBeInTheDocument();
});

test('timeout shows Check again and do-not-pay-twice guidance', async () => {
  billingService.getInvoiceStatusByReference.mockResolvedValue({
    status: 'pending',
    paymentChannel: 'card',
    amount: '2500.00',
    currency: 'KES'
  });

  renderPage('/billing/complete?tx_ref=INV-100');

  await act(async () => {
    await Promise.resolve();
  });

  for (let i = 0; i < 20; i++) {
    await act(async () => {
      jest.runOnlyPendingTimers();
      await Promise.resolve();
    });
  }

  expect(await screen.findByText('Still processing')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  expect(screen.getByText(/Please do not pay again/i)).toBeInTheDocument();
});

test.each([
  ['failed', 'failed'],
  ['cancelled', 'cancelled']
])('shows retry state for %s status', async (_label, status) => {
  billingService.getInvoiceStatusByReference.mockResolvedValue({
    status,
    paymentChannel: 'card',
    amount: '2500.00',
    currency: 'KES'
  });

  renderPage('/billing/complete?tx_ref=INV-100');

  await act(async () => {
    await Promise.resolve();
  });

  expect(await screen.findByText('Payment not completed')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Retry from Billing' })).toBeInTheDocument();
});

test('missing and unknown tx_ref are handled gracefully', async () => {
  const missing = renderPage('/billing/complete');
  expect(await screen.findByText('Payment reference missing')).toBeInTheDocument();
  missing.unmount();

  jest.clearAllTimers();
  jest.clearAllMocks();
  billingService.getInvoiceStatusByReference.mockRejectedValue({
    response: { status: 404, data: { error: 'Not found' } }
  });

  renderPage('/billing/complete?tx_ref=UNKNOWN');
  await act(async () => {
    await Promise.resolve();
  });
  expect(await screen.findByText('Payment reference not found')).toBeInTheDocument();
});

test('polling stops after paid and clears timers on unmount', async () => {
  billingService.getInvoiceStatusByReference.mockResolvedValue({
    status: 'paid',
    paymentChannel: 'card',
    amount: '2500.00',
    currency: 'KES'
  });

  const view = renderPage('/billing/complete?tx_ref=INV-100');
  await act(async () => {
    await Promise.resolve();
  });
  expect(await screen.findByText('Payment confirmed')).toBeInTheDocument();
  const callsBeforeUnmount = billingService.getInvoiceStatusByReference.mock.calls.length;

  view.unmount();
  await act(async () => {
    jest.runOnlyPendingTimers();
    await Promise.resolve();
  });
  expect(billingService.getInvoiceStatusByReference).toHaveBeenCalledTimes(callsBeforeUnmount);
});

test('Redux status updates do not restart polling', async () => {
  billingService.getInvoiceStatusByReference.mockResolvedValue({
    status: 'pending',
    paymentChannel: 'card',
    amount: '2500.00',
    currency: 'KES'
  });

  const { store } = renderPage('/billing/complete?tx_ref=INV-100');
  await act(async () => {
    await Promise.resolve();
  });

  await act(async () => {
    store.dispatch({
      type: 'billing/fetchInvoiceStatusByReference/fulfilled',
      payload: { status: 'pending' },
      meta: { arg: 'INV-100' }
    });
  });

  for (let i = 0; i < 4; i++) {
    await act(async () => {
      jest.advanceTimersByTime(3000);
      await Promise.resolve();
    });
  }

  expect(billingService.getInvoiceStatusByReference).toHaveBeenCalledTimes(5);
});
