'use strict';

const {
  sequelize,
  Organization,
  Shop,
  Customer,
  Sale,
  User,
  Employee,
  ActivityLog,
  CustomerCreditAccount
} = require('../src/models');
const CustomerCreditService = require('../src/services/CustomerCreditService');
const CustomerCreditValidationService = require('../src/services/CustomerCreditValidationService');
const { UniqueConstraintError } = require('sequelize');

describe('Stage 2A: Customer Credit Account Management & Limit Governance (Database Integration Tests)', () => {
  let org1, org2;
  let shop1A, shop1B, shop2;
  let customer1, customer2;
  let actorUser, actorEmployee;

  beforeEach(async () => {
    // 1. Fixture Organizations
    org1 = await Organization.create({
      name: 'Credit Org 1',
      slug: `credit-org-1-${Date.now()}-${Math.random()}`,
      status: 'active',
      currency: 'KES'
    });

    org2 = await Organization.create({
      name: 'Credit Org 2',
      slug: `credit-org-2-${Date.now()}-${Math.random()}`,
      status: 'active',
      currency: 'KES'
    });

    // 2. Fixture Shops (Branches)
    shop1A = await Shop.create({
      name: 'Westlands Branch',
      organizationId: org1.id,
      status: 'active',
      currency: 'KES'
    });

    shop1B = await Shop.create({
      name: 'Kilimani Branch',
      organizationId: org1.id,
      status: 'active',
      currency: 'KES'
    });

    shop2 = await Shop.create({
      name: 'Mombasa Branch',
      organizationId: org2.id,
      status: 'active',
      currency: 'KES'
    });

    // 3. Fixture Customers
    customer1 = await Customer.create({
      name: 'Grace Muthoni',
      email: `grace.${Date.now()}@example.com`,
      phone: `+254722${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: org1.id,
      shopId: shop1A.id,
      active: true
    });

    customer2 = await Customer.create({
      name: 'David Omondi',
      email: `david.${Date.now()}@example.com`,
      phone: `+254733${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: org2.id,
      shopId: shop2.id,
      active: true
    });

    // 4. Actors
    actorUser = {
      id: 1,
      isEmployee: false,
      name: 'Org Admin'
    };

    const realEmployee = await Employee.create({
      firstName: 'Jane',
      lastName: 'Manager',
      email: `jane.${Date.now()}-${Math.floor(Math.random() * 100000)}@example.com`,
      position: 'Store Manager',
      salary: 50000.00,
      password: 'testpassword123',
      shopId: shop1A.id,
      organizationId: org1.id,
      status: 'active'
    });

    actorEmployee = {
      id: realEmployee.id,
      isEmployee: true,
      name: 'Jane Manager'
    };
  });

  describe('1. Account Creation & Initialization', () => {
    it('should initialize a customer credit account successfully with default values', async () => {
      const account = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1A.id,
        creditLimit: 10000.00,
        paymentTermsDays: 30,
        notes: 'Initial account setup',
        actor: actorUser
      });

      expect(account.id).toBeDefined();
      expect(account.customerId).toBe(customer1.id);
      expect(account.organizationId).toBe(org1.id);
      expect(account.originatingShopId).toBe(shop1A.id);
      expect(account.creditLimit).toBe(10000.00);
      expect(account.currentBalance).toBe(0.00);
      expect(account.availableCredit).toBe(10000.00);
      expect(account.status).toBe('active');
      expect(account.paymentTermsDays).toBe(30);

      // Verify audit activity record created
      const activity = await ActivityLog.findOne({
        where: {
          action: 'CUSTOMER_CREDIT_ACCOUNT_CREATED',
          entityId: String(account.id)
        }
      });
      expect(activity).not.toBeNull();
      expect(activity.shopId).toBe(shop1A.id);
    });

    it('should return the existing account if already created (idempotency)', async () => {
      const first = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1A.id,
        creditLimit: 15000.00,
        actor: actorUser
      });

      const second = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1B.id, // different branch calls it
        creditLimit: 20000.00,
        actor: actorUser
      });

      expect(second.id).toBe(first.id);
      expect(second.creditLimit).toBe(15000.00); // Does not overwrite limit
    });
  });

  describe('2. Duplicate Account Prevention & Concurrency Handling', () => {
    it('should prevent duplicate account creation for same customer and organization at database level', async () => {
      await CustomerCreditAccount.create({
        organizationId: org1.id,
        customerId: customer1.id,
        creditLimit: 5000.00
      });

      await expect(
        CustomerCreditAccount.create({
          organizationId: org1.id,
          customerId: customer1.id,
          creditLimit: 5000.00
        })
      ).rejects.toThrow(UniqueConstraintError);
    });

    it('should handle concurrent account initialization safely without throwing duplicate errors', async () => {
      // Execute 3 concurrent getOrCreateCreditAccount calls simultaneously
      const results = await Promise.all([
        CustomerCreditService.getOrCreateCreditAccount({
          customerId: customer1.id,
          organizationId: org1.id,
          originatingShopId: shop1A.id,
          creditLimit: 12000.00,
          actor: actorUser
        }),
        CustomerCreditService.getOrCreateCreditAccount({
          customerId: customer1.id,
          organizationId: org1.id,
          originatingShopId: shop1B.id,
          creditLimit: 12000.00,
          actor: actorUser
        }),
        CustomerCreditService.getOrCreateCreditAccount({
          customerId: customer1.id,
          organizationId: org1.id,
          originatingShopId: shop1A.id,
          creditLimit: 12000.00,
          actor: actorUser
        })
      ]);

      const firstId = results[0].id;
      expect(results[1].id).toBe(firstId);
      expect(results[2].id).toBe(firstId);

      const count = await CustomerCreditAccount.count({
        where: { customerId: customer1.id, organizationId: org1.id }
      });
      expect(count).toBe(1);
    });

    it('should rethrow UniqueConstraintError without hiding when an external transaction is provided', async () => {
      // Mock create to simulate concurrent race inside external transaction
      const createSpy = jest.spyOn(CustomerCreditAccount, 'create').mockRejectedValueOnce(
        new UniqueConstraintError({ message: 'Validation error: duplicate' })
      );

      const extTx = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.getOrCreateCreditAccount({
            customerId: customer1.id,
            organizationId: org1.id,
            originatingShopId: shop1A.id,
            creditLimit: 10000.00,
            actor: actorUser,
            transaction: extTx
          })
        ).rejects.toThrow(UniqueConstraintError);
      } finally {
        createSpy.mockRestore();
        await extTx.rollback();
      }
    });

    it('should not treat unrelated database errors as concurrency collision races', async () => {
      // Pass an invalid originatingShopId that triggers a foreign key constraint violation
      await expect(
        CustomerCreditService.getOrCreateCreditAccount({
          customerId: customer1.id,
          organizationId: org1.id,
          originatingShopId: 99999999, // non-existent shop foreign key
          creditLimit: 10000.00,
          actor: actorUser
        })
      ).rejects.toThrow();
    });
  });

  describe('3. Multi-Branch Account Sharing & Isolation', () => {
    it('should allow multiple branches of the same organization to access the shared credit account', async () => {
      // Account created at Branch Westlands
      const account = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1A.id,
        creditLimit: 30000.00,
        actor: actorUser
      });

      // Branch Kilimani accesses the account
      const kilimaniView = await CustomerCreditService.getCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id
      });

      expect(kilimaniView).not.toBeNull();
      expect(kilimaniView.id).toBe(account.id);
      expect(kilimaniView.availableCredit).toBe(30000.00);
      expect(kilimaniView.originatingShopId).toBe(shop1A.id);
    });

    it('should isolate organizations: Org 2 cannot access customer 1 credit account', async () => {
      await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1A.id,
        creditLimit: 20000.00,
        actor: actorUser
      });

      const org2View = await CustomerCreditService.getCreditAccount({
        customerId: customer1.id,
        organizationId: org2.id // querying under Org 2
      });

      expect(org2View).toBeNull();
    });

    it('should reject creating credit account when customer belongs to another organization (anti-oracle check)', async () => {
      // customer2 belongs to org2; trying to initialize in org1 must fail
      await expect(
        CustomerCreditService.getOrCreateCreditAccount({
          customerId: customer2.id,
          organizationId: org1.id,
          originatingShopId: shop1A.id,
          creditLimit: 10000.00,
          actor: actorUser
        })
      ).rejects.toThrow('Customer not found');
    });
  });

  describe('4. Credit Limit Governance & Row-Locked Mutations', () => {
    let createdAccount;

    beforeEach(async () => {
      createdAccount = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1A.id,
        creditLimit: 10000.00,
        actor: actorUser
      });
    });

    it('should update credit limit transactionally and preserve currentBalance', async () => {
      // Manually simulate an existing balance from credit sales
      await CustomerCreditAccount.update(
        { currentBalance: 3000.00 },
        { where: { id: createdAccount.id } }
      );

      const updated = await CustomerCreditService.updateCreditLimit({
        customerId: customer1.id,
        organizationId: org1.id,
        shopId: shop1A.id,
        newLimit: 25000.00,
        reason: 'Customer credit score increased',
        actor: actorEmployee
      });

      expect(updated.creditLimit).toBe(25000.00);
      expect(updated.currentBalance).toBe(3000.00); // Invariant: balance was untouched
      expect(updated.availableCredit).toBe(22000.00); // 25,000 - 3,000

      // Verify audit trail in metadata
      expect(updated.metadata.limitAuditHistory).toBeDefined();
      expect(updated.metadata.limitAuditHistory.length).toBe(1);
      const audit = updated.metadata.limitAuditHistory[0];
      expect(audit.previousLimit).toBe(10000.00);
      expect(audit.newLimit).toBe(25000.00);
      expect(audit.changedByName).toBe('Jane Manager');
      expect(audit.reason).toBe('Customer credit score increased');

      // Verify ActivityLog entry
      const activity = await ActivityLog.findOne({
        where: {
          action: 'CUSTOMER_CREDIT_LIMIT_UPDATED',
          entityId: String(createdAccount.id)
        }
      });
      expect(activity).not.toBeNull();
      expect(activity.details).toContain('Credit limit updated from 10000.00 to 25000.00');
    });

    it('should reject invalid credit limits', async () => {
      await expect(
        CustomerCreditService.updateCreditLimit({
          customerId: customer1.id,
          organizationId: org1.id,
          newLimit: -500.00,
          actor: actorUser
        })
      ).rejects.toThrow(/positive decimal number or zero/);

      await expect(
        CustomerCreditService.updateCreditLimit({
          customerId: customer1.id,
          organizationId: org1.id,
          newLimit: 1500.999,
          actor: actorUser
        })
      ).rejects.toThrow(/more than 2 decimal places/);
    });

    it('should serialize concurrent credit limit updates under row locks', async () => {
      // Execute 3 concurrent limit updates
      const [res1, res2, res3] = await Promise.all([
        CustomerCreditService.updateCreditLimit({
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          newLimit: 20000.00,
          reason: 'Update 1',
          actor: actorUser
        }),
        CustomerCreditService.updateCreditLimit({
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1B.id,
          newLimit: 30000.00,
          reason: 'Update 2',
          actor: actorEmployee
        }),
        CustomerCreditService.updateCreditLimit({
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          newLimit: 40000.00,
          reason: 'Update 3',
          actor: actorUser
        })
      ]);

      const finalAccount = await CustomerCreditAccount.findByPk(createdAccount.id);
      expect([20000.00, 30000.00, 40000.00]).toContain(parseFloat(finalAccount.creditLimit));

      // Invariant: Balance must remain strictly 0.00
      expect(parseFloat(finalAccount.currentBalance)).toBe(0.00);

      // Audit history captured all sequential updates
      expect(finalAccount.metadata.limitAuditHistory.length).toBe(3);
    });
  });

  describe('5. Account Status & Suspension Governance', () => {
    it('should update account status and record audit log', async () => {
      const account = await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1A.id,
        creditLimit: 10000.00,
        actor: actorUser
      });

      const suspended = await CustomerCreditService.updateAccountStatus({
        customerId: customer1.id,
        organizationId: org1.id,
        status: 'suspended',
        shopId: shop1A.id,
        reason: 'Payment overdue by 60 days',
        actor: actorEmployee
      });

      expect(suspended.status).toBe('suspended');

      const activity = await ActivityLog.findOne({
        where: {
          action: 'CUSTOMER_CREDIT_STATUS_UPDATED',
          entityId: String(account.id)
        }
      });
      expect(activity).not.toBeNull();
      expect(activity.details).toContain('Credit account status changed from active to suspended');
    });

    it('should enforce status rules when checking account operations', async () => {
      await CustomerCreditService.getOrCreateCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1A.id,
        creditLimit: 10000.00,
        actor: actorUser
      });

      await CustomerCreditService.updateAccountStatus({
        customerId: customer1.id,
        organizationId: org1.id,
        status: 'closed',
        actor: actorUser
      });

      const closedAccount = await CustomerCreditAccount.findOne({
        where: { customerId: customer1.id, organizationId: org1.id }
      });

      expect(() => {
        CustomerCreditValidationService.validateAccountStatus(closedAccount, 'modify_limit');
      }).toThrow('Customer credit account is closed.');
    });

    it('createCreditAccount throws 409 ACCOUNT_ALREADY_EXISTS on duplicate and concurrent race without changing getOrCreateCreditAccount', async () => {
      const created = await CustomerCreditService.createCreditAccount({
        customerId: customer1.id,
        organizationId: org1.id,
        originatingShopId: shop1A.id,
        creditLimit: 5000.00,
        paymentTermsDays: 30,
        actor: actorUser
      });
      expect(created.creditLimit).toBe(5000.00);

      await expect(
        CustomerCreditService.createCreditAccount({
          customerId: customer1.id,
          organizationId: org1.id,
          originatingShopId: shop1A.id,
          creditLimit: 9000.00,
          paymentTermsDays: 45,
          actor: actorUser
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'ACCOUNT_ALREADY_EXISTS',
        existingAccount: expect.objectContaining({
          id: created.id,
          creditLimit: 5000.00,
          paymentTermsDays: 30
        })
      });

      // Concurrent 2-way race on a fresh customer
      const raceCustomer = await Customer.create({
        organizationId: org1.id,
        shopId: shop1A.id,
        name: 'Stage2A Race Customer',
        phone: `+254788${String(Date.now()).slice(-6)}`
      });
      const results = await Promise.allSettled([
        CustomerCreditService.createCreditAccount({
          customerId: raceCustomer.id,
          organizationId: org1.id,
          originatingShopId: shop1A.id,
          creditLimit: 7500.00,
          paymentTermsDays: 14,
          actor: actorUser
        }),
        CustomerCreditService.createCreditAccount({
          customerId: raceCustomer.id,
          organizationId: org1.id,
          originatingShopId: shop1A.id,
          creditLimit: 7500.00,
          paymentTermsDays: 14,
          actor: actorUser
        })
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toMatchObject({
        statusCode: 409,
        code: 'ACCOUNT_ALREADY_EXISTS',
        existingAccount: expect.objectContaining({
          creditLimit: 7500.00,
          paymentTermsDays: 14
        })
      });
    });
  });
});
