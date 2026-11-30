'use strict';

jest.mock('../src/config/redis', () => ({
  status: 'ready',
  set: jest.fn(),
  del: jest.fn()
}));

jest.mock('../src/models', () => ({
  SubscriptionInvoice: {
    findAll: jest.fn()
  }
}));

jest.mock('../src/services/billingService', () => ({
  checkAndTransitionExpiredSubscriptions: jest.fn(),
}));

jest.mock('../src/services/billingNotificationService', () => ({
  notifyTrialEnding: jest.fn(),
  notifyRenewalDue: jest.fn(),
  notifyAccountSuspended: jest.fn()
}));

jest.mock('../src/services/billingPaymentService', () => ({
  verifyCardTransactionByReference: jest.fn(),
  settleVerifiedCardRenewal: jest.fn()
}));

jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}));

const redisClient = require('../src/config/redis');
const { SubscriptionInvoice } = require('../src/models');
const billingPaymentService = require('../src/services/billingPaymentService');
const { reconcilePendingCardInvoices } = require('../src/services/billingScheduler');

describe('Pending card invoice reconciliation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    redisClient.status = 'ready';
  });

  test('skips when the distributed reconciliation lock is held', async () => {
    redisClient.set.mockResolvedValueOnce(false);

    const result = await reconcilePendingCardInvoices(new Date('2026-11-30T12:00:00Z'));

    expect(result).toEqual({ reconciled: 0, failed: 0, skipped: true });
    expect(SubscriptionInvoice.findAll).not.toHaveBeenCalled();
  });

  test('settles a successful invoice and isolates failures', async () => {
    redisClient.set.mockResolvedValueOnce('OK');
    redisClient.del.mockResolvedValueOnce(1);
    SubscriptionInvoice.findAll.mockResolvedValueOnce([
      { id: 1, organizationId: 10, paymentReference: 'INV-1' },
      { id: 2, organizationId: 11, paymentReference: 'INV-2' }
    ]);
    billingPaymentService.verifyCardTransactionByReference
      .mockResolvedValueOnce({ status: 'successful', tx_ref: 'INV-1' })
      .mockRejectedValueOnce(new Error('gateway timeout'));
    billingPaymentService.settleVerifiedCardRenewal.mockResolvedValueOnce({ status: 'paid' });

    const result = await reconcilePendingCardInvoices(new Date('2026-11-30T12:00:00Z'));

    expect(result).toEqual({ reconciled: 1, failed: 1, skipped: false });
    expect(billingPaymentService.settleVerifiedCardRenewal).toHaveBeenCalledTimes(1);
  });

  test('runs without Redis lock and continues when Redis unavailable', async () => {
    redisClient.status = 'end';
    SubscriptionInvoice.findAll.mockResolvedValueOnce([]);

    const result = await reconcilePendingCardInvoices(new Date('2026-11-30T12:00:00Z'));

    expect(result).toEqual({ reconciled: 0, failed: 0, skipped: false });
  });
});
