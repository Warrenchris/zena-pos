import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { MemoryRouter } from 'react-router-dom';
import Customers from '../Customers';
import customersReducer from '../../store/slices/customersSlice';
import settingsReducer from '../../store/slices/settingsSlice';
import { customersAPI } from '../../services/api';
import { ToastProvider } from '../../components/Toast';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn() },
  customersAPI: {
    getAll: jest.fn(),
    getStatistics: jest.fn(),
    getReceivablesOverview: jest.fn(),
    getCreditAccount: jest.fn(),
    getCreditSales: jest.fn(),
    getCreditRepayments: jest.fn(),
  },
}));

const row = {
  id: 1,
  name: 'aggy',
  email: null,
  phone: '0877343434',
  location: 'Kisumu',
  totalPurchases: '11990.00',
  loyaltyPoints: 3550,
  lastVisit: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000).toISOString(),
};

function renderPage(user = null) {
  const store = configureStore({
    reducer: {
      customers: customersReducer,
      settings: settingsReducer,
      auth: (state = { user }) => state,
    },
  });
  return render(
    <Provider store={store}>
      <MemoryRouter>
        <ToastProvider>
          <Customers />
        </ToastProvider>
      </MemoryRouter>
    </Provider>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  customersAPI.getAll.mockResolvedValue({
    data: {
      customers: [row],
      total: 25,
      totalPages: 3,
      currentPage: 1,
    },
  });
  customersAPI.getStatistics.mockResolvedValue({
    data: { totalCustomers: 40, activeCustomers: 7, totalSpent: 1000 },
  });
  customersAPI.getReceivablesOverview.mockResolvedValue({
    data: {
      report: {
        asOfDate: '2026-11-25',
        scope: { type: 'organization' },
        summary: { openInvoiceCount: 1, outstanding: 5000, overdue: 2000, current: 3000, overdueInvoiceCount: 1 },
        ageing: [],
        exceptions: {},
        reconciliation: { comparisonAvailable: true, accountBalance: 5000, outstandingInvoices: 5000, unallocatedRepayments: 0, residualVariance: 0 },
        topCustomers: [{ customerId: 1, name: 'aggy', phone: '0877343434', invoiceCount: 1, outstanding: 5000, overdue: 2000, oldestDaysOverdue: 12 }],
      },
    },
  });
  customersAPI.getCreditAccount.mockResolvedValue({
    data: {
      account: {
        id: 10,
        status: 'active',
        creditLimit: 20000,
        currentBalance: 5000,
        availableCredit: 15000,
        paymentTermsDays: 30,
      },
    },
  });
  customersAPI.getCreditSales.mockResolvedValue({ data: { sales: [], pagination: { page: 1, totalPages: 1, total: 0 }, summary: { totalOutstanding: 5000, totalSalesCount: 1 } } });
  customersAPI.getCreditRepayments.mockResolvedValue({ data: { payments: [] } });
});

test('reads flat pagination and opens add and edit dialogs with the customer', async () => {
  renderPage();

  expect(await screen.findByText('aggy')).toBeInTheDocument();
  expect(screen.getByText('Kisumu')).toBeInTheDocument();
  expect(screen.queryByText('No email')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: '0877343434' })).toHaveAttribute('href', 'tel:0877343434');
  expect(screen.getByText('40 days ago')).toBeInTheDocument();
  expect(screen.getByText('Inactive')).toBeInTheDocument();
  expect(screen.getByText('Bought in 30 days')).toBeInTheDocument();
  expect(await screen.findByText('KSh 1,000.00')).toBeInTheDocument();
  expect(screen.getByText('7')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'New Sale' })).toBeInTheDocument();
  expect(screen.getByText(/Page 1 of 3/)).toBeInTheDocument();
  expect(screen.getByText('25')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /next/i })).toBeEnabled();
  expect(customersAPI.getAll).toHaveBeenCalledWith(
    expect.objectContaining({ page: 1, limit: 10, search: '' })
  );

  fireEvent.click(screen.getByRole('button', { name: /add customer/i }));
  expect(await screen.findByRole('heading', { name: /customer account information/i })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save Customer' })).toHaveClass('w-full', 'min-h-[44px]');
  expect(screen.getByRole('button', { name: 'Cancel' }).parentElement).toHaveClass('flex-col-reverse', 'sm:flex-row');

  fireEvent.click(screen.getByTitle('Edit Customer'));
  expect(await screen.findByRole('heading', { name: /edit customer/i })).toBeInTheDocument();
  expect(screen.getByPlaceholderText('Enter customer name')).toHaveValue('aggy');
});

test('keeps the customer profile and order history usable in a narrow viewport', async () => {
  renderPage();

  fireEvent.click((await screen.findByText('aggy')).closest('button'));

  const profileHeading = await screen.findByRole('heading', { name: 'aggy' });
  const profile = profileHeading.closest('.max-w-4xl');
  expect(profile).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-1rem)]');
  expect(profile.querySelector('.overflow-y-auto')).toHaveClass('flex-1', 'min-h-0', 'overscroll-contain');

  const statsGrid = screen.getByText('Total Spend').closest('.grid');
  expect(statsGrid).toHaveClass('grid-cols-1', 'min-[420px]:grid-cols-2', 'md:grid-cols-4');

  const closeButton = screen.getByRole('button', { name: 'Close' });
  expect(closeButton).toHaveClass('w-full', 'min-h-[44px]');
});

test('defaults to Directory tab for managers and switches to Receivables & Ageing on click', async () => {
  renderPage({ id: 9, role: 'manager', shopId: 1 });

  expect(await screen.findByText('aggy')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Directory' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tab', { name: 'Receivables & Ageing' })).toHaveAttribute('aria-selected', 'false');
  expect(screen.getByPlaceholderText('Search customers by name, phone, or email...')).toBeInTheDocument();
  expect(customersAPI.getReceivablesOverview).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('tab', { name: 'Receivables & Ageing' }));
  expect(await screen.findByRole('heading', { name: 'Receivables' })).toBeInTheDocument();
  expect(customersAPI.getReceivablesOverview).toHaveBeenCalledTimes(1);

  fireEvent.click(await screen.findByRole('button', { name: 'aggy' }));
  expect(await screen.findByText('Customer Credit Account')).toBeInTheDocument();
});

test('hides Receivables & Ageing tab for cashiers without credit.report.view', async () => {
  renderPage({ id: 12, role: 'cashier', shopId: 1 });

  expect(await screen.findByText('aggy')).toBeInTheDocument();
  expect(screen.queryByRole('tab', { name: 'Receivables & Ageing' })).not.toBeInTheDocument();
  expect(customersAPI.getReceivablesOverview).not.toHaveBeenCalled();
});
