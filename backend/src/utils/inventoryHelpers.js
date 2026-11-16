const logger = require('./logger');

/**
 * Aggregates sale items by productId, acquires row locks on Inventory in ascending
 * productId order (to prevent deadlocks), verifies aggregated stock availability,
 * and prepares structured line-item mappings.
 *
 * @param {Object} params
 * @param {number} params.shopId - Shop ID
 * @param {number} [params.organizationId] - Organization ID
 * @param {Array<Object>} params.items - Raw line items from request
 * @param {Object} params.transaction - Sequelize Transaction (required for row locks)
 * @param {Object} [params.models] - Optional models override (Product, Inventory, Category)
 * @returns {Promise<Object>} { lockedProducts, productMap, aggregatedMap }
 */
async function aggregateAndLockInventory({
  shopId,
  organizationId,
  items,
  transaction,
  models = null
}) {
  if (!items || !Array.isArray(items) || items.length === 0) {
    const err = new Error('Sale must include at least one item');
    err.statusCode = 400;
    throw err;
  }
  if (!transaction) {
    throw new Error('A database transaction is required for inventory locking');
  }

  const { Product, Inventory, Category } = models || require('../models');

  // 1. Aggregate quantities and group original lines by productId
  const aggregatedMap = new Map();

  for (const item of items) {
    const pid = Number(item.productId);
    if (!pid || isNaN(pid)) {
      const err = new Error(`Invalid productId: ${item.productId}`);
      err.statusCode = 400;
      throw err;
    }
    const qty = parseFloat(item.quantity);
    if (isNaN(qty) || qty <= 0) {
      const err = new Error(`Invalid quantity for product ${pid}`);
      err.statusCode = 400;
      throw err;
    }

    if (!aggregatedMap.has(pid)) {
      aggregatedMap.set(pid, { totalQuantity: 0, lines: [] });
    }
    const entry = aggregatedMap.get(pid);
    entry.totalQuantity += qty;
    entry.lines.push(item);
  }

  // 2. Sort productIds in ASCENDING order to guarantee deterministic lock acquisition (P1-02)
  const sortedProductIds = [...aggregatedMap.keys()].sort((a, b) => a - b);

  const lockedProducts = [];
  const productMap = new Map();

  for (const pid of sortedProductIds) {
    const entry = aggregatedMap.get(pid);

    const product = await Product.findOne({
      where: organizationId
        ? { id: pid, active: true, organizationId }
        : { id: pid, active: true, shopId },
      include: Category ? [{ model: Category, attributes: ['id', 'taxCategory'] }] : [],
      transaction
    });

    if (!product) {
      const err = new Error(`Product ${pid} not found`);
      err.statusCode = 400;
      throw err;
    }

    let inventory = await Inventory.findOne({
      where: { productId: product.id, shopId },
      lock: transaction.LOCK ? transaction.LOCK.UPDATE : true,
      transaction
    });

    if (!inventory) {
      logger.warn(`[aggregateAndLockInventory] No inventory row found for productId ${product.id} and shopId ${shopId}. Creating explicit default.`);
      inventory = await Inventory.create({
        productId: product.id,
        shopId,
        stockQuantity: 0,
        reorderPoint: 10
      }, { transaction });
    }

    // Check aggregated stock quantity (P0-01)
    if (parseFloat(inventory.stockQuantity || 0) < entry.totalQuantity) {
      const err = new Error(`Insufficient stock for product: ${product.name}`);
      err.statusCode = 409;
      throw err;
    }

    productMap.set(pid, product);
    lockedProducts.push({
      productId: pid,
      product,
      inventory,
      aggregatedQuantity: entry.totalQuantity,
      originalLines: entry.lines
    });
  }

  return {
    lockedProducts,
    productMap,
    aggregatedMap
  };
}

/**
 * Decrements inventory stock by the aggregated quantity once per distinct product
 * and writes exactly one StockMovement per product with chained previousStock/newStock.
 *
 * @param {Object} params
 * @param {Array<Object>} params.lockedProducts - Output from aggregateAndLockInventory
 * @param {number} params.shopId - Shop ID
 * @param {number} [params.organizationId] - Organization ID
 * @param {string} params.invoiceNumber - Sale invoice number reference
 * @param {Object} [params.user] - User executing the sale
 * @param {Object} params.transaction - Active Sequelize transaction
 * @param {Object} [params.models] - Optional models override
 */
async function decrementAggregatedInventory({
  lockedProducts,
  shopId,
  organizationId,
  invoiceNumber,
  user,
  transaction,
  models = null
}) {
  const { StockMovement } = models || require('../models');

  const resolvedUserId = (!user?.isEmployee && user?.id)
    ? (typeof user.id === 'number' ? user.id : (/^\d+$/.test(String(user.id)) ? parseInt(user.id, 10) : null))
    : null;
  const resolvedEmployeeId = user?.isEmployee ? user.id : null;

  for (const { product, inventory, aggregatedQuantity } of lockedProducts) {
    const prevStock = parseFloat(inventory.stockQuantity || 0);
    const newStock = prevStock - aggregatedQuantity;

    await inventory.update({ stockQuantity: newStock }, { transaction });

    await StockMovement.create({
      shopId,
      organizationId: organizationId || product.organizationId,
      productId: product.id,
      quantity: -aggregatedQuantity,
      previousStock: prevStock,
      newStock: newStock,
      type: 'SALE',
      reference: invoiceNumber,
      userId: resolvedUserId,
      employeeId: resolvedEmployeeId
    }, { transaction });
  }
}

module.exports = {
  aggregateAndLockInventory,
  decrementAggregatedInventory
};
