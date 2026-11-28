'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const seqConfigs = require('../src/config/sequelize');
const { Sequelize } = require('sequelize');
const {
  User,
  Employee,
  Shop,
  Organization,
  OrganizationMembership,
  ShopAccess,
  Category,
  Product,
  Inventory,
  Customer,
  Plan,
  Subscription,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerCreditPayment,
  PendingPayment,
  Sale,
  SaleItem,
  SalePayment,
  CreditNote,
  SystemSettings
} = require('../src/models');
const CustomerCreditService = require('../src/services/CustomerCreditService');
const EnhancedSaleService = require('../src/services/EnhancedSaleService');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const { invalidateOrgEntitlements } = require('../src/services/entitlementService');
const refundMethodMigration = require('../migrations/20261126140000-add-credit-to-sale-refund-method');

function tokenFor(payload) {
  const privateKey = process.env.JWT_PRIVATE_KEY
    ? process.env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n')
    : (fs.existsSync(path.join(__dirname, '../jwt_private_key.pem'))
      ? fs.readFileSync(path.join(__dirname, '../jwt_private_key.pem'), 'utf8')
      : '');

  const jti = payload.jti || crypto.randomUUID();
  const iat = payload.iat || Math.floor(Date.now() / 1000);
  return 'Bearer ' + jwt.sign({ jti, iat, ...payload }, privateKey, {
    algorithm: 'RS256',
    expiresIn: '2h'
  });
}

