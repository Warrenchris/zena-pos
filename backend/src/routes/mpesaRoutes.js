const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { auth, authzContext, authorize } = require('../middleware/auth');
const sequelize = require('../config/database');
const mpesaService = require('../services/mpesaService');
const { PendingPayment, Sale } = require('../models');
const saleController = require('../controllers/saleController');
const CustomerCreditService = require('../services/CustomerCreditService');
const logger = require('../utils/logger');
const { recordWebhookAuthFailure } = require('../utils/webhookAlerting');

// POST /api/mpesa/initiate (authenticated)
router.post('/initiate',
  auth,
  authzContext,
  authorize({
    permissions: { any: ['create_sales', 'manage_sales', 'access_pos'] },
    shopScope: 'current'
  }),
  async (req, res) => {
  try {
    const { phone, amount, orderId, saleData } = req.body;
    const shopId = req.authz?.scope?.activeShopId || req.shopId || req.user.shopId;

    if (!phone || !amount || !orderId) {
      return res.status(400).json({ error: 'Phone number, amount, and order ID are required.' });
    }

    // Generate single-use cryptographically random verification token
    const callbackToken = crypto.randomBytes(32).toString('hex');

    // Call Daraja API to get CheckoutRequestID with callback verification token in CallBackURL
    const checkoutRequestId = await mpesaService.initiateStkPush({
      phone,
      amount,
      orderId,
      shopId,
      callbackToken
    });

    const isEmployee = req.authz ? req.authz.identity.isEmployee : req.user.isEmployee;
    const identityId = req.authz ? req.authz.identity.id : req.user.id;

    // Enrich saleData with user context and callback verification token
    const enrichedSaleData = {
      ...saleData,
      callbackToken,
      paymentMethod: 'mobile',
      paymentAmount: parseFloat(amount),
      userId: !isEmployee ? identityId : null,
      employeeId: isEmployee ? identityId : null,
      isEmployee: isEmployee,
    };

    // Store a pending payment record
    await PendingPayment.create({
      checkoutRequestId,
      orderId,
      shopId,
      amount,
      status: 'pending',
      paymentChannel: 'mpesa',
      saleData: enrichedSaleData
    });

    res.json({ checkoutRequestId });
  } catch (error) {
    console.error('M-Pesa initiation error:', error);
    res.status(500).json({ error: error.message || 'Failed to initiate M-Pesa STK Push.' });
  }
});

