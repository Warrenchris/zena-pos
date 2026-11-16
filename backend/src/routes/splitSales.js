const express = require('express');
const router = express.Router();
const EnhancedSaleService = require('../services/EnhancedSaleService');
const { auth, authzContext, authorize } = require('../middleware/auth');
const shopAuth = require('../middleware/shopAuth');

router.post('/',
  auth,
  authzContext,
  shopAuth,
  authorize({
    permission: 'create_sales',
    shopScope: 'current'
  }),
  async (req, res, next) => {
    try {
      const sale = await EnhancedSaleService.createSplitPaymentSale(req.body, req);
      res.status(201).json(sale);
    } catch (error) {
      const { UniqueConstraintError } = require('sequelize');
      const status = error.statusCode
        ? error.statusCode
        : (error instanceof UniqueConstraintError || error.name === 'SequelizeUniqueConstraintError')
          ? 409
          : 500;
      const body = { error: error.message || 'Failed to create split payment sale' };
      if (error.code) body.code = error.code;
      res.status(status).json(body);
    }
  }
);

module.exports = router;
