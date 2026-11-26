const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const CustomerCreditPayment = sequelize.define('CustomerCreditPayment', {
  id: {
    type: DataTypes.INTEGER,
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
  amount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false
  },
  paymentMethod: {
    type: DataTypes.STRING(50),
    allowNull: false
  },
  paymentReference: {
    type: DataTypes.STRING(100),
    allowNull: true
  },
  idempotencyKey: {
    type: DataTypes.STRING(64),
    allowNull: false,
    unique: true
  },
  paidAt: {
    type: DataTypes.DATE,
    allowNull: false,
    defaultValue: DataTypes.NOW
  },
  status: {
    type: DataTypes.ENUM('completed', 'reversed'),
    allowNull: false,
    defaultValue: 'completed'
  },
  allocatedAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0.00
  },
  unallocatedAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0.00
  },
  notes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  metadata: {
    type: DataTypes.JSON,
    allowNull: true
  },
  recordedByUserId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: {
      model: 'Users',
      key: 'id'
    }
  },
  recordedByEmployeeId: {
    type: DataTypes.CHAR(36),
    allowNull: true,
    references: {
      model: 'Employees',
      key: 'id'
    }
  }
}, {
  tableName: 'CustomerCreditPayments',
  timestamps: true,
  indexes: [
    {
      unique: true,
      fields: ['idempotencyKey'],
      name: 'unique_credit_payment_idempotency'
    },
    {
      fields: ['creditAccountId', 'paidAt'],
      name: 'idx_credit_payments_account_paid_at'
    },
    {
      fields: ['customerId', 'paidAt'],
      name: 'idx_credit_payments_customer_paid_at'
    },
    {
      fields: ['organizationId', 'paidAt'],
      name: 'idx_credit_payments_org_paid_at'
    }
  ]
});

CustomerCreditPayment.associate = (models) => {
  CustomerCreditPayment.belongsTo(models.Organization, {
    foreignKey: 'organizationId',
    as: 'organization'
  });
  CustomerCreditPayment.belongsTo(models.Shop, {
    foreignKey: 'shopId',
    as: 'shop'
  });
  CustomerCreditPayment.belongsTo(models.CustomerCreditAccount, {
    foreignKey: 'creditAccountId',
    as: 'account'
  });
  CustomerCreditPayment.belongsTo(models.Customer, {
    foreignKey: 'customerId',
    as: 'customer'
  });
  CustomerCreditPayment.belongsTo(models.User, {
    foreignKey: 'recordedByUserId',
    as: 'recordedByUser'
  });
  CustomerCreditPayment.belongsTo(models.Employee, {
    foreignKey: 'recordedByEmployeeId',
    as: 'recordedByEmployee'
  });
  CustomerCreditPayment.hasMany(models.CustomerCreditPaymentAllocation, {
    foreignKey: 'paymentId',
    as: 'allocations'
  });
  CustomerCreditPayment.hasOne(models.CustomerCreditLedgerEntry, {
    foreignKey: 'paymentId',
    as: 'ledgerEntry'
  });
};

module.exports = CustomerCreditPayment;
