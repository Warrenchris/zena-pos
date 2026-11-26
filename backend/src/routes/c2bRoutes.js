const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const sequelize = require('../config/database');
const { auth, authzContext, authorize } = require('../middleware/auth');
const { MpesaIncomingPayment } = require('../models');
const mpesaService = require('../services/mpesaService');
const logger = require('../utils/logger');

// ---------------------------------------------------------------------------
// /validation (POST, GET, HEAD)
// Safaricom calls this BEFORE processing the payment or during handshake test.
// Must respond within 5 seconds. Only uniquely configured branch shortcodes are accepted.
// ---------------------------------------------------------------------------
router.all('/validation', async (req, res) => {
  if (req.method === 'HEAD') return res.status(200).end();
  if (req.method === 'GET') return res.json({ ResultCode: '0', ResultDesc: 'Accepted' });
  logger.info('[C2B] Validation request received', {
    method: req.method,
    transactionId: req.body?.TransID,
    amount: req.body?.TransAmount,
    msisdn: '[REDACTED]'
  });
  try {
    const shortcode = String(req.body?.BusinessShortCode || req.body?.ShortCode || '').trim();
    if (!shortcode) {
      return res.status(400).json({ ResultCode: '1', ResultDesc: 'Business shortcode is required' });
    }
    const { SystemSettings } = require('../models');
    const settings = await SystemSettings.findAll({
      where: {
        [Op.or]: [
          { paybillNumber: shortcode },
          { tillNumber: shortcode }
        ]
      },
      attributes: ['shopId'],
      limit: 2
    });
    const shopIds = [...new Set(settings.map(setting => Number(setting.shopId)))];
    if (shopIds.length !== 1) {
      logger.warn('[C2B] Validation rejected unmatched or ambiguous shortcode', { shortcode });
      return res.json({ ResultCode: '1', ResultDesc: 'Unrecognized business shortcode' });
    }
    return res.json({ ResultCode: '0', ResultDesc: 'Accepted' });
  } catch (err) {
    logger.error('[C2B] Validation lookup failed', { error: err.message });
    return res.status(500).json({ ResultCode: '1', ResultDesc: 'Temporary validation failure' });
  }
});

// ---------------------------------------------------------------------------
// /confirmation (POST, GET, HEAD)
// Safaricom POSTs confirmed payment details here, or pings GET/HEAD during handshake.
// Idempotent: upsert on TransID (M-Pesa receipt number).
// ---------------------------------------------------------------------------
router.get('/confirmation', (req, res) => res.json({ ResultCode: '0', ResultDesc: 'Accepted' }));
router.head('/confirmation', (req, res) => res.status(200).end());

router.post('/confirmation', async (req, res) => {
  try {
    const body = req.body || {};
    const {
      TransID,
      TransAmount,
      MSISDN,
      BillRefNumber,
      FirstName,
      MiddleName,
      LastName,
      TransTime,
      OrgAccountBalance,
      ShortCode,
      BusinessShortCode
    } = body;

    const receipt = typeof TransID === 'string' ? TransID.trim().toUpperCase() : '';
    const amountText = String(TransAmount ?? '').trim();
    const amountCents = /^\d{1,8}(?:\.\d{1,2})?$/.test(amountText)
      ? Math.round(Number(amountText) * 100)
      : 0;
    const incomingShortcode = String(BusinessShortCode || ShortCode || '').trim();

    if (!receipt || receipt.length > 64 || amountCents <= 0 || !incomingShortcode) {
      logger.warn('[C2B] Confirmation rejected: invalid receipt, amount, or shortcode', {
        hasReceipt: Boolean(receipt),
        amount: amountText,
        hasShortcode: Boolean(incomingShortcode)
      });
      return res.status(400).json({ ResultCode: '1', ResultDesc: 'Invalid confirmation payload' });
    }

    // Exact shortcode matching only. Unknown or ambiguous callbacks are quarantined
    // with no branch attribution and therefore cannot be claimed by any tenant.
    const { SystemSettings } = require('../models');
    const settings = await SystemSettings.findAll({
      where: {
        [Op.or]: [
          { paybillNumber: incomingShortcode },
          { tillNumber: incomingShortcode }
        ]
      },
      attributes: ['shopId'],
      limit: 2
    });
    const distinctShopIds = [...new Set(settings.map(setting => Number(setting.shopId)))];
    const shopId = distinctShopIds.length === 1 ? distinctShopIds[0] : null;

    if (!shopId) {
      logger.error('[C2B] Unmatched or ambiguous shortcode; quarantining incoming payment', {
        transactionId: receipt,
        shortcode: incomingShortcode
      });
    }

    const existing = await MpesaIncomingPayment.findOne({ where: { transactionId: receipt } });
    if (existing) {
      const existingCents = Math.round(Number(existing.amount) * 100);
      if (existingCents !== amountCents) {
        logger.error('[C2B] Duplicate receipt has conflicting amount; existing record preserved', {
          transactionId: receipt,
          existingAmount: existing.amount,
          incomingAmount: amountText
        });
      } else {
        logger.info('[C2B] Duplicate confirmation received; existing record preserved', { transactionId: receipt });
      }
    } else {
      await MpesaIncomingPayment.create({
        transactionId: receipt,
        amount: (amountCents / 100).toFixed(2),
        msisdn: MSISDN || null,
        billRefNumber: BillRefNumber || '',
        firstName: FirstName || null,
        lastName: LastName || null,
        middleName: MiddleName || null,
        transactionTime: TransTime || null,
        orgAccountBalance: OrgAccountBalance || null,
        shopId,
        status: 'unclaimed',
        rawPayload: body
      });
      logger.info('[C2B] Confirmed incoming payment stored', {
        transactionId: receipt,
        amount: (amountCents / 100).toFixed(2),
        shopId
      });
    }

    return res.json({ ResultCode: '0', ResultDesc: 'Accepted' });
  } catch (err) {
    logger.error('[C2B] Error processing confirmation; Safaricom retry requested', { error: err.message, stack: err.stack });
    return res.status(500).json({ ResultCode: '1', ResultDesc: 'Temporary processing failure' });
  }
});

