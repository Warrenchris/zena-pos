'use strict';

const request = require('supertest');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const {
  Organization,
  OrganizationMembership,
  Shop,
  ShopAccess,
  User,
  Employee,
  Customer,
  Product,
  Category,
  Inventory,
  Plan,
  Subscription,
  SystemSettings,
  Sale,
  SalePayment,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  MpesaIncomingPayment,
  Permission,
  RolePermission
} = require('../src/models');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const { invalidateOrgEntitlements } = require('../src/services/entitlementService');
const CustomerCreditService = require('../src/services/CustomerCreditService');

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

describe('Phase 4: Reporting Separation, credit.report.view RBAC, MAX(id) Ledger Reconciliation, Index, Rate Limit & MSISDN Masking', () => {
  let org, shop, owner, managerEmp, cashierEmp, customer1, customer2, product, shortcode;

  const ownerToken = () => tokenFor({
    id: owner.id,
    role: 'admin',
    isEmployee: false,
    shopId: shop.id,
    organizationId: org.id,
    authzVersion: 1
  });

  const managerToken = () => tokenFor({
    id: managerEmp.id,
    role: 'manager',
    isEmployee: true,
    shopId: shop.id,
    organizationId: org.id,
    authzVersion: 1
  });

  const cashierToken = () => tokenFor({
    id: cashierEmp.id,
    role: 'cashier',
    isEmployee: true,
    shopId: shop.id,
    organizationId: org.id,
    authzVersion: 1
  });

  beforeAll(async () => {
    await sequelize.authenticate();
    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

    const [plan] = await Plan.findOrCreate({
      where: { code: 'enterprise_p4_test' },
      defaults: {
        name: 'Enterprise P4 Test',
        code: 'enterprise_p4_test',
        maxUsers: 1000,
        maxShops: 100,
        features: { all: true, customers: true, credit: true }
      }
    });

    org = await Organization.create({
      name: `P4 Org ${ts}`,
      slug: `p4-org-${ts}`,
      status: 'active',
      currency: 'KES'
    });
    await Subscription.create({
      organizationId: org.id,
      planId: plan.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      features: { all: true, customers: true, credit: true }
    });
    invalidateOrgEntitlements(org.id);

    shop = await Shop.create({
      name: `P4 Shop ${ts}`,
      organizationId: org.id,
      status: 'active',
      active: true,
      currency: 'KES'
    });
    shortcode = `P4${String(Date.now()).slice(-7)}`;
    await SystemSettings.create({
      shopId: shop.id,
      paybillNumber: shortcode
    });

    owner = await User.create({
      name: `P4 Owner ${ts}`,
      email: `p4.owner.${ts}@example.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shop.id,
      organizationId: org.id,
      active: true,
      authzVersion: 1
    });
    await OrganizationMembership.create({
      organizationId: org.id,
      userId: owner.id,
      orgRole: 'owner',
      status: 'active'
    });

    managerEmp = await Employee.create({
      firstName: 'Manager',
      lastName: `P4 ${ts}`,
      email: `p4.mgr.${ts}@example.com`,
      password: 'Password123!',
      salary: 40000,
      position: 'manager',
      status: 'active',
      shopId: shop.id,
      organizationId: org.id,
      isActive: true,
      authzVersion: 1
    });
    const memMgr = await OrganizationMembership.create({
      organizationId: org.id,
      employeeId: managerEmp.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: memMgr.id,
      shopId: shop.id,
      role: 'manager'
    });

    cashierEmp = await Employee.create({
      firstName: 'Cashier',
      lastName: `P4 ${ts}`,
      email: `p4.csh.${ts}@example.com`,
      password: 'Password123!',
      salary: 20000,
      position: 'cashier',
      status: 'active',
      shopId: shop.id,
      organizationId: org.id,
      isActive: true,
      authzVersion: 1
    });
    const memCsh = await OrganizationMembership.create({
      organizationId: org.id,
      employeeId: cashierEmp.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: memCsh.id,
      shopId: shop.id,
      role: 'cashier'
    });

    await ensureOrgRolePermissionsSeeded(org.id);

    const category = await Category.create({
      name: `P4 Cat ${ts}`,
      shopId: shop.id,
      organizationId: org.id
    });
    product = await Product.create({
      name: `P4 Product ${ts}`,
      sku: `P4-SKU-${ts}`,
      price: 500.00,
      cost: 250.00,
      shopId: shop.id,
      organizationId: org.id,
      CategoryId: category.id,
      active: true
    });
    await Inventory.create({
      productId: product.id,
      shopId: shop.id,
      stockQuantity: 500,
      reorderPoint: 10
    });

    customer1 = await Customer.create({
      name: `P4 Customer1 ${ts}`,
      phone: `0742${String(Date.now()).slice(-6)}`,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });
    customer2 = await Customer.create({
      name: `P4 Customer2 ${ts}`,
      phone: `0743${String(Date.now()).slice(-6)}`,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    await CustomerCreditService.getOrCreateCreditAccount({
      customerId: customer1.id,
      organizationId: org.id,
      originatingShopId: shop.id,
      creditLimit: 50000,
      paymentTermsDays: 30,
      user: { id: owner.id, isEmployee: false, organizationId: org.id }
    });
    await CustomerCreditService.getOrCreateCreditAccount({
      customerId: customer2.id,
      organizationId: org.id,
      originatingShopId: shop.id,
      creditLimit: 50000,
      paymentTermsDays: 30,
      user: { id: owner.id, isEmployee: false, organizationId: org.id }
    });
  });

  afterEach(() => {
    delete process.env.CREDIT_REPORT_RATE_LIMIT_PER_MIN;
  });

  test('1. Migration & seeder grant credit.report.view to admin/manager ONLY; cashier gets 403 on overview/ageing but 200 on POS account lookup', async () => {
    const perm = await Permission.findOne({ where: { name: 'credit.report.view' } });
    expect(perm).toBeTruthy();

    const mappings = await RolePermission.findAll({
      where: { organizationId: org.id, permissionId: perm.id },
      raw: true
    });
    const rolesWithPerm = mappings.map(m => m.role).sort();
    expect(rolesWithPerm).toEqual(['admin', 'manager']);

    const cashierOverview = await request(app)
      .get('/api/customers/credit/overview')
      .set('Authorization', cashierToken());
    expect(cashierOverview.status).toBe(403);

    const cashierAgeing = await request(app)
      .get('/api/customers/credit/ageing')
      .set('Authorization', cashierToken());
    expect(cashierAgeing.status).toBe(403);

    const cashierAccount = await request(app)
      .get(`/api/customers/${customer1.id}/credit-account`)
      .set('Authorization', cashierToken());
    expect(cashierAccount.status).toBe(200);

    const managerOverview = await request(app)
      .get('/api/customers/credit/overview')
      .set('Authorization', managerToken());
    expect(managerOverview.status).toBe(200);

    const ownerAgeing = await request(app)
      .get('/api/customers/credit/ageing')
      .set('Authorization', ownerToken());
    expect(ownerAgeing.status).toBe(200);
  });

  test('2. Composite index idx_sales_shop_customer_payment exists on Sales(shopId, customerId, paymentStatus)', async () => {
    const [rows] = await sequelize.query(
      `SELECT COLUMN_NAME, SEQ_IN_INDEX
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'Sales'
         AND INDEX_NAME = 'idx_sales_shop_customer_payment'
       ORDER BY SEQ_IN_INDEX ASC`
    );
    expect(rows.map(r => r.COLUMN_NAME)).toEqual(['shopId', 'customerId', 'paymentStatus']);
  });

  test('3. Rate limiter enforces CREDIT_REPORT_RATE_LIMIT_PER_MIN cleanly on credit reporting endpoints', async () => {
    process.env.CREDIT_REPORT_RATE_LIMIT_PER_MIN = '2';

    const r1 = await request(app)
      .get('/api/customers/credit/overview')
      .set('Authorization', ownerToken());
    const r2 = await request(app)
      .get('/api/customers/credit/overview')
      .set('Authorization', ownerToken());
    const r3 = await request(app)
      .get('/api/customers/credit/overview')
      .set('Authorization', ownerToken());

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body.code).toBe('CREDIT_REPORT_RATE_LIMITED');
  });

  test('4. C2B unclaimed & lookup endpoints mask msisdn PII before returning rows to cashiers', async () => {
    const code = `P4MSK${Date.now().toString().slice(-6)}`;
    await MpesaIncomingPayment.create({
      transactionId: code,
      amount: 350.00,
      msisdn: '254742118572',
      billRefNumber: 'CUST-1',
      firstName: 'Masked',
      lastName: 'Customer',
      shopId: shop.id,
      status: 'unclaimed'
    });

    const listRes = await request(app)
      .get('/api/mpesa/c2b/payments/unclaimed?minutes=60')
      .set('Authorization', ownerToken());
    expect(listRes.status).toBe(200);
    const listed = listRes.body.payments.find(p => p.transactionId === code);
    expect(listed).toBeDefined();
    expect(listed.msisdn).not.toBe('254742118572');
    expect(listed.msisdn).toContain('****');
    expect(listed.msisdn.endsWith('8572')).toBe(true);

    const lookupRes = await request(app)
      .get(`/api/mpesa/c2b/payments/lookup/${code}`)
      .set('Authorization', ownerToken());
    expect(lookupRes.status).toBe(200);
    expect(lookupRes.body.payment.msisdn).not.toBe('254742118572');
    expect(lookupRes.body.payment.msisdn).toContain('****');
    expect(lookupRes.body.payment.msisdn.endsWith('8572')).toBe(true);
  });

  test('5. Sales Summary, Sales Statistics, Cashier Stats & SQL MAX(id) reconciliation separate salesIssued, creditIssued, collectedFromSales & repayments without double-counting', async () => {
    const ts = `${Date.now()}`;

    // A) Card Sale: 300.00
    const cardSale = await Sale.create({
      invoiceNumber: `P4-CRD-${ts}`,
      receiptNumber: `P4K-${ts.slice(-6)}-01`,
      total: 300.00,
      paymentAmount: 300.00,
      amountPaid: 300.00,
      amountDue: 0.00,
      paymentMethod: 'card',
      paymentStatus: 'completed',
      saleStatus: 'completed',
      status: 'completed',
      shopId: shop.id,
      userId: owner.id
    });
    await SalePayment.create({
      saleId: cardSale.id,
      shopId: shop.id,
      paymentMethod: 'card',
      amount: 300.00,
      status: 'completed',
      paidAt: new Date()
    });

    // B) Pure Credit Sale: 500.00 for customer1
    const creditSaleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', ownerToken())
      .set('Idempotency-Key', `p4-crd-${ts}`)
      .send({
        customerId: customer1.id,
        paymentMethod: 'credit',
        total: 500.00,
        items: [{ productId: product.id, quantity: 1, price: 500.00 }]
      });
    expect([200, 201]).toContain(creditSaleRes.status);

    // C) Split Sale: 1000.00 (400.00 Cash + 600.00 Credit) for customer2 via /api/sales/split
    const splitSaleRes = await request(app)
      .post('/api/sales/split')
      .set('Authorization', ownerToken())
      .set('Idempotency-Key', `p4-spl-${ts}`)
      .send({
        customerId: customer2.id,
        total: 1000.00,
        items: [{ productId: product.id, quantity: 2 }],
        payments: [
          { paymentMethod: 'cash', amount: 400.00 },
          { paymentMethod: 'credit', amount: 600.00 }
        ]
      });
    expect([200, 201]).toContain(splitSaleRes.status);

    // D) Repayments: 250.00 cash on customer1 (auto-FIFO allocates onto Sale.amountPaid!), plus 150.00 M-Pesa repayment on customer2
    const repay1 = await request(app)
      .post(`/api/customers/${customer1.id}/credit-account/repayments`)
      .set('Authorization', ownerToken())
      .set('Idempotency-Key', `p4-rep1-${ts}`)
      .send({
        amount: '250.00',
        paymentMethod: 'cash',
        notes: 'Partial cash repayment'
      });
    expect(repay1.status).toBe(201);

    // Also record a second ledger transaction on customer2 (mpesa repayment 150.00) so MAX(id) picks the latest ledger entry among multiple entries
    const claimCode = `P4CLM${ts.slice(-5)}`;
    const customer2Msisdn = `254${String(customer2.phone).replace(/^\+?254/, '').replace(/^0/, '')}`;
    await MpesaIncomingPayment.create({
      transactionId: claimCode,
      amount: '150.00',
      msisdn: customer2Msisdn,
      billRefNumber: 'REP-2',
      firstName: 'Repay',
      lastName: 'Two',
      shopId: shop.id,
      status: 'unclaimed',
      rawPayload: { BusinessShortCode: shortcode, MSISDN: customer2Msisdn }
    });
    const repay2 = await request(app)
      .post(`/api/customers/${customer2.id}/credit-account/repayments/mpesa/${claimCode}/claim`)
      .set('Authorization', ownerToken())
      .set('Idempotency-Key', `p4-rep2-${ts}`)
      .send({});
    expect(repay2.status).toBe(201);

    // 1. Verify SQL MAX(id) ledger reconciliation across multiple entries per account
    const overviewRes = await request(app)
      .get('/api/customers/credit/overview')
      .set('Authorization', ownerToken());
    expect(overviewRes.status).toBe(200);
    const { reconciliation, summary } = overviewRes.body.report;
    expect(reconciliation.comparisonAvailable).toBe(true);
    expect(reconciliation.accountBalance).toBe(700); // (500 - 250) + (600 - 150)
    expect(reconciliation.ledgerBalance).toBe(700);
    expect(reconciliation.accountLedgerVariance).toBe(0);
    expect(summary.outstanding).toBe(700);

    // Double check DB ledger count vs MAX(id)
    const entryCount = await CustomerCreditLedgerEntry.count({ where: { organizationId: org.id } });
    expect(entryCount).toBe(4); // 2 CREDIT_SALE + 2 REPAYMENT

    // 2. Verify GET /api/reports/sales-summary separates credit vs cash vs repayments cleanly
    const CustomerCreditService = require('../src/services/CustomerCreditService');
    const todayNairobi = CustomerCreditService.getCalendarDateParts(new Date(), 'Africa/Nairobi').dateStr;
    const summaryRes = await request(app)
      .get(`/api/reports/sales-summary?startDate=${todayNairobi}&endDate=${todayNairobi}`)
      .set('Authorization', ownerToken());
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.kpis.salesIssued).toBe(1800);
    expect(summaryRes.body.kpis.creditIssued).toBe(1100);
    expect(summaryRes.body.kpis.collectedFromSales).toBe(700); // 300 card + 400 split cash (NEVER inflated by 1100 credit OR double-counted by 400 repayments!)
    expect(summaryRes.body.kpis.cashCollectedFromSales).toBe(400);
    expect(summaryRes.body.kpis.creditRepaymentsCollected).toEqual({
      cash: 250,
      mpesa: 150,
      other: 0,
      total: 400
    });
    expect(summaryRes.body.kpis.totalCashCollected).toBe(650); // 400 cash sales + 250 cash repayment
    expect(summaryRes.body.kpis.totalCollected).toBe(1100); // 700 collected from sales + 400 repayments

    // 3. Verify GET /api/sales/statistics
    const statsRes = await request(app)
      .get(`/api/sales/statistics?startDate=${todayNairobi}&endDate=${todayNairobi}&includePaymentBreakdown=true`)
      .set('Authorization', ownerToken());
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.salesIssued).toBe(1800);
    expect(statsRes.body.creditIssued).toBe(1100);
    expect(statsRes.body.collectedFromSales).toBe(700);
    expect(statsRes.body.cashCollectedFromSales).toBe(400);
    expect(statsRes.body.creditRepaymentsCollected).toEqual({
      cash: 250,
      mpesa: 150,
      other: 0,
      total: 400
    });
    expect(statsRes.body.totalCashCollected).toBe(650);
    expect(statsRes.body.totalCollected).toBe(1100);

    // 4. Verify GET /api/sales/cashier-stats
    const cashierStatsRes = await request(app)
      .get('/api/sales/cashier-stats')
      .set('Authorization', ownerToken());
    expect(cashierStatsRes.status).toBe(200);
    expect(cashierStatsRes.body.today.salesIssued).toBe(1800);
    expect(cashierStatsRes.body.today.creditIssued).toBe(1100);
    expect(cashierStatsRes.body.today.collectedFromSales).toBe(700);
    expect(cashierStatsRes.body.today.cashCollectedFromSales).toBe(400);
    expect(cashierStatsRes.body.today.creditRepaymentsCollected).toEqual({
      cash: 250,
      mpesa: 150,
      other: 0,
      total: 400
    });
    expect(cashierStatsRes.body.today.totalCashCollected).toBe(650);
    expect(cashierStatsRes.body.today.totalCollected).toBe(1100);
  });

  test('6. Revoked default permission stays revoked across GET /api/permissions/matrix and permissionCache miss', async () => {
    const permissionCache = require('../src/services/permissionCache');

    const revokeRes = await request(app)
      .put('/api/permissions/matrix')
      .set('Authorization', ownerToken())
      .send({
        updates: [
          { role: 'manager', permissionName: 'manage_settings', enabled: false }
        ]
      });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.matrix.manager.manage_settings).toBe(false);

    const matrixAfterGet = await request(app)
      .get('/api/permissions/matrix')
      .set('Authorization', ownerToken());
    expect(matrixAfterGet.status).toBe(200);
    expect(matrixAfterGet.body.matrix.manager.manage_settings).toBe(false);

    await permissionCache.clearAllCaches();

    const deniedRes = await request(app)
      .put('/api/settings')
      .set('Authorization', managerToken())
      .send({ taxRate: 16 });
    expect(deniedRes.status).toBe(403);

    const matrixAfterCacheMiss = await request(app)
      .get('/api/permissions/matrix')
      .set('Authorization', ownerToken());
    expect(matrixAfterCacheMiss.status).toBe(200);
    expect(matrixAfterCacheMiss.body.matrix.manager.manage_settings).toBe(false);
  });

  test('7. Credit backfill migration grants all 6 credit.* permissions for existing orgs, stays idempotent, preserves revocations, and down() removes only credit.* mappings', async () => {
    const migration = require('../migrations/20261127090000-add-credit-report-view-permission');
    const qi = sequelize.getQueryInterface();
    const ts = `${Date.now()}_mig`;

    const existingOrg = await Organization.create({
      name: `P4 Existing Org ${ts}`,
      slug: `p4-existing-org-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    // Seed pre-credit permissions for existingOrg, intentionally omitting manage_settings for manager
    const basePerms = await Permission.findAll({
      where: { name: ['access_pos', 'create_sales', 'view_customers'] }
    });
    for (const p of basePerms) {
      await RolePermission.create({ organizationId: existingOrg.id, role: 'admin', permissionId: p.id });
      await RolePermission.create({ organizationId: existingOrg.id, role: 'manager', permissionId: p.id });
    }
    await RolePermission.create({
      organizationId: existingOrg.id,
      role: 'cashier',
      permissionId: basePerms.find(p => p.name === 'access_pos').id
    });

    const creditPermNames = [
      'credit.view',
      'credit.report.view',
      'credit.limit.manage',
      'credit.sale',
      'credit.repayment.collect',
      'credit.payment.allocate'
    ];

    try {
      await migration.up(qi);

      const creditPerms = await Permission.findAll({ where: { name: creditPermNames } });
      expect(creditPerms.length).toBe(6);

      const orgMappingsAfterFirstUp = await RolePermission.findAll({
        where: { organizationId: existingOrg.id },
        raw: true
      });
      const permIdToName = new Map(
        (await Permission.findAll({ raw: true })).map(p => [p.id, p.name])
      );
      const rolePerms = (role) => orgMappingsAfterFirstUp
        .filter(m => m.role === role)
        .map(m => permIdToName.get(m.permissionId));

      expect(rolePerms('admin')).toEqual(expect.arrayContaining(creditPermNames));
      expect(rolePerms('manager')).toEqual(expect.arrayContaining(creditPermNames));
      expect(rolePerms('manager')).not.toContain('manage_settings');
      expect(rolePerms('cashier')).toContain('credit.view');
      for (const restricted of creditPermNames.filter(n => n !== 'credit.view')) {
        expect(rolePerms('cashier')).not.toContain(restricted);
      }

      // Idempotent second run
      const countBefore = await RolePermission.count({ where: { organizationId: existingOrg.id } });
      await migration.up(qi);
      const countAfter = await RolePermission.count({ where: { organizationId: existingOrg.id } });
      expect(countAfter).toBe(countBefore);

      // down() removes ONLY credit.* mappings
      await migration.down(qi);
      const orgMappingsAfterDown = await RolePermission.findAll({
        where: { organizationId: existingOrg.id },
        raw: true
      });
      const remainingNames = orgMappingsAfterDown.map(m => permIdToName.get(m.permissionId));
      expect(remainingNames).toContain('access_pos');
      expect(remainingNames).toContain('create_sales');
      for (const cp of creditPermNames) {
        expect(remainingNames).not.toContain(cp);
      }
    } finally {
      await migration.up(qi);
    }
  });

  test('8. Fresh org with zero RolePermission rows receives all 6 credit.* defaults via normal seeding', async () => {
    const ts = `${Date.now()}_fresh`;
    const freshOrg = await Organization.create({
      name: `P4 Fresh Org ${ts}`,
      slug: `p4-fresh-org-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    expect(await RolePermission.count({ where: { organizationId: freshOrg.id } })).toBe(0);
    await ensureOrgRolePermissionsSeeded(freshOrg.id);

    const rows = await RolePermission.findAll({
      where: { organizationId: freshOrg.id },
      raw: true
    });
    const permIdToName = new Map((await Permission.findAll({ raw: true })).map(p => [p.id, p.name]));
    const namesFor = (role) => rows.filter(r => r.role === role).map(r => permIdToName.get(r.permissionId));

    const expectedAll = [
      'credit.view',
      'credit.report.view',
      'credit.limit.manage',
      'credit.sale',
      'credit.repayment.collect',
      'credit.payment.allocate'
    ];
    expect(namesFor('admin')).toEqual(expect.arrayContaining(expectedAll));
    expect(namesFor('manager')).toEqual(expect.arrayContaining(expectedAll));
    expect(namesFor('cashier')).toContain('credit.view');
    expect(namesFor('cashier')).not.toContain('credit.report.view');
    expect(namesFor('cashier')).not.toContain('credit.sale');
  });
});
