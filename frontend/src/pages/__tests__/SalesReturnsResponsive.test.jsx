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
  },
  employeesAPI: { getAll: jest.fn() },
}));

import { salesAPI } from '../../services/api';

beforeEach(() => {
  salesAPI.getReturnsSummary.mockResolvedValue({
    data: { totalCount: 0, totalAmount: 0, totalItems: 0, uniqueSales: 0 },
  });
  salesAPI.getAllReturns.mockResolvedValue({
    data: { data: [], pagination: { total: 0, totalPages: 1 } },
  });
  salesAPI.getAll.mockResolvedValue({ data: { sales: [] } });
});

test('keeps the process-return workflow actions touch-friendly on narrow screens', async () => {
  render(<SalesReturns />);

  fireEvent.click(screen.getByRole('button', { name: /process new return/i }));

  expect(await screen.findByRole('heading', { name: 'Process Customer Return' })).toBeInTheDocument();
  await waitFor(() => expect(salesAPI.getAll).toHaveBeenCalledWith({ limit: 50 }));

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