// ---------------------------------------------------------------------------
// GET /api/mpesa/c2b/payments/unclaimed
// Authenticated: cashier polls this every few seconds to see incoming payments.
// Returns unclaimed payments for this shop from the last 15 minutes.
// ---------------------------------------------------------------------------
router.get('/payments/unclaimed',
  auth,
  authzContext,
  authorize({
    permissions: { any: ['create_sales', 'manage_sales', 'access_pos'] },
    shopScope: 'current'
  }),
  async (req, res) => {
    try {
      const shopId = req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId;
      const sinceMinutes = parseInt(req.query.minutes || '15', 10);
      const since = new Date(Date.now() - sinceMinutes * 60 * 1000);

      const payments = await MpesaIncomingPayment.findAll({
        where: {
          shopId,
          status: 'unclaimed',
          createdAt: { [Op.gte]: since }
        },
        order: [['createdAt', 'DESC']],
        limit: 20,
        attributes: [
          'id', 'transactionId', 'amount', 'msisdn',
          'billRefNumber', 'firstName', 'lastName',
          'transactionTime', 'createdAt'
        ]
      });

      res.json({ payments });
    } catch (err) {
      logger.error('[C2B] Error fetching unclaimed payments', { error: err.message });
      res.status(500).json({ error: 'Failed to fetch unclaimed payments.' });
    }
  }
);

// ---------------------------------------------------------------------------
// GET /api/mpesa/c2b/payments/lookup/:code
// Cashier types a code like UKLIR32H5Q — look it up in unclaimed payments.
// ---------------------------------------------------------------------------
router.get('/payments/lookup/:code',
  auth,
  authzContext,
  authorize({
    permissions: { any: ['create_sales', 'manage_sales', 'access_pos'] },
    shopScope: 'current'
  }),
  async (req, res) => {
    try {
      const shopId = req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId;
      const code = (req.params.code || '').trim().toUpperCase();

      if (!code) {
        return res.status(400).json({ error: 'M-Pesa code is required.' });
      }

      const payment = await MpesaIncomingPayment.findOne({
        where: { transactionId: code, shopId },
        attributes: [
          'id', 'transactionId', 'amount', 'msisdn',
          'billRefNumber', 'firstName', 'lastName',
          'transactionTime', 'status', 'createdAt'
        ]
      });

      if (!payment) {
        return res.status(404).json({ error: 'Payment not found. Ensure the M-Pesa code is correct and belongs to this shop.' });
      }

      if (payment.status === 'claimed') {
        return res.status(409).json({ error: 'This payment has already been used to settle a sale.' });
      }

      res.json({ payment });
    } catch (err) {
      logger.error('[C2B] Error looking up payment code', { error: err.message });
      res.status(500).json({ error: 'Lookup failed.' });
    }
  }
);