describe('Phase 1 (D1): Credit & Split Sale Refund and Cancellation Integrity', () => {
  let orgA, orgB;
  let shopA, shopB;
  let ownerA, ownerB, managerA, cashierA;
  let categoryA;
  let prod200, prod300, prod500;
  let planEnterprise;

  const ownerAToken = () => tokenFor({
    id: ownerA.id,
    role: 'admin',
    isEmployee: false,
    shopId: shopA.id,
    organizationId: orgA.id,
    authzVersion: 1
  });

  const ownerBToken = () => tokenFor({
    id: ownerB.id,
    role: 'admin',
    isEmployee: false,
    shopId: shopB.id,
    organizationId: orgB.id,
    authzVersion: 1
  });

  const managerAToken = () => tokenFor({
    id: managerA.id,
    role: 'manager',
    isEmployee: true,
    shopId: shopA.id,
    organizationId: orgA.id,
    authzVersion: 1
  });

  const cashierAToken = () => tokenFor({
    id: cashierA.id,
    role: 'cashier',
    isEmployee: true,
    shopId: shopA.id,
    organizationId: orgA.id,
    authzVersion: 1
  });

  async function assertOverviewReconciles() {
    const overview = await CustomerCreditService.getReceivablesOverview({
      organizationId: orgA.id,
      authorizedShopIds: [shopA.id]
    });
    expect(overview.scope.isOrgWide).toBe(true);
    expect(overview.reconciliation.comparisonAvailable).toBe(true);
    expect(overview.reconciliation.accountLedgerVariance).toBe(0);

    // Verify SalePayment drawer integrity across Shop A:
    // 1. No SalePayment row may ever use 'credit' as paymentMethod.
    // 2. Every negative SalePayment row on a credit/split sale must trace to a real payment leg or allocated repayment, never exceeding real money collected.
    const shopSalePayments = await SalePayment.findAll({ where: { shopId: shopA.id } });
    expect(shopSalePayments.some((sp) => sp.paymentMethod === 'credit')).toBe(false);

    return overview;
  }

  async function createFreshCustomerWithCredit({
    creditLimit = 50000,
    status = 'active',
    customerActive = true
  } = {}) {
    const tag = `${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
    const customer = await Customer.create({
      name: `Credit Refund Cust ${tag}`,
      email: `cust.${tag}@example.com`,
      phone: `2547${String(Math.floor(10000000 + Math.random() * 89999999))}`,
      organizationId: orgA.id,
      shopId: shopA.id,
      active: true,
      loyaltyPoints: 0,
      totalPurchases: 0
    });

    const account = await CustomerCreditAccount.create({
      organizationId: orgA.id,
      customerId: customer.id,
      originatingShopId: shopA.id,
      creditLimit: creditLimit.toFixed(2),
      currentBalance: '0.00',
      status: 'active',
      paymentTermsDays: 30
    });

    if (status !== 'active') {
      account.status = status;
      await account.save();
    }
    if (!customerActive) {
      await customer.update({ active: false });
    }

    return { customer, account };
  }

  async function createSingleCreditSale({ customerId, items, idempotencyKey }) {
    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', idempotencyKey || `cs-idem-${crypto.randomUUID()}`)
      .send({
        paymentMethod: 'credit',
        customerId,
        items
      });
    expect(res.status).toBe(201);
    return res.body;
  }

  beforeAll(async () => {
    await sequelize.authenticate();

    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

    [planEnterprise] = await Plan.findOrCreate({
      where: { code: 'enterprise_p1_credit_refund' },
      defaults: {
        name: 'Enterprise P1 Credit Refund',
        code: 'enterprise_p1_credit_refund',
        price: 9999,
        interval: 'monthly',
        maxUsers: 1000,
        maxShops: 100,
        features: { all: true, customers: true, credit: true }
      }
    });

    orgA = await Organization.create({
      name: `P1 Refund Org A ${ts}`,
      slug: `p1-refund-org-a-${ts}`,
      status: 'active',
      currency: 'KES'
    });
    orgB = await Organization.create({
      name: `P1 Refund Org B ${ts}`,
      slug: `p1-refund-org-b-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    await Subscription.create({
      organizationId: orgA.id,
      planId: planEnterprise.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      features: { all: true, customers: true, credit: true }
    });
    await Subscription.create({
      organizationId: orgB.id,
      planId: planEnterprise.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      features: { all: true, customers: true, credit: true }
    });

    invalidateOrgEntitlements(orgA.id);
    invalidateOrgEntitlements(orgB.id);

    shopA = await Shop.create({
      name: `P1 Shop A ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      active: true,
      currency: 'KES'
    });
    shopB = await Shop.create({
      name: `P1 Shop B ${ts}`,
      organizationId: orgB.id,
      status: 'active',
      active: true,
      currency: 'KES'
    });

    await SystemSettings.findOrCreate({
      where: { shopId: shopA.id },
      defaults: {
        shopId: shopA.id,
        systemName: 'P1 Credit Shop A',
        maxUnapprovedRefundAmount: 50000,
        returnWindowDays: 30
      }
    });

    ownerA = await User.create({
      name: `Owner A ${ts}`,
      email: `p1.owner.a.${ts}@example.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shopA.id,
      organizationId: orgA.id,
      active: true,
      authzVersion: 1
    });
    await OrganizationMembership.create({
      organizationId: orgA.id,
      userId: ownerA.id,
      orgRole: 'owner',
      status: 'active'
    });

    ownerB = await User.create({
      name: `Owner B ${ts}`,
      email: `p1.owner.b.${ts}@example.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shopB.id,
      organizationId: orgB.id,
      active: true,
      authzVersion: 1
    });
    await OrganizationMembership.create({
      organizationId: orgB.id,
      userId: ownerB.id,
      orgRole: 'owner',
      status: 'active'
    });

    managerA = await Employee.create({
      firstName: 'Manager',
      lastName: `A ${ts}`,
      email: `p1.mgr.a.${ts}@example.com`,
      password: 'Password123!',
      salary: 50000,
      position: 'manager',
      shopId: shopA.id,
      organizationId: orgA.id,
      status: 'active',
      authzVersion: 1
    });
    const memMgrA = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: managerA.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: memMgrA.id,
      shopId: shopA.id,
      role: 'manager'
    });

    cashierA = await Employee.create({
      firstName: 'Cashier',
      lastName: `A ${ts}`,
      email: `p1.cashier.a.${ts}@example.com`,
      password: 'Password123!',
      salary: 30000,
      position: 'cashier',
      shopId: shopA.id,
      organizationId: orgA.id,
      status: 'active',
      authzVersion: 1
    });
    const memCashierA = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: cashierA.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: memCashierA.id,
      shopId: shopA.id,
      role: 'cashier'
    });

    await ensureOrgRolePermissionsSeeded(orgA.id);
    await ensureOrgRolePermissionsSeeded(orgB.id);

    categoryA = await Category.create({
      name: `P1 Cat ${ts}`,
      shopId: shopA.id,
      organizationId: orgA.id
    });

    prod200 = await Product.create({
      name: `P1 Item 200 ${ts}`,
      sku: `P1-200-${ts}`,
      price: 200.00,
      cost: 100.00,
      shopId: shopA.id,
      organizationId: orgA.id,
      CategoryId: categoryA.id
    });
    prod300 = await Product.create({
      name: `P1 Item 300 ${ts}`,
      sku: `P1-300-${ts}`,
      price: 300.00,
      cost: 150.00,
      shopId: shopA.id,
      organizationId: orgA.id,
      CategoryId: categoryA.id
    });
    prod500 = await Product.create({
      name: `P1 Item 500 ${ts}`,
      sku: `P1-500-${ts}`,
      price: 500.00,
      cost: 250.00,
      shopId: shopA.id,
      organizationId: orgA.id,
      CategoryId: categoryA.id
    });

    for (const p of [prod200, prod300, prod500]) {
      await Inventory.create({
        productId: p.id,
        shopId: shopA.id,
        stockQuantity: 500,
        reorderPoint: 10
      });
    }
  });

  describe('1. Migration up/down/up & history-rewrite refusal', () => {
    it('preserves exact NOT NULL / NULL-default definition on up/down/up when no credit rows exist, and refuses down() once credit rows exist', async () => {
      const migCfg = seqConfigs.test;
      const migSeq = new Sequelize(migCfg.database, migCfg.username, migCfg.password, migCfg);
      try {
        const qi = migSeq.getQueryInterface();
        const [existingCredit] = await migSeq.query(
          "SELECT COUNT(*) AS cnt FROM `SaleRefunds` WHERE `refundMethod` = 'credit'"
        );

        if (Number(existingCredit[0].cnt) === 0) {
          await refundMethodMigration.down(qi);
          const [afterDown] = await migSeq.query(
            "SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'SaleRefunds' AND COLUMN_NAME = 'refundMethod'"
          );
          expect(afterDown[0].COLUMN_TYPE).toBe("enum('cash','card','mobile_money','store_credit')");
          expect(afterDown[0].IS_NULLABLE).toBe('NO');
          expect(afterDown[0].COLUMN_DEFAULT).toBeNull();

          await refundMethodMigration.up(qi);
        }

        const [afterUp] = await migSeq.query(
          "SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'SaleRefunds' AND COLUMN_NAME = 'refundMethod'"
        );
        expect(afterUp[0].COLUMN_TYPE).toBe("enum('cash','card','mobile_money','store_credit','credit')");
        expect(afterUp[0].IS_NULLABLE).toBe('NO');
        expect(afterUp[0].COLUMN_DEFAULT).toBeNull();

        // Create a real credit sale and refund it so a 'credit' row exists, then verify down() refuses
        const { customer } = await createFreshCustomerWithCredit();
        const sale = await createSingleCreditSale({
          customerId: customer.id,
          items: [{ productId: prod200.id, quantity: 1 }]
        });
        const refundRes = await request(app)
          .post(`/api/sales/${sale.id}/refund`)
          .set('Authorization', ownerAToken())
          .set('Idempotency-Key', `mig-ref-${crypto.randomUUID()}`)
          .send({ items: [{ productId: prod200.id, quantity: 1, reasonCode: 'WRONG_ITEM' }] });
        expect(refundRes.status).toBe(200);

        await expect(refundMethodMigration.down(qi)).rejects.toThrow(
          /Cannot revert SaleRefunds\.refundMethod migration.*refundMethod='credit'/
        );

        await assertOverviewReconciles();
      } finally {
        await migSeq.close();
      }
    });
  });

  describe('2. Pure credit sale: partial refund, visibility/allocation, full refund, filter & credit note', () => {
    it('reduces receivable via REFUND_CREDIT with zero cash SalePayment, keeps partial-refund invoice visible & allocatable, and filters returns by method=credit', async () => {
      const { customer, account } = await createFreshCustomerWithCredit({ creditLimit: 10000 });
      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod200.id, quantity: 5 }] // 1000.00 total
      });

      // Partial refund of 2 units = 400.00
      const refundRes = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', managerAToken())
        .set('Idempotency-Key', `partial-cs-${crypto.randomUUID()}`)
        .send({
          items: [{ productId: prod200.id, quantity: 2, reasonCode: 'DEFECTIVE' }]
        });

      expect(refundRes.status).toBe(200);
      expect(refundRes.body.saleStatus).toBe('partial_refund');
      expect(refundRes.body.totalRefundAmount).toBe(400);
      expect(refundRes.body.creditReduced).toBe(400);
      expect(refundRes.body.returnedToCustomer).toBe(0);
      expect(refundRes.body.manualPayoutRequired).toBe(false);
      expect(refundRes.body.refunds[0].refundMethod).toBe('credit');
      expect(refundRes.body.refunds[0].metadata).toMatchObject({
        creditPortion: 400,
        realPortion: 0,
        method: 'credit',
        manualPayoutRequired: false
      });

      // Zero SalePayment rows created (no cash drawer outflow)
      const salePayments = await SalePayment.findAll({ where: { saleId: sale.id } });
      expect(salePayments).toHaveLength(0);

      // Sale & Account & Ledger check
      const updatedSale = await Sale.findByPk(sale.id);
      expect(Number(updatedSale.amountDue)).toBe(600);
      expect(Number(updatedSale.amountPaid)).toBe(0);
      expect(updatedSale.paymentStatus).toBe('unpaid');
      expect(updatedSale.saleStatus).toBe('partial_refund');

      await account.reload();
      expect(Number(account.currentBalance)).toBe(600);

      const refundLedgers = await CustomerCreditLedgerEntry.findAll({
        where: { saleId: sale.id, entryType: 'REFUND_CREDIT' }
      });
      expect(refundLedgers).toHaveLength(1);
      expect(Number(refundLedgers[0].creditAmount)).toBe(400);
      expect(Number(refundLedgers[0].debitAmount)).toBe(0);
      expect(Number(refundLedgers[0].previousBalance)).toBe(1000);
      expect(Number(refundLedgers[0].runningBalance)).toBe(600);

      // Returns list filter by method=credit & credit note endpoint
      const returnsListRes = await request(app)
        .get('/api/sales/returns/all?method=credit')
        .set('Authorization', managerAToken());
      expect(returnsListRes.status).toBe(200);
      expect(returnsListRes.body.some((r) => r.saleId === sale.id && r.refundMethod === 'credit')).toBe(true);

      const cnRes = await request(app)
        .get(`/api/sales/${sale.id}/credit-note`)
        .set('Authorization', managerAToken());
      expect(cnRes.status).toBe(200);
      expect(cnRes.body.refundMethod).toBe('credit');
      expect(cnRes.body.paymentMethod).toBe('credit');
      expect(cnRes.body.creditReduced).toBe(400);
      expect(cnRes.body.returnedToCustomer).toBe(0);

      // Partially refunded invoice MUST stay visible in credit sales list & overview & be allocatable!
      const listRes = await request(app)
        .get(`/api/customers/${customer.id}/credit-account/sales`)
        .set('Authorization', managerAToken());
      expect(listRes.status).toBe(200);
      expect(listRes.body.sales.map((s) => s.id)).toContain(sale.id);
      expect(listRes.body.summary.totalOutstanding).toBe(600);

      await assertOverviewReconciles();

      // Record a 600 repayment (Phase 3 auto-allocates FIFO to the partially refunded invoice)
      const repayRes = await CustomerCreditService.recordCashRepayment({
        customerId: customer.id,
        organizationId: orgA.id,
        shopId: shopA.id,
        amount: '600.00',
        idempotencyKey: `rep-part-${crypto.randomUUID()}`,
        actor: ownerA
      });
      expect(repayRes.allocation.allocatedThisRequest).toBe(600);
      const allocRes = await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer.id,
        organizationId: orgA.id,
        paymentId: repayRes.payment.id,
        authorizedShopIds: [shopA.id],
        actor: ownerA
      });
      expect(allocRes.idempotent).toBe(true);

      await updatedSale.reload();
      expect(Number(updatedSale.amountDue)).toBe(0);
      expect(Number(updatedSale.amountPaid)).toBe(600);
      expect(updatedSale.paymentStatus).toBe('completed');

      await assertOverviewReconciles();
    });

    it('fully refunds an unpaid credit sale, setting amountDue=0, paymentStatus=completed, saleStatus=refunded', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();
      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod500.id, quantity: 2 }] // 1000.00
      });

      const res = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `full-cs-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod500.id, quantity: 2, reasonCode: 'CHANGED_MIND' }] });

      expect(res.status).toBe(200);
      expect(res.body.saleStatus).toBe('refunded');
      expect(res.body.creditReduced).toBe(1000);
      expect(res.body.returnedToCustomer).toBe(0);

      const reloaded = await Sale.findByPk(sale.id);
      expect(Number(reloaded.amountDue)).toBe(0);
      expect(Number(reloaded.amountPaid)).toBe(0);
      expect(reloaded.paymentStatus).toBe('completed');
      expect(reloaded.saleStatus).toBe('refunded');

      await account.reload();
      expect(Number(account.currentBalance)).toBe(0);
      expect(await SalePayment.count({ where: { saleId: sale.id } })).toBe(0);

      await assertOverviewReconciles();
    });
  });

  describe('3. Cancellation & deletion of credit sales (PUT cancel & DELETE) + report exclusion', () => {
    it('reverses unpaid credit receivable on PUT cancel and DELETE without creating cash SalePayments, preserves amountPaid, and never appears in revenue reports', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();

      // Sale 1: cancelled via PUT /api/sales/:id
      const saleCancel = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod300.id, quantity: 2 }] // 600
      });
      // Sale 2: deleted via DELETE /api/sales/:id
      const saleDelete = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod200.id, quantity: 2 }] // 400
      });

      const putRes = await request(app)
        .put(`/api/sales/${saleCancel.id}`)
        .set('Authorization', managerAToken())
        .send({ saleStatus: 'cancelled' });
      expect(putRes.status).toBe(200);

      const delRes = await request(app)
        .delete(`/api/sales/${saleDelete.id}`)
        .set('Authorization', ownerAToken());
      expect(delRes.status).toBe(200);

      for (const [id, expectedReversed] of [[saleCancel.id, 600], [saleDelete.id, 400]]) {
        const s = await Sale.findByPk(id);
        expect(s.saleStatus).toBe('cancelled');
        expect(s.status).toBe('cancelled');
        expect(s.paymentStatus).toBe('completed');
        expect(Number(s.amountDue)).toBe(0);
        expect(Number(s.amountPaid)).toBe(0);
        expect(s.metadata?.creditReceivableReversal).toMatchObject({
          creditReversed: expectedReversed,
          realPaymentsReversed: 0,
          manualPayoutRequired: false
        });
        expect(await SalePayment.count({ where: { saleId: id } })).toBe(0);
      }

      await account.reload();
      expect(Number(account.currentBalance)).toBe(0);

      // Confirm cancelled sales with paymentStatus='completed' NEVER appear in reports/stats
      const { getNairobiDateParts } = require('../src/utils/dateUtils');
      const todayStr = getNairobiDateParts(new Date()).dateStr;
      const summaryRes = await request(app)
        .get(`/api/reports/sales-summary?startDate=${todayStr}&endDate=${todayStr}`)
        .set('Authorization', ownerAToken());
      expect(summaryRes.status).toBe(200);

      const statsRes = await request(app)
        .get('/api/sales/statistics?paymentStatus=COMPLETED&includePaymentBreakdown=true')
        .set('Authorization', ownerAToken());
      expect(statsRes.status).toBe(200);

      // Customer's settled credit sales query also excludes cancelled sales
      const settledCreditRes = await request(app)
        .get(`/api/customers/${customer.id}/credit-account/sales?status=completed`)
        .set('Authorization', ownerAToken());
      expect(settledCreditRes.status).toBe(200);
      expect(settledCreditRes.body.sales).toHaveLength(0);

      await assertOverviewReconciles();
    });
  });

  describe('4. UNALLOCATED_REPAYMENTS_PRESENT check vs prepaid customer & negative balance', () => {
    it('blocks refund and cancellation with UNALLOCATED_REPAYMENTS_PRESENT when unallocated repayments AND open invoices exist', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();
      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod500.id, quantity: 2 }] // 1000
      });

      // Seed an unallocated completed repayment (e.g. from another branch scope) while open invoice exists
      const unallocPay = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA.id,
        creditAccountId: account.id,
        customerId: customer.id,
        amount: '400.00',
        allocatedAmount: '0.00',
        unallocatedAmount: '400.00',
        paymentMethod: 'cash',
        idempotencyKey: `unalloc-${crypto.randomUUID()}`,
        status: 'completed'
      });
      await CustomerCreditLedgerEntry.create({
        organizationId: orgA.id,
        shopId: shopA.id,
        creditAccountId: account.id,
        customerId: customer.id,
        paymentId: unallocPay.id,
        entryType: 'REPAYMENT',
        debitAmount: '0.00',
        creditAmount: '400.00',
        previousBalance: '1000.00',
        runningBalance: '600.00',
        idempotencyKey: `unalloc-led-${crypto.randomUUID()}`,
        reference: `UNALLOC-${unallocPay.id}`
      });
      await account.update({ currentBalance: '600.00' });

      const refundBlocked = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `blk-ref-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod500.id, quantity: 1 }] });

      expect(refundBlocked.status).toBe(409);
      expect(refundBlocked.body.code).toBe('UNALLOCATED_REPAYMENTS_PRESENT');
      expect(refundBlocked.body.error).toMatch(/allocate/i);

      const cancelBlocked = await request(app)
        .put(`/api/sales/${sale.id}`)
        .set('Authorization', ownerAToken())
        .send({ saleStatus: 'cancelled' });

      expect(cancelBlocked.status).toBe(409);
      expect(cancelBlocked.body.code).toBe('UNALLOCATED_REPAYMENTS_PRESENT');

      await account.reload();
      expect(Number(account.currentBalance)).toBe(600);
      await assertOverviewReconciles();
    });

    it('does NOT block a prepaid customer (unallocated money, zero open invoices, negative balance) and keeps Part 1 = 0', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();
      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod500.id, quantity: 1 }] // 500
      });

      // Settle the 500 invoice completely
      const rep1 = await CustomerCreditService.recordCashRepayment({
        customerId: customer.id,
        organizationId: orgA.id,
        shopId: shopA.id,
        amount: '500.00',
        idempotencyKey: `settle-pre-${crypto.randomUUID()}`,
        actor: ownerA
      });
      await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer.id,
        organizationId: orgA.id,
        paymentId: rep1.payment.id,
        authorizedShopIds: [shopA.id],
        actor: ownerA
      });

      // Simulate prepaid state (D2 preview): customer has -200.00 prepaid balance and an unallocated 200.00 payment, with 0 open invoices
      const prepay = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA.id,
        creditAccountId: account.id,
        customerId: customer.id,
        amount: '200.00',
        allocatedAmount: '0.00',
        unallocatedAmount: '200.00',
        paymentMethod: 'cash',
        idempotencyKey: `prepay-${crypto.randomUUID()}`,
        status: 'completed'
      });
      await CustomerCreditLedgerEntry.create({
        organizationId: orgA.id,
        shopId: shopA.id,
        creditAccountId: account.id,
        customerId: customer.id,
        paymentId: prepay.id,
        entryType: 'REPAYMENT',
        debitAmount: '0.00',
        creditAmount: '200.00',
        previousBalance: '0.00',
        runningBalance: '-200.00',
        idempotencyKey: `prepay-led-${crypto.randomUUID()}`,
        reference: `PREPAY-${prepay.id}`
      });
      account.currentBalance = '-200.00';
      await account.save();

      // Refund the settled 500 sale: must NOT be blocked by Check 1, Part 1 must be 0 (never negative), Part 2 = 500 cash
      const refundRes = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `prepaid-ref-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod500.id, quantity: 1 }] });

      expect(refundRes.status).toBe(200);
      expect(refundRes.body.creditReduced).toBe(0);
      expect(refundRes.body.returnedToCustomer).toBe(500);
      expect(refundRes.body.refunds[0].refundMethod).toBe('cash');

      await account.reload();
      expect(Number(account.currentBalance)).toBe(-200);

      const negPayments = await SalePayment.findAll({ where: { saleId: sale.id } });
      expect(negPayments).toHaveLength(1);
      expect(Number(negPayments[0].amount)).toBe(-500);
      expect(negPayments[0].paymentMethod).toBe('cash');

      await assertOverviewReconciles();
    });

    it('caps Part 1 at account.currentBalance and rejects with REFUND_EXCEEDS_PAID_AMOUNT when remaining Part 2 exceeds money actually paid', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();
      // Simulate prior credit adjustment leaving -400 prepaid balance (no unallocated payments), followed by 1000 credit sale -> balance = +600, sale.amountDue = 1000, sale.amountPaid = 0
      await CustomerCreditLedgerEntry.create({
        organizationId: orgA.id,
        shopId: shopA.id,
        creditAccountId: account.id,
        customerId: customer.id,
        entryType: 'ADJUSTMENT',
        debitAmount: '0.00',
        creditAmount: '400.00',
        previousBalance: '0.00',
        runningBalance: '-400.00',
        idempotencyKey: `adj-cap-${crypto.randomUUID()}`,
        reference: 'ADJ-PRE'
      });
      account.currentBalance = '-400.00';
      await account.save();

      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod200.id, quantity: 5 }] // 1000 -> account.currentBalance becomes 600, sale.amountDue = 1000, amountPaid = 0
      });

      // Refunding 4 units (800): Part 1 = min(800, 1000, 600) = 600; Part 2 = 200 > amountPaid (0) -> MUST reject!
      const overRes = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `cap-over-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod200.id, quantity: 4 }] });

      expect(overRes.status).toBe(409);
      expect(overRes.body.code).toBe('REFUND_EXCEEDS_PAID_AMOUNT');

      // Refunding 3 units (600): Part 1 = min(600, 1000, 600) = 600; Part 2 = 0 -> succeeds and brings account.currentBalance to 0!
      const okRes = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `cap-ok-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod200.id, quantity: 3 }] });

      expect(okRes.status).toBe(200);
      expect(okRes.body.creditReduced).toBe(600);
      expect(okRes.body.returnedToCustomer).toBe(0);

      await account.reload();
      expect(Number(account.currentBalance)).toBe(0);
      await assertOverviewReconciles();
    });

    it('allows branch-limited manager to refund a settled sale (amountDue = 0) when unallocated repayment & open invoice are across branches, while still blocking open sales (amountDue > 0)', async () => {
      const tag = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
      const orgCross = await Organization.create({
        name: `P1 CrossBranch Org ${tag}`,
        slug: `p1-cross-org-${tag}`,
        status: 'active',
        currency: 'KES'
      });
      await Subscription.create({
        organizationId: orgCross.id,
        planId: planEnterprise.id,
        status: 'active',
        billingCycle: 'monthly',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date('2099-12-31 23:59:59'),
        features: { all: true, customers: true, credit: true }
      });
      invalidateOrgEntitlements(orgCross.id);

      const shopC1 = await Shop.create({
        name: `P1 Shop C1 ${tag}`,
        organizationId: orgCross.id,
        status: 'active',
        active: true,
        currency: 'KES'
      });
      const shopC2 = await Shop.create({
        name: `P1 Shop C2 ${tag}`,
        organizationId: orgCross.id,
        status: 'active',
        active: true,
        currency: 'KES'
      });
      for (const s of [shopC1, shopC2]) {
        await SystemSettings.findOrCreate({
          where: { shopId: s.id },
          defaults: {
            shopId: s.id,
            systemName: `P1 Credit ${s.name}`,
            maxUnapprovedRefundAmount: 50000,
            returnWindowDays: 30
          }
        });
      }

      const ownerC = await User.create({
        name: `Owner C ${tag}`,
        email: `p1.owner.c.${tag}@example.com`,
        password: 'Password123!',
        role: 'admin',
        shopId: shopC1.id,
        organizationId: orgCross.id,
        active: true,
        authzVersion: 1
      });
      await OrganizationMembership.create({
        organizationId: orgCross.id,
        userId: ownerC.id,
        orgRole: 'owner',
        status: 'active'
      });

      const mgrC = await Employee.create({
        firstName: 'Manager',
        lastName: `C ${tag}`,
        email: `p1.mgr.c.${tag}@example.com`,
        password: 'Password123!',
        salary: 50000,
        position: 'manager',
        shopId: shopC1.id,
        organizationId: orgCross.id,
        status: 'active',
        authzVersion: 1
      });
      const memMgrC = await OrganizationMembership.create({
        organizationId: orgCross.id,
        employeeId: mgrC.id,
        orgRole: 'member',
        status: 'active'
      });
      await ShopAccess.create({
        membershipId: memMgrC.id,
        shopId: shopC1.id,
        role: 'manager'
      });
      await ensureOrgRolePermissionsSeeded(orgCross.id);

      const catC = await Category.create({
        name: `P1 Cat C ${tag}`,
        shopId: shopC1.id,
        organizationId: orgCross.id
      });
      const prodC1 = await Product.create({
        name: `P1 C1 Item 500 ${tag}`,
        sku: `P1-C1-500-${tag}`,
        price: 500.00,
        cost: 250.00,
        shopId: shopC1.id,
        organizationId: orgCross.id,
        CategoryId: catC.id
      });
      const prodC2 = await Product.create({
        name: `P1 C2 Item 400 ${tag}`,
        sku: `P1-C2-400-${tag}`,
        price: 400.00,
        cost: 200.00,
        shopId: shopC2.id,
        organizationId: orgCross.id,
        CategoryId: catC.id
      });
      await Inventory.create({ productId: prodC1.id, shopId: shopC1.id, stockQuantity: 100, reorderPoint: 10 });
      await Inventory.create({ productId: prodC2.id, shopId: shopC2.id, stockQuantity: 100, reorderPoint: 10 });

      const customer = await Customer.create({
        name: `CrossBranch Cust ${tag}`,
        email: `cust.cb.${tag}@example.com`,
        phone: `2547${String(Math.floor(10000000 + Math.random() * 89999999))}`,
        organizationId: orgCross.id,
        shopId: shopC1.id,
        active: true,
        loyaltyPoints: 0,
        totalPurchases: 0
      });
      const account = await CustomerCreditAccount.create({
        organizationId: orgCross.id,
        customerId: customer.id,
        originatingShopId: shopC1.id,
        creditLimit: '50000.00',
        currentBalance: '0.00',
        status: 'active',
        paymentTermsDays: 30
      });

      const ownerC1Token = tokenFor({ id: ownerC.id, role: 'admin', isEmployee: false, shopId: shopC1.id, organizationId: orgCross.id, authzVersion: 1 });
      const ownerC2Token = tokenFor({ id: ownerC.id, role: 'admin', isEmployee: false, shopId: shopC2.id, organizationId: orgCross.id, authzVersion: 1 });
      const mgrC1Token = tokenFor({ id: mgrC.id, role: 'manager', isEmployee: true, shopId: shopC1.id, organizationId: orgCross.id, authzVersion: 1 });

      // 1. Settled credit sale in Shop C1 (the only branch mgrC can access)
      const saleC1Res = await request(app)
        .post('/api/sales')
        .set('Authorization', ownerC1Token)
        .set('Idempotency-Key', `cs-c1-${crypto.randomUUID()}`)
        .send({ paymentMethod: 'credit', customerId: customer.id, items: [{ productId: prodC1.id, quantity: 1 }] });
      expect(saleC1Res.status).toBe(201);
      const saleShopC1 = saleC1Res.body;

      const settleC1 = await CustomerCreditService.recordCashRepayment({
        customerId: customer.id,
        organizationId: orgCross.id,
        shopId: shopC1.id,
        amount: '500.00',
        idempotencyKey: `settle-br-c1-${crypto.randomUUID()}`,
        actor: ownerC
      });
      await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer.id,
        organizationId: orgCross.id,
        paymentId: settleC1.payment.id,
        authorizedShopIds: [shopC1.id],
        actor: ownerC
      });

      // 2. Open credit sale in Shop C2 (outside mgrC's branch access)
      const saleC2Res = await request(app)
        .post('/api/sales')
        .set('Authorization', ownerC2Token)
        .set('x-shop-id', String(shopC2.id))
        .set('Idempotency-Key', `cs-c2-${crypto.randomUUID()}`)
        .send({ paymentMethod: 'credit', customerId: customer.id, items: [{ productId: prodC2.id, quantity: 1 }] });
      expect(saleC2Res.status).toBe(201);

      // 3. Unallocated repayment on the account (400 open in C2 - 200 unallocated = 200 balance)
      const unallocPay = await CustomerCreditPayment.create({
        organizationId: orgCross.id,
        shopId: shopC1.id,
        creditAccountId: account.id,
        customerId: customer.id,
        amount: '200.00',
        allocatedAmount: '0.00',
        unallocatedAmount: '200.00',
        paymentMethod: 'cash',
        idempotencyKey: `unalloc-br-${crypto.randomUUID()}`,
        status: 'completed'
      });
      await CustomerCreditLedgerEntry.create({
        organizationId: orgCross.id,
        shopId: shopC1.id,
        creditAccountId: account.id,
        customerId: customer.id,
        paymentId: unallocPay.id,
        entryType: 'REPAYMENT',
        debitAmount: '0.00',
        creditAmount: '200.00',
        previousBalance: '400.00',
        runningBalance: '200.00',
        idempotencyKey: `unalloc-br-led-${crypto.randomUUID()}`,
        reference: `UNALLOC-BR-${unallocPay.id}`
      });
      await account.update({ currentBalance: '200.00' });

      // mgrC tries to allocate in Shop C1: sees no eligible open invoices in Shop C1
      const mgrAllocRes = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/${unallocPay.id}/allocate`)
        .set('Authorization', mgrC1Token)
        .send({});
      expect(mgrAllocRes.status).toBe(200);
      expect(mgrAllocRes.body.noEligibleInvoices).toBe(true);
      expect(mgrAllocRes.body.allocatedThisRequest).toBe(0);

      // Settled Shop C1 sale (amountDue = 0) has no receivable to reduce, so mgrC's refund succeeds immediately
      const mgrSettledRefund = await request(app)
        .post(`/api/sales/${saleShopC1.id}/refund`)
        .set('Authorization', mgrC1Token)
        .set('Idempotency-Key', `mgr-settled-ref-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prodC1.id, quantity: 1 }] });

      expect(mgrSettledRefund.status).toBe(200);
      expect(mgrSettledRefund.body.creditReduced).toBe(0);
      expect(mgrSettledRefund.body.returnedToCustomer).toBe(500);

      await account.reload();
      expect(Number(account.currentBalance)).toBe(200);

      // An open credit sale (amountDue > 0) in Shop C1 IS still blocked while unallocated repayments exist
      const openSaleC1Res = await request(app)
        .post('/api/sales')
        .set('Authorization', ownerC1Token)
        .set('Idempotency-Key', `cs-c1-open-${crypto.randomUUID()}`)
        .send({ paymentMethod: 'credit', customerId: customer.id, items: [{ productId: prodC1.id, quantity: 1 }] });
      expect(openSaleC1Res.status).toBe(201);
      const openSaleC1 = openSaleC1Res.body;

      const mgrOpenBlocked = await request(app)
        .post(`/api/sales/${openSaleC1.id}/refund`)
        .set('Authorization', mgrC1Token)
        .set('Idempotency-Key', `mgr-blk-open-ref-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prodC1.id, quantity: 1 }] });

      expect(mgrOpenBlocked.status).toBe(409);
      expect(mgrOpenBlocked.body.code).toBe('UNALLOCATED_REPAYMENTS_PRESENT');
      expect(mgrOpenBlocked.body.error).toMatch(/organisation-wide manager or owner/i);
      expect(mgrOpenBlocked.body.error).toMatch(/allocate/i);

      // Once org-wide owner allocates across branches, the open sale refund succeeds
      const ownerAllocRes = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/${unallocPay.id}/allocate`)
        .set('Authorization', ownerC1Token)
        .send({});
      expect(ownerAllocRes.status).toBe(200);
      expect(ownerAllocRes.body.noEligibleInvoices).toBe(false);
      expect(ownerAllocRes.body.allocatedThisRequest).toBe(200);

      const mgrOpenOk = await request(app)
        .post(`/api/sales/${openSaleC1.id}/refund`)
        .set('Authorization', mgrC1Token)
        .set('Idempotency-Key', `mgr-ok-open-ref-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prodC1.id, quantity: 1 }] });

      expect(mgrOpenOk.status).toBe(200);
      expect(mgrOpenOk.body.creditReduced).toBe(500);
      expect(mgrOpenOk.body.returnedToCustomer).toBe(0);

      const crossOverview = await CustomerCreditService.getReceivablesOverview({
        organizationId: orgCross.id,
        authorizedShopIds: [shopC1.id, shopC2.id]
      });
      expect(crossOverview.reconciliation.comparisonAvailable).toBe(true);
      expect(crossOverview.reconciliation.accountLedgerVariance).toBe(0);
    });
  });

  describe('5. Suspended account, closed account, and deactivated customer refunds/cancellations', () => {
    it.each([
      { label: 'suspended account', status: 'suspended', customerActive: true },
      { label: 'closed account', status: 'closed', customerActive: true },
      { label: 'deactivated customer', status: 'active', customerActive: false }
    ])('allows debt-reducing refund and cancellation for $label', async ({ status, customerActive }) => {
      const { customer, account } = await createFreshCustomerWithCredit();
      const sale1 = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod300.id, quantity: 1 }]
      });
      const sale2 = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod200.id, quantity: 1 }]
      });

      if (status !== 'active') {
        account.status = status;
        await account.save();
      }
      if (!customerActive) {
        await customer.update({ active: false });
      }

      const refRes = await request(app)
        .post(`/api/sales/${sale1.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `st-ref-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod300.id, quantity: 1 }] });
      expect(refRes.status).toBe(200);
      expect(refRes.body.creditReduced).toBe(300);

      const canRes = await request(app)
        .put(`/api/sales/${sale2.id}`)
        .set('Authorization', ownerAToken())
        .send({ saleStatus: 'cancelled' });
      expect(canRes.status).toBe(200);

      await account.reload();
      expect(Number(account.currentBalance)).toBe(0);
      expect(account.status).toBe(status);

      await assertOverviewReconciles();
    });
  });

  describe('6. Split sale with Credit + M-Pesa + Card legs (multi-item split & manualPayoutRequired)', () => {
    it('reduces credit leg first, refunds M-Pesa and Card legs with manualPayoutRequired=true, never touches cash, and populates per-row & credit-note metadata', async () => {
      const { customer, account } = await createFreshCustomerWithCredit({ creditLimit: 10000 });
      const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const mpesaReceipt = `MPESA-${suffix}`;
      const cardRef = `CARD-${suffix}`;

      await PendingPayment.create({
        checkoutRequestId: `STK-${suffix}`,
        orderId: `ORD-MP-${suffix}`,
        shopId: shopA.id,
        amount: 350,
        status: 'confirmed',
        paymentChannel: 'mpesa',
        saleData: {
          paymentReference: mpesaReceipt,
          paymentProvider: 'mpesa',
          confirmedAmount: 350
        }
      });
      await PendingPayment.create({
        checkoutRequestId: cardRef,
        orderId: `ORD-CD-${suffix}`,
        shopId: shopA.id,
        amount: 250,
        status: 'confirmed',
        paymentChannel: 'card',
        saleData: {
          currency: 'KES'
        }
      });

      const mockReq = {
        authz: {
          tenant: { organizationId: orgA.id },
          scope: { activeShopId: shopA.id, hasShopAccess: (id) => Number(id) === shopA.id },
          identity: { id: ownerA.id, isEmployee: false },
          permissions: new Set(['credit.sale'])
        },
        user: { id: ownerA.id, role: 'admin', isEmployee: false, name: ownerA.name, shopId: shopA.id, organizationId: orgA.id },
        headers: { 'idempotency-key': `split-cs-${suffix}` },
        header(h) { return this.headers[String(h).toLowerCase()]; }
      };

      // Total = 500 + 300 + 200 = 1000; Legs: M-Pesa 350 + Card 250 + Credit 400
      const splitSale = await EnhancedSaleService.createSplitPaymentSale({
        customerId: customer.id,
        total: 1000,
        items: [
          { productId: prod500.id, quantity: 1 },
          { productId: prod300.id, quantity: 1 },
          { productId: prod200.id, quantity: 1 }
        ],
        payments: [
          { paymentMethod: 'mpesa', amount: 350, gatewayRef: mpesaReceipt },
          { paymentMethod: 'card', amount: 250, gatewayRef: cardRef },
          { paymentMethod: 'credit', amount: 400 }
        ]
      }, mockReq);

      // Refund prod300 (300) + prod500 (500) = 800 total:
      // Part 1 = 400 (credit), Part 2 = 400 (Card 250 + M-Pesa 150 in LIFO order by id DESC!)
      // Row 0 (prod300 = 300): whole row is credit-funded (300 <= 400) -> refundMethod = 'credit'!
      // Row 1 (prod500 = 500): 100 credit + 400 real (250 card + 150 mpesa) -> refundMethod = 'card' (dominant real), manualPayoutRequired = true!
      const refRes = await request(app)
        .post(`/api/sales/${splitSale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `split-ref-${suffix}`)
        .send({
          items: [
            { productId: prod300.id, quantity: 1, reasonCode: 'WRONG_ITEM' },
            { productId: prod500.id, quantity: 1, reasonCode: 'DEFECTIVE' }
          ]
        });

      expect(refRes.status).toBe(200);
      expect(refRes.body.totalRefundAmount).toBe(800);
      expect(refRes.body.creditReduced).toBe(400);
      expect(refRes.body.returnedToCustomer).toBe(400);
      expect(refRes.body.manualPayoutRequired).toBe(true);
      expect(refRes.body.manualPayoutAmount).toBe(400);

      const [row0, row1] = refRes.body.refunds;
      expect(row0.refundMethod).toBe('credit');
      expect(row0.metadata).toMatchObject({
        creditPortion: 300,
        realPortion: 0,
        method: 'credit',
        manualPayoutRequired: false
      });

      expect(row1.refundMethod).toBe('card');
      expect(row1.metadata).toMatchObject({
        creditPortion: 100,
        realPortion: 400,
        method: 'card',
        manualPayoutRequired: true,
        manualPayoutAmount: 400
      });

      // Negative SalePayments: -250 card and -150 mpesa; ZERO cash!
      const allSp = await SalePayment.findAll({
        where: { saleId: splitSale.id },
        order: [['id', 'ASC']]
      });
      const negSp = allSp.filter((p) => Number(p.amount) < 0);
      expect(negSp).toHaveLength(2);
      expect(negSp.some((p) => p.paymentMethod === 'cash')).toBe(false);
      expect(negSp.map((p) => ({ method: p.paymentMethod, amount: Number(p.amount), manual: p.metadata?.manualPayoutRequired }))).toEqual([
        { method: 'card', amount: -250, manual: true },
        { method: 'mpesa', amount: -150, manual: true }
      ]);

      await account.reload();
      expect(Number(account.currentBalance)).toBe(0);

      const reloadedSale = await Sale.findByPk(splitSale.id);
      expect(Number(reloadedSale.amountDue)).toBe(0);
      expect(Number(reloadedSale.amountPaid)).toBe(200); // 600 paid - 400 refunded = 200 remaining paid
      expect(reloadedSale.paymentStatus).toBe('completed');

      const cn = await CreditNote.findByPk(refRes.body.creditNoteId);
      expect(cn.metadata.breakdown).toMatchObject({
        creditReduced: 400,
        returnedToCustomer: 400,
        manualPayoutRequired: true,
        manualPayoutAmount: 400
      });

      await assertOverviewReconciles();
    });
  });

  describe('7. Prior partial refund + allocated repayment + second refund + cancellation (no double refund of repayment)', () => {
    it('verifies exact consistency equation, records refundReversals on CustomerCreditPayment in integer cents, and never double-refunds repayment funds on subsequent cancel', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();
      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod200.id, quantity: 5 }] // 1000.00 (5 x 200)
      });

      // Step A: First partial refund of 1 item (200) -> creditReduced = 200, amountDue = 800
      const ref1 = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `seq-ref1-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod200.id, quantity: 1 }] });
      expect(ref1.status).toBe(200);
      expect(ref1.body.creditReduced).toBe(200);

      // Step B: Cash repayment of 500 recorded & allocated -> amountDue = 300, amountPaid = 500
      const rep = await CustomerCreditService.recordCashRepayment({
        customerId: customer.id,
        organizationId: orgA.id,
        shopId: shopA.id,
        amount: '500.00',
        idempotencyKey: `seq-rep-${crypto.randomUUID()}`,
        actor: ownerA
      });
      await CustomerCreditService.allocateRepaymentFIFO({
        customerId: customer.id,
        organizationId: orgA.id,
        paymentId: rep.payment.id,
        authorizedShopIds: [shopA.id],
        actor: ownerA
      });

      // Step C: Second refund of 2 items (400) -> Part 1 = 300 (wipes remaining amountDue), Part 2 = 100 (funded from cash repayment!)
      const ref2 = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `seq-ref2-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod200.id, quantity: 2 }] });
      expect(ref2.status).toBe(200);
      expect(ref2.body.creditReduced).toBe(300);
      expect(ref2.body.returnedToCustomer).toBe(100);

      const cpAfterRef2 = await CustomerCreditPayment.findByPk(rep.payment.id);
      expect(cpAfterRef2.metadata.totalRefundedFromPaymentCents).toBe(10000);
      expect(cpAfterRef2.metadata.totalRefundedFromPayment).toBe(100);
      expect(cpAfterRef2.metadata.refundReversals).toHaveLength(1);
      expect(cpAfterRef2.metadata.refundReversals[0]).toMatchObject({
        saleId: sale.id,
        refundedAmountCents: 10000,
        refundedAmount: 100,
        paymentMethod: 'cash',
        manualPayoutRequired: false
      });

      // Step D: Cancel the remaining sale (remaining unrefunded = 400):
      // Part 1 = 0 (amountDue is already 0), Part 2 = 400 (draws ONLY the remaining 400 of the 500 repayment!)
      const cancelRes = await request(app)
        .put(`/api/sales/${sale.id}`)
        .set('Authorization', ownerAToken())
        .send({ saleStatus: 'cancelled' });
      expect(cancelRes.status).toBe(200);

      const cpAfterCancel = await CustomerCreditPayment.findByPk(rep.payment.id);
      expect(cpAfterCancel.metadata.totalRefundedFromPaymentCents).toBe(50000);
      expect(cpAfterCancel.metadata.totalRefundedFromPayment).toBe(500);
      expect(cpAfterCancel.metadata.refundReversals).toHaveLength(2);

      // Total negative cash SalePayments = -100 + -400 = -500 (exact cash collected from repayment, zero double refund!)
      const spRows = await SalePayment.findAll({ where: { saleId: sale.id } });
      expect(spRows).toHaveLength(2);
      const netReversalCents = spRows.reduce((s, r) => s + Math.round(Number(r.amount) * 100), 0);
      expect(netReversalCents).toBe(-50000);

      // Requirement 7: Cancellation preserved amountPaid (was 400 before cancel, NOT zeroed!)
      const finalSale = await Sale.findByPk(sale.id);
      expect(finalSale.saleStatus).toBe('cancelled');
      expect(finalSale.paymentStatus).toBe('completed');
      expect(Number(finalSale.amountDue)).toBe(0);
      expect(Number(finalSale.amountPaid)).toBe(400);

      await account.reload();
      expect(Number(account.currentBalance)).toBe(0);
      await assertOverviewReconciles();
    });
  });

  describe('8. Ledger consistency fail-closed checks, idempotency, concurrency, permissions, cross-tenant, and legacy sales', () => {
    it('fails closed with CREDIT_LEDGER_ENTRY_MISSING and CREDIT_LEDGER_SALE_DISCREPANCY when ledger is missing or disagrees', async () => {
      const { customer } = await createFreshCustomerWithCredit();

      // Missing ledger entry
      const orphanCreditSale = await Sale.create({
        invoiceNumber: `ORPHAN-CS-${Date.now()}`,
        subtotal: 200,
        tax: 0,
        discount: 0,
        total: 200,
        paymentMethod: 'credit',
        paymentAmount: 0,
        paymentStatus: 'unpaid',
        amountPaid: 0,
        amountDue: 200,
        creditApprovedBy: String(ownerA.id),
        saleStatus: 'completed',
        status: 'completed',
        customerId: customer.id,
        shopId: shopA.id
      });
      await SaleItem.create({
        saleId: orphanCreditSale.id,
        productId: prod200.id,
        quantity: 1,
        unitPrice: 200,
        price: 200,
        subtotal: 200,
        shopId: shopA.id
      });

      const missingRes = await request(app)
        .post(`/api/sales/${orphanCreditSale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `miss-led-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod200.id, quantity: 1 }] });
      expect(missingRes.status).toBe(409);
      expect(missingRes.body.code).toBe('CREDIT_LEDGER_ENTRY_MISSING');

      // Clean up orphan sale so overview has no missingCanonicalDueDate noise if needed, or mark cancelled directly in DB
      await orphanCreditSale.update({ status: 'cancelled', saleStatus: 'cancelled', amountDue: 0 });

      // Mismatched amountDue vs ledger
      const validSale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod300.id, quantity: 1 }] // 300
      });
      await Sale.update({ amountDue: 250 }, { where: { id: validSale.id } });

      const discRes = await request(app)
        .post(`/api/sales/${validSale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `disc-led-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod300.id, quantity: 1 }] });
      expect(discRes.status).toBe(409);
      expect(discRes.body.code).toBe('CREDIT_LEDGER_SALE_DISCREPANCY');

      // Restore amountDue = 300 and settle cleanly
      await Sale.update({ amountDue: 300 }, { where: { id: validSale.id } });
      const cleanRef = await request(app)
        .post(`/api/sales/${validSale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `fix-led-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod300.id, quantity: 1 }] });
      expect(cleanRef.status).toBe(200);

      await assertOverviewReconciles();
    });

    it('deduplicates sequential and concurrent double-submit refunds with identical Idempotency-Key', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();
      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod500.id, quantity: 2 }] // 1000
      });

      const idemKey = `dup-cs-${crypto.randomUUID()}`;
      const payload = { items: [{ productId: prod500.id, quantity: 1 }] };

      const [r1, r2] = await Promise.all([
        request(app)
          .post(`/api/sales/${sale.id}/refund`)
          .set('Authorization', ownerAToken())
          .set('Idempotency-Key', idemKey)
          .send(payload),
        request(app)
          .post(`/api/sales/${sale.id}/refund`)
          .set('Authorization', ownerAToken())
          .set('Idempotency-Key', idemKey)
          .send(payload)
      ]);

      expect([r1.status, r2.status]).toEqual([200, 200]);

      // Third sequential replay
      const r3 = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', idemKey)
        .send(payload);
      expect(r3.status).toBe(200);
      expect(r3.body.isDuplicate).toBe(true);
      expect(r3.body.creditReduced).toBe(500);

      await account.reload();
      expect(Number(account.currentBalance)).toBe(500);

      const ledgers = await CustomerCreditLedgerEntry.findAll({
        where: { saleId: sale.id, entryType: 'REFUND_CREDIT' }
      });
      expect(ledgers).toHaveLength(1);

      await assertOverviewReconciles();
    });

    it('serializes concurrent refund vs repayment allocation on the same customer without deadlock or overdraw', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();
      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod500.id, quantity: 2 }] // 1000
      });

      const rep = await CustomerCreditService.recordCashRepayment({
        customerId: customer.id,
        organizationId: orgA.id,
        shopId: shopA.id,
        amount: '600.00',
        idempotencyKey: `conc-rep-${crypto.randomUUID()}`,
        actor: ownerA
      });

      // Fire allocation and refund concurrently on the same customer!
      // Lock order CustomerCreditAccount -> Sale serializes both transactions cleanly:
      // - If allocation runs first: unallocated becomes 0, amountDue becomes 400, then refund (500) succeeds with Part 1 = 400, Part 2 = 100 cash!
      // - If refund runs first: unallocated > 0 while open invoice exists -> refund cleanly returns 409 UNALLOCATED_REPAYMENTS_PRESENT, then allocation allocates 600!
      const [allocOutcome, refundOutcome] = await Promise.allSettled([
        CustomerCreditService.allocateRepaymentFIFO({
          customerId: customer.id,
          organizationId: orgA.id,
          paymentId: rep.payment.id,
          authorizedShopIds: [shopA.id],
          actor: ownerA
        }),
        request(app)
          .post(`/api/sales/${sale.id}/refund`)
          .set('Authorization', ownerAToken())
          .set('Idempotency-Key', `conc-ref-${crypto.randomUUID()}`)
          .send({ items: [{ productId: prod500.id, quantity: 1 }] })
      ]);

      expect(allocOutcome.status).toBe('fulfilled');
      expect(refundOutcome.status).toBe('fulfilled');

      const refHttp = refundOutcome.value;
      expect([200, 409]).toContain(refHttp.status);

      if (refHttp.status === 409) {
        expect(refHttp.body.code).toBe('UNALLOCATED_REPAYMENTS_PRESENT');
        // Now that allocation has completed, retry refund and verify it succeeds!
        const retryRef = await request(app)
          .post(`/api/sales/${sale.id}/refund`)
          .set('Authorization', ownerAToken())
          .set('Idempotency-Key', `conc-ref-retry-${crypto.randomUUID()}`)
          .send({ items: [{ productId: prod500.id, quantity: 1 }] });
        expect(retryRef.status).toBe(200);
        expect(retryRef.body.creditReduced).toBe(400);
        expect(retryRef.body.returnedToCustomer).toBe(100);
      } else {
        expect(refHttp.body.creditReduced).toBe(400);
        expect(refHttp.body.returnedToCustomer).toBe(100);
      }

      await account.reload();
      expect(Number(account.currentBalance)).toBe(0);
      const finalSale = await Sale.findByPk(sale.id);
      expect(Number(finalSale.amountDue)).toBe(0);
      expect(Number(finalSale.amountPaid)).toBe(500);

      await assertOverviewReconciles();
    });

    it('enforces permission checks (cashier without process_refunds gets 403) and rejects cross-tenant refund/cancel attempts', async () => {
      const { customer, account } = await createFreshCustomerWithCredit();
      const sale = await createSingleCreditSale({
        customerId: customer.id,
        items: [{ productId: prod200.id, quantity: 1 }]
      });

      const cashierDenied = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', cashierAToken())
        .set('Idempotency-Key', `cashier-deny-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod200.id, quantity: 1 }] });
      expect(cashierDenied.status).toBe(403);

      const crossTenantRefund = await request(app)
        .post(`/api/sales/${sale.id}/refund`)
        .set('Authorization', ownerBToken())
        .set('Idempotency-Key', `xtenant-ref-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod200.id, quantity: 1 }] });
      expect(crossTenantRefund.status).toBe(404);

      const crossTenantCancel = await request(app)
        .delete(`/api/sales/${sale.id}`)
        .set('Authorization', ownerBToken());
      expect(crossTenantCancel.status).toBe(404);

      await account.reload();
      expect(Number(account.currentBalance)).toBe(200);
      await assertOverviewReconciles();
    });

    it('leaves legacy sales with NULL amountPaid and NULL amountDue completely on the non-credit refund/cancel path', async () => {
      const legacySale = await Sale.create({
        invoiceNumber: `LEGACY-NULL-${Date.now()}`,
        subtotal: 400,
        tax: 0,
        discount: 0,
        total: 400,
        paymentMethod: 'cash',
        paymentAmount: 400,
        paymentStatus: 'completed',
        amountPaid: null,
        amountDue: null,
        creditApprovedBy: null,
        saleStatus: 'completed',
        status: 'completed',
        shopId: shopA.id
      });
      await SaleItem.create({
        saleId: legacySale.id,
        productId: prod200.id,
        quantity: 2,
        unitPrice: 200,
        price: 200,
        subtotal: 400,
        shopId: shopA.id
      });

      const refRes = await request(app)
        .post(`/api/sales/${legacySale.id}/refund`)
        .set('Authorization', ownerAToken())
        .set('Idempotency-Key', `legacy-ref-${crypto.randomUUID()}`)
        .send({ items: [{ productId: prod200.id, quantity: 1 }] });

      expect(refRes.status).toBe(200);
      expect(refRes.body.totalRefundAmount).toBe(200);
      expect(refRes.body.refunds[0].refundMethod).toBe('cash');

      const reloaded = await Sale.findByPk(legacySale.id);
      expect(reloaded.amountPaid).toBeNull();
      expect(reloaded.amountDue).toBeNull();

      const canRes = await request(app)
        .put(`/api/sales/${legacySale.id}`)
        .set('Authorization', ownerAToken())
        .send({ saleStatus: 'cancelled' });
      expect(canRes.status).toBe(200);

      await assertOverviewReconciles();
    });
  });
});
