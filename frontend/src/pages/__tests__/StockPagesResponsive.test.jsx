import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import StockAdjustment from '../StockAdjustment';
import StockTransfer from '../StockTransfer';
import api from '../../services/api';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
  },
}));

jest.mock('../../hooks/useCurrency', () => ({
  __esModule: true,
  default: () => ({ format: (value) => `KSh ${Number(value || 0).toFixed(2)}` }),
}));

jest.mock('../../components/Toast', () => ({
  useToast: () => ({ showToast: jest.fn() }),
}));

describe('Stock pages responsive actions and layouts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders and opens the stock adjustment action from the page header', async () => {
    api.get.mockResolvedValue({ data: [] });

    const { container } = render(<StockAdjustment />);

    expect(await screen.findByRole('heading', { name: 'Stock Adjustment Log' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New Adjustment' }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(dialog.querySelector('.grid-cols-1.sm\\:grid-cols-2')).toBeInTheDocument();
    expect(container.querySelector('table')).toHaveClass('min-w-[1050px]');
  });

  it('renders and opens the stock transfer action with stacked mobile branch fields', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/shop/accessible') {
        return Promise.resolve({ data: [{ id: 1, name: 'Main', isCurrent: true }, { id: 2, name: 'Branch 2' }] });
      }
      if (url === '/api/products?pageSize=100') return Promise.resolve({ data: [] });
      if (url === '/api/transfers?pageSize=100') return Promise.resolve({ data: { transfers: [] } });
      return Promise.reject(new Error(`Unexpected GET: ${url}`));
    });

    const { container } = render(<StockTransfer />);

    expect(await screen.findByRole('heading', { name: 'Inter-Location Stock Transfer' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New Transfer' }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(dialog.querySelector('.grid-cols-1.sm\\:grid-cols-2')).toBeInTheDocument();
    expect(container.querySelector('table')).toHaveClass('min-w-[950px]');
  });
});
