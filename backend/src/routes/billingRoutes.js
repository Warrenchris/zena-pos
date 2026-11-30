const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { Op } = require('sequelize');
const { auth, authzContext, authorize } = require('../middleware/auth');
const { requireVerifiedEmail } = require('../middleware/requireVerifiedEmail');
const billingService = require('../services/billingService');
const { buildSubscriptionInvoicePdfDoc } = require('../services/subscriptionInvoicePdfService');
const billingPaymentService = require('../services/billingPaymentService');
const entitlementService = require('../services/entitlementService');
const billingNotificationService = require('../services/billingNotificationService');
const { recordWebhookAuthFailure } = require('../utils/webhookAlerting');
const {
  Plan,
  Subscription,
  SubscriptionInvoice,
  Organization,
  Shop,
  OrganizationMembership,
  Employee,
  sequelize
} = require('../models');

const cardStatusVerificationByOrg = new Map();
const CARD_STATUS_VERIFY_COOLDOWN_MS = 5000;

/**
 * GET /api/billing/plans
 * Public endpoint returning all active public billing plans.
 * Excludes internal/hidden 'grandfathered' tier.
 */
router.get('/plans', async (req, res) => {
  try {
    const plans = await Plan.findAll({
      where: {
        isActive: true,
        code: { [Op.ne]: 'grandfathered' }
      },
      attributes: [
        'id',
        'name',
        'code',
        'priceMonthly',
        'currency',
        'maxShops',
        'maxUsers',
        'features'
      ],
      order: [['priceMonthly', 'ASC'], ['id', 'ASC']]
    });

    return res.status(200).json({ plans });
  } catch (error) {
    console.error('Error fetching billing plans:', error);
    return res.status(500).json({ error: 'Failed to fetch billing plans.' });
  }
});

/**
 * GET /api/billing/subscription
 * Returns the calling user's organization's active subscription, current plan details,
 * and current quota consumption (active shops and active members).
 * Access: Authenticated active organization member.
 */
