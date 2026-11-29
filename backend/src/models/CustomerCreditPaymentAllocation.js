const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const CustomerCreditPaymentAllocation = sequelize.define('CustomerCreditPaymentAllocation', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true
  },
  paymentId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'CustomerCreditPayments',
      key: 'id'
    }
  },
  saleId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'Sales',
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
  allocatedAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    validate: {
      isPositiveDecimal(value) {
        const amount = parseFloat(value);
        if (isNaN(amount) || amount <= 0) {
          throw new Error('allocatedAmount must be a positive decimal number greater than 0.00');
        }
      }
    }
  },
  notes: {
    type: DataTypes.STRING(255),
    allowNull: true
  }
}, {
  tableName: 'CustomerCreditPaymentAllocations',
  timestamps: true,
  indexes: [
    {
      fields: ['paymentId'],
      name: 'idx_allocations_payment_id'
    },
    {
      fields: ['saleId'],
      name: 'idx_allocations_sale_id'
    },
    {
      fields: ['creditAccountId'],
      name: 'idx_allocations_account_id'
    }
  ]
});

/**
 * Validates the core relational and financial invariants for payment allocations.
 *
 * Invariants:
 * 1. Payment status: Cannot allocate against a reversed payment.
 * 2. Account consistency: Payment must belong to the specified credit account.
 * 3. Customer consistency: Payment, credit account, and sale must belong to the exact same customer.
 * 4. Tenant consistency: Payment, credit account, and sale must belong to the exact same organization.
 * 5. Amount validation: Allocated amount must be positive, <= payment amount, and <= sale amountDue (if tracked).
 *
 * SERVICE-LAYER REQUIREMENTS FOR STAGE 2:
 * Model-level lifecycle hooks only protect direct ORM invocations. In Stage 2, the
 * CustomerCreditService MUST wrap allocation operations inside an explicit transaction
 * with pessimistic row locks (t.LOCK.UPDATE) on CustomerCreditPayment, Sale, and
 * CustomerCreditAccount. This ensures:
 * - Cumulative allocations across multiple concurrent requests cannot exceed payment.amount.
 * - Cumulative allocations cannot exceed sale.amountDue.
 * - Unallocated and allocated balance counters remain strictly atomic.
 */
CustomerCreditPaymentAllocation.validateAllocationInvariants = function({
  payment,
  account,
  sale,
  saleOrgId,
  allocatedAmount
}) {
  if (!payment) {
    throw new Error('Relational validation failed: payment is required.');
  }
  if (!account) {
    throw new Error('Relational validation failed: credit account is required.');
  }
  if (!sale) {
    throw new Error('Relational validation failed: sale is required.');
  }

  // 1. Payment status invariant: reversed payments cannot receive allocations
  if (payment.status === 'reversed') {
    throw new Error(`Allocation rejected: Payment ID ${payment.id} has status 'reversed'. Reversed payments cannot be allocated.`);
  }

  // 2. Account consistency: payment must link to this credit account
  if (payment.creditAccountId !== account.id) {
    throw new Error(`Allocation rejected: Payment account ID (${payment.creditAccountId}) does not match target CreditAccount ID (${account.id}).`);
  }

  // 3. Customer consistency invariant: payment, account, and sale must belong to the same customer
  if (payment.customerId !== account.customerId) {
    throw new Error(`Allocation customer mismatch: Payment customer ID (${payment.customerId}) does not match account customer ID (${account.customerId}).`);
  }
  if (sale.customerId !== account.customerId) {
    throw new Error(`Allocation customer mismatch: Sale customer ID (${sale.customerId}) does not match account customer ID (${account.customerId}).`);
  }

  // 4. Organization consistency invariant (cross-tenant isolation)
  if (payment.organizationId !== account.organizationId) {
    throw new Error(`Allocation tenant mismatch: Payment organization ID (${payment.organizationId}) does not match account organization ID (${account.organizationId}).`);
  }

  const resolvedSaleOrgId = saleOrgId || (sale.Shop ? sale.Shop.organizationId : (sale.shop ? sale.shop.organizationId : null));
  if (resolvedSaleOrgId && resolvedSaleOrgId !== account.organizationId) {
    throw new Error(`Allocation tenant mismatch: Sale organization ID (${resolvedSaleOrgId}) does not match account organization ID (${account.organizationId}).`);
  }

  // 5. Positive amount invariant
  const allocAmount = parseFloat(allocatedAmount);
  if (isNaN(allocAmount) || allocAmount <= 0) {
    throw new Error('Allocation amount must be a positive decimal greater than 0.00');
  }

  // 6. Payment capacity invariant (single-record check; cumulative sum checked under lock in service)
  const paymentTotal = parseFloat(payment.amount || 0);
  if (allocAmount > paymentTotal) {
    throw new Error(`Allocation amount (${allocAmount.toFixed(2)}) exceeds total payment amount (${paymentTotal.toFixed(2)}).`);
  }

  // 7. Sale balance invariant (if amountDue is defined)
  if (sale.amountDue !== null && sale.amountDue !== undefined) {
    const saleDue = parseFloat(sale.amountDue);
    if (allocAmount > saleDue) {
      throw new Error(`Allocation amount (${allocAmount.toFixed(2)}) exceeds sale amount due (${saleDue.toFixed(2)}).`);
    }
  }

  return true;
};

