'use strict';

/**
 * Migration: Create CustomerCreditLedgerEntries table (Stage 1 Foundation).
 *
 * Enforces:
 * - Immutable, append-only double-entry ledger for customer receivables
 * - Traceability of goods issued (debit) vs cash repaid (credit)
 * - Running balance verification and row-level idempotency
 * - Branch attribution (shopId) and tenant scoping (organizationId)
 */
module.exports = {
  up: async (queryInterface, Sequelize) => {
    await queryInterface.createTable('CustomerCreditLedgerEntries', {
      id: {
        type: Sequelize.BIGINT,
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
      saleId: {
        type: Sequelize.INTEGER,
        allowNull: true,
        references: {
          model: 'Sales',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'SET NULL'
      },
      paymentId: {
        type: Sequelize.INTEGER,
        allowNull: true,
        references: {
          model: 'CustomerCreditPayments',
          key: 'id'
        },
        onUpdate: 'CASCADE',
        onDelete: 'SET NULL'
      },
      entryType: {
        type: Sequelize.ENUM('CREDIT_SALE', 'REPAYMENT', 'REFUND_CREDIT', 'ADJUSTMENT'),
        allowNull: false
      },
      debitAmount: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      creditAmount: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      previousBalance: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      runningBalance: {
        type: Sequelize.DECIMAL(10, 2),
        allowNull: false
      },
      idempotencyKey: {
        type: Sequelize.STRING(64),
        allowNull: false
      },
      reference: {
        type: Sequelize.STRING(100),
        allowNull: true
      },
      dueDate: {
        type: Sequelize.DATE,
        allowNull: true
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

    await queryInterface.addIndex('CustomerCreditLedgerEntries', ['idempotencyKey'], {
      unique: true,
      name: 'unique_credit_ledger_idempotency'
    });

    await queryInterface.addIndex('CustomerCreditLedgerEntries', ['creditAccountId', 'createdAt'], {
      name: 'idx_credit_ledger_account_created'
    });

    await queryInterface.addIndex('CustomerCreditLedgerEntries', ['customerId', 'createdAt'], {
      name: 'idx_credit_ledger_customer_created'
    });

    await queryInterface.addIndex('CustomerCreditLedgerEntries', ['organizationId', 'entryType'], {
      name: 'idx_credit_ledger_org_type'
    });

    await queryInterface.addIndex('CustomerCreditLedgerEntries', ['saleId'], {
      name: 'idx_credit_ledger_sale_id'
    });

    await queryInterface.addIndex('CustomerCreditLedgerEntries', ['paymentId'], {
      name: 'idx_credit_ledger_payment_id'
    });
  },

  down: async (queryInterface, Sequelize) => {
    await queryInterface.dropTable('CustomerCreditLedgerEntries');
  }
};
