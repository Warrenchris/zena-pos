'use strict';

/**
 * Migration: Create CustomerCreditPayments and CustomerCreditPaymentAllocations tables (Stage 1 Foundation).
 *
 * Enforces:
 * - Real cash receipts recorded as customer credit payments
 * - Unique idempotency identifiers per payment
 * - Branch attribution (shopId)
 * - Multi-sale payment allocations
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    // 1. CustomerCreditPayments table
    await queryInterface.createTable('CustomerCreditPayments', {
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
      shopId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: {
          model: 'Shops',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'RESTRICT'
      },
      creditAccountId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: {
          model: 'CustomerCreditAccounts',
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
      amount: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false
      },
      paymentMethod: {
        type: Sequelize.STRING(50),
        allowNull: false
      },
      paymentReference: {
        type: Sequelize.STRING(100),
        allowNull: true
      },
      idempotencyKey: {
        type: Sequelize.STRING(64),
        allowNull: false
      },
      paidAt: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.fn('NOW')
      },
      status: {
        type: Sequelize.ENUM('completed', 'reversed'),
        allowNull: false,
        defaultValue: 'completed'
      },
      allocatedAmount: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      unallocatedAmount: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      notes: {
        type: Sequelize.TEXT,
        allowNull: true
      },
      metadata: {
        type: Sequelize.JSON,
        allowNull: true
      },
      recordedByUserId: {
        type: Sequelize.INTEGER,
        allowNull: true,
        references: {
          model: 'Users',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'SET NULL'
      },
      recordedByEmployeeId: {
        type: 'CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin',
        allowNull: true,
        references: {
          model: 'Employees',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'SET NULL'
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

    await queryInterface.addIndex('CustomerCreditPayments', ['idempotencyKey'], {
      unique: true,
      name: 'unique_credit_payment_idempotency'
    });

    await queryInterface.addIndex('CustomerCreditPayments', ['creditAccountId', 'paidAt'], {
      name: 'idx_credit_payments_account_paid_at'
    });

    await queryInterface.addIndex('CustomerCreditPayments', ['customerId', 'paidAt'], {
      name: 'idx_credit_payments_customer_paid_at'
    });

    await queryInterface.addIndex('CustomerCreditPayments', ['organizationId', 'paidAt'], {
      name: 'idx_credit_payments_org_paid_at'
    });

    // 2. CustomerCreditPaymentAllocations table
    await queryInterface.createTable('CustomerCreditPaymentAllocations', {
      id: {
        type: Sequelize.INTEGER,
        primaryKey: true,
        autoIncrement: true,
        allowNull: false
      },
      paymentId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: {
          model: 'CustomerCreditPayments',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE'
      },
      saleId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: {
          model: 'Sales',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'RESTRICT'
      },
      creditAccountId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: {
          model: 'CustomerCreditAccounts',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'RESTRICT'
      },
      allocatedAmount: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false
      },
      notes: {
        type: Sequelize.STRING(255),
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

    await queryInterface.addIndex('CustomerCreditPaymentAllocations', ['paymentId'], {
      name: 'idx_allocations_payment_id'
    });

    await queryInterface.addIndex('CustomerCreditPaymentAllocations', ['saleId'], {
      name: 'idx_allocations_sale_id'
    });

    await queryInterface.addIndex('CustomerCreditPaymentAllocations', ['creditAccountId'], {
      name: 'idx_allocations_account_id'
    });
  },

  down: async (queryInterface, Sequelize) => {
    await queryInterface.dropTable('CustomerCreditPaymentAllocations');
    await queryInterface.dropTable('CustomerCreditPayments');
  }
};
