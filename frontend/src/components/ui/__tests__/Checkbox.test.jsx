import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import Checkbox from '../Checkbox';

describe('Checkbox UI Primitive', () => {
  test('renders with label and toggles checked state on change', () => {
    const handleChange = jest.fn();
    render(
      <Checkbox
        id="test-checkbox"
        label="Accept Terms"
        checked={false}
        onChange={handleChange}
      />
    );

    const checkbox = screen.getByRole('checkbox', { name: /accept terms/i });
    expect(checkbox).not.toBeChecked();

    fireEvent.click(checkbox);
    expect(handleChange).toHaveBeenCalledTimes(1);
  });

  test('renders error text with role=alert and sets aria-invalid', () => {
    render(
      <Checkbox
        id="err-checkbox"
        label="Required Consent"
        error="You must agree"
      />
    );

    const checkbox = screen.getByRole('checkbox', { name: /required consent/i });
    expect(checkbox).toHaveAttribute('aria-invalid', 'true');

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('You must agree');
  });

  test('renders helper text when no error is present', () => {
    render(
      <Checkbox
        id="help-checkbox"
        label="Newsletter"
        helperText="We will not spam you"
      />
    );

    expect(screen.getByText('We will not spam you')).toBeInTheDocument();
  });

  test('respects disabled attribute', () => {
    render(
      <Checkbox
        id="dis-checkbox"
        label="Disabled Option"
        disabled
      />
    );

    const checkbox = screen.getByRole('checkbox', { name: /disabled option/i });
    expect(checkbox).toBeDisabled();
  });
});