// Allocation rows are append-only audit records. Corrections must use a future
// compensating-allocation workflow rather than mutating or deleting history.
CustomerCreditPaymentAllocation.beforeUpdate(() => {
  throw new Error('Customer credit payment allocations are immutable. Create a compensating entry instead.');
});
CustomerCreditPaymentAllocation.beforeDestroy(() => {
  throw new Error('Customer credit payment allocations are immutable and cannot be deleted.');
});
CustomerCreditPaymentAllocation.beforeBulkUpdate(() => {
  throw new Error('Bulk updates to customer credit payment allocations are prohibited.');
});
CustomerCreditPaymentAllocation.beforeBulkDestroy(() => {
  throw new Error('Bulk deletion of customer credit payment allocations is prohibited.');
});

// Lifecycle hook to prevent invalid cross-tenant or mismatched allocations on direct model creation
CustomerCreditPaymentAllocation.beforeCreate(async (allocation, options) => {
  if (options && options.skipRelationalValidation) {
    return;
  }

  const { CustomerCreditPayment, CustomerCreditAccount, Sale, Shop } = sequelize.models;
  if (!CustomerCreditPayment || !CustomerCreditAccount || !Sale) {
    return;
  }

  const transaction = options ? options.transaction : undefined;

  const [payment, account, sale] = await Promise.all([
    CustomerCreditPayment.findByPk(allocation.paymentId, { transaction }),
    CustomerCreditAccount.findByPk(allocation.creditAccountId, { transaction }),
    Sale.findByPk(allocation.saleId, { transaction })
  ]);

  if (!payment) {
    throw new Error(`Referenced CustomerCreditPayment ID ${allocation.paymentId} does not exist.`);
  }
  if (!account) {
    throw new Error(`Referenced CustomerCreditAccount ID ${allocation.creditAccountId} does not exist.`);
  }
  if (!sale) {
    throw new Error(`Referenced Sale ID ${allocation.saleId} does not exist.`);
  }

  let saleOrgId = null;
  if (sale.shopId && Shop) {
    const shop = await Shop.findByPk(sale.shopId, { attributes: ['id', 'organizationId'], transaction });
    if (shop) {
      saleOrgId = shop.organizationId;
    }
  }

  CustomerCreditPaymentAllocation.validateAllocationInvariants({
    payment,
    account,
    sale,
    saleOrgId,
    allocatedAmount: allocation.allocatedAmount
  });
});

CustomerCreditPaymentAllocation.associate = (models) => {
  CustomerCreditPaymentAllocation.belongsTo(models.CustomerCreditPayment, {
    foreignKey: 'paymentId',
    as: 'payment'
  });
  CustomerCreditPaymentAllocation.belongsTo(models.Sale, {
    foreignKey: 'saleId',
    as: 'sale'
  });
  CustomerCreditPaymentAllocation.belongsTo(models.CustomerCreditAccount, {
    foreignKey: 'creditAccountId',
    as: 'account'
  });
};

module.exports = CustomerCreditPaymentAllocation;
