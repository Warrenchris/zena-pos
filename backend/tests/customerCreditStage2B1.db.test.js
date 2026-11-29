'use strict';

const crypto = require('crypto');
const sequelize = require('../src/config/database');
const {
  Organization,
  Shop,
  Customer,
  Employee,
  User,
  Sale,
  ActivityLog,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerCreditPayment,
  CustomerCreditPaymentAllocation,
  RolePermission,
  Permission
} = require('../src/models');
const CustomerCreditService = require('../src/services/CustomerCreditService');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const { getRolePermissions } = require('../src/services/permissionCache');

describe('Stage 2B.1: CustomerCreditService Credit Sales Transaction Engine (Database Integration Tests)', () => {
  let org1, org2;
  let shop1A, shop1B, shop2A;
  let customer1, customer2;
  let actorUser, actorEmployee;
  let creditAccount1;

  const createTestSale = (overrides = {}, options = {}) => {
    const total = overrides.total !== undefined ? overrides.total : 1000.00;
    const amountPaid = overrides.amountPaid !== undefined ? overrides.amountPaid : 0.00;
    const amountDue = overrides.amountDue !== undefined ? overrides.amountDue : total;
    return Sale.create({
      shopId: shop1A.id,
      invoiceNumber: `INV-${Date.now()}-${Math.floor(Math.random() * 1000000)}`,
      status: 'completed',
      saleStatus: 'completed',
      total,
      subtotal: total,
      paymentMethod: 'credit',
      paymentAmount: total,
      change: 0.00,
      paymentStatus: 'unpaid',
      amountPaid,
      amountDue,
      customerId: customer1.id,
      ...overrides
    }, options);
  };

  beforeAll(async () => {
    await sequelize.authenticate();
  });

  beforeEach(async () => {
    const ts = `${Date.now()}_${Math.floor(Math.random() * 1000000)}`;

    org1 = await Organization.create({
      name: `Org 1 Phase 2B1 ${ts}`,
      slug: `org-1-phase-2b1-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    org2 = await Organization.create({
      name: `Org 2 Phase 2B1 ${ts}`,
      slug: `org-2-phase-2b1-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    shop1A = await Shop.create({
      name: `Shop 1A ${ts}`,
      organizationId: org1.id,
      status: 'active',
      currency: 'KES'
    });

    shop1B = await Shop.create({
      name: `Shop 1B ${ts}`,
      organizationId: org1.id,
      status: 'active',
      currency: 'KES'
    });

    shop2A = await Shop.create({
      name: `Shop 2A ${ts}`,
      organizationId: org2.id,
      status: 'active',
      currency: 'KES'
    });

    customer1 = await Customer.create({
      name: 'James Mwangi',
      email: `james.${ts}@example.com`,
      phone: `+254700${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: org1.id,
      shopId: shop1A.id,
      active: true
    });

    customer2 = await Customer.create({
      name: 'Grace Njeri',
      email: `grace.${ts}@example.com`,
      phone: `+254701${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: org2.id,
      shopId: shop2A.id,
      active: true
    });

    const realUser = await User.create({
      name: 'Admin User',
      email: `admin.${ts}@example.com`,
      password: 'HashedPassword123!',
      role: 'admin',
      shopId: shop1A.id,
      active: true
    });

    actorUser = {
      id: realUser.id,
      isEmployee: false,
      name: 'Admin User'
    };

    const realEmp = await Employee.create({
      firstName: 'Credit',
      lastName: 'Manager',
      email: `manager.${ts}@example.com`,
      position: 'Branch Manager',
      salary: 75000.00,
      password: 'HashedPassword123!',
      shopId: shop1A.id,
      organizationId: org1.id,
      status: 'active'
    });

    actorEmployee = {
      id: realEmp.id,
      isEmployee: true,
      name: 'Credit Manager'
    };

    // Pre-create credit account for customer1 with 20000.00 limit and 30 days payment terms
    creditAccount1 = await CustomerCreditAccount.create({
      organizationId: org1.id,
      customerId: customer1.id,
      originatingShopId: shop1A.id,
      creditLimit: 20000.00,
      currentBalance: 0.00,
      status: 'active',
      paymentTermsDays: 30
    });
  });

  describe('1. applyCreditSaleTransaction Core Financial Execution', () => {
    it('should successfully lock account, update balance, and create immutable ledger entry within transaction', async () => {
      const sale = await createTestSale({ total: 5000.00 });

      const t = await sequelize.transaction();
      try {
        const result = await CustomerCreditService.applyCreditSaleTransaction({
          sale,
          creditAmount: 5000.00,
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          actor: actorEmployee,
          transaction: t
        });

        await t.commit();

        expect(result.success).toBe(true);
        expect(result.creditAmount).toBe(5000.00);
        expect(result.previousBalance).toBe(0.00);
        expect(result.newBalance).toBe(5000.00);
        expect(result.creditDueDate).toBeInstanceOf(Date);
        expect(result.idempotent).toBe(false);

        // Verify account currentBalance in DB
        const freshAccount = await CustomerCreditAccount.findByPk(creditAccount1.id);
        expect(parseFloat(freshAccount.currentBalance)).toBe(5000.00);

        // Verify CustomerCreditLedgerEntry in DB
        const ledgerEntry = await CustomerCreditLedgerEntry.findOne({
          where: {
            creditAccountId: creditAccount1.id,
            saleId: sale.id
          }
        });
        expect(ledgerEntry).not.toBeNull();
        expect(ledgerEntry.entryType).toBe('CREDIT_SALE');
        expect(parseFloat(ledgerEntry.debitAmount)).toBe(5000.00);
        expect(parseFloat(ledgerEntry.creditAmount)).toBe(0.00);
        expect(parseFloat(ledgerEntry.runningBalance)).toBe(5000.00);
        expect(ledgerEntry.recordedByEmployeeId).toBe(actorEmployee.id);
        expect(ledgerEntry.idempotencyKey.length).toBeLessThanOrEqual(64);

        // Verify ActivityLog
        const log = await ActivityLog.findOne({
          where: {
            action: 'CUSTOMER_CREDIT_SALE_ISSUED',
            entityId: String(sale.id)
          }
        });
        expect(log).not.toBeNull();
        expect(log.shopId).toBe(shop1A.id);
        expect(log.performedByEmployee).toBe(actorEmployee.id);
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject credit application with 404 when customer has NO credit account (no implicit creation)', async () => {
      const freshCustomer = await Customer.create({
        name: 'No Credit Account Customer',
        email: `nocredit.${Date.now()}@example.com`,
        organizationId: org1.id,
        shopId: shop1A.id,
        active: true
      });

      const sale = await createTestSale({
        customerId: freshCustomer.id,
        total: 1000.00
      });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 1000.00,
            customerId: freshCustomer.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 404,
          code: 'CREDIT_ACCOUNT_NOT_FOUND'
        });

        await t.rollback();

        const count = await CustomerCreditAccount.count({
          where: { customerId: freshCustomer.id, organizationId: org1.id }
        });
        expect(count).toBe(0);
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject credit sale when account is suspended with 400 CREDIT_ACCOUNT_SUSPENDED', async () => {
      await creditAccount1.update({ status: 'suspended' });

      const sale = await createTestSale({ total: 2000.00 });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 2000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'CREDIT_ACCOUNT_SUSPENDED'
        });

        await t.rollback();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject credit sale when account is closed with 400 CREDIT_ACCOUNT_CLOSED', async () => {
      await creditAccount1.update({ status: 'closed' });

      const sale = await createTestSale({ total: 2000.00 });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 2000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'CREDIT_ACCOUNT_CLOSED'
        });

        await t.rollback();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject credit sale exceeding available credit limit with 400 INSUFFICIENT_CREDIT_LIMIT', async () => {
      await creditAccount1.update({ currentBalance: 15000.00 });

      const sale = await createTestSale({ total: 6000.00 });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 6000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'INSUFFICIENT_CREDIT_LIMIT',
          details: {
            requested: 6000.00,
            available: 5000.00,
            creditLimit: 20000.00,
            currentBalance: 15000.00
          }
        });

        await t.rollback();

        const fresh = await CustomerCreditAccount.findByPk(creditAccount1.id);
        expect(parseFloat(fresh.currentBalance)).toBe(15000.00);
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject zero, negative or malformed credit amounts with 400', async () => {
      const sale = await createTestSale({ total: 1000.00 });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 0.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'INVALID_CREDIT_AMOUNT'
        });

        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: -50.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'INVALID_CREDIT_AMOUNT'
        });

        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: '10.555',
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'INVALID_CURRENCY_PRECISION'
        });

        await t.rollback();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject customer belonging to another organization with 404 CUSTOMER_NOT_FOUND (anti-oracle)', async () => {
      const sale = await createTestSale({
        customerId: customer2.id,
        total: 3000.00
      });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 3000.00,
            customerId: customer2.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 404,
          code: 'CUSTOMER_NOT_FOUND'
        });

        await t.rollback();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject historical sales with NULL amountPaid (historical NULL rule)', async () => {
      const sale = await createTestSale({
        amountPaid: null, // Legacy unknown payment breakdown
        total: 1000.00
      });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 1000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'INELIGIBLE_HISTORICAL_SALE_NULL_PAYMENT'
        });

        await t.rollback();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject sale when customer on Sale does not match target customer', async () => {
      const sale = await createTestSale({
        customerId: customer2.id,
        total: 1000.00
      });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 1000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'SALE_CUSTOMER_MISMATCH'
        });

        await t.rollback();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject sale when branch on Sale does not match active shopId', async () => {
      const sale = await createTestSale({
        shopId: shop1B.id,
        total: 1000.00
      });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 1000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id, // Mismatch: shop1A vs shop1B
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'SALE_BRANCH_MISMATCH'
        });

        await t.rollback();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should reject sale if status is cancelled, refunded, partially_refunded, partial_refund, or fully settled', async () => {
      const refundStates = ['refunded', 'partially_refunded', 'partial_refund', 'cancelled'];

      for (const st of refundStates) {
        const sale = await createTestSale({
          saleStatus: st,
          total: 1000.00
        });

        const t = await sequelize.transaction();
        try {
          await expect(
            CustomerCreditService.applyCreditSaleTransaction({
              sale,
              creditAmount: 1000.00,
              customerId: customer1.id,
              organizationId: org1.id,
              shopId: shop1A.id,
              actor: actorUser,
              transaction: t
            })
          ).rejects.toMatchObject({
            statusCode: 400,
            code: 'SALE_STATUS_INELIGIBLE'
          });
          await t.rollback();
        } catch (err) {
          await t.rollback();
          throw err;
        }
      }

      // Test general status: 'cancelled'
      const statusCancelledSale = await createTestSale({
        status: 'cancelled',
        saleStatus: 'pending',
        total: 1000.00
      });

      const tCancel = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale: statusCancelledSale,
            creditAmount: 1000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: tCancel
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'SALE_STATUS_INELIGIBLE'
        });
        await tCancel.rollback();
      } catch (err) {
        await tCancel.rollback();
        throw err;
      }

      // Test unknown/unsupported status (fail-closed model)
      const validSale = await createTestSale({ total: 1000.00 });
      const saleSpy = jest.spyOn(Sale, 'findByPk').mockResolvedValueOnce({
        id: validSale.id,
        customerId: customer1.id,
        shopId: shop1A.id,
        total: 1000.00,
        amountPaid: 0.00,
        saleStatus: 'disputed_chargeback',
        status: 'pending'
      });

      const tUnknown = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale: validSale,
            creditAmount: 1000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: tUnknown
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'SALE_STATUS_INELIGIBLE'
        });
        await tUnknown.rollback();
      } finally {
        saleSpy.mockRestore();
      }

      // Test completed / settled sale
      const completedSale = await createTestSale({
        paymentStatus: 'completed',
        amountPaid: 1000.00,
        amountDue: 0.00,
        total: 1000.00
      });

      const tCompleted = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale: completedSale,
            creditAmount: 1000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: tCompleted
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'SALE_ALREADY_SETTLED'
        });
        await tCompleted.rollback();
      } catch (err) {
        await tCompleted.rollback();
        throw err;
      }
    });

    it('should strictly reject missing, null, empty, or whitespace status values with 400 SALE_STATUS_INELIGIBLE', async () => {
      const validSale = await createTestSale({ total: 1000.00 });

      const invalidStatusCases = [
        { saleStatus: null, status: 'completed' },
        { saleStatus: 'completed', status: null },
        { saleStatus: '', status: 'completed' },
        { saleStatus: 'completed', status: '' },
        { saleStatus: '   ', status: 'completed' },
        { saleStatus: 'completed', status: '   ' }
      ];

      for (const c of invalidStatusCases) {
        const saleSpy = jest.spyOn(Sale, 'findByPk').mockResolvedValueOnce({
          id: validSale.id,
          customerId: customer1.id,
          shopId: shop1A.id,
          total: 1000.00,
          amountPaid: 0.00,
          saleStatus: c.saleStatus,
          status: c.status
        });

        const t = await sequelize.transaction();
        try {
          await expect(
            CustomerCreditService.applyCreditSaleTransaction({
              sale: validSale,
              creditAmount: 1000.00,
              customerId: customer1.id,
              organizationId: org1.id,
              shopId: shop1A.id,
              actor: actorUser,
              transaction: t
            })
          ).rejects.toMatchObject({
            statusCode: 400,
            code: 'SALE_STATUS_INELIGIBLE'
          });
          await t.rollback();
        } finally {
          saleSpy.mockRestore();
        }
      }
    });

    it('should successfully permit all valid operational statuses (pending, confirmed, processing, completed)', async () => {
      const operationalStatuses = ['pending', 'confirmed', 'processing', 'completed'];

      for (const opStatus of operationalStatuses) {
        const sale = await createTestSale({
          saleStatus: opStatus,
          status: opStatus === 'completed' ? 'completed' : 'pending',
          total: 500.00
        });

        const res = await sequelize.transaction(async (t) => {
          return CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 500.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          });
        });

        expect(res.success).toBe(true);
        expect(res.creditAmount).toBe(500.00);
      }
    });

    it('should reject credit amount exceeding outstanding sale balance', async () => {
      const splitSale = await createTestSale({
        total: 1000.00,
        amountPaid: 600.00,
        amountDue: 400.00,
        paymentStatus: 'partially_paid'
      });

      const t = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale: splitSale,
            creditAmount: 500.00, // 500 > 400 outstanding
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'CREDIT_EXCEEDS_SALE_BALANCE'
        });
        await t.rollback();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });

    it('should correctly default to account payment terms when dueDate is null or undefined', async () => {
      const sale1 = await createTestSale({ total: 1000.00 });
      const sale2 = await createTestSale({ total: 1000.00 });

      // dueDate: undefined
      const resUndefined = await sequelize.transaction(async (t) => {
        return CustomerCreditService.applyCreditSaleTransaction({
          sale: sale1,
          creditAmount: 1000.00,
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          actor: actorUser,
          dueDate: undefined,
          transaction: t
        });
      });
      expect(resUndefined.success).toBe(true);
      expect(resUndefined.creditDueDate).toBeInstanceOf(Date);

      // dueDate: null
      const resNull = await sequelize.transaction(async (t) => {
        return CustomerCreditService.applyCreditSaleTransaction({
          sale: sale2,
          creditAmount: 1000.00,
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          actor: actorUser,
          dueDate: null,
          transaction: t
        });
      });
      expect(resNull.success).toBe(true);
      expect(resNull.creditDueDate).toBeInstanceOf(Date);
    });

    it('should accept valid explicit calendar due date within payment terms and set exact date', async () => {
      const sale = await createTestSale({ total: 1000.00 });

      const todayParts = CustomerCreditService.getCalendarDateParts(new Date(), 'Africa/Nairobi');
      const validFutureDateStr = CustomerCreditService.addCalendarDays(todayParts.year, todayParts.month, todayParts.day, 15);

      const res = await sequelize.transaction(async (t) => {
        return CustomerCreditService.applyCreditSaleTransaction({
          sale,
          creditAmount: 1000.00,
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          actor: actorUser,
          dueDate: validFutureDateStr,
          transaction: t
        });
      });

      expect(res.success).toBe(true);
      expect(res.creditDueDate).toBeInstanceOf(Date);
      expect(res.creditDueDate.toISOString().slice(0, 10)).toBe(validFutureDateStr);
    });

    it('should enforce calendar-based due date validation in Africa/Nairobi and reject impossible dates', async () => {
      const sale = await createTestSale({ total: 1000.00 });

      // Past date
      const t1 = await sequelize.transaction();
      try {
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 1000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            dueDate: '2020-01-01',
            transaction: t1
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'DUE_DATE_IN_PAST'
        });
        await t1.rollback();
      } catch (err) {
        await t1.rollback();
        throw err;
      }

      // Date exceeding payment terms
      const t2 = await sequelize.transaction();
      try {
        const farFuture = '2099-12-31';
        await expect(
          CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 1000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            dueDate: farFuture,
            transaction: t2
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'DUE_DATE_EXCEEDS_PAYMENT_TERMS'
        });
        await t2.rollback();
      } catch (err) {
        await t2.rollback();
        throw err;
      }

      // Malformed, empty, whitespace-padded, non-string, or impossible calendar dates
      const invalidDueDates = [
        '',              // empty string
        '   ',           // whitespace only
        ' 2026-12-01',   // leading whitespace
        '2026-12-01 ',   // trailing whitespace
        ' 2026-12-01 ',  // surrounding whitespace
        12345,           // numeric value
        true,            // boolean true
        false,           // boolean false
        '2026/12/31',    // slash format
        '31-12-2026',    // day-month-year
        '2026-02-31',    // impossible day
        '2026-13-01',    // impossible month
        '2026-04-31',    // April has 30 days
        '2025-02-29'     // 2025 is not a leap year
      ];

      for (const badDate of invalidDueDates) {
        const tBad = await sequelize.transaction();
        try {
          await expect(
            CustomerCreditService.applyCreditSaleTransaction({
              sale,
              creditAmount: 1000.00,
              customerId: customer1.id,
              organizationId: org1.id,
              shopId: shop1A.id,
              actor: actorUser,
              dueDate: badDate,
              transaction: tBad
            })
          ).rejects.toMatchObject({
            statusCode: 400,
            code: 'INVALID_DUE_DATE'
          });
          await tBad.rollback();
        } catch (err) {
          await tBad.rollback();
          throw err;
        }
      }
    });
  });

  describe('2. Concurrency Serialization & Idempotency Safeguards', () => {
    it('should serialize concurrent credit sale requests under row locks and prevent credit limit overdrafts', async () => {
      await creditAccount1.update({
        creditLimit: 15000.00,
        currentBalance: 0.00
      });

      const saleA = await createTestSale({
        shopId: shop1A.id,
        total: 10000.00
      });

      const saleB = await createTestSale({
        shopId: shop1B.id,
        total: 10000.00
      });

      const executeCreditAttempt = async (sale) => {
        return sequelize.transaction(async (t) => {
          return CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 10000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: sale.shopId,
            actor: actorEmployee,
            transaction: t
          });
        });
      };

      const results = await Promise.allSettled([
        executeCreditAttempt(saleA),
        executeCreditAttempt(saleB)
      ]);

      const fulfilled = results.filter(r => r.status === 'fulfilled');
      const rejected = results.filter(r => r.status === 'rejected');

      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect(rejected[0].reason.code).toBe('INSUFFICIENT_CREDIT_LIMIT');
      expect(rejected[0].reason.statusCode).toBe(400);

      const finalAccount = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(parseFloat(finalAccount.currentBalance)).toBe(10000.00);

      const ledgerEntries = await CustomerCreditLedgerEntry.findAll({
        where: { creditAccountId: creditAccount1.id }
      });
      expect(ledgerEntries.length).toBe(1);
      expect(parseFloat(ledgerEntries[0].debitAmount)).toBe(10000.00);
    });

    it('should serialize simultaneous concurrent retries against the same sale, applying credit once and returning idempotent replay on the second', async () => {
      const sale = await createTestSale({ total: 4000.00 });

      // Run two concurrent transactions targeting the exact same sale and credit account
      const [res1, res2] = await Promise.all([
        sequelize.transaction(async (t) => {
          return CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 4000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorEmployee,
            transaction: t
          });
        }),
        sequelize.transaction(async (t) => {
          return CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 4000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorEmployee,
            transaction: t
          });
        })
      ]);

      const results = [res1, res2];
      const originals = results.filter(r => r.idempotent === false);
      const replays = results.filter(r => r.idempotent === true);

      // Exactly one must be the initial application, and the other must be an idempotent replay
      expect(originals.length).toBe(1);
      expect(replays.length).toBe(1);
      expect(originals[0].success).toBe(true);
      expect(replays[0].success).toBe(true);

      // Verify credit account balance was incremented exactly once (4000, not 8000)
      const freshAccount = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(parseFloat(freshAccount.currentBalance)).toBe(4000.00);

      // Exactly one ledger entry created for this sale
      const ledgerEntries = await CustomerCreditLedgerEntry.findAll({
        where: { saleId: sale.id }
      });
      expect(ledgerEntries.length).toBe(1);
      expect(parseFloat(ledgerEntries[0].debitAmount)).toBe(4000.00);

      // Exactly one activity log created
      const logs = await ActivityLog.findAll({
        where: {
          action: 'CUSTOMER_CREDIT_SALE_ISSUED',
          entityId: String(sale.id)
        }
      });
      expect(logs.length).toBe(1);
    }, 15000);

    it('should idempotently replay existing credit sale without double-mutating balance', async () => {
      const sale = await createTestSale({ total: 3000.00 });

      // First execution
      const res1 = await sequelize.transaction(async (t) => {
        return CustomerCreditService.applyCreditSaleTransaction({
          sale,
          creditAmount: 3000.00,
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          actor: actorEmployee,
          transaction: t
        });
      });

      expect(res1.success).toBe(true);
      expect(res1.idempotent).toBe(false);

      const balAfterFirst = parseFloat((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance);
      expect(balAfterFirst).toBe(3000.00);

      // Second execution (replay with same sale and amount)
      const res2 = await sequelize.transaction(async (t) => {
        return CustomerCreditService.applyCreditSaleTransaction({
          sale,
          creditAmount: 3000.00,
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          actor: actorEmployee,
          transaction: t
        });
      });

      expect(res2.success).toBe(true);
      expect(res2.idempotent).toBe(true);

      // Verify balance did NOT mutate a second time
      const balAfterSecond = parseFloat((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance);
      expect(balAfterSecond).toBe(3000.00);

      // Exactly one ledger entry exists
      const entries = await CustomerCreditLedgerEntry.findAll({
        where: { saleId: sale.id }
      });
      expect(entries.length).toBe(1);
    });

    it('should reject replay with conflicting amount with 409 CREDIT_SALE_IDEMPOTENCY_CONFLICT', async () => {
      const sale = await createTestSale({ total: 4000.00 });

      await sequelize.transaction(async (t) => {
        return CustomerCreditService.applyCreditSaleTransaction({
          sale,
          creditAmount: 2000.00,
          customerId: customer1.id,
          organizationId: org1.id,
          shopId: shop1A.id,
          actor: actorEmployee,
          transaction: t
        });
      });

      // Attempt replay with conflicting amount 3000.00
      await expect(
        sequelize.transaction(async (t) => {
          return CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 3000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorEmployee,
            transaction: t
          });
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CREDIT_SALE_IDEMPOTENCY_CONFLICT'
      });
    });
  });

  describe('3. Transaction Atomicity & Integer Cents Precision', () => {
    it('should roll back Sale, account balance, ledger entry, and activity log together when checkout fails downstream', async () => {
      let createdSaleId;

      await expect(
        sequelize.transaction(async (t) => {
          // 1. Create Sale inside the transaction
          const sale = await createTestSale({ total: 4000.00 }, { transaction: t });
          createdSaleId = sale.id;

          // 2. Apply credit within the same transaction
          await CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: 4000.00,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          });

          // 3. Simulate downstream checkout failure (e.g. stock movement failure)
          throw new Error('SIMULATED_CHECKOUT_FAILURE');
        })
      ).rejects.toThrow('SIMULATED_CHECKOUT_FAILURE');

      // Verify Sale rolled back
      const rolledBackSale = await Sale.findByPk(createdSaleId);
      expect(rolledBackSale).toBeNull();

      // Verify CustomerCreditAccount balance remained 0.00
      const freshAccount = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(parseFloat(freshAccount.currentBalance)).toBe(0.00);

      // Verify no CustomerCreditLedgerEntry was persisted
      const ledgerCount = await CustomerCreditLedgerEntry.count({
        where: { saleId: createdSaleId }
      });
      expect(ledgerCount).toBe(0);

      // Verify no ActivityLog was persisted
      const logCount = await ActivityLog.count({
        where: { entityId: String(createdSaleId) }
      });
      expect(logCount).toBe(0);
    });

    it('should roll back account balance update when ledger entry creation fails', async () => {
      const sale = await createTestSale({ total: 2500.00 });

      const spy = jest.spyOn(CustomerCreditLedgerEntry, 'create').mockRejectedValueOnce(
        new Error('SIMULATED_LEDGER_STORAGE_FAILURE')
      );

      try {
        await expect(
          sequelize.transaction(async (t) => {
            await CustomerCreditService.applyCreditSaleTransaction({
              sale,
              creditAmount: 2500.00,
              customerId: customer1.id,
              organizationId: org1.id,
              shopId: shop1A.id,
              actor: actorUser,
              transaction: t
            });
          })
        ).rejects.toThrow('SIMULATED_LEDGER_STORAGE_FAILURE');

        // Confirm database account balance remained 0.00
        const freshAccount = await CustomerCreditAccount.findByPk(creditAccount1.id);
        expect(parseFloat(freshAccount.currentBalance)).toBe(0.00);
      } finally {
        spy.mockRestore(); // Reliable restore
      }
    });

    it('should preserve exact currency cents without binary floating-point drift across fractional amounts', async () => {
      const amounts = [10.33, 20.33, 30.34];

      for (let i = 0; i < amounts.length; i++) {
        const amt = amounts[i];
        const sale = await createTestSale({ total: amt });

        await sequelize.transaction(async (t) => {
          return CustomerCreditService.applyCreditSaleTransaction({
            sale,
            creditAmount: amt,
            customerId: customer1.id,
            organizationId: org1.id,
            shopId: shop1A.id,
            actor: actorUser,
            transaction: t
          });
        });
      }

      const finalAccount = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(parseFloat(finalAccount.currentBalance)).toBe(61.00);
    });
  });

  describe('5. Gate 2 Cash Repayment Collection', () => {
    const repaymentArgs = (overrides = {}) => ({
      customerId: customer1.id,
      organizationId: org1.id,
      shopId: shop1A.id,
      amount: '1500.00',
      idempotencyKey: `gate2-cash-${Date.now()}-${Math.floor(Math.random() * 100000)}`,
      actor: actorEmployee,
      ...overrides
    });

    it('records a completed cash payment, unallocated balance, immutable repayment ledger entry, and one balance reduction', async () => {
      await creditAccount1.update({ currentBalance: 5000.00 });

      const result = await CustomerCreditService.recordCashRepayment(repaymentArgs({
        paymentReference: 'CASH-RECEIPT-001',
        notes: 'Cash received at counter'
      }));

      expect(result.success).toBe(true);
      expect(result.idempotent).toBe(false);
      expect(result.previousBalance).toBe(5000);
      expect(result.newBalance).toBe(3500);

      const account = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(Number(account.currentBalance)).toBe(3500);

      const payment = await CustomerCreditPayment.findOne({
        where: { creditAccountId: creditAccount1.id }
      });
      expect(payment).not.toBeNull();
      expect(payment.paymentMethod).toBe('cash');
      expect(payment.status).toBe('completed');
      expect(Number(payment.amount)).toBe(1500);
      expect(Number(payment.allocatedAmount)).toBe(0);
      expect(Number(payment.unallocatedAmount)).toBe(1500);
      expect(payment.paymentReference).toBe('CASH-RECEIPT-001');
      expect(payment.recordedByEmployeeId).toBe(actorEmployee.id);

      const ledger = await CustomerCreditLedgerEntry.findOne({
        where: { paymentId: payment.id }
      });
      expect(ledger.entryType).toBe('REPAYMENT');
      expect(Number(ledger.debitAmount)).toBe(0);
      expect(Number(ledger.creditAmount)).toBe(1500);
      expect(Number(ledger.previousBalance)).toBe(5000);
      expect(Number(ledger.runningBalance)).toBe(3500);
      expect(ledger.recordedByEmployeeId).toBe(actorEmployee.id);

      const activity = await ActivityLog.findOne({
        where: {
          action: 'CUSTOMER_CREDIT_REPAYMENT_RECORDED',
          entityId: String(payment.id)
        }
      });
      expect(activity).not.toBeNull();
      expect(activity.shopId).toBe(shop1A.id);
      expect(activity.performedByEmployee).toBe(actorEmployee.id);
    });

    it('replays the same idempotency key without recording or reducing the balance twice', async () => {
      await creditAccount1.update({ currentBalance: 5000.00 });
      const args = repaymentArgs({ idempotencyKey: `gate2-replay-${Date.now()}` });

      const first = await CustomerCreditService.recordCashRepayment(args);
      const replay = await CustomerCreditService.recordCashRepayment(args);

      expect(first.idempotent).toBe(false);
      expect(replay.idempotent).toBe(true);
      expect(replay.payment.id).toBe(first.payment.id);

      const account = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(Number(account.currentBalance)).toBe(3500);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: creditAccount1.id } })).toBe(1);
      expect(await CustomerCreditLedgerEntry.count({ where: { paymentId: first.payment.id } })).toBe(1);
    });

    it('rejects reuse of an idempotency key with a different amount', async () => {
      await creditAccount1.update({ currentBalance: 5000.00 });
      const key = `gate2-conflict-${Date.now()}`;
      await CustomerCreditService.recordCashRepayment(repaymentArgs({ idempotencyKey: key }));

      await expect(
        CustomerCreditService.recordCashRepayment(repaymentArgs({
          idempotencyKey: key,
          amount: '1000.00'
        }))
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'REPAYMENT_IDEMPOTENCY_CONFLICT'
      });

      const account = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(Number(account.currentBalance)).toBe(3500);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: creditAccount1.id } })).toBe(1);
    });

    it('rejects zero, negative, and malformed repayments without side effects, while accepting over-balance payments as Prepaid credit', async () => {
      await creditAccount1.update({ currentBalance: 500.00 });

      for (const amount of ['0', '-1.00', '10.555']) {
        await expect(
          CustomerCreditService.recordCashRepayment(repaymentArgs({
            amount,
            idempotencyKey: `gate2-invalid-${amount}-${Date.now()}`
          }))
        ).rejects.toMatchObject({
          statusCode: 400
        });
      }

      const account = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(Number(account.currentBalance)).toBe(500);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: creditAccount1.id } })).toBe(0);
      expect(await CustomerCreditLedgerEntry.count({ where: { customerId: customer1.id, entryType: 'REPAYMENT' } })).toBe(0);

      // D2: Overpayment is accepted and held as customer Prepaid credit (negative currentBalance)
      const overpay = await CustomerCreditService.recordCashRepayment(repaymentArgs({
        amount: '600.00',
        idempotencyKey: `gate2-overpay-${Date.now()}`
      }));
      expect(overpay.newBalance).toBe(-100);
      expect(overpay.account.isPrepaid).toBe(true);
      expect(overpay.account.prepaidBalance).toBe(100);
      expect(Number((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance)).toBe(-100);
    });

    it('accepts debt-reducing cash repayments on suspended and closed accounts without changing account status', async () => {
      await creditAccount1.update({ currentBalance: 500.00, status: 'suspended' });
      const suspendedRes = await CustomerCreditService.recordCashRepayment(repaymentArgs({
        amount: '200.00',
        idempotencyKey: `gate2-suspended-${Date.now()}`
      }));
      expect(suspendedRes.newBalance).toBe(300);
      expect((await CustomerCreditAccount.findByPk(creditAccount1.id)).status).toBe('suspended');

      await creditAccount1.update({ status: 'closed' });
      const closedRes = await CustomerCreditService.recordCashRepayment(repaymentArgs({
        amount: '300.00',
        idempotencyKey: `gate2-closed-${Date.now()}`
      }));
      expect(closedRes.newBalance).toBe(0);
      expect((await CustomerCreditAccount.findByPk(creditAccount1.id)).status).toBe('closed');
    });

    it('rolls back payment, account balance, and ledger together if audit logging fails', async () => {
      await creditAccount1.update({ currentBalance: 500.00 });
      const activitySpy = jest.spyOn(ActivityLog, 'create').mockRejectedValueOnce(new Error('forced audit failure'));

      try {
        await expect(
          CustomerCreditService.recordCashRepayment(repaymentArgs({ amount: '100.00' }))
        ).rejects.toThrow('forced audit failure');
      } finally {
        activitySpy.mockRestore();
      }

      const account = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(Number(account.currentBalance)).toBe(500);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: creditAccount1.id } })).toBe(0);
      expect(await CustomerCreditLedgerEntry.count({ where: { customerId: customer1.id, entryType: 'REPAYMENT' } })).toBe(0);
    });

    it('rejects cross-organization customers and shops without writing financial records', async () => {
      await creditAccount1.update({ currentBalance: 500.00 });

      await expect(
        CustomerCreditService.recordCashRepayment(repaymentArgs({
          customerId: customer2.id
        }))
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'CUSTOMER_NOT_FOUND'
      });

      await expect(
        CustomerCreditService.recordCashRepayment(repaymentArgs({
          shopId: shop2A.id
        }))
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'SHOP_ORGANIZATION_MISMATCH'
      });

      const account = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(Number(account.currentBalance)).toBe(500);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: creditAccount1.id } })).toBe(0);
    });

    it('serializes concurrent duplicate requests and creates exactly one repayment', async () => {
      await creditAccount1.update({ currentBalance: 5000.00 });
      const args = repaymentArgs({ idempotencyKey: `gate2-concurrent-${Date.now()}` });

      const results = await Promise.all([
        CustomerCreditService.recordCashRepayment(args),
        CustomerCreditService.recordCashRepayment(args)
      ]);

      expect(results.filter(result => result.idempotent === false)).toHaveLength(1);
      expect(results.filter(result => result.idempotent === true)).toHaveLength(1);
      expect(results.every(result => result.newBalance === 3500)).toBe(true);
      expect(results.every(result => Number(result.account.currentBalance) === 3500)).toBe(true);
      const account = await CustomerCreditAccount.findByPk(creditAccount1.id);
      expect(Number(account.currentBalance)).toBe(3500);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: creditAccount1.id } })).toBe(1);
      expect(await CustomerCreditLedgerEntry.count({ where: { customerId: customer1.id, entryType: 'REPAYMENT' } })).toBe(1);
    });
  });

  describe('4. Permission Architecture Verification for credit.sale', () => {
    it('should verify credit.sale is assigned to manager and org_admin, but denied to cashier and employee', async () => {
      await ensureOrgRolePermissionsSeeded(org1.id);

      const perm = await Permission.findOne({ where: { name: 'credit.sale' } });
      expect(perm).not.toBeNull();
      expect(perm.description).toBe('Authorize & Issue Customer Credit Sales');

      const managerPerm = await RolePermission.findOne({
        where: { organizationId: org1.id, role: 'manager', permissionId: perm.id }
      });
      expect(managerPerm).not.toBeNull();

      const cashierPerm = await RolePermission.findOne({
        where: { organizationId: org1.id, role: 'cashier', permissionId: perm.id }
      });
      expect(cashierPerm).toBeNull();

      const managerPerms = await getRolePermissions('manager', org1.id);
      expect(managerPerms.includes('credit.sale')).toBe(true);

      const orgAdminPerms = await getRolePermissions('org_admin', org1.id);
      expect(orgAdminPerms.includes('credit.sale')).toBe(true);

      const cashierPerms = await getRolePermissions('cashier', org1.id);
      expect(cashierPerms.includes('credit.sale')).toBe(false);

      const employeePerms = await getRolePermissions('employee', org1.id);
      expect(employeePerms.includes('credit.sale')).toBe(false);

      const repaymentPerm = await Permission.findOne({ where: { name: 'credit.repayment.collect' } });
      expect(repaymentPerm).not.toBeNull();
      expect(repaymentPerm.description).toBe('Collect Cash and Verified M-Pesa Repayments Against Customer Credit Accounts');
      expect(await RolePermission.findOne({ where: { organizationId: org1.id, role: 'manager', permissionId: repaymentPerm.id } })).not.toBeNull();
      expect(await RolePermission.findOne({ where: { organizationId: org1.id, role: 'cashier', permissionId: repaymentPerm.id } })).toBeNull();
      expect((await getRolePermissions('manager', org1.id)).includes('credit.repayment.collect')).toBe(true);
      expect((await getRolePermissions('org_admin', org1.id)).includes('credit.repayment.collect')).toBe(true);
      expect((await getRolePermissions('cashier', org1.id)).includes('credit.repayment.collect')).toBe(false);
      expect((await getRolePermissions('employee', org1.id)).includes('credit.repayment.collect')).toBe(false);
    });
  });

  describe('6. Gate 3 FIFO Repayment Allocation', () => {
    const repaymentArgs = (overrides = {}) => ({
      customerId: customer1.id,
      organizationId: org1.id,
      shopId: shop1A.id,
      amount: '1500.00',
      idempotencyKey: `gate3-cash-${Date.now()}-${Math.floor(Math.random() * 100000)}`,
      actor: actorEmployee,
      ...overrides
    });
    const createEligibleInvoice = (overrides = {}) => createTestSale({
      creditApprovedBy: actorEmployee.id,
      ...overrides
    });

    it('allocates oldest-first across invoices automatically on repayment and keeps manual allocateRepaymentFIFO idempotent', async () => {
      await creditAccount1.update({ currentBalance: 5000.00 });
      const oldest = await createEligibleInvoice({
        total: 1000, amountDue: 1000, amountPaid: 0, paymentStatus: 'unpaid',
        createdAt: new Date('2026-01-01T08:00:00.000Z')
      });
      const next = await createEligibleInvoice({
        total: 1000, amountDue: 1000, amountPaid: 0, paymentStatus: 'unpaid',
        createdAt: new Date('2026-01-02T08:00:00.000Z')
      });
      const repayment = await CustomerCreditService.recordCashRepayment(repaymentArgs({
        amount: '1500.00',
        authorizedShopIds: [shop1A.id]
      }));
      const balanceAfterReceipt = Number((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance);
      expect(balanceAfterReceipt).toBe(3500);
      expect(repayment.allocation.allocatedThisRequest).toBe(1500);
      expect(repayment.allocation.unallocatedAmount).toBe(0);
      expect(repayment.allocation.allocations.map(row => row.saleId)).toEqual([oldest.id, next.id]);

      const oldestAfter = await Sale.findByPk(oldest.id);
      const nextAfter = await Sale.findByPk(next.id);
      expect(Number(oldestAfter.amountPaid)).toBe(1000);
      expect(Number(oldestAfter.amountDue)).toBe(0);
      expect(oldestAfter.paymentStatus).toBe('completed');
      expect(Number(nextAfter.amountPaid)).toBe(500);
      expect(Number(nextAfter.amountDue)).toBe(500);
      expect(nextAfter.paymentStatus).toBe('partially_paid');
      expect(Number((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance)).toBe(balanceAfterReceipt);
      const paymentAfter = await CustomerCreditPayment.findByPk(repayment.payment.id);
      expect(Number(paymentAfter.allocatedAmount)).toBe(1500);
      expect(Number(paymentAfter.unallocatedAmount)).toBe(0);

      const replay = await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer1.id,
        organizationId: org1.id,
        paymentId: repayment.payment.id,
        authorizedShopIds: [shop1A.id],
        actor: actorEmployee
      });
      expect(replay.idempotent).toBe(true);
      expect(await CustomerCreditPaymentAllocation.count({ where: { paymentId: repayment.payment.id } })).toBe(2);
    });

    it('allocates only to invoices within authorized branches and preserves the inaccessible branch balance', async () => {
      await creditAccount1.update({ currentBalance: 3000.00 });
      const otherBranch = await createEligibleInvoice({
        shopId: shop1B.id, total: 500, amountDue: 500, amountPaid: 0,
        createdAt: new Date('2026-01-01T08:00:00.000Z')
      });
      const accessibleBranch = await createEligibleInvoice({
        shopId: shop1A.id, total: 500, amountDue: 500, amountPaid: 0,
        createdAt: new Date('2026-01-02T08:00:00.000Z')
      });
      const repayment = await CustomerCreditService.recordCashRepayment(repaymentArgs({ amount: '500.00' }));
      const result = await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer1.id,
        organizationId: org1.id,
        paymentId: repayment.payment.id,
        authorizedShopIds: [shop1A.id],
        actor: actorEmployee
      });

      expect(result.allocations.map(row => row.saleId)).toEqual([accessibleBranch.id]);
      expect(Number((await Sale.findByPk(otherBranch.id)).amountDue)).toBe(500);
      expect(Number((await Sale.findByPk(accessibleBranch.id)).amountDue)).toBe(0);
      expect(result.unallocatedAmount).toBe(0);
    });

    it('serializes concurrent repayments so the same invoice cannot be over-allocated', async () => {
      await creditAccount1.update({ currentBalance: 5000.00 });
      const invoice = await createEligibleInvoice({
        total: 1000, amountDue: 1000, amountPaid: 0, paymentStatus: 'unpaid'
      });
      const results = await Promise.all([
        CustomerCreditService.recordCashRepayment(repaymentArgs({ amount: '1000.00', authorizedShopIds: [shop1A.id] })),
        CustomerCreditService.recordCashRepayment(repaymentArgs({ amount: '1000.00', authorizedShopIds: [shop1A.id] }))
      ]);

      expect(results.reduce((sum, result) => sum + result.allocation.allocatedThisRequest, 0)).toBe(1000);
      expect(results.reduce((sum, result) => sum + result.allocation.unallocatedAmount, 0)).toBe(1000);
      const freshInvoice = await Sale.findByPk(invoice.id);
      expect(Number(freshInvoice.amountPaid)).toBe(1000);
      expect(Number(freshInvoice.amountDue)).toBe(0);
      expect(await CustomerCreditPaymentAllocation.sum('allocatedAmount', { where: { saleId: invoice.id } })).toBe(1000);
    });



    it('leaves a repayment unallocated when no eligible invoice exists in the authorized branches', async () => {
      await creditAccount1.update({ currentBalance: 2000.00 });
      const repayment = await CustomerCreditService.recordCashRepayment(repaymentArgs({ amount: '500.00' }));
      const balanceAfterReceipt = Number((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance);
      const result = await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer1.id,
        organizationId: org1.id,
        paymentId: repayment.payment.id,
        authorizedShopIds: [shop1A.id],
        actor: actorEmployee
      });

      expect(result.noEligibleInvoices).toBe(true);
      expect(result.allocatedThisRequest).toBe(0);
      expect(result.unallocatedAmount).toBe(500);
      expect(Number((await CustomerCreditPayment.findByPk(repayment.payment.id)).unallocatedAmount)).toBe(500);
      expect(Number((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance)).toBe(balanceAfterReceipt);
    });

    it('filters allocation invoice details in repayment history to authorized branches', async () => {
      await creditAccount1.update({ currentBalance: 3000.00 });
      const hiddenInvoice = await createEligibleInvoice({
        shopId: shop1B.id, total: 500, amountDue: 500, amountPaid: 0,
        createdAt: new Date('2026-01-01T08:00:00.000Z')
      });
      const visibleInvoice = await createEligibleInvoice({
        shopId: shop1A.id, total: 500, amountDue: 500, amountPaid: 0,
        createdAt: new Date('2026-01-02T08:00:00.000Z')
      });
      const repayment = await CustomerCreditService.recordCashRepayment(repaymentArgs({ amount: '1000.00' }));
      await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer1.id,
        organizationId: org1.id,
        paymentId: repayment.payment.id,
        authorizedShopIds: [shop1A.id, shop1B.id],
        actor: actorUser
      });

      const history = await CustomerCreditService.getCustomerCreditPayments({
        customerId: customer1.id,
        organizationId: org1.id,
        authorizedShopIds: [shop1A.id]
      });
      expect(history.payments).toHaveLength(1);
      expect(history.payments[0].allocations.map(row => row.saleId)).toEqual([visibleInvoice.id]);
      expect(history.payments[0].allocations.some(row => row.saleId === hiddenInvoice.id)).toBe(false);
    });


    it('rejects a repayment recorded in a branch outside the actor scope', async () => {
      await creditAccount1.update({ currentBalance: 2000.00 });
      const invoice = await createEligibleInvoice({ total: 500, amountDue: 500, amountPaid: 0 });
      const repayment = await CustomerCreditService.recordCashRepayment(repaymentArgs({
        amount: '500.00',
        shopId: shop1B.id
      }));

      await expect(CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer1.id,
        organizationId: org1.id,
        paymentId: repayment.payment.id,
        authorizedShopIds: [shop1A.id],
        actor: actorEmployee
      })).rejects.toMatchObject({ statusCode: 404, code: 'CREDIT_PAYMENT_NOT_FOUND' });

      expect(await CustomerCreditPaymentAllocation.count({ where: { paymentId: repayment.payment.id } })).toBe(0);
      expect(Number((await Sale.findByPk(invoice.id)).amountDue)).toBe(500);
    });

    it('rolls back invoice, payment counters, and allocation rows if the audit log write fails', async () => {
      await creditAccount1.update({ currentBalance: 2000.00 });
      const invoice = await createEligibleInvoice({ total: 500, amountDue: 500, amountPaid: 0 });
      const payment = await CustomerCreditPayment.create({
        organizationId: org1.id,
        shopId: shop1A.id,
        creditAccountId: creditAccount1.id,
        customerId: customer1.id,
        amount: 500.00,
        paymentMethod: 'cash',
        idempotencyKey: `gate3-rollback-${Date.now()}`,
        status: 'completed',
        allocatedAmount: 0.00,
        unallocatedAmount: 500.00,
        recordedByEmployeeId: actorEmployee.id
      });
      const balanceAfterReceipt = Number((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance);
      const activitySpy = jest.spyOn(ActivityLog, 'create').mockRejectedValueOnce(new Error('audit unavailable'));

      try {
        await expect(CustomerCreditService.allocateRepaymentFIFO({
          customerId: customer1.id,
          organizationId: org1.id,
          paymentId: payment.id,
          authorizedShopIds: [shop1A.id],
          actor: actorEmployee
        })).rejects.toThrow('audit unavailable');
      } finally {
        activitySpy.mockRestore();
      }

      const freshInvoice = await Sale.findByPk(invoice.id);
      const freshPayment = await CustomerCreditPayment.findByPk(payment.id);
      expect(Number(freshInvoice.amountDue)).toBe(500);
      expect(Number(freshInvoice.amountPaid)).toBe(0);
      expect(Number(freshPayment.allocatedAmount)).toBe(0);
      expect(Number(freshPayment.unallocatedAmount)).toBe(500);
      expect(await CustomerCreditPaymentAllocation.count({ where: { paymentId: payment.id } })).toBe(0);
      expect(Number((await CustomerCreditAccount.findByPk(creditAccount1.id)).currentBalance)).toBe(balanceAfterReceipt);
    });

    it('rejects attempts to mutate or delete allocation audit records', async () => {
      await creditAccount1.update({ currentBalance: 2000.00 });
      const invoice = await createEligibleInvoice({ total: 500, amountDue: 500, amountPaid: 0 });
      const repayment = await CustomerCreditService.recordCashRepayment(repaymentArgs({ amount: '500.00' }));
      await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer1.id, organizationId: org1.id, paymentId: repayment.payment.id,
        authorizedShopIds: [shop1A.id], actor: actorEmployee
      });
      const allocation = await CustomerCreditPaymentAllocation.findOne({ where: { saleId: invoice.id } });
      await expect(allocation.update({ notes: 'tampered' })).rejects.toThrow('allocations are immutable');
      await expect(allocation.destroy()).rejects.toThrow('allocations are immutable');
    });
  });

  describe('7. Permission Architecture Verification for credit.payment.allocate', () => {
    it('assigns allocation permission to manager and org_admin, but not cashier or employee', async () => {
      await ensureOrgRolePermissionsSeeded(org1.id);
      const permission = await Permission.findOne({ where: { name: 'credit.payment.allocate' } });
      expect(permission).not.toBeNull();
      expect(await RolePermission.findOne({
        where: { organizationId: org1.id, role: 'manager', permissionId: permission.id }
      })).not.toBeNull();
      expect(await RolePermission.findOne({
        where: { organizationId: org1.id, role: 'cashier', permissionId: permission.id }
      })).toBeNull();
      expect((await getRolePermissions('manager', org1.id)).includes('credit.payment.allocate')).toBe(true);
      expect((await getRolePermissions('org_admin', org1.id)).includes('credit.payment.allocate')).toBe(true);
      expect((await getRolePermissions('cashier', org1.id)).includes('credit.payment.allocate')).toBe(false);
      expect((await getRolePermissions('employee', org1.id)).includes('credit.payment.allocate')).toBe(false);
    });
  });
});