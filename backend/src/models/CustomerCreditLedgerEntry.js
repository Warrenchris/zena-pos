const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const CustomerCreditLedgerEntry = sequelize.define('CustomerCreditLedgerEntry', {
  id: {
    type: DataTypes.BIGINT,
    primaryKey: true,
    autoIncrement: true
  },
  organizationId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'Organizations',
      key: 'id'
    }
  },
  shopId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'Shops',
      key: 'id'
    }
  },
  creditAccountId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'CustomerCreditAccounts',
      key: 'id'
    }
  },
  customerId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'Customers',
      key: 'id'
    }
  },
  saleId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: {
      model: 'Sales',
      key: 'id'
    }
  },
  paymentId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: {
      model: 'CustomerCreditPayments',
      key: 'id'
    }
  },
  entryType: {
    type: DataTypes.ENUM('CREDIT_SALE', 'REPAYMENT', 'REFUND_CREDIT', 'ADJUSTMENT'),
    allowNull: false
  },
  debitAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0.00
  },
  creditAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0.00
  },
  previousBalance: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0.00
  },
  runningBalance: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false
  },
  idempotencyKey: {
    type: DataTypes.STRING(64),
    allowNull: false,
    unique: true
  },
  reference: {
    type: DataTypes.STRING(100),
    allowNull: true
  },
  dueDate: {
    type: DataTypes.DATE,
    allowNull: true
  },
  notes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  metadata: {
    type: DataTypes.JSON,
    allowNull: true
  },
  // Historical actor identifiers intentionally have no database FK. Deleting
  // a user/employee must never rewrite an immutable ledger entry.
  recordedByUserId: {
    type: DataTypes.INTEGER,
    allowNull: true
  },
  recordedByEmployeeId: {
    type: DataTypes.CHAR(36),
    allowNull: true
  }
}, {
  tableName: 'CustomerCreditLedgerEntries',
  timestamps: true,
  indexes: [
    {
      unique: true,
      fields: ['idempotencyKey'],
      name: 'unique_credit_ledger_idempotency'
    },
    {
      fields: ['creditAccountId', 'createdAt'],
      name: 'idx_credit_ledger_account_created'
    },
    {
      fields: ['customerId', 'createdAt'],
      name: 'idx_credit_ledger_customer_created'
    },
    {
      fields: ['organizationId', 'entryType'],
      name: 'idx_credit_ledger_org_type'
    },
    {
      fields: ['saleId'],
      name: 'idx_credit_ledger_sale_id'
    },
    {
      fields: ['paymentId'],
      name: 'idx_credit_ledger_payment_id'
    }
  ]
});

// Immutability safeguard: Ledger entries are strictly append-only.
// In-place updates and deletions are forbidden at both instance and bulk ORM levels.
// Any financial correction MUST be recorded as a new compensating double-entry record
// (e.g. entryType: 'ADJUSTMENT' or 'REFUND_CREDIT') preserving complete auditability.
//
// DEFENSE-IN-DEPTH NOTICE:
// ORM lifecycle hooks protect application workflows. Direct raw SQL execution (e.g.
// sequelize.query) or privileged direct database access (DBA credentials) bypass model hooks.
// Production databases must enforce least-privilege DB role grants (REVOKE UPDATE, DELETE
// on CustomerCreditLedgerEntries from application service accounts) for engine-level enforcement.
CustomerCreditLedgerEntry.beforeUpdate(() => {
  throw new Error('CustomerCreditLedgerEntry is immutable and cannot be updated.');
});

CustomerCreditLedgerEntry.beforeDestroy(() => {
  throw new Error('CustomerCreditLedgerEntry is immutable and cannot be deleted.');
});

CustomerCreditLedgerEntry.beforeBulkUpdate(() => {
  throw new Error('CustomerCreditLedgerEntry is immutable and cannot be updated via bulk operations.');
});

CustomerCreditLedgerEntry.beforeBulkDestroy(() => {
  throw new Error('CustomerCreditLedgerEntry is immutable and cannot be deleted via bulk operations.');
});

CustomerCreditLedgerEntry.associate = (models) => {
  CustomerCreditLedgerEntry.belongsTo(models.Organization, {
    foreignKey: 'organizationId',
    as: 'organization'
  });
  CustomerCreditLedgerEntry.belongsTo(models.Shop, {
    foreignKey: 'shopId',
    as: 'shop'
  });
  CustomerCreditLedgerEntry.belongsTo(models.CustomerCreditAccount, {
    foreignKey: 'creditAccountId',
    as: 'account'
  });
  CustomerCreditLedgerEntry.belongsTo(models.Customer, {
    foreignKey: 'customerId',
    as: 'customer'
  });
  CustomerCreditLedgerEntry.belongsTo(models.Sale, {
    foreignKey: 'saleId',
    as: 'sale'
  });
  CustomerCreditLedgerEntry.belongsTo(models.CustomerCreditPayment, {
    foreignKey: 'paymentId',
    as: 'payment'
  });
  // These are historical attribution joins, not referential constraints.
  CustomerCreditLedgerEntry.belongsTo(models.User, {
    foreignKey: 'recordedByUserId',
    as: 'recordedByUser',
    constraints: false
  });
  CustomerCreditLedgerEntry.belongsTo(models.Employee, {
    foreignKey: 'recordedByEmployeeId',
    as: 'recordedByEmployee',
    constraints: false
  });
};

module.exports = CustomerCreditLedgerEntry;
