'use strict';

/**
 * Migration: Create CustomerCreditAccounts table (Stage 1 Foundation).
 *
 * Enforces:
 * - One credit account per (organizationId, customerId)
 * - Decimal credit limits and balances
 * - Originating branch reference
 * - Status and payment terms
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await queryInterface.createTable('CustomerCreditAccounts', {
      id: {
        type: Sequelize.INTEGER,
        primaryKey: true,
        autoIncrement: true,
        allowNull: false
      },
      organizationId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: {
          model: 'Organizations',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'RESTRICT'
      },
      customerId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: {
          model: 'Customers',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'RESTRICT'
      },
      originatingShopId: {
        type: Sequelize.INTEGER,
        allowNull: true,
        references: {
          model: 'Shops',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'SET NULL'
      },
      creditLimit: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      currentBalance: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      status: {
        type: Sequelize.ENUM('active', 'suspended', 'closed'),
        allowNull: false,
        defaultValue: 'active'
      },
      paymentTermsDays: {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 30
      },
      notes: {
        type: Sequelize.TEXT,
        allowNull: true
      },
      metadata: {
        type: Sequelize.JSON,
        allowNull: true
      },
      createdAt: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.fn('NOW')
      },
      updatedAt: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.fn('NOW')
      }
    });

    // Enforce unique credit account per organization and customer
    await queryInterface.addIndex('CustomerCreditAccounts', ['organizationId', 'customerId'], {
      unique: true,
      name: 'unique_org_customer_credit_account'
    });

    // Query index for accounts by organization and status
    await queryInterface.addIndex('CustomerCreditAccounts', ['organizationId', 'status'], {
      name: 'idx_credit_accounts_org_status'
    });
  },

  down: async (queryInterface, Sequelize) => {
    await queryInterface.dropTable('CustomerCreditAccounts');
  }
};