router.get('/subscription', auth, authzContext, authorize(), async (req, res) => {
  try {
    let orgId = req.organizationId ? parseInt(req.organizationId, 10) : (req.user?.organizationId ? parseInt(req.user.organizationId, 10) : null);
    if (!orgId && req.user?.shopId) {
      const callerShop = await Shop.findByPk(req.user.shopId, { attributes: ['organizationId'] });
      orgId = callerShop?.organizationId || null;
    }

    if (!orgId) {
      return res.status(403).json({ error: 'Organization context required.' });
    }

    // Verify caller belongs to this organization
    const membershipWhere = {
      organizationId: orgId,
      status: 'active'
    };
    if (req.user?.isEmployee) {
      membershipWhere.employeeId = req.user.id;
    } else {
      membershipWhere.userId = req.user?.id;
    }

    const membership = await OrganizationMembership.findOne({ where: membershipWhere });
    if (!membership) {
      let hasShopAccess = false;
      if (req.shopId) {
        const callerShop = await Shop.findOne({ where: { id: req.shopId, organizationId: orgId } });
        if (callerShop) hasShopAccess = true;
      }
      if (!hasShopAccess) {
        return res.status(403).json({ error: 'Access denied: user does not belong to this organization.' });
      }
    }

    const subscription = await Subscription.findOne({
      where: { organizationId: orgId },
      include: [{
        model: Plan,
        attributes: [
          'id',
          'name',
          'code',
          'priceMonthly',
          'currency',
          'maxShops',
          'maxUsers',
          'features',
          'isActive'
        ]
      }]
    });

    if (!subscription) {
      return res.status(404).json({ error: 'Subscription not found for this organization.' });
    }

    // Days remaining in trial computation
    let daysRemainingInTrial = null;
    if (subscription.status === 'trialing' && subscription.trialEndsAt) {
      const now = new Date();
      const diffMs = new Date(subscription.trialEndsAt).getTime() - now.getTime();
      daysRemainingInTrial = diffMs > 0 ? Math.ceil(diffMs / (24 * 60 * 60 * 1000)) : 0;
    }

    // Exact count of active shops (same query as shopController.js:createShop)
    const currentActiveShopCount = await Shop.count({
      where: { organizationId: orgId, active: true }
    });

    // Exact count of active members (same logic as employeeController.js:createEmployee)
    const activeMemberships = await OrganizationMembership.findAll({
      where: { organizationId: orgId, status: 'active' },
      attributes: ['userId', 'employeeId']
    });

    const memberEmployeeIds = new Set(
      activeMemberships.filter(m => m.employeeId).map(m => m.employeeId)
    );

    const orgShops = await Shop.findAll({
      where: { organizationId: orgId },
      attributes: ['id']
    });
    const shopIds = orgShops.map(s => s.id);

    let unlinkedEmployeeCount = 0;
    if (shopIds.length > 0) {
      const activeEmployees = await Employee.findAll({
        where: {
          shopId: shopIds,
          status: 'active'
        },
        attributes: ['id']
      });
      unlinkedEmployeeCount = activeEmployees.filter(e => !memberEmployeeIds.has(e.id)).length;
    }

    const currentActiveMemberCount = activeMemberships.length + unlinkedEmployeeCount;

    const plan = subscription.Plan;
    const isUnlimitedShops = plan.maxShops === -1;
    const isUnlimitedUsers = plan.maxUsers === -1;
    const isUnlimited = isUnlimitedShops && isUnlimitedUsers;

    return res.status(200).json({
      subscription: {
        id: subscription.id,
        organizationId: subscription.organizationId,
        status: subscription.status,
        billingCycle: subscription.billingCycle,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        trialEndsAt: subscription.trialEndsAt,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        lastPaymentMethod: subscription.lastPaymentMethod,
        lastPaymentDate: subscription.lastPaymentDate,
        daysRemainingInTrial,
        platformHold: Boolean(subscription.manualHold && ['suspended', 'canceled'].includes(subscription.status)),
        plan: {
          id: plan.id,
          name: plan.name,
          code: plan.code,
          priceMonthly: plan.priceMonthly,
          currency: plan.currency,
          maxShops: plan.maxShops,
          maxUsers: plan.maxUsers,
          features: plan.features,
          isUnlimited
        }
      },
      quotas: {
        shops: {
          current: currentActiveShopCount,
          limit: plan.maxShops,
          isUnlimited: isUnlimitedShops
        },
        users: {
          current: currentActiveMemberCount,
          limit: plan.maxUsers,
          isUnlimited: isUnlimitedUsers
        }
      }
    });
  } catch (error) {
    console.error('Error fetching subscription:', error);
    return res.status(500).json({ error: 'Failed to fetch subscription details.' });
  }
});

/**
 * GET /api/billing/invoices
 * Returns paginated list of subscription renewal invoices for the calling organization.
 * Access: Organization Owner ONLY.
 */
router.get('/invoices', auth, authzContext, authorize({ requireOrgOwner: true }), async (req, res) => {
  try {
    const organizationId = req.organizationId;
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 10;
    const offset = (page - 1) * limit;

    const { count, rows: invoices } = await SubscriptionInvoice.findAndCountAll({
      where: { organizationId },
      attributes: [
        'id',
        'invoiceNumber',
        'amount',
        'currency',
        'status',
        'paymentChannel',
        'paidAt',
        'createdAt'
      ],
      order: [['createdAt', 'DESC']],
      limit,
      offset
    });

    return res.status(200).json({
      invoices,
      total: count,
      totalPages: Math.ceil(count / limit),
      currentPage: page
    });
  } catch (error) {
    console.error('Error fetching subscription invoices:', error);
    return res.status(500).json({ error: 'Failed to fetch subscription invoices.' });
  }
});

/**
 * GET /api/billing/invoices/by-reference/:ref/status
 * Owner-only organization-scoped lookup used by hosted-checkout return pages.
 */
