const { validationResult } = require('express-validator');
const stockTransferService = require('../services/stockTransferService');
const { logActivity } = require('../middleware/logger');
const { requireTenantScope } = require('../utils/tenantScope');

/**
 * Create a new inter-branch stock transfer
 */
exports.createTransfer = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array(), error: errors.array()[0]?.msg });
    }

    const scope = await requireTenantScope(req, res);
    if (!scope) return;

    const { sourceShopId, destinationShopId, productId, quantity, notes } = req.body;
    const { organizationId } = scope;

    const idempotencyKey = req.header('Idempotency-Key') || req.header('idempotency-key') || req.body.idempotencyKey;

    const result = await stockTransferService.executeStockTransfer({
      sourceShopId,
      destinationShopId,
      productId,
      quantity,
      notes,
      user: req.user,
      organizationId,
      idempotencyKey
    });

    try {
      await logActivity({
        shopId: sourceShopId,
        performedBy: req.user?.id,
        performedByType: req.user?.isEmployee ? 'employee' : 'user',
        action: 'STOCK_TRANSFER',
        entity: 'Product',
        entityId: productId,
        details: `Transferred ${quantity} units from shop ${sourceShopId} to shop ${destinationShopId} (Ref: ${result.reference})`
      });
    } catch (_) {}

    res.status(201).json(result);
  } catch (error) {
    if (error instanceof stockTransferService.TransferError || error.name === 'TransferError' || error.name === 'TenantScopeError') {
      return res.status(error.statusCode || 400).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {})
      });
    }
    console.error('Failed to execute stock transfer:', error);
    res.status(500).json({ error: 'Failed to execute stock transfer', details: error.message });
  }
};

/**
 * Get transfer history for current organization
 */
exports.getTransfers = async (req, res) => {
  try {
    const scope = await requireTenantScope(req, res);
    if (!scope) return;

    const { organizationId, shopId } = scope;
    const { page, pageSize } = req.query;

    const result = await stockTransferService.listTransfers({
      organizationId,
      shopId,
      page,
      pageSize
    });

    res.json(result);
  } catch (error) {
    if (error instanceof stockTransferService.TransferError || error.name === 'TransferError' || error.name === 'TenantScopeError') {
      return res.status(error.statusCode || 403).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {})
      });
    }
    console.error('Failed to fetch transfers:', error);
    res.status(500).json({ error: 'Failed to fetch transfers', details: error.message });
  }
};
