import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import SalesReturns from '../SalesReturns';
import SaleDetailModal from '../../components/SaleDetailModal';

const mockShowToast = jest.fn();

jest.mock('react-redux', () => ({
  useSelector: (selector) => selector({
    auth: { user: { role: 'admin', shop: null }, shop: null },
    shops: { shop: null },
    shop: { shop: null },
    settings: {},
  }),
}));

jest.mock('../../hooks/useCurrency', () => {
  const fn = () => ({ format: (value) => `KSh ${Number(value || 0).toFixed(2)}` });
  fn.useCurrency = fn;
  return { __esModule: true, default: fn, useCurrency: fn };
});

jest.mock('../../hooks/usePermissions', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}));

jest.mock('../../hooks/useReceiptSettings', () => ({
  __esModule: true,
  default: () => ({}),
}));

jest.mock('../../components/Toast', () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
  },
  salesAPI: {
    getReturnsSummary: jest.fn(),
    getAllReturns: jest.fn(),
    getEligibleReturnSales: jest.fn(),
    getSaleForReturn: jest.fn(),
    processRefund: jest.fn(),
    getCreditNote: jest.fn(),
  },
  employeesAPI: { getApprovers: jest.fn() },
}));

import api, { salesAPI } from '../../services/api';

beforeEach(() => {
  jest.clearAllMocks();
  salesAPI.getReturnsSummary.mockResolvedValue({
    data: { totalCount: 2, totalAmount: 800, totalItems: 2, uniqueSales: 1 },
  });
  salesAPI.getAllReturns.mockResolvedValue({
    data: {
      data: [
        {
          id: 11,
          saleId: 501,
          productId: 10,
          quantity: 1,
          amount: 300,
          refundAmount: 300,
          refundMethod: 'credit',
          disposition: 'restock',
          reasonCode: 'WRONG_ITEM',
          refundedAt: '2026-11-26T12:00:00.000Z',
          sale: { invoiceNumber: 'INV-501', customerName: 'Jane Credit' },
          product: { name: 'Item A' },
          metadata: {
            creditPortion: 300,
            realPortion: 0,
            method: 'credit',
            manualPayoutRequired: false,
          },
        },
        {
          id: 12,
          saleId: 501,
          productId: 20,
          quantity: 1,
          amount: 500,
          refundAmount: 500,
          refundMethod: 'card',
          disposition: 'restock',
          reasonCode: 'DEFECTIVE',
          refundedAt: '2026-11-26T12:00:00.000Z',
          sale: { invoiceNumber: 'INV-501', customerName: 'Jane Credit' },
          product: { name: 'Item B' },
          metadata: {
            creditPortion: 100,
            realPortion: 400,
            method: 'card',
            manualPayoutRequired: true,
          },
        },
      ],
      pagination: { total: 2, totalPages: 1 },
    },
  });
  salesAPI.getEligibleReturnSales.mockResolvedValue({
    data: {
      sales: [
        { id: 501, invoiceNumber: 'INV-501', total: 1000, createdAt: '2026-11-26T10:00:00.000Z' },
      ],
    },
  });
  salesAPI.getSaleForReturn.mockResolvedValue({
    data: {
      id: 501,
      invoiceNumber: 'INV-501',
      paymentMethod: 'split',
      amountDue: 400,
      amountPaid: 600,
      creditApprovedBy: '1',
      items: [
        { productId: 10, quantity: 1, price: 300, product: { id: 10, name: 'Item A' } },
      ],
      pastRefunds: [],
    },
  });
  salesAPI.getCreditNote.mockResolvedValue({
    data: {
      creditNoteNumber: 'CN-0001',
      originalInvoiceNumber: 'INV-501',
      issuedAt: '2026-11-26T12:00:00.000Z',
      customer: { name: 'Jane Credit' },
      totalRefundAmount: 800,
      creditReduced: 400,
      returnedToCustomer: 400,
      manualPayoutRequired: true,
      manualPayoutAmount: 400,
      items: [
        {
          productName: 'Item B',
          quantity: 1,
          unitPrice: 500,
          refundAmount: 500,
          creditPortion: 100,
          realPortion: 400,
          manualPayoutRequired: true,
        },
      ],
    },
  });
});

test('renders Credit Receivable method, mixed split breakdown, manual payout badge, and filters by method=credit', async () => {
  render(<SalesReturns />);

  expect(await screen.findByText('Manual payout required')).toBeInTheDocument();
  expect(screen.getAllByText('Credit Receivable').length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText(/Credit: KSh 100\.00 • Paid: KSh 400\.00/)).toBeInTheDocument();

  // Filter by Credit Receivable -> calls getAllReturns with method: 'credit'
  const methodSelect = screen.getByDisplayValue('All Refund Methods');
  fireEvent.change(methodSelect, { target: { value: 'credit' } });

  await waitFor(() => {
    expect(salesAPI.getAllReturns).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'credit' })
    );
  });

  // View Credit Note -> shows Receivable Reduced, Paid Amount Reversed, and Manual payout required callout
  const creditNoteButtons = await screen.findAllByTitle('View Credit Note');
  fireEvent.click(creditNoteButtons[0]);

  expect(await screen.findByText('Receivable Reduced (Credit)')).toBeInTheDocument();
  expect(screen.getByText('Paid Amount Reversed')).toBeInTheDocument();
  expect(screen.getByText(/Manual payout required: KSh 400\.00/)).toBeInTheDocument();
});

test('shows automatic receivable-first settlement banner in Process Return modal for credit/split sales', async () => {
  render(<SalesReturns />);

  fireEvent.click(screen.getByRole('button', { name: /process new return/i }));
  expect(await screen.findByRole('heading', { name: 'Process Customer Return' })).toBeInTheDocument();

  const saleSelect = await screen.findByRole('combobox');
  fireEvent.change(saleSelect, { target: { value: '501' } });

  expect(
    await screen.findByText(/Credit \/ Split Receivable Settlement \(Automatic\)/)
  ).toBeInTheDocument();
  expect(screen.getByText(/KSh 400\.00 open/)).toBeInTheDocument();
  expect(screen.getByText(/KSh 600\.00 paid/)).toBeInTheDocument();
});

test('SaleDetailModal displays credit Balance Due, actual Amount Paid, and Processed Refunds with manual payout badge', async () => {
  api.get.mockResolvedValueOnce({
    data: [
      {
        id: 77,
        productId: 20,
        quantity: 1,
        amount: 500,
        refundAmount: 500,
        refundMethod: 'mobile_money',
        product: { name: 'Item B' },
        metadata: {
          creditPortion: 200,
          realPortion: 300,
          manualPayoutRequired: true,
        },
      },
    ],
  });

  render(
    <SaleDetailModal
      isOpen={true}
      onClose={jest.fn()}
      sale={{
        id: 501,
        invoiceNumber: 'INV-501',
        paymentMethod: 'split',
        total: 1000,
        amountPaid: 300,
        amountDue: 200,
        saleStatus: 'partial_refund',
        status: 'completed',
        SaleItems: [{ id: 1, productId: 20, quantity: 2, price: 500, Product: { id: 20, name: 'Item B' } }],
      }}
    />
  );

  expect(await screen.findByText('Processed Refunds (1)')).toBeInTheDocument();
  expect(screen.getByText('Balance Due (Credit)')).toBeInTheDocument();
  expect(screen.getByText('Manual payout required')).toBeInTheDocument();
  expect(screen.getByText(/Credit reduced: KSh 200\.00 • Paid reversed: KSh 300\.00/)).toBeInTheDocument();
});
