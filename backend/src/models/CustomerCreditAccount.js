const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const CustomerCreditAccount = sequelize.define('CustomerCreditAccount', {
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
  customerId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'Customers',
      key: 'id'
    }
  },
  originatingShopId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: {
      model: 'Shops',
      key: 'id'
    }
  },
  creditLimit: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0.00
  },
  currentBalance: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0.00
  },
  availableCredit: {
    type: DataTypes.VIRTUAL,
    get() {
      const limitCents = Math.round(parseFloat(this.creditLimit || 0) * 100);
      const balanceCents = Math.round(parseFloat(this.currentBalance || 0) * 100);
      return Math.max(0, limitCents - balanceCents) / 100;
    }
  },
  status: {
    type: DataTypes.ENUM('active', 'suspended', 'closed'),
    allowNull: false,
    defaultValue: 'active'
  },
  paymentTermsDays: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 30
  },
  notes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  metadata: {
    type: DataTypes.JSON,
    allowNull: true
  }
}, {
  tableName: 'CustomerCreditAccounts',
  timestamps: true,
  indexes: [
    {
      unique: true,
      fields: ['organizationId', 'customerId'],
      name: 'unique_org_customer_credit_account'
    },
    {
      fields: ['organizationId', 'status'],
      name: 'idx_credit_accounts_org_status'
    }
  ]
});

CustomerCreditAccount.associate = (models) => {
  CustomerCreditAccount.belongsTo(models.Organization, {
    foreignKey: 'organizationId',
    as: 'organization'
  });
  CustomerCreditAccount.belongsTo(models.Customer, {
    foreignKey: 'customerId',
    as: 'customer'
  });
  CustomerCreditAccount.belongsTo(models.Shop, {
    foreignKey: 'originatingShopId',
    as: 'originatingShop'
  });
  CustomerCreditAccount.hasMany(models.CustomerCreditLedgerEntry, {
    foreignKey: 'creditAccountId',
    as: 'ledgerEntries'
  });
  CustomerCreditAccount.hasMany(models.CustomerCreditPayment, {
    foreignKey: 'creditAccountId',
    as: 'payments'
  });
  CustomerCreditAccount.hasMany(models.CustomerCreditPaymentAllocation, {
    foreignKey: 'creditAccountId',
    as: 'allocations'
  });
};

module.exports = CustomerCreditAccount;
