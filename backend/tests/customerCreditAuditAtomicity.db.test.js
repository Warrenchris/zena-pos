'use strict';

const {
  sequelize,
  Organization,
  Shop,
  Customer,
  Employee,
  ActivityLog,
  CustomerCreditAccount
} = require('../src/models');
const CustomerCreditService = require('../src/services/CustomerCreditService');

describe('Stage 2A: Customer Credit Audit Atomicity & Rollback Verification', () => {
  let org;
  let shop;
  let customer;
  let actorUser;
  let actorEmployee;

  beforeEach(async () => {
    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

    org = await Organization.create({
      name: `Audit Test Org ${ts}`,
      slug: `audit-org-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    shop = await Shop.create({
      name: `Audit Branch ${ts}`,
      organizationId: org.id,
      status: 'active',
      currency: 'KES'
    });

    customer = await Customer.create({
      name: 'Alice Wambui',
      email: `alice.${ts}@example.com`,
      phone: `+254711${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: org.id,
      shopId: shop.id,
      active: true
    });

    actorUser = {
      id: 1,
      isEmployee: false,
      name: 'Admin User'
    };

    const realEmp = await Employee.create({
      firstName: 'Audit',
      lastName: 'Manager',
      email: `manager.${ts}@example.com`,
      position: 'Branch Manager',
      salary: 60000.00,
      password: 'password123',
      shopId: shop.id,
      organizationId: org.id,
      status: 'active'
    });

    actorEmployee = {
      id: realEmp.id,
      isEmployee: true,
      name: 'Audit Manager'
    };
  });

  describe('1. Audit Persistence Failure Induces Transaction Rollback', () => {
    it('should roll back account initialization when ActivityLog creation fails', async () => {
      const auditSpy = jest.spyOn(ActivityLog, 'create').mockRejectedValueOnce(
        new Error('SIMULATED_AUDIT_DB_FAILURE')
      );

      try {
        await expect(
          CustomerCreditService.getOrCreateCreditAccount({
            customerId: customer.id,
            organizationId: org.id,
            originatingShopId: shop.id,
            creditLimit: 20000.00,
            actor: actorUser
          })
        ).rejects.toThrow('SIMULATED_AUDIT_DB_FAILURE');

        // Confirm CustomerCreditAccount was rolled back completely
        const account = await CustomerCreditAccount.findOne({
          where: { customerId: customer.id, organizationId: org.id }
        });
        expect(account).toBeNull();

        // Confirm no partial ActivityLog exists
        const log = await ActivityLog.findOne({
          where: {
            action: 'CUSTOMER_CREDIT_ACCOUNT_CREATED',
            shopId: shop.id
          }
        });
        expect(log).toBeNull();
      } finally {
        auditSpy.mockRestore();
      }
    });

    it('should roll back credit limit update when ActivityLog creation fails', async () => {
      // First create a valid account
      const account = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer.id,
        organizationId: org.id,
        originatingShopId: shop.id,
        creditLimit: 10000.00,
        actor: actorUser
      });

      const auditSpy = jest.spyOn(ActivityLog, 'create').mockRejectedValueOnce(
        new Error('SIMULATED_AUDIT_DB_FAILURE_LIMIT')
      );

      try {
        await expect(
          CustomerCreditService.updateCreditLimit({
            customerId: customer.id,
            organizationId: org.id,
            shopId: shop.id,
            newLimit: 40000.00,
            reason: 'Test Rollback Limit',
            actor: actorEmployee
          })
        ).rejects.toThrow('SIMULATED_AUDIT_DB_FAILURE_LIMIT');

        // Verify creditLimit was rolled back and remains the original 10000.00
        const freshAccount = await CustomerCreditAccount.findByPk(account.id);
        expect(parseFloat(freshAccount.creditLimit)).toBe(10000.00);

        // Verify metadata audit history was NOT updated with failed attempt
        const history = freshAccount.metadata?.limitAuditHistory || [];
        expect(history.length).toBe(0);
      } finally {
        auditSpy.mockRestore();
      }
    });

    it('should roll back account status update when ActivityLog creation fails', async () => {
      const account = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer.id,
        organizationId: org.id,
        originatingShopId: shop.id,
        creditLimit: 10000.00,
        actor: actorUser
      });

      const auditSpy = jest.spyOn(ActivityLog, 'create').mockRejectedValueOnce(
        new Error('SIMULATED_AUDIT_DB_FAILURE_STATUS')
      );

      try {
        await expect(
          CustomerCreditService.updateAccountStatus({
            customerId: customer.id,
            organizationId: org.id,
            status: 'suspended',
            shopId: shop.id,
            reason: 'Test Rollback Status',
            actor: actorEmployee
          })
        ).rejects.toThrow('SIMULATED_AUDIT_DB_FAILURE_STATUS');

        // Verify status remains 'active'
        const freshAccount = await CustomerCreditAccount.findByPk(account.id);
        expect(freshAccount.status).toBe('active');
        expect(freshAccount.metadata?.lastStatusUpdate).toBeUndefined();
      } finally {
        auditSpy.mockRestore();
      }
    });
  });

  describe('2. Audit Attribution & Schema Constraint Handling', () => {
    it('should reject account mutation with explicit error when branch context is completely absent', async () => {
      // In CustomerCreditAccount, originatingShopId can be null if created without branch
      // But ActivityLogs.shopId is NOT NULL in database schema.
      // CustomerCreditService must reject with explicit error rather than silently omitting or failing on DB constraint.
      await expect(
        CustomerCreditService.getOrCreateCreditAccount({
          customerId: customer.id,
          organizationId: org.id,
          originatingShopId: null, // absent shopId
          creditLimit: 5000.00,
          actor: actorUser
        })
      ).rejects.toThrow(/Branch context \(shopId\) is required for audit attribution/);
    });

    it('should reject credit-limit update with explicit error when branch context is completely absent', async () => {
      // Create account without originating shop directly in DB
      const accountWithoutShop = await CustomerCreditAccount.create({
        organizationId: org.id,
        customerId: customer.id,
        originatingShopId: null,
        creditLimit: 10000.00,
        currentBalance: 0.00,
        status: 'active'
      });

      await expect(
        CustomerCreditService.updateCreditLimit({
          customerId: customer.id,
          organizationId: org.id,
          shopId: null, // no branch provided
          newLimit: 25000.00,
          reason: 'Attempted update without branch context',
          actor: actorUser
        })
      ).rejects.toThrow(/Branch context \(shopId\) is required for audit attribution/);
    });

    it('should reject account-status update with explicit error when branch context is completely absent', async () => {
      // Create account without originating shop directly in DB
      await CustomerCreditAccount.create({
        organizationId: org.id,
        customerId: customer.id,
        originatingShopId: null,
        creditLimit: 10000.00,
        currentBalance: 0.00,
        status: 'active'
      });

      await expect(
        CustomerCreditService.updateAccountStatus({
          customerId: customer.id,
          organizationId: org.id,
          status: 'suspended',
          shopId: null, // no branch provided
          reason: 'Attempted status change without branch context',
          actor: actorUser
        })
      ).rejects.toThrow(/Branch context \(shopId\) is required for audit attribution/);
    });

    it('should accurately attribute audit records for employee actors', async () => {
      const account = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer.id,
        organizationId: org.id,
        originatingShopId: shop.id,
        creditLimit: 15000.00,
        actor: actorEmployee
      });

      const updated = await CustomerCreditService.updateCreditLimit({
        customerId: customer.id,
        organizationId: org.id,
        shopId: shop.id,
        newLimit: 30000.00,
        reason: 'Promoted customer',
        actor: actorEmployee
      });

      expect(updated.creditLimit).toBe(30000.00);

      const log = await ActivityLog.findOne({
        where: {
          action: 'CUSTOMER_CREDIT_LIMIT_UPDATED',
          entityId: String(account.id)
        }
      });

      expect(log).not.toBeNull();
      expect(log.shopId).toBe(shop.id);
      expect(log.performedByEmployee).toBe(actorEmployee.id);
      expect(log.userId).toBeNull();
      expect(log.details).toContain('Credit limit updated from 15000.00 to 30000.00');
      expect(log.details).toContain('Promoted customer');
    });

    it('should accurately attribute audit records for user (admin) actors', async () => {
      const account = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer.id,
        organizationId: org.id,
        originatingShopId: shop.id,
        creditLimit: 15000.00,
        actor: actorUser
      });

      await CustomerCreditService.updateAccountStatus({
        customerId: customer.id,
        organizationId: org.id,
        status: 'suspended',
        shopId: shop.id,
        reason: 'Risk review',
        actor: actorUser
      });

      const log = await ActivityLog.findOne({
        where: {
          action: 'CUSTOMER_CREDIT_STATUS_UPDATED',
          entityId: String(account.id)
        }
      });

      expect(log).not.toBeNull();
      expect(log.shopId).toBe(shop.id);
      expect(log.userId).toBe(actorUser.id);
      expect(log.performedByEmployee).toBeNull();
      expect(log.details).toContain('Credit account status changed from active to suspended');
      expect(log.details).toContain('Risk review');
    });
  });
});
