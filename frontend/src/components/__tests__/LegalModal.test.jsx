import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import LegalModal from '../LegalModal';

describe('LegalModal Component', () => {
  test('renders Terms of Service with Go Back button and full text', () => {
    const handleClose = jest.fn();
    const handleAccept = jest.fn();

    render(
      <LegalModal
        isOpen={true}
        onClose={handleClose}
        type="terms"
        onAccept={handleAccept}
      />
    );

    expect(screen.getByRole('heading', { name: /terms of service/i, level: 3 })).toBeInTheDocument();
    expect(screen.getByText(/1\. agreement to terms/i)).toBeInTheDocument();
    expect(screen.getByText(/2\. subscriptions & billing cycles/i)).toBeInTheDocument();
    expect(screen.getByText(/3\. merchant data & confidentiality/i)).toBeInTheDocument();
    expect(screen.getByText(/4\. service availability & offline continuity/i)).toBeInTheDocument();
    expect(screen.getByText(/5\. termination & cancellation/i)).toBeInTheDocument();
    expect(screen.getByText(/6\. contact information/i)).toBeInTheDocument();

    const goBackBtn = screen.getByRole('button', { name: /go back/i });
    expect(goBackBtn).toBeInTheDocument();

    fireEvent.click(goBackBtn);
    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  test('renders Privacy Policy with Go Back button and full text', () => {
    const handleClose = jest.fn();
    const handleAccept = jest.fn();

    render(
      <LegalModal
        isOpen={true}
        onClose={handleClose}
        type="privacy"
        onAccept={handleAccept}
      />
    );

    expect(screen.getByRole('heading', { name: /privacy policy/i, level: 3 })).toBeInTheDocument();
    expect(screen.getByText(/1\. information we collect/i)).toBeInTheDocument();
    expect(screen.getByText(/2\. how we protect your data/i)).toBeInTheDocument();
    expect(screen.getByText(/3\. sharing of information/i)).toBeInTheDocument();
    expect(screen.getByText(/4\. merchant data rights/i)).toBeInTheDocument();
    expect(screen.getByText(/5\. privacy contact/i)).toBeInTheDocument();

    const goBackBtn = screen.getByRole('button', { name: /go back/i });
    expect(goBackBtn).toBeInTheDocument();

    fireEvent.click(goBackBtn);
    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  test('clicking I Agree & Continue calls onAccept and onClose', () => {
    const handleClose = jest.fn();
    const handleAccept = jest.fn();

    render(
      <LegalModal
        isOpen={true}
        onClose={handleClose}
        type="terms"
        onAccept={handleAccept}
      />
    );

    const agreeBtn = screen.getByRole('button', { name: /i agree & continue/i });
    fireEvent.click(agreeBtn);

    expect(handleAccept).toHaveBeenCalledWith('terms');
    expect(handleClose).toHaveBeenCalledTimes(1);
  });
});