// POST /api/mpesa/callback (unauthenticated - called directly by Safaricom with single-use query token)
router.post('/callback', async (req, res) => {
  try {
    const token = req.query.token;
    if (!token) {
      await recordWebhookAuthFailure({ provider: 'mpesa_pos', ip: req.ip, details: 'missing token' });
      return res.status(401).json({ error: 'Unauthorized callback: missing verification token.' });
    }

    const verification = mpesaService.verifyCallback(req.body);
    const { checkoutRequestId, resultCode, amount, mpesaReceiptNumber } = verification;

    let callbackHandledResult = null;

    await sequelize.transaction(async (t) => {
      const pendingPayment = await PendingPayment.findOne({
        where: { checkoutRequestId },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      if (!pendingPayment) {
        const err = new Error('Pending payment not found.');
        err.statusCode = 404;
        throw err;
      }

      // Authenticate callback: verification token must match single-use token in pending payment
      const expectedToken = pendingPayment.saleData?.callbackToken;
      const providedBuffer = Buffer.from(String(token), 'utf8');
      const expectedBuffer = Buffer.from(String(expectedToken || ''), 'utf8');
      const tokensMatch =
        Boolean(expectedToken) &&
        providedBuffer.length === expectedBuffer.length &&
        crypto.timingSafeEqual(providedBuffer, expectedBuffer);

      if (!tokensMatch) {
        await recordWebhookAuthFailure({
          provider: 'mpesa_pos',
          ip: req.ip,
          details: `invalid token for POS payment ${checkoutRequestId}`
        });
        logger.warn(`[SECURITY ALERT] Invalid M-Pesa verification token for POS payment ${checkoutRequestId}`, {
          requestId: req.requestId || req.id,
          checkoutRequestId
        });
        const err = new Error('Unauthorized callback: invalid verification token.');
        err.statusCode = 401;
        throw err;
      }

      // Check if already processed (Idempotency under pessimistic lock)
      if (pendingPayment.status !== 'pending') {
        callbackHandledResult = { statusCode: 200, body: { message: 'Callback already processed.' } };
        return;
      }

      if (resultCode === 0) {
        // Persist the actual callback-confirmed amount so downstream split checkout
        // can compare the real provider amount with the requested M-Pesa leg.
        const confirmedAmountCents = CustomerCreditService.toCents(amount, 'M-Pesa confirmed amount');
        const requestedAmountCents = CustomerCreditService.toCents(pendingPayment.amount, 'M-Pesa requested amount');
        if (confirmedAmountCents < requestedAmountCents) {
          await pendingPayment.update({ status: 'failed' }, { transaction: t });
          const err = new Error('Paid amount is less than pending payment amount.');
          err.statusCode = 400;
          throw err;
        }

        const saleData = { ...(pendingPayment.saleData || {}) };
        saleData.paymentReference = mpesaReceiptNumber;
        saleData.paymentProvider = 'mpesa';
        saleData.confirmedAmount = CustomerCreditService.toCurrency(confirmedAmountCents);
        saleData.paymentNotes = `M-Pesa STK Push confirmed. Receipt: ${mpesaReceiptNumber}`;

        // Create the sale using extracted logic ONLY if it's a standard checkout (contains items)
        if (saleData && Array.isArray(saleData.items) && saleData.items.length > 0) {
          const userContext = {
            id: saleData.employeeId || saleData.userId,
            isEmployee: saleData.isEmployee
          };

          await saleController.createSaleInternal(
            saleData,
            pendingPayment.shopId,
            userContext,
            null,
            t
          );
        }

        await pendingPayment.update({ 
          status: 'confirmed',
          saleData
        }, { transaction: t });

        callbackHandledResult = { statusCode: 200, body: { message: 'Callback processed successfully.' } };
      } else {
        await pendingPayment.update({ status: 'failed' }, { transaction: t });
        callbackHandledResult = { statusCode: 200, body: { message: 'Payment failed callback recorded.' } };
      }
    });

    res.status(callbackHandledResult.statusCode).json(callbackHandledResult.body);
  } catch (error) {
    console.error('M-Pesa callback handling error:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({ error: error.message || 'Failed to process callback.' });
  }
});

// GET /api/mpesa/status/:checkoutRequestId (authenticated/frontend polling)
router.get('/status/:checkoutRequestId',
  auth,
  authzContext,
  authorize({
    permissions: { any: ['create_sales', 'manage_sales', 'access_pos'] },
    shopScope: 'current'
  }),
  async (req, res) => {
  try {
    const { checkoutRequestId } = req.params;
    const userShopId = req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId;
    const pendingPayment = await PendingPayment.findOne({
      where: { checkoutRequestId }
    });

    if (!pendingPayment || pendingPayment.shopId !== userShopId) {
      return res.status(404).json({ error: 'Pending payment not found.' });
    }

    let saleId = null;
    let gatewayRef = null;
    if (pendingPayment.status === 'confirmed') {
      gatewayRef = pendingPayment.saleData?.paymentReference;
      if (gatewayRef && pendingPayment.saleData?.items) {
        const sale = await Sale.findOne({
          where: { paymentReference: gatewayRef, shopId: pendingPayment.shopId }
        });
        if (sale) {
          saleId = sale.id;
        }
      }
    }

    res.json({ status: pendingPayment.status, saleId, gatewayRef });
  } catch (error) {
    console.error('M-Pesa status query error:', error);
    res.status(500).json({ error: 'Failed to retrieve transaction status.' });
  }
});

module.exports = router;
