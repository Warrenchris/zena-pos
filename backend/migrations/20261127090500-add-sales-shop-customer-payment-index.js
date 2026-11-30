'use strict';

/**
 * Migration: Add composite index on Sales(shopId, customerId, paymentStatus)
 * to support customer credit sales listing, ageing, and reconciliation queries.
 *
 * Idempotent and reversible.
 */

const INDEX_NAME = 'idx_sales_shop_customer_payment';

module.exports = {
  async up(queryInterface) {
    const indexes = await queryInterface.showIndex('Sales');
    const namedIdx = indexes.find((idx) => idx.name === INDEX_NAME);
    const exactCols = 'shopId,customerId,paymentStatus';
    const hasExactComposite = indexes.some(
      (idx) =>
        Array.isArray(idx.fields) &&
        idx.fields.map((f) => f.attribute).join(',') === exactCols
    );

    if (namedIdx && !hasExactComposite) {
      await queryInterface.removeIndex('Sales', INDEX_NAME);
    }

    if (!hasExactComposite) {
      await queryInterface.addIndex('Sales', ['shopId', 'customerId', 'paymentStatus'], {
        name: INDEX_NAME
      });
    }
  },

  async down(queryInterface) {
    const indexes = await queryInterface.showIndex('Sales');
    const target = indexes.find((idx) => idx.name === INDEX_NAME);
    if (target) {
      await queryInterface.removeIndex('Sales', INDEX_NAME);
    }
  }
};
