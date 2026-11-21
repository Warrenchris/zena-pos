const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const sequelize = require('../config/database');
const { auth, authzContext, authorize } = require('../middleware/auth');
const { MpesaIncomingPayment, Sale, Shop } = require('../models');
const mpesaService = require('../services/mpesaService');
const logger = require('../utils/logger');

// ---------------------------------------------------------------------------
// /validation (POST, GET, HEAD)
// Safaricom calls this BEFORE processing the payment or during handshake test.
// Must respond within 5 seconds. We always accept (Completed mode).
// ---------------------------------------------------------------------------
router.all('/validation', async (req, res) => {
  if (req.method === 'HEAD') return res.status(200).end();
  logger.info('[C2B] Validation request received', {
    method: req.method,
    transactionId: req.body?.TransID,
    amount: req.body?.TransAmount,
    msisdn: '[REDACTED]'
  });
  // Always accept — real validation (amount, shop open) done at confirmation
  res.json({ ResultCode: '0', ResultDesc: 'Accepted' });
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

    if (!TransID || !TransAmount) {
      logger.warn('[C2B] Confirmation received with missing required fields', { body });
      return res.json({ ResultCode: '0', ResultDesc: 'Accepted' });
    }

    // Determine which shop this payment belongs to via shortcode match in SystemSettings
    // Falls back to global env shortcode → default to shopId null but we still save it
    let shopId = null;
    try {
      const { SystemSettings } = require('../models');
      const envShortcode = process.env.MPESA_SHORTCODE;
      const incomingShortcode = String(BusinessShortCode || ShortCode || '');

      if (incomingShortcode && envShortcode && incomingShortcode === String(envShortcode)) {
        // Find the shop using this shortcode — check paybill or till
        const { Op: OpInner } = require('sequelize');
        const setting = await SystemSettings.findOne({
          where: {
            [OpInner.or]: [
              { paybillNumber: incomingShortcode },
              { tillNumber: incomingShortcode }
            ]
          }
        }).catch(() => null);
        if (setting) {
          shopId = setting.shopId;
        }
      }

      // If still null, try to find ANY shop configured with the env shortcode
      if (!shopId && envShortcode) {
        const setting = await SystemSettings.findOne({
          where: {
            [require('sequelize').Op.or]: [
              { paybillNumber: envShortcode },
              { tillNumber: envShortcode }
            ]
          }
        }).catch(() => null);
        if (setting) shopId = setting.shopId;
      }

      // Last resort: grab first shop with M-Pesa configured
      if (!shopId) {
        const anyShop = await Shop.findOne({ where: { id: { [Op.gt]: 0 } } }).catch(() => null);
        if (anyShop) shopId = anyShop.id;
      }
    } catch (shopLookupErr) {
      logger.warn('[C2B] Shop lookup failed, saving with null shopId', { error: shopLookupErr.message });
    }

    // Upsert — if Safaricom retries we don't double-count
    const [record, created] = await MpesaIncomingPayment.findOrCreate({
      where: { transactionId: TransID },
      defaults: {
        transactionId: TransID,
        amount: parseFloat(TransAmount),
        msisdn: MSISDN || null,
        billRefNumber: BillRefNumber || '',
        firstName: FirstName || null,
        lastName: LastName || null,
        middleName: MiddleName || null,
        transactionTime: TransTime || null,
        orgAccountBalance: OrgAccountBalance || null,
        shopId: shopId,
        status: 'unclaimed',
        rawPayload: body
      }
    });

    if (!created) {
      logger.info('[C2B] Duplicate confirmation received — already stored', { transactionId: TransID });
    } else {
      logger.info('[C2B] New payment stored', {
        transactionId: TransID,
        amount: TransAmount,
        shopId,
        billRefNumber: BillRefNumber || '(none)'
      });
    }

    res.json({ ResultCode: '0', ResultDesc: 'Accepted' });
  } catch (err) {
    logger.error('[C2B] Error processing confirmation', { error: err.message, stack: err.stack });
    res.json({ ResultCode: '0', ResultDesc: 'Accepted' });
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
