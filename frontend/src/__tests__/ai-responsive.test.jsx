import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AIInsights from '../pages/AIInsights';
import { PageHeader, PanelError } from '../components/ai/shared';
import api from '../services/api';
import aiService from '../services/ai.service';

jest.mock('../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));

jest.mock('../services/ai.service', () => ({
  __esModule: true,
  default: { detectAnomalies: jest.fn() },
}));

describe('AI analytics responsive layout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    api.get.mockImplementation((url) => {
      if (url === '/api/insights/customer-segments') {
        return Promise.resolve({
          data: {
            segments: [{
              segment_id: 1,
              label: 'Champions',
              customer_count: 12,
              percentage_of_customers: 25,
              avg_total_spend: 12000,
              avg_purchase_frequency: 4,
              avg_days_since_last_purchase: 2,
            }],
          },
        });
      }

      if (url === '/api/insights/daily-sales') {
        return Promise.resolve({
          data: { daily_data: Array.from({ length: 14 }, (_, index) => ({ date: `2026-11-${String(index + 1).padStart(2, '0')}`, revenue: 1000 })) },
        });
      }

      if (url === '/api/insights/stock-depletion') {
        return Promise.resolve({
          data: {
            alerts: [{
              product_id: 7,
              product_name: 'Long product name',
              current_stock: 3,
              days_until_depletion: 2,
              algorithm: 'moving_average',
              confidence: 'high',
            }],
          },
        });
      }

      return Promise.resolve({ data: {} });
    });

    aiService.detectAnomalies.mockResolvedValue({
      data: {
        anomalies: [{
          date: '2026-11-18',
          revenue: 12000,
          transaction_count: 20,
          severity: 'high',
        }],
      },
    });
  });

  it('keeps analytics tables inside their own horizontal scroll containers', async () => {
    const { container } = render(
      <MemoryRouter>
        <AIInsights />
      </MemoryRouter>,
    );

    expect(await screen.findByText('2026-11-18')).toBeInTheDocument();

    await waitFor(() => {
      expect(container.querySelectorAll('table')).toHaveLength(2);
    });

    const [anomalyTable, depletionTable] = container.querySelectorAll('table');
    expect(anomalyTable).toHaveClass('min-w-[40rem]');
    expect(anomalyTable.parentElement).toHaveClass('overflow-x-auto', 'min-w-0');
    expect(depletionTable).toHaveClass('min-w-[48rem]');
    expect(depletionTable.parentElement).toHaveClass('overflow-x-auto', 'min-w-0');
  });

  it('wraps long AI page headings and service error messages', () => {
    const longMessage = 'An extremely long service error without a convenient line break '.repeat(4);
    const { container } = render(
      <>
        <PageHeader title={longMessage} description={longMessage} />
        <PanelError message={longMessage} />
      </>,
    );

    expect(screen.getByRole('heading', { level: 1 })).toHaveClass('break-words');
    expect(container.querySelector('.min-w-0.break-words')).toBeInTheDocument();
  });
});
