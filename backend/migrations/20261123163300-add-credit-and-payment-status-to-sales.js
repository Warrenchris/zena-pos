'use strict';

/**
 * Migration: Add credit and payment status tracking columns to Sales (Stage 1 Foundation).
 *
 * Historical data safety:
 * - paymentStatus defaults to 'completed' for backward compatibility.
 * - amountPaid and amountDue are nullable so historical records are not silently altered or given fabricated values.
 * - Adds composite index (shopId, paymentStatus) for efficient accounts receivable queries.
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    const tableInfo = await queryInterface.describeTable('Sales');

    if (!tableInfo.paymentStatus) {
      await queryInterface.addColumn('Sales', 'paymentStatus', {
        type: Sequelize.ENUM('completed', 'partially_paid', 'unpaid'),
        allowNull: false,
        defaultValue: 'completed'
      });
    }

    if (!tableInfo.amountPaid) {
      await queryInterface.addColumn('Sales', 'amountPaid', {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: true
      });
    }

    if (!tableInfo.amountDue) {
      await queryInterface.addColumn('Sales', 'amountDue', {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: true
      });
    }

    if (!tableInfo.creditDueDate) {
      await queryInterface.addColumn('Sales', 'creditDueDate', {
        type: Sequelize.DATE,
        allowNull: true
      });
    }

    if (!tableInfo.creditApprovedBy) {
      await queryInterface.addColumn('Sales', 'creditApprovedBy', {
        type: Sequelize.STRING(36),
        allowNull: true
      });
    }

    try {
      await queryInterface.addIndex('Sales', ['shopId', 'paymentStatus'], {
        name: 'idx_sales_shop_payment_status'
      });
    } catch (err) {
      // Ignore if index already exists
    }
  },

  down: async (queryInterface, Sequelize) => {
    const tableInfo = await queryInterface.describeTable('Sales');

    try {
      await queryInterface.removeIndex('Sales', 'idx_sales_shop_payment_status');
    } catch (err) {}

    if (tableInfo.creditApprovedBy) {
      await queryInterface.removeColumn('Sales', 'creditApprovedBy');
    }
    if (tableInfo.creditDueDate) {
      await queryInterface.removeColumn('Sales', 'creditDueDate');
    }
    if (tableInfo.amountDue) {
      await queryInterface.removeColumn('Sales', 'amountDue');
    }
    if (tableInfo.amountPaid) {
      await queryInterface.removeColumn('Sales', 'amountPaid');
    }
    if (tableInfo.paymentStatus) {
      await queryInterface.removeColumn('Sales', 'paymentStatus');
    }
  }
};
