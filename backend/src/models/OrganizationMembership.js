const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const OrganizationMembership = sequelize.define('OrganizationMembership', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true
  },
  organizationId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    references: {
      model: 'Organizations',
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
    type: DataTypes.UUID,
    allowNull: true,
    references: {
      model: 'Employees',
      key: 'id'
    }
  },
  orgRole: {
    type: DataTypes.ENUM('owner', 'admin', 'member', 'billing_admin'),
    allowNull: false,
    defaultValue: 'member'
  },
  status: {
    type: DataTypes.ENUM('active', 'invited', 'suspended'),
    allowNull: false,
    defaultValue: 'active'
  }
}, {
  tableName: 'OrganizationMemberships',
  timestamps: true,
  validate: {
    exactlyOneIdentity() {
      const hasUser = this.userId !== null && this.userId !== undefined;
      const hasEmployee = this.employeeId !== null && this.employeeId !== undefined;
      if ((hasUser && hasEmployee) || (!hasUser && !hasEmployee)) {
        throw new Error('OrganizationMembership must have exactly one of userId or employeeId.');
      }
    }
  },
  hooks: {
    async beforeValidate(instance, options) {
      if (instance.userId !== null && instance.userId !== undefined) {
        const User = require('./User');
        const user = await User.findByPk(instance.userId, {
          attributes: ['id', 'role'],
          ...(options?.transaction ? { transaction: options.transaction } : {})
        });
        if (user && user.role === 'super_admin') {
          const err = new Error('Platform super_admin users cannot hold an OrganizationMembership.');
          err.code = 'SUPER_ADMIN_MEMBERSHIP_FORBIDDEN';
          throw err;
        }
      }
    },
    async beforeBulkCreate(instances, options) {
      const userIds = instances
        .map((inst) => inst.userId)
        .filter((id) => id !== null && id !== undefined);
      if (userIds.length > 0) {
        const User = require('./User');
        const superAdmin = await User.findOne({
          where: { id: userIds, role: 'super_admin' },
          attributes: ['id'],
          ...(options?.transaction ? { transaction: options.transaction } : {})
        });
        if (superAdmin) {
          const err = new Error('Platform super_admin users cannot hold an OrganizationMembership.');
          err.code = 'SUPER_ADMIN_MEMBERSHIP_FORBIDDEN';
          throw err;
        }
      }
    }
  }
});

module.exports = OrganizationMembership;
