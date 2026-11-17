import React from 'react';
import { render, screen } from '@testing-library/react';
import Modal from '../ui/Modal';

describe('Modal scroll layout', () => {
  it('provides a constrained panel with an independently scrollable body', () => {
    render(
      <Modal isOpen onClose={() => {}} title="Add employee">
        <div>Employee form content</div>
      </Modal>,
    );

    const dialog = screen.getByRole('dialog');
    const panel = dialog.querySelector('.responsive-modal');
    const scrollRegion = panel.querySelector('.modal-scroll-region');

    expect(panel).toHaveClass('flex', 'flex-col', 'overflow-hidden');
    expect(scrollRegion).toHaveClass(
      'flex-1',
      'min-h-0',
      'overflow-y-auto',
      'overscroll-contain',
    );
    expect(dialog.querySelector('.modal-header')).toHaveClass('shrink-0');
  });

  it('keeps an optional footer outside the scrollable body', () => {
    render(
      <Modal
        isOpen
        onClose={() => {}}
        title="Confirm action"
        footer={<button type="button">Confirm</button>}
      >
        <div>Dialog content</div>
      </Modal>,
    );

    const dialog = screen.getByRole('dialog');
    const scrollRegion = dialog.querySelector('.modal-scroll-region');
    const footer = dialog.querySelector('.modal-footer');

    expect(footer).toHaveClass('shrink-0');
    expect(scrollRegion.contains(footer)).toBe(false);
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
  });
});
