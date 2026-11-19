import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import DashboardInsightsCarousel from '../components/dashboard/DashboardInsightsCarousel';
import DateRangePicker from '../components/DateRangePicker';

jest.mock('react-calendar', () => ({ Calendar: () => null }));

const makeInsights = (count) => ({
  recommendations: Array.from({ length: count }, (_, index) => ({
    type: 'AI',
    priority: 'medium',
    message: `Recommendation ${index + 1}`,
  })),
});

describe('Dashboard responsive layout', () => {
  it('keeps a long insights pagination inside a horizontally scrollable tab strip', () => {
    const { container } = render(
      <MemoryRouter>
        <DashboardInsightsCarousel insights={makeInsights(13)} />
      </MemoryRouter>,
    );

    const region = screen.getByRole('region', { name: 'Business Insights' });
    const tablist = screen.getByRole('tablist', { name: 'Insight slides' });

    expect(region).toHaveClass('min-w-0', 'overflow-hidden');
    expect(tablist).toHaveClass('min-w-0', 'max-w-full', 'overflow-x-auto');
    expect(screen.getByRole('tab', { name: 'Go to slide 13 of 13' })).toBeInTheDocument();
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(13);
  });

  it('preserves carousel navigation with the responsive pagination controls', () => {
    render(
      <MemoryRouter>
        <DashboardInsightsCarousel insights={makeInsights(3)} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: 'AI Recommendation' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next insight' }));

    expect(screen.getByRole('group', { name: '2 of 3' })).toBeInTheDocument();
    expect(screen.getByText('Recommendation 2')).toBeInTheDocument();
  });

  it('clamps the custom date-range popover to the mobile viewport', () => {
    const date = new Date(2026, 10, 18, 12);

    const { container } = render(
      <DateRangePicker
        startDate={date}
        endDate={date}
        onChange={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Nov 18, 2026/ }));

    const panel = container.querySelector('.fixed.left-2.right-2');
    expect(panel).toBeInTheDocument();
    expect(panel).toHaveClass('max-w-[calc(100vw-1rem)]', 'min-w-0');
  });
});
