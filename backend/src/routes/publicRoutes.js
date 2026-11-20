const express = require('express');
const router = express.Router();
const publicReceiptController = require('../controllers/publicReceiptController');
const appUpdateController = require('../controllers/appUpdateController');
const { createDistributedRateLimiter } = require('../utils/distributedRateLimiter');

// Rate limiter for public receipts: 30 requests per minute per IP
const publicReceiptLimiter = createDistributedRateLimiter({
  namespace: 'public-receipts',
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.ip || req.connection?.remoteAddress || 'unknown-public-ip',
  message: { error: 'Too many requests. Please try again later.' },
});

// Rate limiter for public app updates: 60 requests per minute per IP
const appUpdateLimiter = createDistributedRateLimiter({
  namespace: 'public-app-updates',
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.ip || req.connection?.remoteAddress || 'unknown-public-ip',
  message: { error: 'Too many requests. Please try again later.' },
});

// GET /api/public/receipts/:token (unauthenticated, rate-limited)
router.get('/receipts/:token', publicReceiptLimiter, publicReceiptController.getPublicReceipt);

// GET /api/public/app-updates/latest (unauthenticated, rate-limited)
router.get('/app-updates/latest', appUpdateLimiter, appUpdateController.getLatestUpdate);

module.exports = router;
