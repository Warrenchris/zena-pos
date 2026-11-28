'use strict';

const express = require('express');
const router = express.Router();
const customerCreditController = require('../controllers/customerCreditController');
const { auth, authzContext, authorize } = require('../middleware/auth');
const { requireActiveSubscription } = require('../middleware/subscriptionEnforcement');
const { createDistributedRateLimiter } = require('../utils/distributedRateLimiter');
const getClientIp = require('../utils/getClientIp');

// Configurable rate limiter for read-heavy credit portfolio & statement endpoints
const creditReportRateLimiter = (req, res, next) => {
  const customLimit = Number(process.env.CREDIT_REPORT_RATE_LIMIT_PER_MIN);
  const effectiveMax = Number.isFinite(customLimit) && customLimit > 0 ? Math.floor(customLimit) : 60;
  const skipInTest = process.env.NODE_ENV === 'test' && !process.env.CREDIT_REPORT_RATE_LIMIT_PER_MIN;
  const limiter = createDistributedRateLimiter({
    namespace: 'credit_reports',
    windowMs: 60 * 1000,
    max: effectiveMax,
    skip: () => skipInTest,
    keyGenerator: (r) => `${r.authz?.organizationId || r.user?.organizationId || 'anon'}:${r.authz?.principalId || r.user?.id || getClientIp(r) || 'unknown'}`,
    message: {
      error: 'Too many credit report requests. Please try again shortly.',
      code: 'CREDIT_REPORT_RATE_LIMITED'
    }
  });
  return limiter(req, res, next);
};

// All credit routes require authentication, canonical authorization context, and active subscription
router.use(auth);
router.use(authzContext);
router.use(requireActiveSubscription());

/**
 * GET /api/customers/credit/overview
 * Organization/branch-scoped read-only receivables portfolio summary.
 */
router.get(
  '/credit/overview',
  creditReportRateLimiter,
  authorize({ permission: 'credit.report.view', shopScope: 'current' }),
  customerCreditController.getReceivablesOverview
);

/**
 * GET /api/customers/credit/ageing
 * Read-only receivables ageing buckets based on immutable credit-sale ledger due dates.
 */
router.get(
  '/credit/ageing',
  creditReportRateLimiter,
  authorize({ permission: 'credit.report.view', shopScope: 'current' }),
  customerCreditController.getReceivablesAgeing
);

/**
 * GET /api/customers/:customerId/credit-account
 * View customer credit account balance, credit limit, and status.
 * Requires: 'credit.view' permission
 */
router.get(
  '/:customerId/credit-account',
  authorize({
    permission: 'credit.view',
    shopScope: 'current'
  }),
  customerCreditController.getCreditAccount
);

/**
 * GET /api/customers/:customerId/credit-account/sales
 * List credit sales for a customer with payment status, amounts, and due dates.
 * Requires: 'credit.view' permission
 */
router.get(
  '/:customerId/credit-account/sales',
  authorize({
    permission: 'credit.view',
    shopScope: 'current'
  }),
  customerCreditController.getCustomerCreditSales
);

/**
 * GET /api/customers/:customerId/credit-account/statement
 * Generate a read-only credit statement from immutable ledger entries.
 */
router.get(
  '/:customerId/credit-account/statement',
  creditReportRateLimiter,
  authorize({ permission: 'credit.view', shopScope: 'current' }),
  customerCreditController.getCustomerCreditStatement
);

/**
 * POST /api/customers/:customerId/credit-account
 * Initialize or create a customer credit account for the organization.
 * Requires: 'credit.limit.manage' permission
 */
router.post(
  '/:customerId/credit-account',
  authorize({
    permission: 'credit.limit.manage',
    shopScope: 'current'
  }),
  customerCreditController.createCreditAccount
);

/**
 * POST /api/customers/:customerId/credit-account/limit
 * Update customer credit limit transactionally.
 * Requires: 'credit.limit.manage' permission
 */
router.post(
  '/:customerId/credit-account/limit',
  authorize({
    permission: 'credit.limit.manage',
    shopScope: 'current'
  }),
  customerCreditController.updateCreditLimit
);

/**
 * PATCH & POST /api/customers/:customerId/credit-account/terms
 * Update customer credit payment terms (1..365 days) transactionally.
 * Requires: 'credit.limit.manage' permission
 */
router.patch(
  '/:customerId/credit-account/terms',
  authorize({
    permission: 'credit.limit.manage',
    shopScope: 'current'
  }),
  customerCreditController.updatePaymentTerms
);

router.post(
  '/:customerId/credit-account/terms',
  authorize({
    permission: 'credit.limit.manage',
    shopScope: 'current'
  }),
  customerCreditController.updatePaymentTerms
);

/**
 * GET /api/customers/:customerId/credit-account/repayments
 * List repayment receipts within authorized branch scope.
 */
router.get(
  '/:customerId/credit-account/repayments',
  authorize({ permission: 'credit.view', shopScope: 'current' }),
  customerCreditController.getCustomerCreditPayments
);

/**
 * POST /api/customers/:customerId/credit-account/repayments/:paymentId/allocate
 * Allocate a recorded repayment to outstanding invoices within authorized branches.
 */
router.post(
  '/:customerId/credit-account/repayments/:paymentId/allocate',
  authorize({
    permission: 'credit.payment.allocate',
    shopScope: 'current'
  }),
  customerCreditController.allocateRepaymentFIFO
);

/**
 * GET /api/customers/:customerId/credit-account/repayments/mpesa/:transactionId
 * Look up a confirmed C2B receipt within authorized branch scope.
 */
router.get(
  '/:customerId/credit-account/repayments/mpesa/:transactionId',
  authorize({
    permission: 'credit.repayment.collect',
    shopScope: 'current'
  }),
  customerCreditController.lookupMpesaRepayment
);

/**
 * POST /api/customers/:customerId/credit-account/repayments/mpesa/:transactionId/claim
 * Claim a verified C2B receipt as a credit repayment.
 */
router.post(
  '/:customerId/credit-account/repayments/mpesa/:transactionId/claim',
  authorize({
    permission: 'credit.repayment.collect',
    shopScope: 'current'
  }),
  customerCreditController.claimMpesaRepayment
);

/**
 * POST /api/customers/:customerId/credit-account/repayments
 * Record a cash repayment against the shared customer credit account.
 * Requires: 'credit.repayment.collect' permission
 */
router.post(
  '/:customerId/credit-account/repayments',
  authorize({
    permission: 'credit.repayment.collect',
    shopScope: 'current'
  }),
  customerCreditController.recordCashRepayment
);

/**
 * POST /api/customers/:customerId/credit-account/write-off
 * Manager/Admin-approved bad-debt write-off (admin/owner by default; managers opt-in).
 * Requires: 'credit.writeoff' permission
 */
router.post(
  '/:customerId/credit-account/write-off',
  authorize({
    permission: 'credit.writeoff',
    shopScope: 'current'
  }),
  customerCreditController.writeOffDebt
);

/**
 * POST /api/customers/:customerId/credit-account/status
 * Update customer credit account status ('active', 'suspended', 'closed').
 * Requires: 'credit.limit.manage' permission
 */
router.post(
  '/:customerId/credit-account/status',
  authorize({
    permission: 'credit.limit.manage',
    shopScope: 'current'
  }),
  customerCreditController.updateAccountStatus
);

module.exports = router;