router.get('/invoices/by-reference/:ref/status', auth, authzContext, requireVerifiedEmail, authorize({ requireOrgOwner: true }), async (req, res) => {
  try {
    const organizationId = req.organizationId;
    const invoiceReference = String(req.params.ref || '').trim();
    if (!invoiceReference) {
      return res.status(404).json({ error: 'Subscription invoice not found.' });
    }

    const invoice = await SubscriptionInvoice.findOne({
      where: { invoiceNumber: invoiceReference, organizationId },
      include: [{ model: Subscription, attributes: ['status', 'currentPeriodEnd'] }]
    });
    if (!invoice) {
      return res.status(404).json({ error: 'Subscription invoice not found.' });
    }

    if (invoice.status === 'pending' && invoice.paymentChannel === 'card' && invoice.paymentReference) {
      const throttleKey = `${organizationId}:${invoice.id}`;
      const now = Date.now();
      const lastVerification = cardStatusVerificationByOrg.get(throttleKey) || 0;
      if (now - lastVerification >= CARD_STATUS_VERIFY_COOLDOWN_MS) {
        cardStatusVerificationByOrg.set(throttleKey, now);
        try {
          const verifiedTransaction = await billingPaymentService.verifyCardTransactionByReference(invoice.paymentReference);
          await billingPaymentService.settleVerifiedCardRenewal({
            invoiceId: invoice.id,
            organizationId,
            paymentReference: invoice.paymentReference,
            verifiedTransaction,
            source: 'status reconciliation'
          });
        } catch (err) {
          console.error('Flutterwave status reconciliation verification error:', err.message);
        }
        await invoice.reload();
      }
    }

    const subscription = await Subscription.findByPk(invoice.subscriptionId, {
      attributes: ['status', 'currentPeriodEnd']
    });

    return res.status(200).json({
      status: invoice.status,
      paymentChannel: invoice.paymentChannel,
      amount: invoice.amount,
      currency: invoice.currency,
      paidAt: invoice.paidAt,
      subscriptionStatus: subscription?.status || null,
      currentPeriodEnd: subscription?.currentPeriodEnd || null
    });
  } catch (error) {
    console.error('Error fetching subscription invoice status by reference:', error);
    return res.status(500).json({ error: 'Failed to fetch subscription invoice status.' });
  }
});

/**
 * GET /api/billing/invoices/:id/status
 * Owner-only payment status lookup, organization-scoped.
 */
router.get('/invoices/:id/status', auth, authzContext, requireVerifiedEmail, authorize({ requireOrgOwner: true }), async (req, res) => {
  try {
    const organizationId = req.organizationId;
    const invoiceId = Number(req.params.id);
    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
      return res.status(404).json({ error: 'Subscription invoice not found.' });
    }

    const invoice = await SubscriptionInvoice.findOne({
      where: { id: invoiceId, organizationId },
      include: [{ model: Subscription, attributes: ['status', 'currentPeriodEnd'] }]
    });
    if (!invoice) {
      return res.status(404).json({ error: 'Subscription invoice not found.' });
    }

    if (invoice.status === 'pending' && invoice.paymentChannel === 'card' && invoice.paymentReference) {
      const throttleKey = `${organizationId}:${invoice.id}`;
      const now = Date.now();
      const lastVerification = cardStatusVerificationByOrg.get(throttleKey) || 0;
      if (now - lastVerification >= CARD_STATUS_VERIFY_COOLDOWN_MS) {
        cardStatusVerificationByOrg.set(throttleKey, now);
        try {
          const verifiedTransaction = await billingPaymentService.verifyCardTransactionByReference(invoice.paymentReference);
          await billingPaymentService.settleVerifiedCardRenewal({
            invoiceId: invoice.id,
            organizationId,
            paymentReference: invoice.paymentReference,
            verifiedTransaction,
            source: 'status reconciliation'
          });
        } catch (err) {
          console.error('Flutterwave status reconciliation verification error:', err.message);
          // Gateway errors do not change local state.
        }
        await invoice.reload();
        await invoice.Subscription?.reload();
      }
    }

    await invoice.reload();
    const subscription = await Subscription.findByPk(invoice.subscriptionId, {
      attributes: ['status', 'currentPeriodEnd']
    });

    return res.status(200).json({
      status: invoice.status,
      paymentChannel: invoice.paymentChannel,
      amount: invoice.amount,
      currency: invoice.currency,
      paidAt: invoice.paidAt,
      subscriptionStatus: subscription?.status || null,
      currentPeriodEnd: subscription?.currentPeriodEnd || null
    });
  } catch (error) {
    console.error('Error fetching subscription invoice status:', error);
    return res.status(500).json({ error: 'Failed to fetch subscription invoice status.' });
  }
});

