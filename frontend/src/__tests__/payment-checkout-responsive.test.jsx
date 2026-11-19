import React from 'react';
import { render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import authReducer from '../store/slices/authSlice';
import shopReducer from '../store/slices/shopSlice';
import settingsReducer from '../store/slices/settingsSlice';
import PaymentModal from '../components/PaymentModal';
import SaleCompleteModal from '../components/SaleCompleteModal';

function createStore() {
  const initialSettings = settingsReducer(undefined, { type: '@@test/init' });

  return configureStore({
    reducer: {
      auth: authReducer,
      shop: shopReducer,
      settings: settingsReducer,
    },
    preloadedState: {
      settings: { ...initialSettings, settings: initialSettings },
    },
  });
}

const currentSale = {
  items: [{ id: 1, name: 'Sugar', price: 150, quantity: 2 }],
  total: 300,
  paymentAmount: '300',
  paymentMethod: 'cash',
  customerId: null,
  customer: { name: 'Walk-in Customer', phone: '', email: '', location: '' },
};

const completedSale = {
  serverData: { invoiceNumber: 'INV-77' },
  items: [{ id: 1, name: 'Sugar', price: 150, quantity: 2 }],
  customer: { name: 'Jane' },
  total: 300,
  paymentMethod: 'cash',
  paymentAmount: 500,
  change: 200,
};

function renderPaymentModal(overrides = {}) {
  return render(
    <Provider store={createStore()}>
      <PaymentModal
        isOpen
        onClose={jest.fn()}
        currentSale={{ ...currentSale, ...overrides.currentSale }}
        onUpdateSale={jest.fn()}
        onPayment={jest.fn()}
        onPaymentSuccess={jest.fn()}
        processingPayment={false}
        paymentError={overrides.paymentError || null}
        setPaymentError={jest.fn()}
      />
    </Provider>
  );
}

function renderSaleCompleteModal() {
  return render(
    <Provider store={createStore()}>
      <SaleCompleteModal
        completedSale={completedSale}
        onNewSale={jest.fn()}
        onClose={jest.fn()}
      />
    </Provider>
  );
}

describe('POS checkout responsive layout', () => {
  it('exposes PaymentModal as an accessible dialog with a pinned footer and scrollable body', () => {
    const { getByTestId } = renderPaymentModal();

    expect(screen.getByRole('dialog', { name: 'Complete Payment' })).toHaveAttribute('aria-modal', 'true');
    expect(getByTestId('payment-modal-body')).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
    expect(getByTestId('payment-modal-footer')).toHaveClass('shrink-0', 'flex-col-reverse');
    expect(screen.getByLabelText('Close payment modal')).toBeInTheDocument();
  });

  it('uses a two-column mobile payment-method selector and accessible selected states', () => {
    const { container } = renderPaymentModal();

    const selector = container.querySelector('.grid-cols-2.sm\\:grid-cols-4');
    expect(selector).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cash' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'M-PESA' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('uses a three-column mobile quick-preset grid with touch-sized controls', () => {
    renderPaymentModal();

    const presets = screen.getByText('Quick Presets').parentElement.querySelector('div');
    expect(presets).toHaveClass('grid-cols-3', 'sm:grid-cols-6');
    expect(presets.querySelectorAll('button')).toHaveLength(6);
    expect(presets.querySelector('button')).toHaveClass('min-h-[44px]');
  });

  it('provides decimal and telephone keyboard hints with associated labels', () => {
    const { rerender } = renderPaymentModal();

    expect(screen.getByLabelText('Amount Received')).toHaveAttribute('inputmode', 'decimal');

    rerender(
      <Provider store={createStore()}>
        <PaymentModal
          isOpen
          onClose={jest.fn()}
          currentSale={{ ...currentSale, paymentMethod: 'mobile' }}
          onUpdateSale={jest.fn()}
          onPayment={jest.fn()}
          onPaymentSuccess={jest.fn()}
          processingPayment={false}
          paymentError={null}
          setPaymentError={jest.fn()}
        />
      </Provider>
    );

    expect(screen.getByLabelText('M-Pesa Phone Number')).toHaveAttribute('inputmode', 'tel');
    expect(screen.getByLabelText('M-Pesa Phone Number')).toHaveAttribute('autocomplete', 'tel');
  });

  it('allows split-payment rows to wrap on mobile and keeps the add-leg control touch-sized', () => {
    renderPaymentModal({ currentSale: { paymentMethod: 'split' } });

    const legs = screen.getAllByTestId('split-payment-leg');
    expect(legs).toHaveLength(2);
    expect(legs[0]).toHaveClass('flex-wrap', 'sm:flex-nowrap');
    expect(screen.getByRole('button', { name: '+ Add Payment Leg' })).toHaveClass('min-h-[44px]');
  });

  it('announces payment errors through an alert region', () => {
    renderPaymentModal({ paymentError: 'Payment could not be verified.' });

    expect(screen.getByRole('alert')).toHaveTextContent('Payment could not be verified.');
  });
});

describe('sale completion responsive layout', () => {
  it('keeps the receipt summary scrollable while checkout actions remain in a separate footer', () => {
    const { getByTestId } = renderSaleCompleteModal();

    expect(getByTestId('sale-complete-body')).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
    expect(getByTestId('sale-complete-footer')).toHaveClass('shrink-0');
    expect(screen.getByText('Printer settings')).toHaveClass('min-h-[44px]');
    expect(screen.getAllByText('KSh 300.00').some((element) => element.classList.contains('text-xl'))).toBe(true);
    expect(screen.getByText('New Sale')).toBeInTheDocument();
  });
});
