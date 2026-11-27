const express = require('express');
const router = express.Router();
const net = require('net');
const { Op } = require('sequelize');
const sequelize = require('../config/database');
const { auth, authzContext, authorize } = require('../middleware/auth');
const { MpesaIncomingPayment, Customer, ActivityLog } = require('../models');
const mpesaService = require('../services/mpesaService');
const { createDistributedRateLimiter } = require('../utils/distributedRateLimiter');
const getClientIp = require('../utils/getClientIp');
const logger = require('../utils/logger');

function normalizeIpAddress(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return '';
  const trimmed = rawIp.trim();
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function ipv4ToUint32(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const octet = Number(p);
    if (octet < 0 || octet > 255) return null;
    num = ((num << 8) | octet) >>> 0;
  }
  return num;
}

function ipMatchesAllowlistEntry(clientIp, entry) {
  const cleanEntry = normalizeIpAddress(entry);
  if (!cleanEntry || !clientIp) return false;

  if (!cleanEntry.includes('/')) {
    return clientIp.toLowerCase() === cleanEntry.toLowerCase();
  }

  const [subnetIpRaw, prefixRaw] = cleanEntry.split('/');
  const subnetIp = normalizeIpAddress(subnetIpRaw);
  const prefix = Number(prefixRaw);
  if (net.isIPv4(clientIp) && net.isIPv4(subnetIp) && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
    const clientInt = ipv4ToUint32(clientIp);
    const subnetInt = ipv4ToUint32(subnetIp);
    if (clientInt === null || subnetInt === null) return false;
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    return (clientInt & mask) === (subnetInt & mask);
  }
  return false;
}

function formatC2bPaymentForCashier(payment) {
  const plain = typeof payment?.toJSON === 'function' ? payment.toJSON() : { ...payment };
  const rawMsisdn = mpesaService.extractIncomingMsisdn(plain) || plain.msisdn;
  return {
    ...plain,
    msisdn: mpesaService.maskMsisdn(rawMsisdn)
  };
}

function isClientIpAllowed(req) {
  const rawAllowlist = String(process.env.MPESA_C2B_IP_ALLOWLIST || '').trim();
  if (!rawAllowlist) return true;
  const entries = rawAllowlist.split(',').map((s) => s.trim()).filter(Boolean);
  if (!entries.length) return true;

  const clientIp = normalizeIpAddress(getClientIp(req));
  return entries.some((entry) => ipMatchesAllowlistEntry(clientIp, entry));
}

function isLegacyUnauthenticatedPathAllowed() {
  const configuredSecret = String(process.env.MPESA_C2B_WEBHOOK_SECRET || '').trim();
  const explicitFlag = String(process.env.MPESA_C2B_ALLOW_LEGACY_UNAUTHENTICATED_PATHS || '').trim().toLowerCase();
  const nodeEnv = String(process.env.NODE_ENV || '').trim();
  const isDevOrTest = nodeEnv === 'development' || nodeEnv === 'test';

  // Only allow the no-secret default in explicit development or test environments.
  // Production, staging, and unset NODE_ENV fail closed unless an explicit migration window is active.
  if (isDevOrTest && !configuredSecret && explicitFlag !== 'false') {
    return { allowed: true, mode: 'dev_test_default' };
  }

  if (explicitFlag !== 'true') {
    return { allowed: false, reason: 'legacy_paths_disabled' };
  }

  const deprecationRaw = String(process.env.MPESA_C2B_LEGACY_DEPRECATION_DATE || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deprecationRaw)) {
    return { allowed: false, reason: 'missing_or_invalid_deprecation_date' };
  }
  const [y, m, d] = deprecationRaw.split('-').map(Number);
  const sunsetEndUtc = Date.UTC(y, m - 1, d, 23, 59, 59, 999);
  if (!Number.isFinite(sunsetEndUtc) || Date.now() > sunsetEndUtc) {
    return { allowed: false, reason: 'legacy_deprecation_date_expired' };
  }

  return { allowed: true, mode: 'legacy_migration_window', deprecationDate: deprecationRaw };
}