// ---------------------------------------------------------------------------
// POST /api/mpesa/c2b/payments/:transactionId/claim
// Cashier claims a C2B payment to settle a sale.
// Body: { saleData: { items, total, ... }, expectedAmount }
// ---------------------------------------------------------------------------
router.post('/payments/:transactionId/claim',
  auth,
  authzContext,
  authorize({
    permissions: { any: ['create_sales', 'manage_sales', 'access_pos'] },
    shopScope: 'current'
  }),
  async (req, res) => {
    const { transactionId } = req.params;
    const shopId = req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId;

    try {
      let saleId = null;

      await sequelize.transaction(async (t) => {
        const payment = await MpesaIncomingPayment.findOne({
          where: { transactionId, shopId },
          lock: t.LOCK.UPDATE,
          transaction: t
        });

        if (!payment) {
          const err = new Error('Payment not found or does not belong to this shop.');
          err.statusCode = 404;
          throw err;
        }

        if (payment.status === 'claimed') {
          const err = new Error('This M-Pesa payment has already been used to settle a sale.');
          err.statusCode = 409;
          throw err;
        }

        // Validate amount matches what cashier expects
        const { expectedAmount, saleData } = req.body;
        if (expectedAmount !== undefined) {
          const paid = parseFloat(payment.amount);
          const expected = parseFloat(expectedAmount);
          if (paid < expected) {
            const err = new Error(
              `Payment amount KSh ${paid.toFixed(2)} is less than sale total KSh ${expected.toFixed(2)}.`
            );
            err.statusCode = 400;
            throw err;
          }
        }

        // Create the sale if saleData provided
        if (saleData && Array.isArray(saleData.items) && saleData.items.length > 0) {
          const saleController = require('../controllers/saleController');
          const isEmployee = req.authz ? req.authz.identity.isEmployee : req.user?.isEmployee;
          const identityId = req.authz ? req.authz.identity.id : req.user?.id;

          const enrichedSaleData = {
            ...saleData,
            paymentMethod: 'mobile',
            paymentReference: transactionId,
            paymentProvider: 'mpesa',
            paymentNotes: `M-Pesa C2B payment. Receipt: ${transactionId}`,
            paymentAmount: parseFloat(payment.amount),
            userId: !isEmployee ? identityId : null,
            employeeId: isEmployee ? identityId : null,
            isEmployee
          };

          const sale = await saleController.createSaleInternal(
            enrichedSaleData,
            shopId,
            { id: identityId, isEmployee },
            null,
            t
          );
          saleId = sale?.id || null;
        }

        // Mark as claimed
        await payment.update(
          { status: 'claimed', claimedBySaleId: saleId },
          { transaction: t }
        );

        logger.info('[C2B] Payment claimed', { transactionId, shopId, saleId });
      });

      res.json({ success: true, saleId, message: 'Payment claimed and sale created.' });
    } catch (err) {
      logger.error('[C2B] Claim failed', { transactionId, error: err.message });
      res.status(err.statusCode || 500).json({ error: err.message || 'Failed to claim payment.' });
    }
  }
);

// ---------------------------------------------------------------------------
// POST /api/mpesa/c2b/register
// Admin-only: register C2B confirmation/validation URLs with Safaricom Daraja.
// Call once after deploy. Safe to re-call.
// ---------------------------------------------------------------------------
router.post('/register',
  auth,
  authzContext,
  authorize({
    permissions: { any: ['manage_settings', 'admin'] },
    shopScope: 'current'
  }),
  async (req, res) => {
    try {
      const shopId = req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId;
      const token = await mpesaService.getOAuthToken(shopId);
      const config = await mpesaService.getMpesaConfig(shopId);
      const shortcode = config.shortcode || process.env.MPESA_SHORTCODE;
      const env = process.env.MPESA_ENV === 'production' ? 'api' : 'sandbox';

      const baseUrl = process.env.MPESA_CALLBACK_URL
        ? process.env.MPESA_CALLBACK_URL.replace('/api/mpesa/callback', '')
        : `https://${req.hostname}`;

      const payload = {
        ShortCode: shortcode,
        ResponseType: 'Completed',
        ConfirmationURL: `${baseUrl}/api/c2b/confirmation`,
        ValidationURL: `${baseUrl}/api/c2b/validation`
      };

      const axios = require('axios');
      const response = await axios.post(
        `https://${env}.safaricom.co.ke/mpesa/c2b/v1/registerurl`,
        payload,
        { headers: { Authorization: `Bearer ${token}` } }
      );

      logger.info('[C2B] URL registration response', { data: response.data });
      res.json({ success: true, safaricomResponse: response.data, payload });
    } catch (err) {
      logger.error('[C2B] URL registration failed', { error: err.message, response: err.response?.data });
      res.status(500).json({
        error: err.message,
        safaricomError: err.response?.data || null
      });
    }
  }
);

module.exports = router;
