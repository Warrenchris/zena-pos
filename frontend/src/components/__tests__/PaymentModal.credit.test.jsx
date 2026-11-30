import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import PaymentModal from '../PaymentModal';
import api from '../../services/api';

let mockAuthUser = { role: 'manager' };

jest.mock('react-redux', () => ({
  useSelector: (selector) => selector({
    auth: { user: mockAuthUser },
    settings: { settings: {} }
  })
}));

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() }
}));

jest.mock('../../hooks/useCurrency', () => () => ({
  format: (value) => `KES ${Number(value || 0).toFixed(2)}`,
  getCode: () => ({ symbol: 'KSh' })
}));

jest.mock('../../sales/prepareSalePayload', () => ({
  prepareSalePayload: jest.fn(async (params) => ({
    salePayload: { ...params },
    meta: {
      idempotencyKey: params.idempotencyKey,
      receiptNumber: 'R-TEST-000001',
      receiptToken: 'test-receipt-token',
      cashierName: 'Manager',
      taxAmount: 0,
      taxRate: 0,
      taxInclusive: false,
      changeAmount: 0
    }
  }))
}));

const baseProps = {
  isOpen: true,
  onClose: jest.fn(),
  currentSale: {
    items: [{ id: 10, name: 'Rice', quantity: 1, price: 1200 }],
    total: 1200,
    paymentMethod: 'credit',
    paymentAmount: 0,
    customerId: 42,
    customer: { id: 42, name: 'Registered Customer', phone: '0712345678' }
  },
  onUpdateSale: jest.fn(),
  onPayment: jest.fn(),
  onPaymentSuccess: jest.fn(),
  processingPayment: false,
  paymentError: null,
  setPaymentError: jest.fn()
};

describe('PaymentModal customer credit checkout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthUser = { role: 'manager' };
    delete window.lastClickTime;
    api.get.mockResolvedValue({
      data: {
        account: {
          id: 9,
          customerId: 42,
          creditLimit: 5000,
          currentBalance: 1000,
          availableCredit: 4000,
          status: 'active',
          paymentTermsDays: 30
        }
      }
    });
  });

  test('loads the registered customer account and enables credit checkout when available credit is sufficient', async () => {
    render(<PaymentModal {...baseProps} />);

    await waitFor(() => expect(api.get).toHaveBeenCalledWith(
      '/api/customers/42/credit-account',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    ));

    expect(await screen.findByText('KES 4000.00')).toBeInTheDocument();
    const completeButton = await screen.findByRole('button', { name: 'Complete Credit Sale' });
    expect(completeButton).toBeEnabled();

    fireEvent.click(completeButton);
    expect(baseProps.onPayment).toHaveBeenCalledTimes(1);
  });

  test('keeps checkout unavailable when the customer has no credit account', async () => {
    api.get.mockRejectedValue({ response: { status: 404, data: { error: 'Credit account not found' } } });
    render(<PaymentModal {...baseProps} />);

    expect(await screen.findByText(/no credit account yet/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Complete Credit Sale' })).toBeDisabled();
    expect(baseProps.onPayment).not.toHaveBeenCalled();
  });

  test('submits one credit leg alongside a real cash payment and carries the due date', async () => {
    const onPaymentSuccess = jest.fn();
    api.post.mockResolvedValue({ data: { id: 501, amountPaid: 600, amountDue: 400, paymentStatus: 'partially_paid' } });
    const splitSale = {
      ...baseProps.currentSale,
      total: 1000,
      paymentMethod: 'split',
      items: [{ id: 11, name: 'Rice', quantity: 1, price: 1000 }]
    };
    function SplitHarness() {
      const [sale, setSale] = React.useState(splitSale);
      return <PaymentModal {...baseProps} currentSale={sale} onUpdateSale={setSale} onPaymentSuccess={onPaymentSuccess} />;
    }

    render(<SplitHarness />);
    const methodSelects = screen.getAllByTestId('split-payment-method');
    fireEvent.change(methodSelects[0], { target: { value: 'credit' } });
    fireEvent.change(methodSelects[1], { target: { value: 'cash' } });

    const legs = screen.getAllByTestId('split-payment-leg');
    fireEvent.change(within(legs[0]).getByRole('spinbutton'), { target: { value: '400' } });
    fireEvent.change(within(legs[1]).getByRole('spinbutton'), { target: { value: '600' } });
    fireEvent.change(screen.getByLabelText('Due date (optional)'), { target: { value: '2026-12-15' } });

    expect(await screen.findByText('KES 4000.00')).toBeInTheDocument();
    const completeButton = screen.getByRole('button', { name: 'Complete Sale' });
    await waitFor(() => expect(completeButton).toBeEnabled());
    fireEvent.click(completeButton);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/api/sales/split',
      expect.objectContaining({
        paymentMethod: 'split',
        creditDueDate: '2026-12-15',
        payments: [
          { paymentMethod: 'credit', amount: 400 },
          { paymentMethod: 'cash', amount: 600 }
        ]
      }),
      expect.objectContaining({ headers: { 'Idempotency-Key': expect.any(String) } })
    ));
    expect(onPaymentSuccess).toHaveBeenCalledWith(expect.objectContaining({ amountDue: 400 }));
  });

  test('does not load or submit a credit account while offline', async () => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    render(<PaymentModal {...baseProps} />);

    expect(await screen.findByText(/require an internet connection/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Complete Credit Sale' })).toBeDisabled();
    expect(api.get).not.toHaveBeenCalled();
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  });

  test('disables the Credit button with a permission-based message when user lacks credit.sale and enables it when granted', async () => {
    mockAuthUser = { role: 'cashier', permissions: ['credit.view'] };
    const { rerender } = render(
      <PaymentModal
        {...baseProps}
        currentSale={{ ...baseProps.currentSale, paymentMethod: 'cash' }}
      />
    );

    const creditBtn = screen.getByRole('button', { name: 'Credit' });
    expect(creditBtn).toBeDisabled();
    expect(creditBtn).toHaveAttribute(
      'title',
      'Selling on credit requires the credit.sale permission. Ask an administrator.'
    );

    mockAuthUser = { role: 'cashier', permissions: ['credit.view', 'credit.sale'] };
    rerender(
      <PaymentModal
        {...baseProps}
        currentSale={{ ...baseProps.currentSale, paymentMethod: 'cash' }}
      />
    );
    expect(screen.getByRole('button', { name: 'Credit' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Credit' })).toHaveAttribute('title', 'Sell on customer credit');
  });
});
