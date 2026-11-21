const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

/**
 * MpesaIncomingPayment
 * Stores C2B payments received directly via Paybill or Till (Buy Goods),
 * i.e. customer-initiated payments without STK Push.
 */
const MpesaIncomingPayment = sequelize.define('MpesaIncomingPayment', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true
  },
  transactionId: {
    // M-Pesa receipt number, e.g. "UKLIR32H5Q"
    type: DataTypes.STRING(64),
    allowNull: false,
    unique: true
  },
  amount: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: false
  },
  msisdn: {
    // Customer phone number (masked or unmasked, e.g. "254712345678")
    type: DataTypes.STRING(32),
    allowNull: true
  },
  billRefNumber: {
    // Account number / reference typed by customer at MPESA prompt
    type: DataTypes.STRING(128),
    allowNull: true,
    defaultValue: ''
  },
  firstName: {
    type: DataTypes.STRING(64),
    allowNull: true
  },
  lastName: {
    type: DataTypes.STRING(64),
    allowNull: true
  },
  middleName: {
    type: DataTypes.STRING(64),
    allowNull: true
  },
  transactionTime: {
    // Safaricom transaction timestamp, e.g. "20241121143022"
    type: DataTypes.STRING(32),
    allowNull: true
  },
  orgAccountBalance: {
    type: DataTypes.STRING(64),
    allowNull: true
  },
  status: {
    type: DataTypes.ENUM('unclaimed', 'claimed'),
    allowNull: false,
    defaultValue: 'unclaimed'
  },
  shopId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'Shops',
      key: 'id'
    }
  },
  claimedBySaleId: {
    // Set when cashier claims this payment against a sale
    type: DataTypes.INTEGER,
    allowNull: true,
    references: {
      model: 'Sales',
      key: 'id'
    }
  },
  rawPayload: {
    // Full Safaricom confirmation body for audit
    type: DataTypes.JSON,
    allowNull: true
  }
}, {
  timestamps: true,
  indexes: [
    { fields: ['shopId', 'status', 'createdAt'] },
    { fields: ['transactionId'], unique: true }
  ]
});

module.exports = MpesaIncomingPayment;
