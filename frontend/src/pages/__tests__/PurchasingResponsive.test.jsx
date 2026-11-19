import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Purchases from '../Purchases';
import PurchaseOrders from '../PurchaseOrders';
import PurchaseReturns from '../PurchaseReturns';
import api from '../../services/api';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  },
}));

jest.mock('../../hooks/useCurrency', () => ({
  __esModule: true,
  default: () => ({ format: (value) => `KSh ${Number(value || 0).toFixed(2)}` }),
}));

jest.mock('../../components/Toast', () => ({
  useToast: () => ({ showToast: jest.fn() }),
}));

const purchase = {
  id: 1,
  referenceNo: 'PUR-RESP-001',
  supplierName: 'Responsive Supplier',
  purchaseDate: '2026-11-18',
  items: [],
  lineItems: [],
  totalAmount: 250,
  paidAmount: 0,
  paymentStatus: 'UNPAID',
  paymentMethod: 'CASH',
  status: 'RECEIVED',
};

const purchaseOrder = {
  id: 2,
  poNumber: 'PO-RESP-001',
  supplierName: 'Responsive Supplier',
  orderDate: '2026-11-18',
  expectedDeliveryDate: null,
  lineItems: [],
  items: [],
  totalAmount: 500,
  status: 'ORDERED',
};

function renderPage(page) {
  return render(<MemoryRouter>{page}</MemoryRouter>);
}

beforeEach(() => {
  jest.clearAllMocks();
  api.get.mockImplementation((url, config) => {
    if (url === '/api/purchases' && config) {
      return Promise.resolve({
        data: {
          data: [purchase],
          pagination: { page: 1, limit: 10, total: 1, totalPages: 1 },
          summary: {},
        },
      });
    }
    if (url === '/api/purchases') return Promise.resolve({ data: [] });
    if (url === '/api/purchase-orders') {
      return Promise.resolve({
        data: {
          data: [purchaseOrder],
          pagination: { page: 1, limit: 10, total: 1, totalPages: 1 },
          summary: {},
        },
      });
    }
    if (url === '/api/products' || url === '/api/suppliers') {
      return Promise.resolve({ data: [] });
    }
    return Promise.reject(new Error(`Unhandled GET: ${url}`));
  });
});

describe('Purchasing mobile responsiveness', () => {
  it('keeps the Purchases ledger horizontally scrollable and opens the record form', async () => {
    renderPage(<Purchases />);

    expect(await screen.findByText('PUR-RESP-001')).toBeInTheDocument();
    const ledger = screen.getByText('PUR-RESP-001').closest('table');
    expect(ledger).toHaveClass('min-w-[1000px]');
    expect(ledger.parentElement).toHaveClass('overflow-x-auto');

    fireEvent.click(screen.getByRole('button', { name: /record purchase/i }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(dialog.querySelector('.flex-col.sm\\:flex-row')).toBeTruthy();
  });

  it('keeps the Purchase Orders ledger and receiving tables wide enough to scroll', async () => {
    renderPage(<PurchaseOrders />);

    expect(await screen.findByText('PO-RESP-001')).toBeInTheDocument();
    const ledger = screen.getByText('PO-RESP-001').closest('table');
    expect(ledger).toHaveClass('min-w-[950px]');
    expect(ledger.parentElement).toHaveClass('overflow-x-auto');

    fireEvent.click(screen.getByRole('button', { name: /new purchase order/i }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('.flex-col.sm\\:flex-row')).toBeTruthy();
  });

  it('renders the Purchase Returns primary action and opens its responsive form', async () => {
    renderPage(<PurchaseReturns />);

    const processReturn = await screen.findByRole('button', { name: /process return/i });
    expect(processReturn).toBeInTheDocument();

    fireEvent.click(processReturn);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Process Purchase Return')).toBeInTheDocument();
    expect(dialog.querySelector('.flex-col-reverse.sm\\:flex-row')).toBeTruthy();
  });
});
