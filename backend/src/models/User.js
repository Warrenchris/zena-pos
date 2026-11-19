const { DataTypes } = require('sequelize');
const bcrypt = require('bcryptjs');
const sequelize = require('../config/database');
const RolePermission = require('./RolePermission');
const Permission = require('./Permission');
const permissionCache = require('../services/permissionCache');
const { isBcryptHash } = require('../utils/passwordUtils');

const User = sequelize.define('User', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true
  },
  name: {
    type: DataTypes.STRING,
    allowNull: false
  },
  email: {
    type: DataTypes.STRING,
    allowNull: false,
    unique: true,
    validate: {
      isEmail: true
    }
  },
  password: {
    type: DataTypes.STRING,
    allowNull: false
  },
  role: {
    type: DataTypes.ENUM('admin', 'cashier', 'manager', 'super_admin'),
    defaultValue: 'cashier'
  },
  active: {
    type: DataTypes.BOOLEAN,
    defaultValue: true
  },
  shopId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    references: {
      model: 'Shops',
      key: 'id'
    }
  },
  emailVerifiedAt: {
    type: DataTypes.DATE,
    allowNull: true,
    defaultValue: DataTypes.NOW
  },
  emailVerificationTokenHash: {
    type: DataTypes.STRING(64),
    allowNull: true
  },
  emailVerificationExpiresAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  emailVerificationSentAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  authzVersion: {
    type: DataTypes.INTEGER.UNSIGNED,
    allowNull: false,
    defaultValue: 1
  },
  acceptedTermsAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  termsVersion: {
    type: DataTypes.STRING(16),
    allowNull: true
  },
  acceptedPrivacyAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  privacyVersion: {
    type: DataTypes.STRING(16),
    allowNull: true
  },
  consentIp: {
    type: DataTypes.STRING(45),
    allowNull: true
  },
  consentUserAgent: {
    type: DataTypes.STRING(255),
    allowNull: true
  }
}, {
  hooks: {
    beforeValidate: async (user) => {
      if (user.role && !['admin', 'manager', 'cashier', 'super_admin'].includes(user.role)) {
        throw new Error('Invalid role specified');
      }
      if (user.role !== 'super_admin' && !user.shopId) {
        throw new Error('shopId is required for tenant users');
      }
    },
    beforeCreate: async (user) => {
      if (user.password && !isBcryptHash(user.password)) {
        user.password = await bcrypt.hash(user.password, 8);
      }
    },
    beforeUpdate: async (user) => {
      if (user.changed('password') && user.password && !isBcryptHash(user.password)) {
        user.password = await bcrypt.hash(user.password, 8);
      }
      // Invalidate user cache if role changes
      if (user.changed('role')) {
        permissionCache.invalidateUserCache(user.id);
        permissionCache.invalidateRoleCache(user.role);
        // Also invalidate old role cache if role was changed
        if (user.previous('role')) {
          permissionCache.invalidateRoleCache(user.previous('role'));
        }
      }
    },
    beforeBulkCreate: async (records) => {
      for (const record of records) {
        if (record.password && !isBcryptHash(record.password)) {
          record.password = await bcrypt.hash(record.password, 8);
        }
      }
    },
    beforeBulkUpdate: async (options) => {
      if (options.attributes?.password && !isBcryptHash(options.attributes.password)) {
        options.attributes.password = await bcrypt.hash(options.attributes.password, 8);
      }
    },
    afterUpdate: async (user) => {
      // Invalidate user cache after update (in case role or other relevant fields changed)
      permissionCache.invalidateUserCache(user.id);
    },
    afterDestroy: async (user) => {
      // Invalidate user cache when user is deleted
      permissionCache.invalidateUserCache(user.id);
    }
  }
});

User.prototype.validatePassword = async function(password) {
  return bcrypt.compare(password, this.password);
};

User.prototype.toJSON = function() {
  const values = { ...this.get() };
  delete values.password;
  delete values.emailVerificationTokenHash;
  delete values.consentIp;
  delete values.consentUserAgent;
  return values;
};

// Instance method to check permissions (uses cache)
User.prototype.hasPermission = async function(permissionName) {
  return permissionCache.userHasPermission(this.id, this.role, permissionName);
};

// Instance method to get all permissions (uses cache)
User.prototype.getPermissions = async function() {
  return permissionCache.getUserPermissions(this.id, this.role);
};

module.exports = User;
