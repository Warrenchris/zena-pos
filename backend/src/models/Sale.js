const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
const User = require('./User');
const Customer = require('./Customer');
const Employee = require('./Employee');

const Sale = sequelize.define('Sale', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true
  },
  invoiceNumber: {
    type: DataTypes.STRING,
    allowNull: true
  },
  receiptNumber: {
    type: DataTypes.STRING(32),
    allowNull: true
  },
  receiptTokenHash: {
    type: DataTypes.CHAR(64),
    allowNull: true,
    unique: true
  },
  cashierName: {
    type: DataTypes.STRING(120),
    allowNull: true
  },
  idempotencyKey: {
    type: DataTypes.STRING(64),
    allowNull: true
  },
  // Basic sale information
  subtotal: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true
  },
  tax: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true,
    defaultValue: 0
  },
  taxRate: {
    type: DataTypes.DECIMAL(5, 2),
    allowNull: false,
    defaultValue: 0.00
  },
  taxAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true
  },
  taxInclusive: {
    type: DataTypes.BOOLEAN,
    allowNull: true
  },
  changeAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true
  },
  discount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true,
    defaultValue: 0
  },
  discountType: {
    type: DataTypes.ENUM('percentage', 'fixed'),
    allowNull: true
  },
  discountValue: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true
  },
  total: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false
  },
  paymentMethod: {
    type: DataTypes.STRING(50),
    allowNull: false,
    defaultValue: 'cash'
  },
  paymentAmount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false
  },
  change: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false,
    defaultValue: 0
  },
  paymentReference: {
    type: DataTypes.STRING,
    allowNull: true
  },
  paymentProvider: {
    type: DataTypes.STRING,
    allowNull: true
  },
  paymentNotes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  paymentStatus: {
    type: DataTypes.ENUM('completed', 'partially_paid', 'unpaid'),
    allowNull: false,
    defaultValue: 'completed'
  },
  amountPaid: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true
  },
  amountDue: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true
  },
  creditDueDate: {
    type: DataTypes.DATE,
    allowNull: true
  },
  creditApprovedBy: {
    type: DataTypes.STRING(36),
    allowNull: true
  },
  // Customer experience
  customerNotes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  deliveryAddress: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  deliveryInstructions: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  preferredLanguage: {
    type: DataTypes.STRING(5),
    allowNull: true,
    defaultValue: 'en'
  },
  // Business operations
  source: {
    type: DataTypes.ENUM('pos', 'online', 'phone', 'mobile_app'),
    defaultValue: 'pos'
  },
  status: {
    type: DataTypes.ENUM('pending', 'completed', 'cancelled'),
    allowNull: true
  },
  saleStatus: {
    type: DataTypes.ENUM(
      'pending', 
      'confirmed', 
      'processing', 
      'completed', 
      'cancelled', 
      'refunded', 
      'partially_refunded',
      'partial_refund'
    ),
    defaultValue: 'completed'
  },
  fulfillmentStatus: {
    type: DataTypes.ENUM(
      'pending', 
      'processing', 
      'ready', 
      'delivered', 
      'collected', 
      'failed'
    ),
    defaultValue: 'collected'
  },
  // Metadata and tracking
  metadata: {
    type: DataTypes.JSON,
    allowNull: true
  },
  tags: {
    type: DataTypes.JSON,
    allowNull: true
  },
  notes: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  processedAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  completedAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  cancelledAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  refundedAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  lastModifiedBy: {
    type: DataTypes.STRING(36),
    allowNull: true
  },
  // Customer information (denormalized for quick access)
  customerName: {
    type: DataTypes.STRING,
    allowNull: true
  },
  customerLocation: {
    type: DataTypes.STRING,
    allowNull: true
  },
  customerPhone: {
    type: DataTypes.STRING,
    allowNull: true
  },
  customerEmail: {
    type: DataTypes.STRING,
    allowNull: true
  },
  // Foreign keys and references
  shopId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'Shops',
      key: 'id'
    }
  },
  userId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: {
      model: 'Users',
      key: 'id'
    }
  },
  employeeId: {
    type: DataTypes.STRING(36),
    allowNull: true,
    references: {
      model: 'Employees',
      key: 'id'
    }
  },
  customerId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: {
      model: 'Customers',
      key: 'id'
    }
  }
}, {
  indexes: [
    {
      unique: true,
      fields: ['shopId', 'invoiceNumber'],
      name: 'unique_sales_shop_invoice_number'
    },
    {
      unique: true,
      fields: ['shopId', 'idempotencyKey'],
      name: 'unique_sales_shop_idempotency_key'
    },
    {
      unique: true,
      fields: ['shopId', 'receiptNumber'],
      name: 'unique_sales_shop_receipt_number'
    },
    {
      unique: true,
      fields: ['receiptTokenHash'],
      name: 'sales_receipt_token_hash_unique'
    },
    {
      fields: ['shopId', 'paymentStatus'],
      name: 'idx_sales_shop_payment_status'
    },
    {
      fields: ['shopId', 'customerId', 'paymentStatus'],
      name: 'idx_sales_shop_customer_payment'
    }
  ]
});

// Relationships are now defined in models/index.js to avoid conflicts

module.exports = Sale;
