import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import SalesReturns from '../SalesReturns';

jest.mock('react-redux', () => ({
  useSelector: (selector) => selector({
    auth: { user: { role: 'admin', shop: null } },
    shops: { shop: null },
    settings: {},
  }),
}));

jest.mock('../../hooks/useCurrency', () => ({
  useCurrency: () => ({ format: (value) => `KSh ${Number(value || 0).toFixed(2)}` }),
}));

jest.mock('../../components/Toast', () => ({
  useToast: () => ({ showToast: jest.fn() }),
}));

jest.mock('../../services/api', () => ({
  salesAPI: {
    getReturnsSummary: jest.fn(),
    getAllReturns: jest.fn(),
    getAll: jest.fn(),
    getEligibleReturnSales: jest.fn(),
    getSaleForReturn: jest.fn(),
    processRefund: jest.fn(),
  },
  employeesAPI: { getAll: jest.fn(), getApprovers: jest.fn() },
}));

import { salesAPI, employeesAPI } from '../../services/api';

beforeEach(() => {
  salesAPI.getReturnsSummary.mockResolvedValue({
    data: { totalCount: 0, totalAmount: 0, totalItems: 0, uniqueSales: 0 },
  });
  salesAPI.getAllReturns.mockResolvedValue({
    data: { data: [], pagination: { total: 0, totalPages: 1 } },
  });
  salesAPI.getAll.mockResolvedValue({ data: { sales: [] } });
  salesAPI.getEligibleReturnSales.mockResolvedValue({ data: { sales: [] } });
  salesAPI.getSaleForReturn.mockResolvedValue({ data: { items: [], pastRefunds: [] } });
  salesAPI.processRefund.mockResolvedValue({ data: { success: true } });
  employeesAPI.getApprovers.mockResolvedValue({
    data: [{ id: 1, name: 'Warren Chris', email: 'warren@sokosafi.co.ke', role: 'admin' }]
  });
});

test('keeps the process-return workflow actions touch-friendly on narrow screens', async () => {
  render(<SalesReturns />);

  fireEvent.click(screen.getByRole('button', { name: /process new return/i }));

  expect(await screen.findByRole('heading', { name: 'Process Customer Return' })).toBeInTheDocument();
  await waitFor(() => expect(salesAPI.getEligibleReturnSales).toHaveBeenCalledWith({ limit: 50 }));

  const processButton = screen.getByRole('button', { name: 'Process Refund' });
  const cancelButton = screen.getByRole('button', { name: 'Cancel' });
  expect(processButton).toHaveClass('w-full', 'sm:w-auto', 'min-h-[44px]');
  expect(cancelButton).toHaveClass('w-full', 'sm:w-auto', 'min-h-[44px]');
  expect(processButton.parentElement).toHaveClass('flex-col-reverse', 'sm:flex-row');
});

test('uses stacked mobile metadata and action layouts for return details and credit notes', () => {
  const source = require('fs').readFileSync(require.resolve('../SalesReturns'), 'utf8');
  expect(source).toContain('grid grid-cols-1 sm:grid-cols-2 gap-4 text-small');
  expect(source).toContain('flex flex-col-reverse sm:flex-row gap-3 sm:justify-end');
  expect(source).toContain('flex flex-col-reverse sm:flex-row sm:justify-between sm:items-center');
  expect(source).toContain('w-full sm:w-auto min-h-[44px]');
});

test('preserves saleId and pending return items during threshold manager approval', async () => {
  salesAPI.getEligibleReturnSales.mockResolvedValue({
    data: {
      sales: [
        { id: 187, invoiceNumber: 'INV-187', total: 6000, createdAt: new Date().toISOString() }
      ]
    }
  });

  salesAPI.getSaleForReturn.mockResolvedValue({
    data: {
      id: 187,
      invoiceNumber: 'INV-187',
      paymentMethod: 'cash',
      items: [
        {
          productId: 42,
          quantity: 2,
          price: 3000,
          product: { id: 42, name: 'Expensive Item' }
        }
      ],
      pastRefunds: []
    }
  });

  // First call to processRefund fails with 403 threshold exceeded
  salesAPI.processRefund
    .mockRejectedValueOnce({
      response: {
        status: 403,
        data: { error: 'Refund total (6000 KSh) exceeds unapproved threshold. Manager approval required.' }
      }
    })
    .mockResolvedValueOnce({
      data: { success: true }
    });

  render(<SalesReturns />);

  fireEvent.click(screen.getByRole('button', { name: /process new return/i }));
  expect(await screen.findByRole('heading', { name: 'Process Customer Return' })).toBeInTheDocument();

  // Select sale 187 once sales list has loaded
  const saleSelect = await screen.findByRole('combobox');
  fireEvent.change(saleSelect, { target: { value: '187' } });

  // Wait for line items to load
  await waitFor(() => expect(screen.getByText('Expensive Item')).toBeInTheDocument());

  // Fill in return quantity and disposition
  const qtyInput = screen.getByRole('spinbutton');
  fireEvent.change(qtyInput, { target: { value: '2' } });

  const selects = screen.getAllByRole('combobox');
  // First combobox is sale select, second is disposition, third is reason code, fourth is refund method
  const dispositionSelect = selects[1];
  fireEvent.change(dispositionSelect, { target: { value: 'restock' } });

  // Click Process Refund -> should trigger 403 and open Manager Approval modal
  fireEvent.click(screen.getByRole('button', { name: 'Process Refund' }));

  expect(await screen.findByRole('heading', { name: 'Manager Approval Required' })).toBeInTheDocument();
  await waitFor(() => expect(employeesAPI.getApprovers).toHaveBeenCalled());

  // Manager password
  const passwordInput = screen.getByPlaceholderText(/enter manager account password/i);
  fireEvent.change(passwordInput, { target: { value: 'secret123' } });

  // Authorize & Process Refund
  fireEvent.click(screen.getByRole('button', { name: 'Authorize & Process Refund' }));

  // Crucial check: verify processRefund was called with saleId 187 (not empty string or null)!
  await waitFor(() => {
    expect(salesAPI.processRefund).toHaveBeenCalledWith(
      '187',
      expect.objectContaining({
        managerApprovalId: '1',
        managerPassword: 'secret123',
        items: expect.arrayContaining([
          expect.objectContaining({
            productId: 42,
            quantity: 2,
            disposition: 'restock'
          })
        ])
      }),
      expect.any(Object)
    );
  });
});