/**
 * GET /api/billing/invoices/:id/pdf
 * Downloads a neutral subscription invoice or payment receipt.
 * Access: Organization Owner ONLY; invoice lookup is always organization-scoped.
 */
router.get('/invoices/:id/pdf', auth, authzContext, authorize({ requireOrgOwner: true }), async (req, res) => {
  try {
    const organizationId = req.organizationId;
    const invoiceId = Number(req.params.id);

    if (!organizationId) {
      return res.status(403).json({ error: 'Organization context required.' });
    }
    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
      return res.status(404).json({ error: 'Subscription invoice not found.' });
    }

    const invoice = await SubscriptionInvoice.findOne({
      where: { id: invoiceId, organizationId },
      include: [
        { model: Organization, attributes: ['id', 'name', 'currency'] },
        { model: Plan, attributes: ['id', 'name', 'code'] },
        { model: Subscription, attributes: ['id', 'billingCycle'] }
      ]
    });

    if (!invoice) {
      return res.status(404).json({ error: 'Subscription invoice not found.' });
    }

    const doc = buildSubscriptionInvoicePdfDoc(invoice);
    const safeInvoiceNumber = String(invoice.invoiceNumber || invoice.id)
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .slice(0, 100);

    const documentPrefix = invoice.status === 'paid' ? 'payment-receipt' : 'subscription-invoice';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${documentPrefix}-${safeInvoiceNumber}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    doc.on('error', (error) => {
      console.error('Error streaming subscription invoice PDF:', error);
      if (!res.headersSent) res.status(500).end();
      else res.destroy(error);
    });
    doc.pipe(res);
    doc.end();
    return undefined;
  } catch (error) {
    console.error('Error generating subscription invoice PDF:', error);
    if (res.headersSent) return res.destroy(error);
    return res.status(500).json({ error: 'Failed to generate subscription invoice PDF.' });
  }
});

/**
 * POST /api/billing/subscription/renew
 * Initiates subscription renewal via M-Pesa STK Push or Flutterwave Card Checkout.
 * Access Control: Organization Owner ONLY.
 */
router.post('/subscription/renew', auth, authzContext, requireVerifiedEmail, authorize({ requireOrgOwner: true }), async (req, res) => {
  try {
    const { channel, phone, planId } = req.body;
    const organizationId = req.organizationId;

    if (!channel || !['mpesa', 'card'].includes(channel)) {
      return res.status(400).json({ error: 'Valid payment channel ("mpesa" or "card") is required.' });
    }

    if (channel === 'mpesa' && !phone) {
      return res.status(400).json({ error: 'Phone number is required for M-Pesa renewal.' });
    }

    // Guard against renewal when organization is under platform hold
    const currentSub = await Subscription.findOne({ where: { organizationId } });
    if (currentSub?.manualHold) {
      return res.status(409).json({
        code: 'PLATFORM_HOLD',
        error: 'Payments are disabled while your account is on hold. Please contact support.'
      });
    }

        // Generate pending invoice for this renewal
    const invoice = await billingService.generateRenewalInvoice(organizationId, planId);

    if (channel === 'mpesa') {
      const initiationResult = await billingPaymentService.initiateMpesaRenewal({
        phone,
        invoice,
        organizationId
      });

      return res.status(200).json({
        success: true,
        channel: 'mpesa',
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        amount: invoice.amount,
        currency: invoice.currency,
        customerMessage: initiationResult.customerMessage
      });
    } else {
      const initiationResult = await billingPaymentService.initiateCardRenewal({
        invoice,
        userEmail: req.user?.email,
        userName: req.user?.name
      });

      return res.status(200).json({
        success: true,
        channel: 'card',
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        amount: invoice.amount,
        currency: invoice.currency,
        paymentReference: initiationResult.paymentReference,
        redirectUrl: initiationResult.redirectUrl
      });
    }
  } catch (error) {
    if (error.code === 'FLUTTERWAVE_NOT_CONFIGURED') {
      return res.status(503).json({
        error: 'Card payments are temporarily unavailable.',
        code: 'FLUTTERWAVE_NOT_CONFIGURED'
      });
    }
    if (error.statusCode) {
      return res.status(error.statusCode).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.details ? error.details : {}),
        ...(error.shops ? { shops: error.shops } : {}),
        ...(error.users ? { users: error.users } : {})
      });
    }
    console.error('Subscription renewal initiation error:', error);
    return res.status(500).json({ error: error.message || 'Failed to initiate subscription renewal.' });
  }
});