function parsePositiveIntEnv(rawValue, fallback) {
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const c2bValidSecretRateLimiter = (req, res, next) => {
  const effectiveMax = parsePositiveIntEnv(process.env.MPESA_C2B_VALID_RATE_LIMIT_PER_MIN, 1000);
  const skipInTest = process.env.NODE_ENV === 'test' && !process.env.MPESA_C2B_VALID_RATE_LIMIT_PER_MIN;
  const limiter = createDistributedRateLimiter({
    namespace: 'c2b_webhook_valid',
    windowMs: 60 * 1000,
    max: effectiveMax,
    skip: () => skipInTest,
    keyGenerator: (r) => normalizeIpAddress(getClientIp(r)) || 'unknown',
    message: { ResultCode: '1', ResultDesc: 'Too many callback requests' }
  });
  return limiter(req, res, next);
};

const c2bFailedAuthRateLimiter = (req, res, next) => {
  const customStrict = process.env.MPESA_C2B_FAILED_AUTH_RATE_LIMIT_PER_MIN ?? process.env.MPESA_C2B_RATE_LIMIT_PER_MIN;
  const effectiveMax = parsePositiveIntEnv(customStrict, 60);
  const skipInTest = process.env.NODE_ENV === 'test' &&
    !process.env.MPESA_C2B_FAILED_AUTH_RATE_LIMIT_PER_MIN &&
    !process.env.MPESA_C2B_RATE_LIMIT_PER_MIN;
  const limiter = createDistributedRateLimiter({
    namespace: 'c2b_webhook_failed_auth',
    windowMs: 60 * 1000,
    max: effectiveMax,
    skip: () => skipInTest,
    keyGenerator: (r) => normalizeIpAddress(getClientIp(r)) || 'unknown',
    message: { ResultCode: '1', ResultDesc: 'Too many failed callback attempts' }
  });
  return limiter(req, res, next);
};

const c2bLegacyAllowedRateLimiter = (req, res, next) => {
  const effectiveMax = parsePositiveIntEnv(process.env.MPESA_C2B_RATE_LIMIT_PER_MIN, 120);
  const skipInTest = process.env.NODE_ENV === 'test' && !process.env.MPESA_C2B_RATE_LIMIT_PER_MIN;
  const limiter = createDistributedRateLimiter({
    namespace: 'c2b_webhook_legacy',
    windowMs: 60 * 1000,
    max: effectiveMax,
    skip: () => skipInTest,
    keyGenerator: (r) => normalizeIpAddress(getClientIp(r)) || 'unknown',
    message: { ResultCode: '1', ResultDesc: 'Too many callback requests' }
  });
  return limiter(req, res, next);
};

function verifyC2bWebhookAuthAndRateLimit(requirePathSecret) {
  return (req, res, next) => {
    const rejectWithStrictLimit = (status, desc, logFn, logMsg, logMeta) => {
      return c2bFailedAuthRateLimiter(req, res, () => {
        logFn(logMsg, logMeta);
        return res.status(status).json({ ResultCode: '1', ResultDesc: desc });
      });
    };

    // 1. Optional configurable IP/CIDR allowlist
    if (!isClientIpAllowed(req)) {
      return rejectWithStrictLimit(
        403,
        'Forbidden callback source',
        logger.warn.bind(logger),
        '[C2B] Callback rejected: source IP not in MPESA_C2B_IP_ALLOWLIST',
        { method: req.method }
      );
    }

    const configuredSecret = String(process.env.MPESA_C2B_WEBHOOK_SECRET || '').trim();

    if (requirePathSecret) {
      const providedSecret = typeof req.params?.secret === 'string' ? req.params.secret.trim() : '';
      if (!configuredSecret || configuredSecret.length < 16) {
        return rejectWithStrictLimit(
          401,
          'Webhook authentication not configured',
          logger.error.bind(logger),
          '[C2B] Callback rejected: MPESA_C2B_WEBHOOK_SECRET is missing or shorter than 16 characters',
          { method: req.method }
        );
      }
      if (!mpesaService.timingSafeStringEqual(providedSecret, configuredSecret)) {
        return rejectWithStrictLimit(
          401,
          'Unauthorized webhook callback',
          logger.warn.bind(logger),
          '[C2B] Callback rejected: invalid webhook path secret',
          { method: req.method }
        );
      }
      // Valid secret: isolate in high-throughput valid callback bucket (default 1000/min/IP)
      return c2bValidSecretRateLimiter(req, res, next);
    }

    // Legacy path (/validation or /confirmation without :secret)
    const legacyDecision = isLegacyUnauthenticatedPathAllowed();
    if (!legacyDecision.allowed) {
      return rejectWithStrictLimit(
        401,
        'Unauthorized webhook callback',
        logger.warn.bind(logger),
        '[C2B] Unauthenticated legacy C2B path rejected',
        { method: req.method, reason: legacyDecision.reason }
      );
    }
    if (legacyDecision.mode === 'legacy_migration_window') {
      logger.warn('[C2B] Legacy unauthenticated C2B webhook path accepted during migration window', {
        deprecationDate: legacyDecision.deprecationDate
      });
    }
    return c2bLegacyAllowedRateLimiter(req, res, next);
  };
}

// ---------------------------------------------------------------------------
// Shared C2B Validation Handler (Zero-PII logs)
// ---------------------------------------------------------------------------
async function handleC2bValidation(req, res) {
  if (req.method === 'HEAD') return res.status(200).end();
  if (req.method === 'GET') return res.json({ ResultCode: '0', ResultDesc: 'Accepted' });

  logger.info('[C2B] Validation callback received', {
    method: req.method,
    transactionId: req.body?.TransID || null,
    amount: req.body?.TransAmount || null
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
}

// ---------------------------------------------------------------------------
// Shared C2B Confirmation Handler (Zero-PII logs)
// ---------------------------------------------------------------------------
async function handleC2bConfirmation(req, res) {
  if (req.method === 'HEAD') return res.status(200).end();
  if (req.method === 'GET') return res.json({ ResultCode: '0', ResultDesc: 'Accepted' });
  if (req.method !== 'POST') return res.status(405).json({ ResultCode: '1', ResultDesc: 'Method not allowed' });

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
        amount: amountText || null,
        hasShortcode: Boolean(incomingShortcode)
      });
      return res.status(400).json({ ResultCode: '1', ResultDesc: 'Invalid confirmation payload' });
    }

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
      const storedMsisdn = MSISDN
        ? (String(MSISDN).trim().length <= 32
          ? String(MSISDN).trim()
          : (mpesaService.maskMsisdn(MSISDN) || '').slice(0, 32))
        : null;
      await MpesaIncomingPayment.create({
        transactionId: receipt,
        amount: (amountCents / 100).toFixed(2),
        msisdn: storedMsisdn,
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
    logger.error('[C2B] Error processing confirmation; Safaricom retry requested', { error: err.message });
    return res.status(500).json({ ResultCode: '1', ResultDesc: 'Temporary processing failure' });
  }
}

router.all('/validation/:secret', verifyC2bWebhookAuthAndRateLimit(true), handleC2bValidation);
router.all('/validation', verifyC2bWebhookAuthAndRateLimit(false), handleC2bValidation);

router.all('/confirmation/:secret', verifyC2bWebhookAuthAndRateLimit(true), handleC2bConfirmation);
router.all('/confirmation', verifyC2bWebhookAuthAndRateLimit(false), handleC2bConfirmation);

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

      res.json({ payments: payments.map(formatC2bPaymentForCashier) });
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

      res.json({ payment: formatC2bPaymentForCashier(payment) });
    } catch (err) {
      logger.error('[C2B] Error looking up payment code', { error: err.message });
      res.status(500).json({ error: 'Lookup failed.' });
    }
  }
);

