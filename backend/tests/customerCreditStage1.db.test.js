'use strict';

const {
  sequelize,
  Organization,
  Shop,
  Customer,
  Sale,
  User,
  Employee,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerCreditPayment,
  CustomerCreditPaymentAllocation
} = require('../src/models');
const { UniqueConstraintError } = require('sequelize');

describe('Stage 1: Customer Credit & Accounts Receivable (Database Integration Tests)', () => {
  let testOrg1, testOrg2;
  let testShop1A, testShop1B, testShop2;
  let testCustomer1, testCustomer2;

  beforeEach(async () => {
    // Set up test fixtures
    testOrg1 = await Organization.create({
      name: 'Credit Test Org 1',
      slug: `credit-test-org-1-${Date.now()}`,
      status: 'active',
      currency: 'KES'
    });

    testOrg2 = await Organization.create({
      name: 'Credit Test Org 2',
      slug: `credit-test-org-2-${Date.now()}`,
      status: 'active',
      currency: 'KES'
    });

    testShop1A = await Shop.create({
      name: 'Branch Westlands',
      organizationId: testOrg1.id,
      status: 'active',
      currency: 'KES'
    });

    testShop1B = await Shop.create({
      name: 'Branch Kilimani',
      organizationId: testOrg1.id,
      status: 'active',
      currency: 'KES'
    });

    testShop2 = await Shop.create({
      name: 'Branch Mombasa',
      organizationId: testOrg2.id,
      status: 'active',
      currency: 'KES'
    });

    testCustomer1 = await Customer.create({
      name: 'Alice Wanjiku',
      email: `alice.${Date.now()}@example.com`,
      phone: `+254700${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: testOrg1.id,
      shopId: testShop1A.id
    });

    testCustomer2 = await Customer.create({
      name: 'Bob Kiprono',
      email: `bob.${Date.now()}@example.com`,
      phone: `+254711${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: testOrg2.id,
      shopId: testShop2.id
    });
  });

  describe('Organization-Wide Account Uniqueness & Multi-Branch Sharing', () => {
    it('should create a customer credit account successfully', async () => {
      const account = await CustomerCreditAccount.create({
        organizationId: testOrg1.id,
        customerId: testCustomer1.id,
        originatingShopId: testShop1A.id,
        creditLimit: 50000.00,
        currentBalance: 0.00,
        status: 'active',
        paymentTermsDays: 30
      });

      expect(account.id).toBeDefined();
      expect(parseFloat(account.creditLimit)).toBe(50000.00);
      expect(parseFloat(account.currentBalance)).toBe(0.00);
      expect(account.availableCredit).toBe(50000.00);
    });

    it('should reject a second credit account for the same customer in the same organization', async () => {
      await CustomerCreditAccount.create({
        organizationId: testOrg1.id,
        customerId: testCustomer1.id,
        originatingShopId: testShop1A.id,
        creditLimit: 20000.00,
        currentBalance: 0.00
      });

      // Attempting to create an account at Branch B for the same customer must fail unique constraint
      await expect(
        CustomerCreditAccount.create({
          organizationId: testOrg1.id,
          customerId: testCustomer1.id,
          originatingShopId: testShop1B.id,
          creditLimit: 15000.00,
          currentBalance: 0.00
        })
      ).rejects.toThrow(UniqueConstraintError);
    });

    it('should permit different organizations to have credit accounts for their respective customers', async () => {
      const account1 = await CustomerCreditAccount.create({
        organizationId: testOrg1.id,
        customerId: testCustomer1.id,
        originatingShopId: testShop1A.id,
        creditLimit: 25000.00
      });

      const account2 = await CustomerCreditAccount.create({
        organizationId: testOrg2.id,
        customerId: testCustomer2.id,
        originatingShopId: testShop2.id,
        creditLimit: 10000.00
      });

      expect(account1.id).toBeDefined();
      expect(account2.id).toBeDefined();
      expect(account1.organizationId).toBe(testOrg1.id);
      expect(account2.organizationId).toBe(testOrg2.id);
    });

    it('should allow branches of the same organization to query and lock the shared credit account', async () => {
      const created = await CustomerCreditAccount.create({
        organizationId: testOrg1.id,
        customerId: testCustomer1.id,
        originatingShopId: testShop1A.id,
        creditLimit: 30000.00,
        currentBalance: 5000.00
      });

      const t = await sequelize.transaction();
      try {
        // Query from Branch B (Kilimani) under pessimistic lock
        const lockedAccount = await CustomerCreditAccount.findOne({
          where: {
            organizationId: testOrg1.id,
            customerId: testCustomer1.id
          },
          lock: t.LOCK.UPDATE,
          transaction: t
        });

        expect(lockedAccount).not.toBeNull();
        expect(lockedAccount.id).toBe(created.id);
        expect(parseFloat(lockedAccount.currentBalance)).toBe(5000.00);
        expect(lockedAccount.availableCredit).toBe(25000.00);

        await t.commit();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    });
  });

  describe('CustomerCreditLedgerEntry Constraints & Immutability', () => {
    let account;

    beforeEach(async () => {
      account = await CustomerCreditAccount.create({
        organizationId: testOrg1.id,
        customerId: testCustomer1.id,
        originatingShopId: testShop1A.id,
        creditLimit: 20000.00,
        currentBalance: 0.00
      });
    });

    it('should insert a credit sale entry and update ledger traceability', async () => {
      const idempotencyKey = `ledger-test-${Date.now()}-${Math.random()}`;

      const entry = await CustomerCreditLedgerEntry.create({
        organizationId: testOrg1.id,
        shopId: testShop1A.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        entryType: 'CREDIT_SALE',
        debitAmount: 5000.00,
        creditAmount: 0.00,
        previousBalance: 0.00,
        runningBalance: 5000.00,
        idempotencyKey,
        reference: 'INV-2026-0001'
      });

      expect(entry.id).toBeDefined();
      expect(parseFloat(entry.debitAmount)).toBe(5000.00);
      expect(parseFloat(entry.runningBalance)).toBe(5000.00);
    });

    it('should reject duplicate ledger entry with the same idempotency key', async () => {
      const idempotencyKey = `idemp-dup-${Date.now()}`;

      await CustomerCreditLedgerEntry.create({
        organizationId: testOrg1.id,
        shopId: testShop1A.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        entryType: 'CREDIT_SALE',
        debitAmount: 1000.00,
        runningBalance: 1000.00,
        idempotencyKey
      });

      await expect(
        CustomerCreditLedgerEntry.create({
          organizationId: testOrg1.id,
          shopId: testShop1B.id,
          creditAccountId: account.id,
          customerId: testCustomer1.id,
          entryType: 'CREDIT_SALE',
          debitAmount: 1000.00,
          runningBalance: 2000.00,
          idempotencyKey
        })
      ).rejects.toThrow(UniqueConstraintError);
    });

    it('should reject instance-level update and delete of a ledger entry', async () => {
      const entry = await CustomerCreditLedgerEntry.create({
        organizationId: testOrg1.id,
        shopId: testShop1A.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        entryType: 'CREDIT_SALE',
        debitAmount: 1000.00,
        runningBalance: 1000.00,
        idempotencyKey: `idemp-inst-${Date.now()}`
      });

      await expect(entry.update({ runningBalance: 0.00 })).rejects.toThrow(
        'CustomerCreditLedgerEntry is immutable and cannot be updated.'
      );

      await expect(entry.destroy()).rejects.toThrow(
        'CustomerCreditLedgerEntry is immutable and cannot be deleted.'
      );
    });

    it('should reject bulk update and bulk delete of ledger entries', async () => {
      const entry = await CustomerCreditLedgerEntry.create({
        organizationId: testOrg1.id,
        shopId: testShop1A.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        entryType: 'CREDIT_SALE',
        debitAmount: 1000.00,
        runningBalance: 1000.00,
        idempotencyKey: `idemp-bulk-${Date.now()}`
      });

      await expect(
        CustomerCreditLedgerEntry.update(
          { runningBalance: 0.00 },
          { where: { id: entry.id } }
        )
      ).rejects.toThrow(
        'CustomerCreditLedgerEntry is immutable and cannot be updated via bulk operations.'
      );

      await expect(
        CustomerCreditLedgerEntry.destroy(
          { where: { id: entry.id } }
        )
      ).rejects.toThrow(
        'CustomerCreditLedgerEntry is immutable and cannot be deleted via bulk operations.'
      );
    });
  });

  describe('CustomerCreditPayment & Allocation Integrity', () => {
    let account, sale;

    beforeEach(async () => {
      account = await CustomerCreditAccount.create({
        organizationId: testOrg1.id,
        customerId: testCustomer1.id,
        originatingShopId: testShop1A.id,
        creditLimit: 30000.00,
        currentBalance: 5000.00
      });

      sale = await Sale.create({
        shopId: testShop1A.id,
        customerId: testCustomer1.id,
        invoiceNumber: `INV-${Date.now()}`,
        total: 5000.00,
        subtotal: 5000.00,
        paymentMethod: 'credit',
        paymentAmount: 0.00,
        change: 0.00,
        paymentStatus: 'unpaid',
        amountPaid: 0.00,
        amountDue: 5000.00,
        status: 'completed',
        saleStatus: 'completed'
      });
    });

    it('should record an actual repayment and allocate it against a sale', async () => {
      const paymentIdemp = `pay-idemp-${Date.now()}`;

      const payment = await CustomerCreditPayment.create({
        organizationId: testOrg1.id,
        shopId: testShop1B.id, // Repaid at Branch B (Kilimani)
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        amount: 2000.00,
        paymentMethod: 'cash',
        paymentReference: 'CASH-REC-001',
        idempotencyKey: paymentIdemp,
        allocatedAmount: 2000.00,
        unallocatedAmount: 0.00
      });

      expect(payment.id).toBeDefined();
      expect(parseFloat(payment.amount)).toBe(2000.00);

      const allocation = await CustomerCreditPaymentAllocation.create({
        paymentId: payment.id,
        saleId: sale.id,
        creditAccountId: account.id,
        allocatedAmount: 2000.00,
        notes: 'Partial repayment on credit sale'
      });

      expect(allocation.id).toBeDefined();
      expect(allocation.paymentId).toBe(payment.id);
      expect(allocation.saleId).toBe(sale.id);
      expect(parseFloat(allocation.allocatedAmount)).toBe(2000.00);
    });

    it('should reject duplicate payment with the same idempotency key', async () => {
      const paymentIdemp = `pay-dup-${Date.now()}`;

      await CustomerCreditPayment.create({
        organizationId: testOrg1.id,
        shopId: testShop1A.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        amount: 1500.00,
        paymentMethod: 'mpesa',
        paymentReference: 'QWE123RTY',
        idempotencyKey: paymentIdemp
      });

      await expect(
        CustomerCreditPayment.create({
          organizationId: testOrg1.id,
          shopId: testShop1A.id,
          creditAccountId: account.id,
          customerId: testCustomer1.id,
          amount: 1500.00,
          paymentMethod: 'mpesa',
          paymentReference: 'QWE123RTY',
          idempotencyKey: paymentIdemp
        })
      ).rejects.toThrow(UniqueConstraintError);
    });

    it('should reject invalid cross-customer allocation attempt', async () => {
      // Sale belongs to customer 2
      const saleCustomer2 = await Sale.create({
        shopId: testShop1A.id,
        customerId: testCustomer2.id,
        invoiceNumber: `INV-CUST2-${Date.now()}`,
        total: 3000.00,
        subtotal: 3000.00,
        paymentMethod: 'credit',
        paymentAmount: 0.00,
        change: 0.00,
        paymentStatus: 'unpaid',
        amountPaid: 0.00,
        amountDue: 3000.00,
        status: 'completed',
        saleStatus: 'completed'
      });

      // Payment from customer 1
      const paymentCustomer1 = await CustomerCreditPayment.create({
        organizationId: testOrg1.id,
        shopId: testShop1A.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        amount: 1000.00,
        paymentMethod: 'cash',
        idempotencyKey: `idemp-cross-cust-${Date.now()}`
      });

      // Attempting to allocate Customer 1's payment to Customer 2's sale must fail
      await expect(
        CustomerCreditPaymentAllocation.create({
          paymentId: paymentCustomer1.id,
          saleId: saleCustomer2.id,
          creditAccountId: account.id,
          allocatedAmount: 1000.00
        })
      ).rejects.toThrow(/Allocation customer mismatch/);
    });

    it('should reject invalid cross-organization allocation attempt', async () => {
      // Org 2 sale
      const saleOrg2 = await Sale.create({
        shopId: testShop2.id, // belongs to testOrg2
        customerId: testCustomer2.id,
        invoiceNumber: `INV-ORG2-${Date.now()}`,
        total: 4000.00,
        subtotal: 4000.00,
        paymentMethod: 'credit',
        paymentAmount: 0.00,
        change: 0.00,
        paymentStatus: 'unpaid',
        amountPaid: 0.00,
        amountDue: 4000.00,
        status: 'completed',
        saleStatus: 'completed'
      });

      // Org 1 payment
      const paymentOrg1 = await CustomerCreditPayment.create({
        organizationId: testOrg1.id,
        shopId: testShop1A.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        amount: 1000.00,
        paymentMethod: 'cash',
        idempotencyKey: `idemp-cross-org-${Date.now()}`
      });

      await expect(
        CustomerCreditPaymentAllocation.create({
          paymentId: paymentOrg1.id,
          saleId: saleOrg2.id,
          creditAccountId: account.id,
          allocatedAmount: 1000.00
        })
      ).rejects.toThrow(/Allocation customer mismatch|Allocation tenant mismatch/);
    });

    it('should reject allocation against a reversed payment', async () => {
      const reversedPayment = await CustomerCreditPayment.create({
        organizationId: testOrg1.id,
        shopId: testShop1A.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        amount: 1000.00,
        paymentMethod: 'cash',
        status: 'reversed',
        idempotencyKey: `idemp-rev-${Date.now()}`
      });

      await expect(
        CustomerCreditPaymentAllocation.create({
          paymentId: reversedPayment.id,
          saleId: sale.id,
          creditAccountId: account.id,
          allocatedAmount: 1000.00
        })
      ).rejects.toThrow(/Reversed payments cannot be allocated/);
    });

    it('should support valid cross-branch repayment and allocation on shared organization account', async () => {
      // Account originated at Branch 1A (Westlands)
      // Sale executed at Branch 1A (Westlands)
      // Repayment received at Branch 1B (Kilimani)
      const crossBranchPayment = await CustomerCreditPayment.create({
        organizationId: testOrg1.id,
        shopId: testShop1B.id,
        creditAccountId: account.id,
        customerId: testCustomer1.id,
        amount: 3000.00,
        paymentMethod: 'cash',
        paymentReference: 'BRANCH-B-REC',
        idempotencyKey: `idemp-branch-b-${Date.now()}`,
        allocatedAmount: 3000.00
      });

      const allocation = await CustomerCreditPaymentAllocation.create({
        paymentId: crossBranchPayment.id,
        saleId: sale.id,
        creditAccountId: account.id,
        allocatedAmount: 3000.00,
        notes: 'Repaid across branch at Kilimani'
      });

      expect(allocation.id).toBeDefined();
      expect(allocation.paymentId).toBe(crossBranchPayment.id);
      expect(allocation.saleId).toBe(sale.id);
      expect(parseFloat(allocation.allocatedAmount)).toBe(3000.00);
    });
  });

  describe('Migration Up / Down Idempotency & Rollback Verification', () => {
    // Stage 1 credit migrations in forward (apply) order. The down/up cycle below
    // runs real DDL against the shared test database, so it must never leave the
    // schema half-applied if it fails or times out (SequelizeMeta is not touched
    // by direct up()/down() calls and would keep reporting "up").
    const STAGE1_MIGRATIONS = [
      '../migrations/20261123163000-create-customer-credit-accounts',
      '../migrations/20261123163100-create-customer-credit-payments-and-allocations',
      '../migrations/20261123163200-create-customer-credit-ledger-entries',
      '../migrations/20261123163300-add-credit-and-payment-status-to-sales',
      '../migrations/20261125100000-enable-mpesa-credit-repayment-claims',
      '../migrations/20261125120000-harden-customer-credit-ledger-references',
      '../migrations/20261127090500-add-sales-shop-customer-payment-index'
    ].map((modulePath) => require(modulePath));

    // Returns a list of human-readable problems; empty means the schema is intact.
    const findCreditSchemaProblems = async () => {
      const qi = sequelize.getQueryInterface();
      const problems = [];

      const [tables] = await sequelize.query("SHOW TABLES LIKE 'CustomerCredit%'");
      if (tables.length !== 4) problems.push(`expected 4 CustomerCredit* tables, found ${tables.length}`);

      const mpesaColumns = await qi.describeTable('MpesaIncomingPayments');
      if (!mpesaColumns.claimedByCreditPaymentId) problems.push('MpesaIncomingPayments.claimedByCreditPaymentId missing');

      const salesColumns = await qi.describeTable('Sales');
      for (const column of ['paymentStatus', 'amountPaid', 'amountDue', 'creditDueDate', 'creditApprovedBy']) {
        if (!salesColumns[column]) problems.push(`Sales.${column} missing`);
      }

      const [salesIndexes] = await sequelize.query(
        "SHOW INDEX FROM `Sales` WHERE Key_name = 'idx_sales_shop_customer_payment'"
      );
      if (salesIndexes.length === 0) problems.push('Sales index idx_sales_shop_customer_payment missing');

      if (tables.length === 4) {
        const [ledgerForeignKeys] = await sequelize.query(
          `SELECT COUNT(*) AS total
             FROM information_schema.KEY_COLUMN_USAGE
            WHERE CONSTRAINT_SCHEMA = DATABASE()
              AND TABLE_NAME = 'CustomerCreditLedgerEntries'
              AND REFERENCED_TABLE_NAME IS NOT NULL`
        );
        if (Number(ledgerForeignKeys[0].total) !== 6) {
          problems.push(`expected 6 ledger foreign keys, found ${ledgerForeignKeys[0].total}`);
        }
      }
      return problems;
    };

    // Re-apply every Stage 1 migration in forward order. Migrations that are
    // still applied throw "already exists"-style errors, which are tolerated;
    // the final schema check is the source of truth.
    const restoreCreditSchema = async () => {
      const qi = sequelize.getQueryInterface();
      const skipped = [];
      for (const migration of STAGE1_MIGRATIONS) {
        try {
          await migration.up(qi, sequelize.Sequelize);
        } catch (error) {
          skipped.push(error.message);
        }
      }
      const problems = await findCreditSchemaProblems();
      if (problems.length > 0) {
        throw new Error(
          `Credit schema could not be restored: ${problems.join('; ')} (re-apply errors: ${skipped.join(' | ')})`
        );
      }
    };

    it('should verify migration down and up cycles on credit tables', async () => {
      const qi = sequelize.getQueryInterface();
      // Test-only hook to prove the finally block restores the schema: throws
      // after N successful down() calls (N is 1-based, newest migration first).
      const failAfterDowns = Number(process.env.CREDIT_STAGE1_SIMULATE_FAILURE_AFTER_DOWNS || 0);

      let needsRestore = false;
      try {
        needsRestore = true;

        // Roll back every dependent migration first (newest first). Gate 4 adds a
        // foreign key from MpesaIncomingPayments to CustomerCreditPayments, and
        // Phase 4 adds idx_sales_shop_customer_payment referencing Sales.paymentStatus.
        const reversed = [...STAGE1_MIGRATIONS].reverse();
        for (let i = 0; i < reversed.length; i += 1) {
          await reversed[i].down(qi, sequelize.Sequelize);
          if (failAfterDowns && i + 1 === failAfterDowns) {
            throw new Error(`Simulated failure after ${failAfterDowns} down() call(s)`);
          }
        }

        // Verify tables dropped
        let [tables] = await sequelize.query("SHOW TABLES LIKE 'CustomerCredit%'");
        expect(tables.length).toBe(0);

        // Re-apply in forward order
        for (const migration of STAGE1_MIGRATIONS) {
          await migration.up(qi, sequelize.Sequelize);
        }
        needsRestore = false;

        // Verify Stage 1 tables, M-Pesa claim dependency, and hardened ledger references are restored.
        [tables] = await sequelize.query("SHOW TABLES LIKE 'CustomerCredit%'");
        expect(tables.length).toBe(4);

        const mpesaColumns = await qi.describeTable('MpesaIncomingPayments');
        expect(mpesaColumns.claimedByCreditPaymentId).toBeDefined();

        const [ledgerForeignKeys] = await sequelize.query(
          `SELECT k.COLUMN_NAME AS columnName, k.REFERENCED_TABLE_NAME AS referencedTable,
                  r.UPDATE_RULE AS updateRule, r.DELETE_RULE AS deleteRule
             FROM information_schema.KEY_COLUMN_USAGE k
             JOIN information_schema.REFERENTIAL_CONSTRAINTS r
               ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
              AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
              AND r.TABLE_NAME = k.TABLE_NAME
            WHERE k.CONSTRAINT_SCHEMA = DATABASE()
              AND k.TABLE_NAME = 'CustomerCreditLedgerEntries'
              AND k.REFERENCED_TABLE_NAME IS NOT NULL`
        );
        expect(ledgerForeignKeys).toHaveLength(6);
        for (const foreignKey of ledgerForeignKeys) {
          expect(foreignKey.updateRule).toBe('RESTRICT');
          expect(foreignKey.deleteRule).toBe('RESTRICT');
        }
        expect(ledgerForeignKeys.map((foreignKey) => foreignKey.columnName)).not.toContain('recordedByUserId');
        expect(ledgerForeignKeys.map((foreignKey) => foreignKey.columnName)).not.toContain('recordedByEmployeeId');
      } finally {
        if (needsRestore) {
          await restoreCreditSchema();
        }
        // Whatever happened above, the shared test database must be intact.
        expect(await findCreditSchemaProblems()).toEqual([]);
      }
    }, 120000);
  });
});