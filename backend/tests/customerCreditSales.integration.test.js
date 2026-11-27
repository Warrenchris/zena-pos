'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const {
  User,
  Employee,
  Shop,
  Organization,
  OrganizationMembership,
  ShopAccess,
  Customer,
  Plan,
  Subscription,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerCreditPayment,
  CustomerCreditPaymentAllocation,
  MpesaIncomingPayment,
  SystemSettings,
  Sale
} = require('../src/models');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const { invalidateOrgEntitlements } = require('../src/services/entitlementService');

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

describe('Gate 1: Customer Credit Sales Query & Endpoint Integration Tests', () => {
  let orgA, orgB;
  let shopA1, shopA2, shopB1;
  let ownerA, managerA1, cashierA1, managerB1, orgAdminA;
  let customerA1, customerA2, customerB1;
  let accountA1;
  let planEnterprise;
  let sale1Unpaid, sale2PartiallyPaid, sale3Completed, sale4LegacyNull, sale5Cancelled, sale6OtherShop;
  let saleSettledSplitCredit, saleCashCompleted, saleCardCompleted, saleNonCreditSplit, saleFailedFulfillment;
  let sale12MalformedSplitWithDueDate, sale13MalformedCashWithDueDate, sale14MalformedSingleCreditWithoutApproval;

  beforeAll(async () => {
    await sequelize.authenticate();

    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

    // 1. Subscription Plan
    [planEnterprise] = await Plan.findOrCreate({
      where: { code: 'enterprise_credit_sales_test' },
      defaults: {
        name: 'Enterprise Credit Sales Test',
        code: 'enterprise_credit_sales_test',
        price: 9999,
        interval: 'monthly',
        maxUsers: 1000,
        maxShops: 100,
        features: { all: true, customers: true, credit: true }
      }
    });

    // 2. Organizations
    orgA = await Organization.create({
      name: `Org A Sales ${ts}`,
      slug: `org-a-sales-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    orgB = await Organization.create({
      name: `Org B Sales ${ts}`,
      slug: `org-b-sales-${ts}`,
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

    // 3. Shops
    shopA1 = await Shop.create({
      name: `Shop A1 ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      currency: 'KES'
    });

    shopA2 = await Shop.create({
      name: `Shop A2 ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      currency: 'KES'
    });

    shopB1 = await Shop.create({
      name: `Shop B1 ${ts}`,
      organizationId: orgB.id,
      status: 'active',
      currency: 'KES'
    });

    // 4. Users, Employees, OrganizationMemberships & ShopAccess
    ownerA = await User.create({
      name: `Owner A ${ts}`,
      email: `owner.a.${ts}@example.com`,
      password: 'HashedPassword123!',
      role: 'admin',
      shopId: shopA1.id,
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

    managerA1 = await Employee.create({
      firstName: 'Manager',
      lastName: `A1 ${ts}`,
      email: `mgr.a1.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 50000,
      position: 'manager',
      status: 'active',
      shopId: shopA1.id,
      organizationId: orgA.id,
      isActive: true,
      authzVersion: 1
    });

    const memMgrA1 = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: managerA1.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memMgrA1.id,
      shopId: shopA1.id,
      role: 'manager'
    });

    cashierA1 = await Employee.create({
      firstName: 'Cashier',
      lastName: `A1 ${ts}`,
      email: `csh.a1.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 25000,
      position: 'cashier',
      status: 'active',
      shopId: shopA1.id,
      organizationId: orgA.id,
      isActive: true,
      authzVersion: 1
    });

    const memCashierA1 = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: cashierA1.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memCashierA1.id,
      shopId: shopA1.id,
      role: 'cashier'
    });

    managerB1 = await Employee.create({
      firstName: 'Manager',
      lastName: `B1 ${ts}`,
      email: `mgr.b1.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 50000,
      position: 'manager',
      status: 'active',
      shopId: shopB1.id,
      organizationId: orgB.id,
      isActive: true,
      authzVersion: 1
    });

    const memMgrB1 = await OrganizationMembership.create({
      organizationId: orgB.id,
      employeeId: managerB1.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memMgrB1.id,
      shopId: shopB1.id,
      role: 'manager'
    });

    orgAdminA = await Employee.create({
      firstName: 'OrgAdmin',
      lastName: `A1 ${ts}`,
      email: `orgadmin.a1.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 60000,
      position: 'admin',
      status: 'active',
      shopId: shopA1.id,
      organizationId: orgA.id,
      isActive: true,
      authzVersion: 1
    });

    const memAdminA = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: orgAdminA.id,
      orgRole: 'admin',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memAdminA.id,
      shopId: shopA1.id,
      role: 'admin'
    });

    await ensureOrgRolePermissionsSeeded(orgA.id);
    await ensureOrgRolePermissionsSeeded(orgB.id);

    // 5. Customers
    customerA1 = await Customer.create({
      name: `Grace Muthoni ${ts}`,
      email: `grace.${ts}@example.com`,
      phone: '+254711000001',
      organizationId: orgA.id,
      shopId: shopA1.id,
      active: true
    });

    customerA2 = await Customer.create({
      name: `Empty Customer ${ts}`,
      email: `empty.${ts}@example.com`,
      phone: '+254711000002',
      organizationId: orgA.id,
      shopId: shopA1.id,
      active: true
    });

    customerB1 = await Customer.create({
      name: `David Omondi ${ts}`,
      email: `david.${ts}@example.com`,
      phone: '+254722000001',
      organizationId: orgB.id,
      shopId: shopB1.id,
      active: true
    });

    // 6. Credit Account for customerA1
    accountA1 = await CustomerCreditAccount.create({
      organizationId: orgA.id,
      customerId: customerA1.id,
      originatingShopId: shopA1.id,
      creditLimit: 50000.00,
      currentBalance: 2000.00,
      status: 'active',
      paymentTermsDays: 30
    });

    // 7. Seed Sales for customerA1
    // Sale 1: Open Unpaid Credit Sale (Shop A1)
    sale1Unpaid = await Sale.create({
      invoiceNumber: `INV-CR-1-${ts}`,
      receiptNumber: `R-CR1-${ts.slice(0, 4)}-000001`,
      total: 1000.00,
      amountPaid: 0.00,
      amountDue: 1000.00,
      paymentMethod: 'credit',
      paymentAmount: 0.00,
      paymentStatus: 'unpaid',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: new Date(Date.now() + 15 * 86400000),
      creditApprovedBy: String(managerA1.id),
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 3600000)
    });

    // Sale 2: Open Partially Paid Credit Sale (Shop A1)
    sale2PartiallyPaid = await Sale.create({
      invoiceNumber: `INV-CR-2-${ts}`,
      receiptNumber: `R-CR2-${ts.slice(0, 4)}-000002`,
      total: 800.00,
      amountPaid: 300.00,
      amountDue: 500.00,
      paymentMethod: 'split',
      paymentAmount: 300.00,
      paymentStatus: 'partially_paid',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: new Date(Date.now() + 10 * 86400000),
      creditApprovedBy: String(managerA1.id),
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 7200000)
    });

    // Sale 3: Settled/Completed Sale (amountDue = 0)
    sale3Completed = await Sale.create({
      invoiceNumber: `INV-CR-3-${ts}`,
      receiptNumber: `R-CR3-${ts.slice(0, 4)}-000003`,
      total: 500.00,
      amountPaid: 500.00,
      amountDue: 0.00,
      paymentMethod: 'credit',
      paymentAmount: 500.00,
      paymentStatus: 'completed',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: new Date(Date.now() - 5 * 86400000),
      creditApprovedBy: String(managerA1.id),
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 86400000)
    });

    // Sale 4: Historical Cash Sale (amountDue IS NULL - MUST NEVER BE RETURNED AS CREDIT)
    sale4LegacyNull = await Sale.create({
      invoiceNumber: `INV-LEGACY-${ts}`,
      receiptNumber: `R-LEG-${ts.slice(0, 4)}-000004`,
      total: 2500.00,
      amountPaid: null,
      amountDue: null,
      paymentMethod: 'cash',
      paymentAmount: 2500.00,
      paymentStatus: 'completed',
      saleStatus: 'completed',
      status: 'completed',
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 100000000)
    });

    // Sale 5: Cancelled Credit Sale (MUST BE EXCLUDED)
    sale5Cancelled = await Sale.create({
      invoiceNumber: `INV-CANCELLED-${ts}`,
      receiptNumber: `R-CNC-${ts.slice(0, 4)}-000005`,
      total: 1200.00,
      amountPaid: 0.00,
      amountDue: 1200.00,
      paymentMethod: 'credit',
      paymentAmount: 0.00,
      paymentStatus: 'unpaid',
      saleStatus: 'cancelled',
      status: 'cancelled',
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 5000000)
    });

    // Sale 6: Open Credit Sale at Branch A2 (multi-branch org-wide test)
    sale6OtherShop = await Sale.create({
      invoiceNumber: `INV-CR-6-${ts}`,
      receiptNumber: `R-CR6-${ts.slice(0, 4)}-000006`,
      total: 700.00,
      amountPaid: 200.00,
      amountDue: 500.00,
      paymentMethod: 'split',
      paymentAmount: 200.00,
      paymentStatus: 'partially_paid',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: new Date(Date.now() + 20 * 86400000),
      creditApprovedBy: String(managerA1.id),
      customerId: customerA1.id,
      shopId: shopA2.id,
      cashierName: 'Cashier A2',
      createdAt: new Date(Date.now() - 1800000)
    });

    // Sale 7: Fully settled split-credit sale (amountDue = 0, creditApprovedBy non-null, creditDueDate non-null)
    saleSettledSplitCredit = await Sale.create({
      invoiceNumber: `INV-CR-7-SETTLED-${ts}`,
      receiptNumber: `R-CR7-${ts.slice(0, 4)}-000007`,
      total: 600.00,
      amountPaid: 600.00,
      amountDue: 0.00,
      paymentMethod: 'split',
      paymentAmount: 600.00,
      paymentStatus: 'completed',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: new Date(Date.now() - 86400000),
      creditApprovedBy: String(managerA1.id),
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 4000000)
    });

    // Sale 8: Ordinary completed cash sale (MUST BE EXCLUDED)
    saleCashCompleted = await Sale.create({
      invoiceNumber: `INV-CASH-8-${ts}`,
      receiptNumber: `R-CSH8-${ts.slice(0, 4)}-000008`,
      total: 300.00,
      amountPaid: 300.00,
      amountDue: 0.00,
      paymentMethod: 'cash',
      paymentAmount: 300.00,
      paymentStatus: 'completed',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: null,
      creditApprovedBy: null,
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 6000000)
    });

    // Sale 9: Ordinary completed card sale (MUST BE EXCLUDED)
    saleCardCompleted = await Sale.create({
      invoiceNumber: `INV-CARD-9-${ts}`,
      receiptNumber: `R-CRD9-${ts.slice(0, 4)}-000009`,
      total: 400.00,
      amountPaid: 400.00,
      amountDue: 0.00,
      paymentMethod: 'card',
      paymentAmount: 400.00,
      paymentStatus: 'completed',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: null,
      creditApprovedBy: null,
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 7000000)
    });

    // Sale 10: Ordinary non-credit split sale (e.g. cash + mpesa, MUST BE EXCLUDED)
    saleNonCreditSplit = await Sale.create({
      invoiceNumber: `INV-SPLIT-10-${ts}`,
      receiptNumber: `R-SPL10-${ts.slice(0, 4)}-000010`,
      total: 450.00,
      amountPaid: 450.00,
      amountDue: 0.00,
      paymentMethod: 'split',
      paymentAmount: 450.00,
      paymentStatus: 'completed',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: null,
      creditApprovedBy: null,
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 8000000)
    });

    // Sale 11: Failed fulfillment credit sale (MUST BE EXCLUDED from BOTH list AND summary)
    saleFailedFulfillment = await Sale.create({
      invoiceNumber: `INV-FAILED-FULFILL-11-${ts}`,
      receiptNumber: `R-FFF11-${ts.slice(0, 4)}-000011`,
      total: 350.00,
      amountPaid: 0.00,
      amountDue: 350.00,
      paymentMethod: 'credit',
      paymentAmount: 0.00,
      paymentStatus: 'unpaid',
      saleStatus: 'completed',
      status: 'completed',
      fulfillmentStatus: 'failed',
      creditDueDate: new Date(Date.now() + 5 * 86400000),
      creditApprovedBy: String(managerA1.id),
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 9000000)
    });

    // Sale 12: Malformed ordinary split sale with creditDueDate set but creditApprovedBy: null
    // (MUST BE STRICTLY EXCLUDED from credit sales because creditDueDate alone cannot establish credit sale)
    sale12MalformedSplitWithDueDate = await Sale.create({
      invoiceNumber: `INV-MALFORMED-SPLIT-12-${ts}`,
      receiptNumber: `R-MSPL12-${ts.slice(0, 4)}-000012`,
      total: 420.00,
      amountPaid: 200.00,
      amountDue: 220.00,
      paymentMethod: 'split',
      paymentAmount: 200.00,
      paymentStatus: 'partially_paid',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: new Date(Date.now() + 7 * 86400000), // Has due date!
      creditApprovedBy: null, // But NO credit approval!
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 9500000)
    });

    // Sale 13: Ordinary cash sale with stray creditDueDate set
    // (MUST BE STRICTLY EXCLUDED from credit sales)
    sale13MalformedCashWithDueDate = await Sale.create({
      invoiceNumber: `INV-MALFORMED-CASH-13-${ts}`,
      receiptNumber: `R-MCASH13-${ts.slice(0, 4)}-000013`,
      total: 310.00,
      amountPaid: 100.00,
      amountDue: 210.00,
      paymentMethod: 'cash',
      paymentAmount: 100.00,
      paymentStatus: 'partially_paid',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: new Date(Date.now() + 14 * 86400000),
      creditApprovedBy: null,
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 9800000)
    });

    // Sale 14: Malformed single-payment credit marker without required approval attribution.
    sale14MalformedSingleCreditWithoutApproval = await Sale.create({
      invoiceNumber: `INV-MALFORMED-CREDIT-14-${ts}`,
      receiptNumber: `R-MCR14-${ts.slice(0, 4)}-000014`,
      total: 125.00,
      amountPaid: 0.00,
      amountDue: 125.00,
      paymentMethod: 'credit',
      paymentAmount: 0.00,
      paymentStatus: 'unpaid',
      saleStatus: 'completed',
      status: 'completed',
      creditDueDate: new Date(Date.now() + 14 * 86400000),
      creditApprovedBy: null,
      customerId: customerA1.id,
      shopId: shopA1.id,
      cashierName: 'Cashier A1',
      createdAt: new Date(Date.now() - 9900000)
    });
  });

  afterAll(async () => {
    if (orgAdminA) {
      await OrganizationMembership.destroy({
        where: { employeeId: orgAdminA.id },
        force: true
      });
      await Employee.destroy({
        where: { id: orgAdminA.id },
        force: true
      });
    }
    if (ownerA) {
      await OrganizationMembership.destroy({
        where: { userId: ownerA.id },
        force: true
      });
      await User.destroy({
        where: { id: ownerA.id },
        force: true
      });
    }
    if (customerA1 && customerA2 && customerB1) {
      // Test-only teardown: remove repayment allocations and ledger rows through privileged SQL because
      // the application ORM deliberately prevents deletion of immutable financial audit records.
      const orgIds = [orgA?.id, orgB?.id].filter(Boolean);
      const accounts = await CustomerCreditAccount.findAll({
        where: { organizationId: orgIds },
        attributes: ['id', 'customerId'],
        raw: true
      });
      const accountIds = accounts.map(a => a.id);
      const customerIds = Array.from(new Set([
        customerA1.id,
        customerA2.id,
        customerB1.id,
        ...accounts.map(a => a.customerId).filter(Boolean)
      ]));
      if (accountIds.length > 0) {
        await sequelize.query(
          'DELETE FROM `CustomerCreditPaymentAllocations` WHERE `creditAccountId` IN (:accountIds)',
          { replacements: { accountIds } }
        );
        const repaymentPayments = await CustomerCreditPayment.findAll({
          where: { creditAccountId: accountIds },
          attributes: ['id'],
          raw: true
        });
        const paymentIds = repaymentPayments.map(payment => payment.id);
        if (paymentIds.length > 0) {
          await sequelize.query(
            'DELETE FROM `CustomerCreditLedgerEntries` WHERE `paymentId` IN (:paymentIds)',
            { replacements: { paymentIds } }
          );
          await MpesaIncomingPayment.destroy({
            where: { claimedByCreditPaymentId: paymentIds },
            force: true
          });
          await CustomerCreditPayment.destroy({
            where: { id: paymentIds },
            force: true
          });
        }
        await sequelize.query(
          'DELETE FROM `CustomerCreditLedgerEntries` WHERE `creditAccountId` IN (:accountIds)',
          { replacements: { accountIds } }
        );
      }
      await Sale.destroy({
        where: { customerId: customerIds },
        force: true
      });
      await CustomerCreditAccount.destroy({
        where: { id: accountIds },
        force: true
      });
      await Customer.destroy({
        where: { id: customerIds },
        force: true
      });
    }
  });

  describe('1. Authentication & Route Permissions', () => {
    it('should reject unauthenticated request with 401', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`);

      expect(res.status).toBe(401);
    });

    it('should allow manager with credit.view permission', async () => {
      const token = tokenFor({
        id: managerA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.sales)).toBe(true);
    });

    it('should allow cashier with credit.view permission', async () => {
      const token = tokenFor({
        id: cashierA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('should reject non-integer or invalid customer ID with 400', async () => {
      const token = tokenFor({
        id: managerA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      const res = await request(app)
        .get('/api/customers/invalid-id/credit-account/sales')
        .set('Authorization', token);

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/positive integer/i);
    });
  });

  describe('2. Multi-Tenant Isolation & Anti-Oracle Defense', () => {
    it('should reject cross-organization customer access with 404 (anti-oracle check)', async () => {
      // Manager in Org B attempts to query customer in Org A
      const token = tokenFor({
        id: managerB1.id,
        isEmployee: true,
        shopId: shopB1.id,
        authzVersion: 1
      });

      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(404);
      expect(res.body.code).toBe('CUSTOMER_NOT_FOUND');
    });

    it('should return 404 if customer does not exist', async () => {
      const token = tokenFor({
        id: managerA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      const res = await request(app)
        .get('/api/customers/9999999/credit-account/sales')
        .set('Authorization', token);

      expect(res.status).toBe(404);
      expect(res.body.code).toBe('CUSTOMER_NOT_FOUND');
    });
  });

  describe('3. Branch Authorization Scoping (Remediation A)', () => {
    let managerToken;
    let ownerToken;

    beforeAll(() => {
      managerToken = tokenFor({
        id: managerA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      ownerToken = tokenFor({
        id: ownerA.id,
        isEmployee: false,
        shopId: shopA1.id,
        authzVersion: 1
      });
    });

    it('branch manager authorized for Shop A cannot see Shop B credit invoices', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', managerToken);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);

      // Must include Shop A1 sales
      expect(saleIds).toContain(sale1Unpaid.id);
      expect(saleIds).toContain(sale2PartiallyPaid.id);

      // Must strictly EXCLUDE Shop A2 sales
      expect(saleIds).not.toContain(sale6OtherShop.id);

      // Summary must aggregate ONLY Shop A1 sales (1000 + 500 = 1500)
      expect(res.body.summary.totalOutstanding).toBe(1500.00);
      expect(res.body.summary.totalSalesCount).toBe(2);
    });

    it('branch manager cannot expose Shop B invoices through pagination or status filters', async () => {
      const resAll = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all&page=1&limit=50`)
        .set('Authorization', managerToken);

      expect(resAll.status).toBe(200);
      const saleIds = resAll.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(sale6OtherShop.id);
    });

    it('branch manager cannot expose Shop B invoices by passing unauthorized shopId parameter', async () => {
      // Attempting to query Shop A2 with manager A1's token
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?shopId=${shopA2.id}`)
        .set('Authorization', managerToken);

      // Blocked by authorization middleware (403) or filtered to empty set
      if (res.status === 200) {
        expect(res.body.sales).toEqual([]);
        expect(res.body.summary.totalOutstanding).toBe(0);
      } else {
        expect(res.status).toBe(403);
      }
    });

    it('organization-wide administrator can see all invoices within authorized organization scope', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', ownerToken);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);

      // Owner sees open invoices across all organization branches: Shop A1 and Shop A2
      expect(saleIds).toContain(sale1Unpaid.id);
      expect(saleIds).toContain(sale2PartiallyPaid.id);
      expect(saleIds).toContain(sale6OtherShop.id);

      // Summary reflects full organization scope: 1000 + 500 + 500 = 2000
      expect(res.body.summary.totalOutstanding).toBe(2000.00);
      expect(res.body.summary.totalSalesCount).toBe(3);
    });

    it('shared organization-wide credit account balance remains organization-wide', async () => {
      // Calling account overview as branch manager returns full organization-wide balance
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', managerToken);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(parseFloat(res.body.account.currentBalance)).toBe(2000.00);
      // Org-wide count includes the valid Shop A1 and Shop A2 invoices only.
      expect(res.body.account.outstandingSaleCount).toBe(3);
    });

    it('org_admin with branch access to Shop A cannot see Shop B invoices (no universal bypass)', async () => {
      const adminToken = tokenFor({
        id: orgAdminA.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', adminToken);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);

      // Must include Shop A1 sales
      expect(saleIds).toContain(sale1Unpaid.id);
      expect(saleIds).toContain(sale2PartiallyPaid.id);

      // Must strictly EXCLUDE Shop A2 sales (org_admin has no universal cross-branch bypass)
      expect(saleIds).not.toContain(sale6OtherShop.id);
      expect(res.body.summary.isOrgWide).toBe(false);
    });

    it('returns summary.isOrgWide === true for organization owner', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', ownerToken);

      expect(res.status).toBe(200);
      expect(res.body.summary.isOrgWide).toBe(true);
    });

    it('returns summary.isOrgWide === false for branch-scoped manager', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', managerToken);

      expect(res.status).toBe(200);
      expect(res.body.summary.isOrgWide).toBe(false);
    });
  });

  describe('4. Reliable Credit-Sale Identification (Remediation B)', () => {
    let token;

    beforeAll(() => {
      token = tokenFor({
        id: managerA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });
    });

    it('includes open single-payment credit sale', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).toContain(sale1Unpaid.id);
    });

    it('includes partially paid split-credit sale', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).toContain(sale2PartiallyPaid.id);
    });

    it('includes fully settled split-credit sale in appropriate credit-sales view', async () => {
      // Excluded from default outstanding view
      const resOutstanding = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      const outstandingIds = resOutstanding.body.sales.map(s => s.id);
      expect(outstandingIds).not.toContain(saleSettledSplitCredit.id);

      // Included in completed view
      const resCompleted = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=completed`)
        .set('Authorization', token);

      const completedIds = resCompleted.body.sales.map(s => s.id);
      expect(completedIds).toContain(saleSettledSplitCredit.id);

      // Included in all view
      const resAll = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      const allIds = resAll.body.sales.map(s => s.id);
      expect(allIds).toContain(saleSettledSplitCredit.id);
    });

    it('strictly excludes ordinary completed cash sale', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(saleCashCompleted.id);
    });

    it('strictly excludes ordinary completed card sale', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(saleCardCompleted.id);
    });

    it('strictly excludes ordinary non-credit split sale', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(saleNonCreditSplit.id);
    });

    it('strictly excludes historical sales where amountDue is NULL (Historical NULL rule)', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(sale4LegacyNull.id);
      res.body.sales.forEach(sale => {
        expect(sale.amountDue).not.toBeNull();
        expect(sale.amountPaid).not.toBeNull();
      });
    });

    it('excludes cancelled sales', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(sale5Cancelled.id);
    });

    it('strictly excludes malformed split sale with due date but no credit approval', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(sale12MalformedSplitWithDueDate.id);
    });

    it('strictly excludes cash sale with stray creditDueDate', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(sale13MalformedCashWithDueDate.id);
    });

    it('strictly excludes single-payment credit sale without approval attribution', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?status=all`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);
      expect(saleIds).not.toContain(sale14MalformedSingleCreditWithoutApproval.id);
      expect(saleIds).toContain(sale1Unpaid.id);
      expect(saleIds).toContain(sale2PartiallyPaid.id);
    });
  });

  describe('5. Query & Summary Eligibility Alignment (Remediation C)', () => {
    let token;

    beforeAll(() => {
      token = tokenFor({
        id: managerA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });
    });

    it('failed-fulfillment sales are excluded consistently from BOTH list and summary', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const saleIds = res.body.sales.map(s => s.id);

      // Excluded from list rows
      expect(saleIds).not.toContain(saleFailedFulfillment.id);

      // Excluded from totalOutstanding summary calculation (should remain 1500, not 1850)
      expect(res.body.summary.totalOutstanding).toBe(1500.00);
      expect(res.body.summary.totalSalesCount).toBe(2);
    });

    it('list rows, counts, and aggregate totals use identical eligibility criteria', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const sales = res.body.sales;
      const sumAmountDue = sales.reduce((sum, s) => sum + s.amountDue, 0);

      expect(sales.length).toBe(res.body.summary.totalSalesCount);
      expect(sumAmountDue).toBe(res.body.summary.totalOutstanding);
      expect(res.body.pagination.total).toBe(res.body.summary.totalSalesCount);
    });

    it('pagination does not change aggregate totals', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?page=1&limit=1`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      expect(res.body.sales.length).toBe(1);
      expect(res.body.pagination.total).toBe(2);
      expect(res.body.pagination.page).toBe(1);
      expect(res.body.pagination.limit).toBe(1);

      // Aggregates remain unchanged despite limit=1
      expect(res.body.summary.totalOutstanding).toBe(1500.00);
      expect(res.body.summary.totalSalesCount).toBe(2);
    });
  });

  describe('6. Pagination, Sorting & Formatting', () => {
    let token;

    beforeAll(() => {
      token = tokenFor({
        id: managerA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });
    });

    it('should paginate results correctly with page and limit parameters', async () => {
      const resPage1 = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?page=1&limit=1`)
        .set('Authorization', token);

      expect(resPage1.status).toBe(200);
      expect(resPage1.body.sales.length).toBe(1);
      expect(resPage1.body.pagination.page).toBe(1);
      expect(resPage1.body.pagination.limit).toBe(1);
      expect(resPage1.body.pagination.total).toBe(2);
      expect(resPage1.body.pagination.totalPages).toBe(2);

      const resPage2 = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales?page=2&limit=1`)
        .set('Authorization', token);

      expect(resPage2.status).toBe(200);
      expect(resPage2.body.sales.length).toBe(1);
      expect(resPage2.body.pagination.page).toBe(2);

      // Verify no overlap between page 1 and page 2
      const page1Ids = resPage1.body.sales.map(s => s.id);
      const page2Ids = resPage2.body.sales.map(s => s.id);
      page1Ids.forEach(id => {
        expect(page2Ids).not.toContain(id);
      });
    });

    it('should sort deterministically by createdAt DESC by default', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const sales = res.body.sales;
      for (let i = 0; i < sales.length - 1; i++) {
        const dateA = new Date(sales[i].createdAt).getTime();
        const dateB = new Date(sales[i + 1].createdAt).getTime();
        expect(dateA).toBeGreaterThanOrEqual(dateB);
      }
    });

    it('should format sale fields cleanly with shop details and numeric amounts', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      const firstSale = res.body.sales[0];
      expect(firstSale).toHaveProperty('id');
      expect(firstSale).toHaveProperty('invoiceNumber');
      expect(firstSale).toHaveProperty('receiptNumber');
      expect(firstSale).toHaveProperty('total');
      expect(typeof firstSale.total).toBe('number');
      expect(typeof firstSale.amountPaid).toBe('number');
      expect(typeof firstSale.amountDue).toBe('number');
      expect(firstSale).toHaveProperty('paymentStatus');
      expect(firstSale).toHaveProperty('creditDueDate');
      expect(firstSale).toHaveProperty('shop');
      expect(firstSale.shop).toHaveProperty('id');
      expect(firstSale.shop).toHaveProperty('name');
    });

    it('should return empty sales array for customer with zero credit sales', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA2.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);
      expect(res.body.sales).toEqual([]);
      expect(res.body.pagination.total).toBe(0);
      expect(res.body.summary.totalOutstanding).toBe(0);
      expect(res.body.summary.totalSalesCount).toBe(0);
    });
  });

  describe('7. Read-Only Protection & Zero Side Effects', () => {
    it('should cause zero mutations to credit accounts, ledger entries, or sales', async () => {
      const token = tokenFor({
        id: managerA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      // Capture pre-query state
      const preAccount = await CustomerCreditAccount.findByPk(accountA1.id);
      const preLedgerCount = await CustomerCreditLedgerEntry.count({
        where: { customerId: customerA1.id }
      });
      const preSale1 = await Sale.findByPk(sale1Unpaid.id);

      // Execute query
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/sales`)
        .set('Authorization', token);

      expect(res.status).toBe(200);

      // Verify post-query state
      const postAccount = await CustomerCreditAccount.findByPk(accountA1.id);
      const postLedgerCount = await CustomerCreditLedgerEntry.count({
        where: { customerId: customerA1.id }
      });
      const postSale1 = await Sale.findByPk(sale1Unpaid.id);

      expect(Number(postAccount.currentBalance)).toBe(Number(preAccount.currentBalance));
      expect(Number(postAccount.creditLimit)).toBe(Number(preAccount.creditLimit));
      expect(postLedgerCount).toBe(preLedgerCount);
      expect(Number(postSale1.amountDue)).toBe(Number(preSale1.amountDue));
      expect(Number(postSale1.amountPaid)).toBe(Number(preSale1.amountPaid));
    });
  });

  describe('Gate 2: Cash Repayment Collection API', () => {
    const managerToken = () => tokenFor({
      id: managerA1.id,
      isEmployee: true,
      shopId: shopA1.id,
      authzVersion: 1
    });

    it('records cash repayment through the authorized branch and safely replays the same request', async () => {
      const ts = `g2_${Date.now()}`;
      const customerG2 = await Customer.create({
        name: `Customer G2 ${ts}`,
        email: `g2.${ts}@example.com`,
        phone: '+254711888881',
        organizationId: orgA.id,
        shopId: shopA1.id,
        active: true
      });
      const accountG2 = await CustomerCreditAccount.create({
        organizationId: orgA.id,
        customerId: customerG2.id,
        originatingShopId: shopA1.id,
        creditLimit: 50000.00,
        currentBalance: 1000.00,
        status: 'active',
        paymentTermsDays: 30
      });
      const g2Invoice = await Sale.create({
        invoiceNumber: `INV-G2-${ts}`,
        receiptNumber: `R-G2-${ts.slice(-6)}`,
        total: 1000.00,
        amountPaid: 0.00,
        amountDue: 1000.00,
        paymentMethod: 'credit',
        paymentAmount: 0.00,
        paymentStatus: 'unpaid',
        saleStatus: 'completed',
        status: 'completed',
        creditDueDate: new Date(Date.now() + 15 * 86400000),
        creditApprovedBy: String(managerA1.id),
        customerId: customerG2.id,
        shopId: shopA1.id,
        cashierName: 'Cashier A1'
      });

      const token = managerToken();
      const idempotencyKey = `api-cash-repayment-${Date.now()}`;
      const payload = {
        amount: '250.00',
        paymentMethod: 'cash',
        paymentReference: 'TILL-CASH-250',
        notes: 'Cash received from customer',
        // Untrusted shopId must not override the authenticated active branch.
        shopId: shopB1.id
      };

      const first = await request(app)
        .post(`/api/customers/${customerG2.id}/credit-account/repayments`)
        .set('Authorization', token)
        .set('Idempotency-Key', idempotencyKey)
        .send(payload);

      expect(first.status).toBe(201);
      expect(first.body.success).toBe(true);
      expect(first.body.idempotent).toBe(false);
      expect(first.body.receipt.receiptNumber).toMatch(/^CRP-\d+$/);
      expect(first.body.receipt.paymentMethod).toBe('cash');
      expect(first.body.receipt.amount).toBe(250);
      expect(first.body.previousBalance).toBe(1000);
      expect(first.body.newBalance).toBe(750);

      const savedPayment = await CustomerCreditPayment.findByPk(first.body.receipt.paymentId);
      expect(savedPayment).not.toBeNull();
      expect(savedPayment.organizationId).toBe(orgA.id);
      expect(savedPayment.shopId).toBe(shopA1.id);
      expect(savedPayment.paymentMethod).toBe('cash');
      expect(Number(savedPayment.allocatedAmount)).toBe(250);
      expect(Number(savedPayment.unallocatedAmount)).toBe(0);
      expect(Number((await Sale.findByPk(g2Invoice.id)).amountDue)).toBe(750);

      const replay = await request(app)
        .post(`/api/customers/${customerG2.id}/credit-account/repayments`)
        .set('Authorization', token)
        .set('Idempotency-Key', idempotencyKey)
        .send(payload);

      expect(replay.status).toBe(200);
      expect(replay.body.idempotent).toBe(true);
      expect(replay.body.receipt.paymentId).toBe(first.body.receipt.paymentId);

      const freshAccount = await CustomerCreditAccount.findByPk(accountG2.id);
      expect(Number(freshAccount.currentBalance)).toBe(750);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: accountG2.id } })).toBe(1);
      expect(await CustomerCreditLedgerEntry.count({
        where: { creditAccountId: accountG2.id, entryType: 'REPAYMENT' }
      })).toBe(1);

      // Clean up temporary Gate 2 test invoice so Gate 6's exact Shop A1 open total invariant stays 2410.
      await g2Invoice.update({ saleStatus: 'cancelled', status: 'cancelled' });
    });

    it('rejects cash repayment collection for a cashier without the dedicated permission', async () => {
      await accountA1.update({ currentBalance: 500.00, status: 'active' });
      const paymentCountBefore = await CustomerCreditPayment.count({ where: { creditAccountId: accountA1.id } });
      const cashierToken = tokenFor({
        id: cashierA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      const response = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments`)
        .set('Authorization', cashierToken)
        .set('Idempotency-Key', `cashier-denied-${Date.now()}`)
        .send({ amount: '100.00' });

      expect(response.status).toBe(403);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: accountA1.id } })).toBe(paymentCountBefore);
      const freshAccount = await CustomerCreditAccount.findByPk(accountA1.id);
      expect(Number(freshAccount.currentBalance)).toBe(500);
    });

    it('requires an idempotency header and rejects non-cash payment methods', async () => {
      await accountA1.update({ currentBalance: 500.00, status: 'active' });
      const paymentCountBefore = await CustomerCreditPayment.count({ where: { creditAccountId: accountA1.id } });
      const token = managerToken();

      const missingKey = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments`)
        .set('Authorization', token)
        .send({ amount: '100.00' });
      expect(missingKey.status).toBe(400);
      expect(missingKey.body.code).toBe('INVALID_IDEMPOTENCY_KEY');

      const nonCash = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments`)
        .set('Authorization', token)
        .set('Idempotency-Key', `mpesa-rejected-${Date.now()}`)
        .send({ amount: '100.00', paymentMethod: 'mpesa' });
      expect(nonCash.status).toBe(400);
      expect(nonCash.body.code).toBe('UNSUPPORTED_REPAYMENT_METHOD');

      const freshAccount = await CustomerCreditAccount.findByPk(accountA1.id);
      expect(Number(freshAccount.currentBalance)).toBe(500);
      expect(await CustomerCreditPayment.count({ where: { creditAccountId: accountA1.id } })).toBe(paymentCountBefore);
    });
  });

  describe('Gate 4: Confirmed M-Pesa Credit Repayment API', () => {
    const mpesaShortcode = `API${String(Date.now()).slice(-8)}`;
    beforeAll(async () => {
      const [settings] = await SystemSettings.findOrCreate({
        where: { shopId: shopA1.id },
        defaults: { paybillNumber: mpesaShortcode }
      });
      await settings.update({ paybillNumber: mpesaShortcode, tillNumber: null });
    });

    const managerToken = () => tokenFor({
      id: managerA1.id,
      isEmployee: true,
      shopId: shopA1.id,
      authzVersion: 1
    });

    it('claims a confirmed C2B receipt and safely replays it without double reducing balance', async () => {
      const ts = `g4_${Date.now()}`;
      const customerG4 = await Customer.create({
        name: `Customer G4 ${ts}`,
        email: `g4.${ts}@example.com`,
        phone: '+254700000000',
        organizationId: orgA.id,
        shopId: shopA1.id,
        active: true
      });
      const accountG4 = await CustomerCreditAccount.create({
        organizationId: orgA.id,
        customerId: customerG4.id,
        originatingShopId: shopA1.id,
        creditLimit: 50000.00,
        currentBalance: 1000.00,
        status: 'active',
        paymentTermsDays: 30
      });

      const transactionId = `API_MPESA_CREDIT_${Date.now()}`;
      const incoming = await MpesaIncomingPayment.create({
        transactionId,
        amount: '250.50',
        msisdn: '254700000000',
        billRefNumber: 'CREDIT-ACCOUNT',
        transactionTime: '20261125120000',
        shopId: shopA1.id,
        status: 'unclaimed',
        rawPayload: { BusinessShortCode: mpesaShortcode }
      });

      const lookup = await request(app)
        .get(`/api/customers/${customerG4.id}/credit-account/repayments/mpesa/${transactionId}`)
        .set('Authorization', managerToken());
      expect(lookup.status).toBe(200);
      expect(lookup.body.payment.amount).toBe(250.5);
      expect(lookup.body.payment.transactionId).toBe(transactionId);

      const first = await request(app)
        .post(`/api/customers/${customerG4.id}/credit-account/repayments/mpesa/${transactionId}/claim`)
        .set('Authorization', managerToken())
        .send({ amount: 1, shopId: shopA2.id });

      expect(first.status).toBe(201);
      expect(first.body.receipt.amount).toBe(250.5);
      expect(first.body.receipt.paymentMethod).toBe('mpesa');
      expect(first.body.receipt.paymentReference).toBe(transactionId);
      expect(first.body.newBalance).toBe(749.5);

      const claimed = await MpesaIncomingPayment.findByPk(incoming.id);
      expect(claimed.status).toBe('claimed');
      expect(claimed.claimedByCreditPaymentId).toBe(first.body.receipt.paymentId);

      const replay = await request(app)
        .post(`/api/customers/${customerG4.id}/credit-account/repayments/mpesa/${transactionId}/claim`)
        .set('Authorization', managerToken())
        .send({});

      expect(replay.status).toBe(200);
      expect(replay.body.idempotent).toBe(true);
      expect(replay.body.receipt.paymentId).toBe(first.body.receipt.paymentId);
      expect(Number((await CustomerCreditAccount.findByPk(accountG4.id)).currentBalance)).toBe(749.5);
      expect(await CustomerCreditPayment.count({ where: { paymentReference: transactionId } })).toBe(1);
    });

    it('denies cashiers from claiming confirmed M-Pesa credit repayments', async () => {
      const transactionId = `CASHIER_MPESA_DENIED_${Date.now()}`;
      await MpesaIncomingPayment.create({
        transactionId,
        amount: '100.00',
        shopId: shopA1.id,
        status: 'unclaimed',
        rawPayload: { BusinessShortCode: mpesaShortcode }
      });
      const cashierToken = tokenFor({
        id: cashierA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });
      const response = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments/mpesa/${transactionId}/claim`)
        .set('Authorization', cashierToken)
        .send({});

      expect(response.status).toBe(403);
      expect((await MpesaIncomingPayment.findOne({ where: { transactionId } })).status).toBe('unclaimed');
    });

    it('masks receipts belonging to another tenant branch', async () => {
      const transactionId = `CROSS_BRANCH_MPESA_${Date.now()}`;
      await MpesaIncomingPayment.create({
        transactionId,
        amount: '100.00',
        shopId: shopA1.id,
        status: 'unclaimed',
        rawPayload: { BusinessShortCode: mpesaShortcode }
      });
      const token = tokenFor({
        id: managerB1.id,
        isEmployee: true,
        shopId: shopB1.id,
        authzVersion: 1
      });
      const response = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments/mpesa/${transactionId}/claim`)
        .set('Authorization', token)
        .send({});

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('MPESA_PAYMENT_NOT_FOUND');
    });
  });

  describe('Gate 3: Repayment Allocation & FIFO API', () => {
    const managerToken = () => tokenFor({
      id: managerA1.id,
      isEmployee: true,
      shopId: shopA1.id,
      authzVersion: 1
    });

    it('allocates a completed repayment across open invoices in FIFO order and settles balances correctly', async () => {
      const ts = `g3_${Date.now()}`;

      const customerG3 = await Customer.create({
        name: `Customer G3 ${ts}`,
        email: `g3.${ts}@example.com`,
        phone: '+254711999999',
        organizationId: orgA.id,
        shopId: shopA1.id,
        active: true
      });

      const accountG3 = await CustomerCreditAccount.create({
        organizationId: orgA.id,
        customerId: customerG3.id,
        originatingShopId: shopA1.id,
        creditLimit: 50000.00,
        currentBalance: 3000.00,
        status: 'active',
        paymentTermsDays: 30
      });

      // Create two open invoices with deterministic createdAt ordering
      const invOldest = await Sale.create({
        invoiceNumber: `INV-G3-1-${ts}`,
        receiptNumber: `R-G31-${ts.slice(0, 4)}-000001`,
        total: 1000.00,
        amountPaid: 0.00,
        amountDue: 1000.00,
        paymentAmount: 0.00,
        paymentStatus: 'unpaid',
        paymentMethod: 'credit',
        creditApprovedBy: String(managerA1.id),
        creditDueDate: new Date(Date.now() + 15 * 86400000),
        saleStatus: 'completed',
        status: 'completed',
        customerId: customerG3.id,
        shopId: shopA1.id,
        cashierName: 'Cashier A1',
        createdAt: new Date(Date.now() - 3600000)
      });

      const invNext = await Sale.create({
        invoiceNumber: `INV-G3-2-${ts}`,
        receiptNumber: `R-G32-${ts.slice(0, 4)}-000002`,
        total: 1000.00,
        amountPaid: 0.00,
        amountDue: 1000.00,
        paymentAmount: 0.00,
        paymentStatus: 'unpaid',
        paymentMethod: 'credit',
        creditApprovedBy: String(managerA1.id),
        creditDueDate: new Date(Date.now() + 15 * 86400000),
        saleStatus: 'completed',
        status: 'completed',
        customerId: customerG3.id,
        shopId: shopA1.id,
        cashierName: 'Cashier A1',
        createdAt: new Date(Date.now() - 1800000)
      });

      const payment = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accountG3.id,
        customerId: customerG3.id,
        amount: 1500.00,
        paymentMethod: 'cash',
        idempotencyKey: `g3-repayment-${ts}`,
        status: 'completed',
        allocatedAmount: 0.00,
        unallocatedAmount: 1500.00,
        recordedByEmployeeId: managerA1.id
      });

      const response = await request(app)
        .post(`/api/customers/${customerG3.id}/credit-account/repayments/${payment.id}/allocate`)
        .set('Authorization', managerToken())
        .send({ notes: 'FIFO allocation test' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.idempotent).toBe(false);
      expect(response.body.allocatedThisRequest).toBe(1500);
      expect(response.body.payment.allocatedAmount).toBe(1500);
      expect(response.body.payment.unallocatedAmount).toBe(0);
      expect(response.body.allocations).toHaveLength(2);

      // Verify FIFO: oldest invoice fully settled, next invoice partially settled
      const oldestFresh = await Sale.findByPk(invOldest.id);
      expect(Number(oldestFresh.amountPaid)).toBe(1000);
      expect(Number(oldestFresh.amountDue)).toBe(0);
      expect(oldestFresh.paymentStatus).toBe('completed');

      const nextFresh = await Sale.findByPk(invNext.id);
      expect(Number(nextFresh.amountPaid)).toBe(500);
      expect(Number(nextFresh.amountDue)).toBe(500);
      expect(nextFresh.paymentStatus).toBe('partially_paid');

      // Invariant: Customer credit account current balance MUST NEVER change during allocation
      const freshAccount = await CustomerCreditAccount.findByPk(accountG3.id);
      expect(Number(freshAccount.currentBalance)).toBe(3000);

      // Invariant: Zero customer credit ledger entries created during allocation
      const allocLedgerCount = await CustomerCreditLedgerEntry.count({
        where: { creditAccountId: accountG3.id, notes: { [sequelize.Sequelize.Op.like]: '%allocation%' } }
      });
      expect(allocLedgerCount).toBe(0);
    });

    it('idempotently replays allocation for a fully allocated payment without duplicate writes', async () => {
      const ts = `g3_idem_${Date.now()}`;
      const payment = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        amount: 500.00,
        paymentMethod: 'cash',
        idempotencyKey: `g3-idem-${ts}`,
        status: 'completed',
        allocatedAmount: 500.00,
        unallocatedAmount: 0.00,
        recordedByEmployeeId: managerA1.id
      });

      const inv = await Sale.create({
        invoiceNumber: `INV-G3-IDEM-${ts}`,
        receiptNumber: `R-G3I-${ts.slice(0, 4)}-000001`,
        total: 500.00,
        amountPaid: 500.00,
        amountDue: 0.00,
        paymentAmount: 500.00,
        paymentStatus: 'completed',
        paymentMethod: 'credit',
        creditApprovedBy: String(managerA1.id),
        creditDueDate: new Date(Date.now() + 15 * 86400000),
        saleStatus: 'completed',
        status: 'completed',
        customerId: customerA1.id,
        shopId: shopA1.id,
        cashierName: 'Cashier A1'
      });

      await CustomerCreditPaymentAllocation.create({
        paymentId: payment.id,
        saleId: inv.id,
        creditAccountId: accountA1.id,
        allocatedAmount: 500.00,
        notes: 'Pre-existing allocation'
      }, { skipRelationalValidation: true });

      const allocationsBefore = await CustomerCreditPaymentAllocation.count({ where: { paymentId: payment.id } });

      const response = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments/${payment.id}/allocate`)
        .set('Authorization', managerToken())
        .send();

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.idempotent).toBe(true);
      expect(response.body.allocatedThisRequest).toBe(0);
      expect(response.body.payment.unallocatedAmount).toBe(0);

      const allocationsAfter = await CustomerCreditPaymentAllocation.count({ where: { paymentId: payment.id } });
      expect(allocationsAfter).toBe(allocationsBefore);
    });

    it('returns noEligibleInvoices: true and leaves payment unallocated when customer has zero eligible open invoices', async () => {
      const ts = `g3_none_${Date.now()}`;
      const [accA2] = await CustomerCreditAccount.findOrCreate({
        where: { customerId: customerA2.id, organizationId: orgA.id },
        defaults: {
          originatingShopId: shopA1.id,
          creditLimit: 10000.00,
          currentBalance: 0.00,
          status: 'active',
          paymentTermsDays: 30
        }
      });

      const payment = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accA2.id,
        customerId: customerA2.id,
        amount: 800.00,
        paymentMethod: 'cash',
        idempotencyKey: `g3-noinv-${ts}`,
        status: 'completed',
        allocatedAmount: 0.00,
        unallocatedAmount: 800.00,
        recordedByEmployeeId: managerA1.id
      });

      const response = await request(app)
        .post(`/api/customers/${customerA2.id}/credit-account/repayments/${payment.id}/allocate`)
        .set('Authorization', managerToken())
        .send();

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.noEligibleInvoices).toBe(true);
      expect(response.body.allocatedThisRequest).toBe(0);
      expect(response.body.payment.unallocatedAmount).toBe(800);

      const freshPayment = await CustomerCreditPayment.findByPk(payment.id);
      expect(Number(freshPayment.allocatedAmount)).toBe(0);
      expect(Number(freshPayment.unallocatedAmount)).toBe(800);
    });

    it('enforces branch scoping: manager cannot allocate invoices belonging to unauthorized branch', async () => {
      const ts = `g3_scope_${Date.now()}`;
      // Inaccessible invoice in shopA2
      const invOtherBranch = await Sale.create({
        invoiceNumber: `INV-G3-OTH-${ts}`,
        receiptNumber: `R-G3O-${ts.slice(0, 4)}-000001`,
        total: 500.00,
        amountPaid: 0.00,
        amountDue: 500.00,
        paymentAmount: 0.00,
        paymentStatus: 'unpaid',
        paymentMethod: 'credit',
        creditApprovedBy: String(managerA1.id),
        creditDueDate: new Date(Date.now() + 15 * 86400000),
        saleStatus: 'completed',
        status: 'completed',
        customerId: customerA1.id,
        shopId: shopA2.id,
        cashierName: 'Cashier A2'
      });

      // Repayment in shopA1
      const payment = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        amount: 500.00,
        paymentMethod: 'cash',
        idempotencyKey: `g3-scope-${ts}`,
        status: 'completed',
        allocatedAmount: 0.00,
        unallocatedAmount: 500.00,
        recordedByEmployeeId: managerA1.id
      });

      // managerA1 only has access to shopA1
      const response = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments/${payment.id}/allocate`)
        .set('Authorization', managerToken())
        .send();

      expect(response.status).toBe(200);
      const freshInv = await Sale.findByPk(invOtherBranch.id);
      expect(Number(freshInv.amountDue)).toBe(500);
      expect(Number(freshInv.amountPaid)).toBe(0);
      expect(freshInv.paymentStatus).toBe('unpaid');
    });

    it('masks repayment belonging to another branch with 404 (anti-oracle branch protection)', async () => {
      const ts = `g3_mask_${Date.now()}`;
      // Repayment recorded in shopA2
      const paymentInShopA2 = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA2.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        amount: 300.00,
        paymentMethod: 'cash',
        idempotencyKey: `g3-mask-${ts}`,
        status: 'completed',
        allocatedAmount: 0.00,
        unallocatedAmount: 300.00,
        recordedByEmployeeId: managerA1.id
      });

      // managerA1 (scoped to shopA1) attempts to allocate shopA2 payment
      const response = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments/${paymentInShopA2.id}/allocate`)
        .set('Authorization', managerToken())
        .send();

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('CREDIT_PAYMENT_NOT_FOUND');
    });

    it('enforces RBAC: denies cashier without credit.payment.allocate permission with 403', async () => {
      const ts = `g3_rbac_${Date.now()}`;
      const payment = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        amount: 100.00,
        paymentMethod: 'cash',
        idempotencyKey: `g3-rbac-${ts}`,
        status: 'completed',
        allocatedAmount: 0.00,
        unallocatedAmount: 100.00,
        recordedByEmployeeId: managerA1.id
      });

      const cashierToken = tokenFor({
        id: cashierA1.id,
        isEmployee: true,
        shopId: shopA1.id,
        authzVersion: 1
      });

      const response = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments/${payment.id}/allocate`)
        .set('Authorization', cashierToken)
        .send();

      expect(response.status).toBe(403);
      expect(await CustomerCreditPaymentAllocation.count({ where: { paymentId: payment.id } })).toBe(0);
    });

    it('rejects allocation against a reversed repayment with 409 CREDIT_PAYMENT_NOT_ALLOCATABLE', async () => {
      const ts = `g3_rev_${Date.now()}`;
      const reversedPayment = await CustomerCreditPayment.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        amount: 200.00,
        paymentMethod: 'cash',
        idempotencyKey: `g3-rev-${ts}`,
        status: 'reversed',
        allocatedAmount: 0.00,
        unallocatedAmount: 200.00,
        recordedByEmployeeId: managerA1.id
      });

      const response = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/repayments/${reversedPayment.id}/allocate`)
        .set('Authorization', managerToken())
        .send();

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('CREDIT_PAYMENT_NOT_ALLOCATABLE');
    });

    it('rejects allocation when customer belongs to another organization with 404', async () => {
      const ts = `g3_anti_${Date.now()}`;
      const [accB1] = await CustomerCreditAccount.findOrCreate({
        where: { customerId: customerB1.id, organizationId: orgB.id },
        defaults: {
          originatingShopId: shopB1.id,
          creditLimit: 10000.00,
          currentBalance: 0.00,
          status: 'active',
          paymentTermsDays: 30
        }
      });

      const paymentB1 = await CustomerCreditPayment.create({
        organizationId: orgB.id,
        shopId: shopB1.id,
        creditAccountId: accB1.id,
        customerId: customerB1.id,
        amount: 500.00,
        paymentMethod: 'cash',
        idempotencyKey: `g3-cross-${ts}`,
        status: 'completed',
        allocatedAmount: 0.00,
        unallocatedAmount: 500.00,
        recordedByEmployeeId: managerB1.id
      });

      const response = await request(app)
        .post(`/api/customers/${customerB1.id}/credit-account/repayments/${paymentB1.id}/allocate`)
        .set('Authorization', managerToken()) // Org A manager
        .send();

      expect(response.status).toBe(404);
    });
  });

  describe('Gate 5: Customer Credit Statements API', () => {
    const ownerToken = () => tokenFor({ id: ownerA.id, isEmployee: false, shopId: shopA1.id, authzVersion: 1 });
    const managerToken = () => tokenFor({ id: managerA1.id, isEmployee: true, shopId: shopA1.id, authzVersion: 1 });

    beforeAll(async () => {
      const currentAccount = await CustomerCreditAccount.findByPk(accountA1.id);
      const balanceCents = Math.round(Number(currentAccount.currentBalance) * 100);
      const firstBalanceCents = balanceCents + 25000;
      const ts = `g5_${Date.now()}`;
      await CustomerCreditLedgerEntry.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        entryType: 'CREDIT_SALE',
        debitAmount: (firstBalanceCents / 100).toFixed(2),
        creditAmount: '0.00',
        previousBalance: '0.00',
        runningBalance: (firstBalanceCents / 100).toFixed(2),
        idempotencyKey: `${ts}_sale`,
        reference: 'G5-INV-A1',
        notes: 'Gate 5 statement test credit sale',
        createdAt: new Date('2026-11-10T08:00:00.000Z')
      });
      await CustomerCreditLedgerEntry.create({
        organizationId: orgA.id,
        shopId: shopA2.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        entryType: 'REPAYMENT',
        debitAmount: '0.00',
        creditAmount: '250.00',
        previousBalance: (firstBalanceCents / 100).toFixed(2),
        runningBalance: (balanceCents / 100).toFixed(2),
        idempotencyKey: `${ts}_repayment`,
        reference: 'G5-RECEIPT-A2',
        notes: 'Gate 5 statement test repayment',
        createdAt: new Date('2026-11-12T08:00:00.000Z')
      });
    });

    it('returns a complete organization statement with ledger balances and branch attribution to the owner', async () => {
      const response = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/statement?from=2026-11-10&to=2026-11-13`)
        .set('Authorization', ownerToken());

      expect(response.status).toBe(200);
      const statement = response.body.statement;
      expect(statement.scope.type).toBe('organization');
      expect(statement.scope.isOrgWide).toBe(true);
      expect(statement.transactions.map(row => row.reference)).toEqual(['G5-INV-A1', 'G5-RECEIPT-A2']);
      expect(statement.transactions[0].shop.id).toBe(shopA1.id);
      expect(statement.transactions[1].shop.id).toBe(shopA2.id);
      expect(statement.summary.openingBalance).toBe(0);
      expect(statement.summary.closingBalance).toBeCloseTo(Number((await CustomerCreditAccount.findByPk(accountA1.id)).currentBalance), 2);
      expect(statement.transactions[0].runningBalance).not.toBeNull();
    });

    it('returns only authorized branch activity and suppresses organization balances for a branch manager', async () => {
      const response = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/statement?from=2026-11-10&to=2026-11-13`)
        .set('Authorization', managerToken());

      expect(response.status).toBe(200);
      const statement = response.body.statement;
      expect(statement.scope.type).toBe('branch');
      expect(statement.transactions.map(row => row.reference)).toEqual(['G5-INV-A1']);
      expect(statement.transactions[0].runningBalance).toBeNull();
      expect(statement.transactions[0].previousBalance).toBeNull();
      expect(statement.summary.openingBalance).toBeNull();
      expect(statement.summary.closingBalance).toBeNull();
      expect(statement.account.currentBalance).toBeNull();
    });

    it('rejects cross-tenant customer statement access with 404', async () => {
      const response = await request(app)
        .get(`/api/customers/${customerB1.id}/credit-account/statement`)
        .set('Authorization', ownerToken());
      expect(response.status).toBe(404);
    });

    it('rejects invalid statement dates without querying a fabricated period', async () => {
      const response = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/statement?from=2026-02-30&to=2026-03-01`)
        .set('Authorization', ownerToken());
      expect(response.status).toBe(400);
    });

    it('returns an empty but correctly scoped statement for a period without activity', async () => {
      const response = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account/statement?from=2026-01-01&to=2026-01-02`)
        .set('Authorization', ownerToken());
      expect(response.status).toBe(200);
      expect(response.body.statement.transactions).toEqual([]);
      expect(response.body.statement.summary.openingBalance).toBe(0);
      expect(response.body.statement.summary.closingBalance).toBe(0);
    });
  });

  describe('Gate 6: Receivables overview and ageing reports', () => {
    const ownerToken = () => tokenFor({ id: ownerA.id, isEmployee: false, shopId: shopA1.id, authzVersion: 1 });
    const managerToken = () => tokenFor({ id: managerA1.id, isEmployee: true, shopId: shopA1.id, authzVersion: 1 });
    const asOfDate = '2026-11-25';
    beforeAll(async () => {
      const ts = `g6_${Date.now()}`;
      const asOf = new Date('2026-11-25T12:00:00.000Z');
      const dueOffsets = [0, 1, 30, 31, 60, 61, 90, 91];
      for (let index = 0; index < dueOffsets.length; index += 1) {
        const dueDate = new Date(asOf.getTime() - dueOffsets[index] * 86400000);
        const sale = await Sale.create({
          invoiceNumber: `G6-AGE-${ts}-${index}`,
          receiptNumber: `G6R-${ts}-${index}`,
          total: 100,
          amountPaid: 0,
          amountDue: 100,
          paymentMethod: 'credit',
          paymentAmount: 0,
          paymentStatus: 'unpaid',
          saleStatus: 'completed',
          status: 'completed',
          creditDueDate: dueDate,
          creditApprovedBy: String(managerA1.id),
          customerId: customerA1.id,
          shopId: shopA1.id,
          createdAt: new Date(asOf.getTime() - 86400000 * (index + 1))
        });
        await CustomerCreditLedgerEntry.create({
          organizationId: orgA.id,
          shopId: shopA1.id,
          creditAccountId: accountA1.id,
          customerId: customerA1.id,
          saleId: sale.id,
          entryType: 'CREDIT_SALE',
          debitAmount: '100.00',
          creditAmount: '0.00',
          previousBalance: '0.00',
          runningBalance: '100.00',
          idempotencyKey: `${ts}_ledger_${index}`,
          reference: sale.invoiceNumber,
          dueDate,
          createdAt: new Date(asOf.getTime() - 86400000 * (index + 1))
        });
      }

      // A due date on the mutable Sale row is not enough to invent ageing when
      // the immutable CREDIT_SALE ledger entry is missing.
      const missingLedgerSale = await Sale.create({
        invoiceNumber: `G6-MISSING-${ts}`,
        total: 50,
        amountPaid: 0,
        amountDue: 50,
        paymentMethod: 'credit',
        paymentAmount: 0,
        paymentStatus: 'unpaid',
        saleStatus: 'completed',
        status: 'completed',
        creditDueDate: new Date('2026-11-01T12:00:00.000Z'),
        creditApprovedBy: String(managerA1.id),
        customerId: customerA1.id,
        shopId: shopA1.id
      });

      // Fully refunded sales are permanently excluded from open receivables even if a stale
      // amountDue value were present; partially refunded sales with remaining amountDue > 0
      // remain open in receivables and ageing so outstanding debt never disappears.
      await Sale.create({
        invoiceNumber: `G6-FULL-REFUND-${ts}`,
        total: 999,
        amountPaid: 0,
        amountDue: 999,
        paymentMethod: 'credit',
        paymentAmount: 0,
        paymentStatus: 'unpaid',
        saleStatus: 'refunded',
        status: 'completed',
        creditDueDate: new Date('2026-10-01T12:00:00.000Z'),
        creditApprovedBy: String(managerA1.id),
        customerId: customerA1.id,
        shopId: shopA1.id
      });

      const partialRefundSale = await Sale.create({
        invoiceNumber: `G6-PARTIAL-REFUND-${ts}`,
        receiptNumber: `G6PR-${ts}`,
        total: 100,
        amountPaid: 0,
        amountDue: 60,
        paymentMethod: 'credit',
        paymentAmount: 0,
        paymentStatus: 'unpaid',
        saleStatus: 'partial_refund',
        status: 'completed',
        creditDueDate: asOf,
        creditApprovedBy: String(managerA1.id),
        customerId: customerA1.id,
        shopId: shopA1.id,
        createdAt: new Date(asOf.getTime() - 3600000)
      });
      await CustomerCreditLedgerEntry.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        saleId: partialRefundSale.id,
        entryType: 'CREDIT_SALE',
        debitAmount: '100.00',
        creditAmount: '0.00',
        previousBalance: '0.00',
        runningBalance: '100.00',
        idempotencyKey: `${ts}_partial_cs`,
        reference: partialRefundSale.invoiceNumber,
        dueDate: asOf,
        createdAt: new Date(asOf.getTime() - 3600000)
      });
      await CustomerCreditLedgerEntry.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        creditAccountId: accountA1.id,
        customerId: customerA1.id,
        saleId: partialRefundSale.id,
        entryType: 'REFUND_CREDIT',
        debitAmount: '0.00',
        creditAmount: '40.00',
        previousBalance: '100.00',
        runningBalance: '60.00',
        idempotencyKey: `${ts}_partial_rc`,
        reference: `CN-${partialRefundSale.invoiceNumber}`,
        dueDate: null,
        createdAt: new Date(asOf.getTime() - 1800000)
      });
      expect(missingLedgerSale.id).toBeTruthy();
    });

    it('classifies the exact Nairobi day boundaries using immutable ledger due dates', async () => {
      const response = await request(app)
        .get(`/api/customers/credit/ageing?asOf=${asOfDate}`)
        .set('Authorization', ownerToken());

      expect(response.status).toBe(200);
      expect(response.body.report.asOfDate).toBe(asOfDate);
      expect(response.body.report.timezone).toBe('Africa/Nairobi');
      expect(response.body.report.scope.type).toBe('organization');
      const buckets = Object.fromEntries(response.body.report.ageing.map(bucket => [bucket.key, bucket]));
      expect(buckets.current.amount).toBe(160);
      expect(buckets.days1To30.amount).toBe(200);
      expect(buckets.days31To60.amount).toBe(200);
      expect(buckets.days61To90.amount).toBe(200);
      expect(buckets.days90Plus.amount).toBe(100);
      expect(response.body.report.exceptions.missingCanonicalDueDateCount).toBeGreaterThanOrEqual(1);
      expect(response.body.report.exceptions.missingDueDateAmount).toBeGreaterThanOrEqual(50);
    });

    it('includes partial-refund sales with remaining amountDue, excludes fully refunded sales, and hides organization balances from branch-scoped users', async () => {
      const response = await request(app)
        .get('/api/customers/credit/overview')
        .set('Authorization', managerToken());

      expect(response.status).toBe(200);
      expect(response.body.report.scope.type).toBe('branch');
      expect(response.body.report.reconciliation.accountBalance).toBeNull();
      expect(response.body.report.reconciliation.comparisonAvailable).toBe(false);
      expect(response.body.report.reconciliation.unallocatedRepayments).toBeGreaterThanOrEqual(0);
      expect(response.body.report.summary.outstanding).toBeGreaterThanOrEqual(860);
      // Shop A1 open total = 1000 (sale1) + 500 (sale2) + 800 (8 ageing sales) + 50 (missingLedgerSale) + 60 (partialRefundSale) = 2410;
      // the 999 fully refunded sale (G6-FULL-REFUND) is excluded (would make it 3409 if leaked).
      expect(response.body.report.summary.outstanding).toBe(2410);
      expect(response.body.report.topCustomers[0].customerId).toBe(customerA1.id);
    });

    it('returns organization-wide reconciliation only to an organization owner', async () => {
      const response = await request(app)
        .get('/api/customers/credit/overview')
        .set('Authorization', ownerToken());

      expect(response.status).toBe(200);
      expect(response.body.report.scope.type).toBe('organization');
      expect(response.body.report.reconciliation.comparisonAvailable).toBe(true);
      expect(typeof response.body.report.reconciliation.accountBalance).toBe('number');
      expect(typeof response.body.report.reconciliation.ledgerBalance).toBe('number');
      expect(typeof response.body.report.reconciliation.accountLedgerVariance).toBe('number');
      expect(typeof response.body.report.reconciliation.residualVariance).toBe('number');
    });

    it('rejects malformed report dates and restricts portfolio overview/ageing away from cashiers while keeping POS lookup accessible', async () => {
      const invalidDate = await request(app)
        .get('/api/customers/credit/ageing?asOf=2026-02-30')
        .set('Authorization', ownerToken());
      expect(invalidDate.status).toBe(400);

      const cToken = tokenFor({ id: cashierA1.id, isEmployee: true, shopId: shopA1.id, authzVersion: 1 });
      const cashierOverview = await request(app)
        .get('/api/customers/credit/overview')
        .set('Authorization', cToken);
      expect(cashierOverview.status).toBe(403);

      const cashierAgeing = await request(app)
        .get('/api/customers/credit/ageing')
        .set('Authorization', cToken);
      expect(cashierAgeing.status).toBe(403);

      // Cashier retains credit.view for POS customer balance lookup
      const cashierAccountLookup = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', cToken);
      expect(cashierAccountLookup.status).toBe(200);
    });
  });

});