// ---------------------------------------------------------------------------
// POST /api/mpesa/c2b/payments/:transactionId/claim
// Cashier claims a C2B payment to settle a sale.
// ---------------------------------------------------------------------------
router.post('/payments/:transactionId/claim',
  auth,
  authzContext,
  authorize({
    permissions: { any: ['create_sales', 'manage_sales', 'access_pos'] },
    shopScope: 'current'
  }),
  async (req, res) => {
    const transactionId = String(req.params.transactionId || '').trim().toUpperCase();
    const shopId = req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId;
    const organizationId = req.authz?.tenant?.organizationId || req.organizationId || req.user?.organizationId;

    try {
      const preCheck = await MpesaIncomingPayment.findOne({
        where: { transactionId, shopId },
        attributes: ['id', 'amount', 'status']
      });
      if (!preCheck) {
        return res.status(404).json({ error: 'Payment not found or does not belong to this shop.' });
      }
      if (preCheck.status === 'claimed') {
        return res.status(409).json({ error: 'This M-Pesa payment has already been used to settle a sale.' });
      }

      await mpesaService.verifyC2bTransactionBeforeClaim({
        transactionId,
        expectedAmountCents: Math.round(Number(preCheck.amount) * 100),
        shopId
      });

      let saleId = null;
      const rawOverrideReason = req.body?.overrideReason ?? req.body?.managerOverrideReason;
      const trimmedOverride = typeof rawOverrideReason === 'string' ? rawOverrideReason.trim() : '';

      const hasManagerOverridePerm = Boolean(
        req.authz?.tenant?.isOwner ||
        req.authz?.tenant?.isOrgAdmin ||
        req.authz?.permissions?.has?.('manage_sales') ||
        req.authz?.permissions?.has?.('credit.limit.manage') ||
        ['admin', 'manager'].includes(req.authz?.role?.effectiveRole || req.user?.role)
      );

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

        const { expectedAmount, saleData } = req.body || {};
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

        // Claim hardening: if a customer is specified, verify MSISDN matches customer phone or require manager override reason
        let customerPhoneToVerify = saleData?.customer?.phone || null;
        if (!customerPhoneToVerify && saleData?.customerId && organizationId) {
          const dbCust = await Customer.findOne({
            where: { id: Number(saleData.customerId), organizationId },
            attributes: ['id', 'phone'],
            transaction: t
          });
          customerPhoneToVerify = dbCust?.phone || null;
        }

        let msisdnOverrideUsed = false;
        if (customerPhoneToVerify || saleData?.customerId) {
          const senderMsisdn = mpesaService.extractIncomingMsisdn(payment);
          const matchCheck = mpesaService.doesMsisdnMatchPhone(senderMsisdn, customerPhoneToVerify);
          if (!matchCheck.matched) {
            if (!trimmedOverride || trimmedOverride.length < 5) {
              const err = new Error(
                'Sender phone number does not match the customer record. A manager override reason (at least 5 characters) is required to claim this M-Pesa payment.'
              );
              err.statusCode = 409;
              err.code = 'MPESA_MSISDN_MISMATCH_OVERRIDE_REQUIRED';
              throw err;
            }
            if (!hasManagerOverridePerm) {
              const err = new Error('Manager authorization is required to override an M-Pesa phone mismatch.');
              err.statusCode = 403;
              err.code = 'MPESA_CLAIM_MANAGER_OVERRIDE_FORBIDDEN';
              throw err;
            }
            msisdnOverrideUsed = true;
          }
        }

        const isEmployee = req.authz ? req.authz.identity.isEmployee : req.user?.isEmployee;
        const identityId = req.authz
          ? (isEmployee ? req.authz.identity.employeeId || req.authz.identity.id : req.authz.identity.userId || req.authz.identity.id)
          : req.user?.id;

        if (saleData && Array.isArray(saleData.items) && saleData.items.length > 0) {
          const saleController = require('../controllers/saleController');

          const enrichedSaleData = {
            ...saleData,
            paymentMethod: 'mobile',
            paymentReference: transactionId,
            paymentProvider: 'mpesa',
            paymentNotes: msisdnOverrideUsed
              ? `M-Pesa C2B payment. Receipt: ${transactionId} [Manager MSISDN override: ${trimmedOverride}]`
              : `M-Pesa C2B payment. Receipt: ${transactionId}`,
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

        await payment.update(
          { status: 'claimed', claimedBySaleId: saleId },
          { transaction: t }
        );

        if (msisdnOverrideUsed) {
          await ActivityLog.create({
            shopId,
            userId: !isEmployee ? identityId : null,
            performedByEmployee: isEmployee ? identityId : null,
            action: 'MPESA_C2B_CLAIM_MSISDN_OVERRIDE',
            entity: 'MpesaIncomingPayment',
            entityId: String(payment.id),
            details: `Claimed C2B receipt ${transactionId} (saleId=${saleId || 'none'}) with manager MSISDN override reason: ${trimmedOverride}`
          }, { transaction: t });
        }

        logger.info('[C2B] Payment claimed', { transactionId, shopId, saleId, msisdnOverrideUsed });
      });

      res.json({ success: true, saleId, message: 'Payment claimed and sale created.' });
    } catch (err) {
      logger.error('[C2B] Claim failed', { transactionId, error: err.message });
      res.status(err.statusCode || 500).json({
        error: err.message || 'Failed to claim payment.',
        ...(err.code ? { code: err.code } : {})
      });
    }
  }
);

