import React from 'react';
import { render, screen } from '@testing-library/react';
import PageHeader from '../components/ui/PageHeader';
import Table from '../components/ui/Table';

describe('Shared responsive foundations', () => {
  it('keeps page headings and action groups shrinkable on narrow screens', () => {
    const { container } = render(
      <PageHeader
        title="Subscription Management"
        description="Review and manage subscription plans."
        primaryAction={{ label: 'Create subscription', onClick: jest.fn() }}
        breadcrumbs={[
          { label: 'Platform', href: '/platform' },
          { label: 'Subscriptions' },
        ]}
      />,
    );

    const header = container.firstChild;
    expect(header).toHaveClass('min-w-0', 'flex-col');
    expect(header.querySelector('h1')).toHaveClass('break-words');
    expect(header.querySelector('[aria-label="Breadcrumb"] ol')).toHaveClass('flex-wrap');

    const actions = screen.getByRole('button', { name: 'Create subscription' });
    expect(actions).toHaveClass('w-full', 'sm:w-auto');
    expect(actions.parentElement).toHaveClass('w-full', 'min-w-0', 'flex-wrap');
  });

  it('preserves semantic table headers and provides a horizontally scrollable mobile table', () => {
    render(
      <Table
        columns={[
          { key: 'name', label: 'Product' },
          { key: 'quantity', label: 'Quantity' },
        ]}
        data={[{ id: 1, name: 'Coffee', quantity: 4 }]}
      />,
    );

    const table = screen.getByRole('table');
    expect(table).toHaveClass('responsive-table', 'min-w-[40rem]');
    expect(table.parentElement).toHaveClass('overflow-x-auto');
    expect(screen.getByRole('columnheader', { name: 'Product' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Quantity' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Coffee' })).toBeInTheDocument();
  });
});