/**
 * POST /api/billing/subscription/cancel
 * Schedules subscription cancellation at period end.
 * Access Control: Organization Owner ONLY.
 */
router.post('/subscription/cancel', auth, authzContext, requireVerifiedEmail, authorize({ requireOrgOwner: true }), async (req, res) => {
  try {
    const organizationId = req.organizationId;
    const subscription = await billingService.cancelSubscription(organizationId);
    return res.status(200).json({
      message: 'Subscription will cancel at the end of the current billing period.',
      subscription
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    console.error('Error canceling subscription:', error);
    return res.status(500).json({ error: 'Failed to cancel subscription.' });
  }
});

/**
 * POST /api/billing/subscription/reactivate
 * Reactivates a subscription pending cancellation.
 * Access Control: Organization Owner ONLY.
 */
router.post('/subscription/reactivate', auth, authzContext, requireVerifiedEmail, authorize({ requireOrgOwner: true }), async (req, res) => {
  try {
    const organizationId = req.organizationId;
    const subscription = await billingService.reactivateSubscription(organizationId);
    return res.status(200).json({
      message: 'Subscription successfully reactivated.',
      subscription
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    console.error('Error reactivating subscription:', error);
    return res.status(500).json({ error: 'Failed to reactivate subscription.' });
  }
});

/**
 * POST /api/billing/mpesa/callback
 * Safaricom Daraja STK Push Callback webhook.
 * Public endpoint called directly by Safaricom with single-use query token.
 */
router.post('/mpesa/callback', async (req, res) => {
  const token = req.query.token;
  if (!token) {
    await recordWebhookAuthFailure({ provider: 'mpesa_billing', ip: req.ip, details: 'missing token' });
    return res.status(401).json({ error: 'Unauthorized callback: missing verification token.' });
  }

  const stkCallback = req.body?.Body?.stkCallback;
  if (!stkCallback) {
    return res.status(400).json({ error: 'Invalid Safaricom callback payload structure.' });
  }

  const checkoutRequestId = stkCallback.CheckoutRequestID;
  const resultCode = stkCallback.ResultCode;
  const resultDesc = stkCallback.ResultDesc;

  if (!checkoutRequestId) {
    return res.status(400).json({ error: 'Missing CheckoutRequestID in callback payload.' });
  }

  const t = await sequelize.transaction();
  try {
    // Look up invoice strictly by CheckoutRequestID saved in paymentReference with pessimistic row lock
    const invoice = await SubscriptionInvoice.findOne({
      where: { paymentReference: checkoutRequestId },
      lock: t.LOCK.UPDATE,
      transaction: t
    });

    if (!invoice) {
      await t.rollback();
      return res.status(404).json({ error: 'Subscription invoice not found for this CheckoutRequestID.' });
    }

    // Authenticate callback: verification token must match single-use token stored in invoice metadata (SEC-P1-02 constant-time)
    const expectedToken = invoice.metadata?.callbackToken;
    const providedBuffer = Buffer.from(String(token), 'utf8');
    const expectedBuffer = Buffer.from(String(expectedToken || ''), 'utf8');
    const tokensMatch =
      Boolean(expectedToken) &&
      providedBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(providedBuffer, expectedBuffer);

    if (!tokensMatch) {
      await t.rollback();
      await recordWebhookAuthFailure({
        provider: 'mpesa_billing',
        ip: req.ip,
        details: `invalid token for invoice ${invoice.invoiceNumber}`
      });
      console.warn(`[SECURITY ALERT] Invalid M-Pesa verification token for invoice ${invoice.invoiceNumber}. Provided: ${token}`);
      return res.status(401).json({ error: 'Unauthorized callback: invalid verification token.' });
    }

    // Idempotency check: Already confirmed invoices must NOT extend the period twice
    if (invoice.status === 'paid') {
      await billingService.logBillingActivity({
        organizationId: invoice.organizationId,
        action: 'SUBSCRIPTION_WEBHOOK_IDEMPOTENT_NOOP',
        invoiceId: invoice.id,
        details: `Duplicate M-Pesa callback received for already confirmed invoice ${invoice.invoiceNumber}. No changes made.`
      }, t);
      await t.commit();
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Callback already processed.' });
    }

    // Handle payment failure or user cancellation
    if (resultCode !== 0) {
      invoice.status = 'failed';
      invoice.metadata = {
        ...(invoice.metadata || {}),
        callback: req.body,
        resultCode,
        resultDesc
      };
      await invoice.save({ transaction: t });

      await billingService.logBillingActivity({
        organizationId: invoice.organizationId,
        action: 'SUBSCRIPTION_PAYMENT_FAILED',
        invoiceId: invoice.id,
        details: `M-Pesa payment failed or was cancelled. ResultCode: ${resultCode}, Desc: ${resultDesc}`
      }, t);

      await t.commit();
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Payment failure recorded.' });
    }

    // Handle payment success (resultCode === 0): Assert amount & extract receipt
    const items = stkCallback.CallbackMetadata?.Item || [];
    const amountItem = items.find(i => i.Name === 'Amount');
    const receiptItem = items.find(i => i.Name === 'MpesaReceiptNumber');

    const paidAmount = amountItem ? Number(amountItem.Value) : 0;
    const receiptNumber = receiptItem ? String(receiptItem.Value) : '';

    if (paidAmount < Number(invoice.amount)) {
      invoice.status = 'failed';
      invoice.metadata = {
        ...(invoice.metadata || {}),
        callback: req.body,
        error: 'Amount mismatch',
        paidAmount,
        expectedAmount: invoice.amount
      };
      await invoice.save({ transaction: t });

      await billingService.logBillingActivity({
        organizationId: invoice.organizationId,
        action: 'SUBSCRIPTION_PAYMENT_AMOUNT_MISMATCH',
        invoiceId: invoice.id,
        details: `M-Pesa callback rejected: Paid amount ${paidAmount} is less than required invoice amount ${invoice.amount}.`
      }, t);

      await t.commit();
      return res.status(400).json({ error: 'Paid amount does not match invoice amount.' });
    }

    // In production / non-test environments, perform secondary status query check if credentials are configured
    if (process.env.NODE_ENV !== 'test' && process.env.MPESA_CONSUMER_KEY) {
      try {
        const queryStatus = await billingPaymentService.queryMpesaStkPushStatus({ checkoutRequestId });
        if (queryStatus && queryStatus.ResultCode && String(queryStatus.ResultCode) !== '0') {
          invoice.status = 'failed';
          await invoice.save({ transaction: t });
          await t.commit();
          return res.status(400).json({ error: 'M-Pesa status query indicated unsuccessful payment.' });
        }
      } catch (queryErr) {
        console.warn('Daraja status query verification warning:', queryErr.message);
      }
    }

    // Process confirmed renewal and extend subscription
    await billingService.processConfirmedRenewal({
      invoice,
      paymentMethod: 'mpesa',
      receiptOrTxRef: checkoutRequestId,
      gatewayReference: receiptNumber,
      rawMetadata: req.body,
      transaction: t
    });

    await t.commit();

    // Invalidate Redis entitlement cache after successful commit
    await entitlementService.invalidateOrgEntitlements(invoice.organizationId);

    return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    await t.rollback();
    console.error('M-Pesa callback processing transaction error:', err);
    return res.status(500).json({ error: 'Internal callback processing error.' });
  }
});

/**
 * POST /api/billing/flutterwave/webhook
 * Flutterwave Card Webhook handler.
 * Public endpoint called directly by Flutterwave.
 */
router.post('/flutterwave/webhook', async (req, res) => {
  // 1. Webhook Signature Verification BEFORE touching database
  const secretHash = process.env.FLW_SECRET_HASH;
  const signature = req.headers['verif-hash'];
  const signatureValue = typeof signature === 'string' ? signature : '';
  const secretValue = typeof secretHash === 'string' ? secretHash : '';
  const signatureMatches =
    signatureValue.length > 0 &&
    secretValue.length > 0 &&
    signatureValue.length === secretValue.length &&
    crypto.timingSafeEqual(Buffer.from(signatureValue, 'utf8'), Buffer.from(secretValue, 'utf8'));

  if (!signatureMatches) {
    await recordWebhookAuthFailure({
      provider: 'flutterwave_billing',
      ip: req.ip,
      details: 'invalid verif-hash signature header'
    });
    return res.status(401).json({ error: 'Invalid or missing Flutterwave webhook signature header.' });
  }

  if (req.body?.event !== 'charge.completed') {
    return res.status(400).json({ error: 'Unsupported Flutterwave webhook event.' });
  }

  const data = req.body?.data;
  const transactionId = data?.id;
  const webhookTxRef = data?.tx_ref;

  if (!transactionId) {
    return res.status(400).json({ error: 'Missing transaction id in webhook payload.' });
  }
  if (!webhookTxRef) {
    return res.status(400).json({ error: 'Missing tx_ref in webhook payload.' });
  }

  const replayInvoice = await SubscriptionInvoice.findOne({
    where: { paymentReference: webhookTxRef },
    attributes: ['id', 'invoiceNumber', 'organizationId', 'status']
  });
  if (replayInvoice?.status === 'paid') {
    return res.status(200).json({ message: 'Invoice already processed.' });
  }

  let verifiedTransaction;
  try {
    verifiedTransaction = await billingPaymentService.verifyCardTransaction(transactionId);
  } catch (err) {
    console.error('Flutterwave transaction verification failure:', err.message);
    return res.status(502).json({ error: 'Unable to verify Flutterwave transaction.' });
  }

  const verifiedFields = {
    id: verifiedTransaction.id,
    tx_ref: verifiedTransaction.tx_ref,
    status: verifiedTransaction.status,
    amount: verifiedTransaction.amount,
    currency: verifiedTransaction.currency,
    payment_type: verifiedTransaction.payment_type,
    flw_ref: verifiedTransaction.flw_ref,
    processor_response: verifiedTransaction.processor_response
  };

  const txRef = typeof verifiedTransaction.tx_ref === 'string'
    ? verifiedTransaction.tx_ref
    : null;
  if (!txRef) {
    return res.status(400).json({ error: 'Verified transaction has no tx_ref.' });
  }

  try {
    const settlement = await billingPaymentService.settleVerifiedCardRenewal({
      paymentReference: txRef,
      verifiedTransaction,
      source: 'webhook'
    });

    if (settlement.status === 'not_found') {
      return res.status(404).json({ error: settlement.message });
    }
    if (settlement.status === 'invalid_channel') {
      return res.status(400).json({ error: 'Invoice was not initiated for card payment.' });
    }
    if (settlement.status === 'failed') {
      return res.status(400).json({ error: 'Payment validation failed or payment unsuccessful.' });
    }
    if (settlement.status === 'paid') {
      return res.status(200).json({ status: 'success' });
    }
  } catch (err) {
    console.error('Flutterwave webhook processing transaction error:', err);
    return res.status(500).json({ error: 'Internal webhook processing error.' });
  }
});

module.exports = router;
