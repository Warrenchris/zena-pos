import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { MemoryRouter } from 'react-router-dom';
import Signup from '../Signup';
import authReducer from '../../store/slices/authSlice';
import { authAPI } from '../../services/api';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { post: jest.fn() },
  authAPI: { register: jest.fn() }
}));

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate
}));

function renderSignup() {
  const store = configureStore({
    reducer: { auth: authReducer }
  });
  return render(
    <Provider store={store}>
      <MemoryRouter>
        <Signup />
      </MemoryRouter>
    </Provider>
  );
}

describe('Signup Consent Checkboxes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('both consent checkboxes are unticked by default and link to legal pages', () => {
    renderSignup();

    const termsCheckbox = screen.getByRole('checkbox', { name: /terms of service/i });
    const privacyCheckbox = screen.getByRole('checkbox', { name: /privacy policy/i });

    expect(termsCheckbox).not.toBeChecked();
    expect(privacyCheckbox).not.toBeChecked();

    const termsLink = screen.getByRole('link', { name: /terms of service/i });
    expect(termsLink).toHaveAttribute('href', '/terms');
    expect(termsLink).toHaveAttribute('target', '_blank');
    expect(termsLink).toHaveAttribute('rel', 'noopener noreferrer');

    const privacyLink = screen.getByRole('link', { name: /privacy policy/i });
    expect(privacyLink).toHaveAttribute('href', '/privacy');
    expect(privacyLink).toHaveAttribute('target', '_blank');
    expect(privacyLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  test('blocked submit shows inline errors when consent checkboxes are unticked', async () => {
    renderSignup();

    fireEvent.change(screen.getByLabelText(/full name/i), { target: { value: 'Test Merchant' } });
    fireEvent.change(screen.getByLabelText(/email address/i), { target: { value: 'merchant@example.com' } });
    fireEvent.change(screen.getByLabelText(/^password/i), { target: { value: 'Password123!' } });
    fireEvent.change(screen.getByLabelText(/shop name/i), { target: { value: 'My Shop' } });

    const submitBtn = screen.getByRole('button', { name: /create account/i });
    fireEvent.click(submitBtn);

    expect(await screen.findByText(/you must accept the terms of service to register/i)).toBeInTheDocument();
    expect(await screen.findByText(/you must acknowledge the privacy policy to register/i)).toBeInTheDocument();
    expect(authAPI.register).not.toHaveBeenCalled();
  });

  test('submitting with ticked checkboxes calls register with boolean payload', async () => {
    authAPI.register.mockResolvedValueOnce({
      data: {
        user: { id: 10, email: 'merchant@example.com', role: 'admin' },
        shop: { id: 20, name: 'My Shop' },
        token: 'mock-jwt-token'
      }
    });

    renderSignup();

    fireEvent.change(screen.getByLabelText(/full name/i), { target: { value: 'Test Merchant' } });
    fireEvent.change(screen.getByLabelText(/email address/i), { target: { value: 'merchant@example.com' } });
    fireEvent.change(screen.getByLabelText(/^password/i), { target: { value: 'Password123!' } });
    fireEvent.change(screen.getByLabelText(/shop name/i), { target: { value: 'My Shop' } });

    const termsCheckbox = screen.getByRole('checkbox', { name: /terms of service/i });
    const privacyCheckbox = screen.getByRole('checkbox', { name: /privacy policy/i });

    fireEvent.click(termsCheckbox);
    fireEvent.click(privacyCheckbox);

    expect(termsCheckbox).toBeChecked();
    expect(privacyCheckbox).toBeChecked();

    const submitBtn = screen.getByRole('button', { name: /create account/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(authAPI.register).toHaveBeenCalledTimes(1);
    });

    const payload = authAPI.register.mock.calls[0][0];
    expect(payload.agreeTerms).toBe(true);
    expect(typeof payload.agreeTerms).toBe('boolean');
    expect(payload.agreePrivacy).toBe(true);
    expect(typeof payload.agreePrivacy).toBe('boolean');
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard');
  });

  test('server validation failures on consent fields map to inline errors', async () => {
    authAPI.register.mockRejectedValueOnce({
      response: {
        status: 400,
        data: {
          errors: [
            { path: 'agreeTerms', msg: 'Terms acceptance must be boolean true' },
            { path: 'agreePrivacy', msg: 'Privacy acknowledgment must be boolean true' }
          ]
        }
      }
    });

    renderSignup();

    fireEvent.change(screen.getByLabelText(/full name/i), { target: { value: 'Test Merchant' } });
    fireEvent.change(screen.getByLabelText(/email address/i), { target: { value: 'merchant@example.com' } });
    fireEvent.change(screen.getByLabelText(/^password/i), { target: { value: 'Password123!' } });
    fireEvent.change(screen.getByLabelText(/shop name/i), { target: { value: 'My Shop' } });

    fireEvent.click(screen.getByRole('checkbox', { name: /terms of service/i }));
    fireEvent.click(screen.getByRole('checkbox', { name: /privacy policy/i }));

    fireEvent.click(screen.getByRole('button', { name: /create account/i }));

    expect(await screen.findByText('Terms acceptance must be boolean true')).toBeInTheDocument();
    expect(await screen.findByText('Privacy acknowledgment must be boolean true')).toBeInTheDocument();
  });
});