function resolveC2bRegistrationBaseUrl() {
  const dedicatedBase = String(process.env.MPESA_C2B_BASE_URL || '').trim();
  const rawCallbackUrl = String(process.env.MPESA_CALLBACK_URL || '').trim();
  const candidate = dedicatedBase || (rawCallbackUrl
    ? rawCallbackUrl.replace(/\/api\/mpesa\/callback.*$/i, '')
    : '');

  if (!candidate) {
    const err = new Error(
      'MPESA_C2B_BASE_URL or MPESA_CALLBACK_URL must be configured before registering C2B URLs.'
    );
    err.statusCode = 400;
    err.code = 'MPESA_C2B_BASE_URL_REQUIRED';
    throw err;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    const err = new Error('MPESA_C2B_BASE_URL / MPESA_CALLBACK_URL must be a valid URL.');
    err.statusCode = 400;
    err.code = 'INVALID_MPESA_C2B_BASE_URL';
    throw err;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    const err = new Error('MPESA_C2B_BASE_URL / MPESA_CALLBACK_URL must use http or https.');
    err.statusCode = 400;
    err.code = 'INVALID_MPESA_C2B_BASE_URL';
    throw err;
  }

  return candidate.replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// POST /api/c2b/register (and /api/mpesa/c2b/register)
// Admin-only: register authenticated C2B confirmation/validation URLs with Safaricom Daraja.
// Uses /api/c2b/* paths (avoiding "mpesa" in callback URLs per Daraja keyword restrictions).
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
      const c2bSecret = String(process.env.MPESA_C2B_WEBHOOK_SECRET || '').trim();
      if (!c2bSecret || c2bSecret.length < 32) {
        return res.status(400).json({
          error: 'MPESA_C2B_WEBHOOK_SECRET (at least 32 characters) must be configured before registering C2B URLs with Safaricom.',
          code: 'MPESA_C2B_SECRET_REQUIRED'
        });
      }

      let baseUrl;
      try {
        baseUrl = resolveC2bRegistrationBaseUrl();
      } catch (urlErr) {
        return res.status(urlErr.statusCode || 400).json({
          error: urlErr.message,
          code: urlErr.code || 'MPESA_C2B_BASE_URL_REQUIRED'
        });
      }

      const shopId = req.authz?.scope?.activeShopId || req.shopId || req.user?.shopId;
      const token = await mpesaService.getOAuthToken(shopId);
      const config = await mpesaService.getMpesaConfig(shopId);
      const shortcode = config.shortcode || process.env.MPESA_SHORTCODE;
      const env = process.env.MPESA_ENV === 'production' ? 'api' : 'sandbox';

      const payload = {
        ShortCode: shortcode,
        ResponseType: 'Completed',
        ConfirmationURL: `${baseUrl}/api/c2b/confirmation/${c2bSecret}`,
        ValidationURL: `${baseUrl}/api/c2b/validation/${c2bSecret}`
      };

      const axios = require('axios');
      const response = await axios.post(
        `https://${env}.safaricom.co.ke/mpesa/c2b/v1/registerurl`,
        payload,
        { headers: { Authorization: `Bearer ${token}` } }
      );

      logger.info('[C2B] URL registration completed', {
        shortcode,
        confirmationUrl: `${baseUrl}/api/c2b/confirmation/[REDACTED]`,
        validationUrl: `${baseUrl}/api/c2b/validation/[REDACTED]`
      });
      res.json({
        success: true,
        safaricomResponse: response.data,
        registeredUrls: {
          ShortCode: shortcode,
          ResponseType: 'Completed',
          ConfirmationURL: `${baseUrl}/api/c2b/confirmation/[REDACTED]`,
          ValidationURL: `${baseUrl}/api/c2b/validation/[REDACTED]`
        }
      });
    } catch (err) {
      logger.error('[C2B] URL registration failed', { error: err.message });
      res.status(500).json({
        error: err.message,
        safaricomError: err.response?.data || null
      });
    }
  }
);

router.isLegacyUnauthenticatedPathAllowed = isLegacyUnauthenticatedPathAllowed;
router.resolveC2bRegistrationBaseUrl = resolveC2bRegistrationBaseUrl;

module.exports = router;
