'use strict';

jest.mock('axios');
jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}));

const axios = require('axios');

describe('Flutterwave subscription payment hardening', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.clearAllMocks();
  });

  test('verifyCardTransaction verifies by transaction id with timeout and bearer key', async () => {
    process.env.FLW_SECRET_KEY = 'flw-secret';
    axios.get.mockResolvedValueOnce({
      data: {
        status: 'success',
        data: { id: 123, status: 'successful', tx_ref: 'INV-1' }
      }
    });

    const { verifyCardTransaction } = require('../src/services/billingPaymentService');
    const transaction = await verifyCardTransaction(123);

    expect(transaction.tx_ref).toBe('INV-1');
    expect(axios.get).toHaveBeenCalledWith(
      'https://api.flutterwave.com/v3/transactions/123/verify',
      expect.objectContaining({
        timeout: 10000,
        headers: { Authorization: 'Bearer flw-secret' }
      })
    );
  });

  test('initiateCardRenewal throws outside test when FLW_SECRET_KEY is unset', async () => {
    process.env.NODE_ENV = 'development';
    delete process.env.FLW_SECRET_KEY;
    process.env.FLW_BILLING_REDIRECT_URL = 'http://localhost:5173/billing/complete';
    const { initiateCardRenewal } = require('../src/services/billingPaymentService');
    const invoice = {
      invoiceNumber: 'INV-1',
      amount: '100',
      currency: 'KES',
      save: jest.fn()
    };

    await expect(initiateCardRenewal({ invoice })).rejects.toMatchObject({
      code: 'FLUTTERWAVE_NOT_CONFIGURED',
      statusCode: 503
    });
  });

  test('initiateCardRenewal uses the mock checkout only under NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.FLW_SECRET_KEY;
    const { initiateCardRenewal } = require('../src/services/billingPaymentService');
    const invoice = {
      invoiceNumber: 'INV-TEST',
      amount: '100',
      currency: 'KES',
      save: jest.fn()
    };

    const result = await initiateCardRenewal({ invoice });
    expect(result.redirectUrl).toBe('https://checkout.flutterwave.com/mock-pay/INV-TEST');
    expect(invoice.paymentChannel).toBe('card');
  });

  test.each([
    ['FLW_SECRET_KEY', 'Missing required Flutterwave environment variables: FLW_SECRET_KEY'],
    ['FLW_SECRET_HASH', 'Missing required Flutterwave environment variables: FLW_SECRET_HASH'],
    ['FLW_BILLING_REDIRECT_URL', 'Missing required Flutterwave environment variables: FLW_BILLING_REDIRECT_URL']
  ])('production startup rejects missing %s', (missingKey, expectedMessage) => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_PRIVATE_KEY = 'jwt-private';
    process.env.JWT_PUBLIC_KEY = 'jwt-public';
    process.env.DB_NAME = 'test-db';
    process.env.DB_USER = 'test-user';
    process.env.DB_PASS = 'test-pass';
    process.env.FRONTEND_URL = 'https://app.example.com';
    process.env.FLW_SECRET_KEY = 'flw-secret';
    process.env.FLW_SECRET_HASH = 'flw-hash';
    process.env.FLW_BILLING_REDIRECT_URL = 'https://app.example.com/billing/complete';
    delete process.env[missingKey];

    const { validateStartup } = require('../src/utils/startupValidation');
    expect(() => validateStartup()).toThrow(expectedMessage);
  });

  test('production startup rejects a non-HTTPS billing redirect', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_PRIVATE_KEY = 'jwt-private';
    process.env.JWT_PUBLIC_KEY = 'jwt-public';
    process.env.DB_NAME = 'test-db';
    process.env.DB_USER = 'test-user';
    process.env.DB_PASS = 'test-pass';
    process.env.FRONTEND_URL = 'https://app.example.com';
    process.env.FLW_SECRET_KEY = 'flw-secret';
    process.env.FLW_SECRET_HASH = 'flw-hash';
    process.env.FLW_BILLING_REDIRECT_URL = 'http://localhost:5173/billing/complete';

    const { validateStartup } = require('../src/utils/startupValidation');
    expect(() => validateStartup()).toThrow(/Invalid Flutterwave configuration/);
  });

  test('production startup passes with complete HTTPS Flutterwave configuration', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_PRIVATE_KEY = 'jwt-private';
    process.env.JWT_PUBLIC_KEY = 'jwt-public';
    process.env.DB_NAME = 'test-db';
    process.env.DB_USER = 'test-user';
    process.env.DB_PASS = 'test-pass';
    process.env.FRONTEND_URL = 'https://app.example.com';
    process.env.FLW_SECRET_KEY = 'flw-secret';
    process.env.FLW_SECRET_HASH = 'flw-hash';
    process.env.FLW_BILLING_REDIRECT_URL = 'https://app.example.com/billing/complete';

    const { validateStartup } = require('../src/utils/startupValidation');
    expect(() => validateStartup()).not.toThrow();
  });
});
