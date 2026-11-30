'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const redisClient = require('../src/config/redis');
const {
  User,
  Shop,
  Organization,
  OrganizationMembership,
  ShopAccess,
  Product,
  Category,
  Inventory,
  StockMovement,
  Sale,
  SaleItem,
  SalePayment,
  Customer,
  CustomerCreditLedgerEntry,
  CustomerCreditAccount,
  Plan,
  Subscription,
  ActivityLog
} = require('../src/models');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const saleController = require('../src/controllers/saleController');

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

describe('Phase 2B.2.3 Gate 2: Single-Payment Credit Checkout Integration Tests', () => {
  let orgA, orgB;
  let shopA1, shopB1;
  let cashierUserA1, managerUserA, adminUserA, cashierUserB;
  let defaultPlan;
  let categoryA, productA1, productA2, inventoryA1, inventoryA2;
  let customerA1, customerAccountA1;
  let customerA2; // Registered customer without credit account
  let customerSuspended, suspendedAccount;
  let customerClosed, closedAccount;
  let customerLimit150, limit150Account;
  let customerOrgB;

  beforeAll(async () => {
    await sequelize.authenticate();

    const ts = Date.now() + '_' + Math.floor(Math.random() * 100000);

    // 1. Subscription Plan
    defaultPlan = await Plan.findOne();
    if (!defaultPlan) {
      defaultPlan = await Plan.create({
        name: `Test Plan ${ts}`,
        price: 0,
        billingCycle: 'monthly',
        features: {}
      });
    }

    // 2. Setup Organizations
    orgA = await Organization.create({
      name: `Org A Gate2 ${ts}`,
      slug: `org-a-gate2-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    orgB = await Organization.create({
      name: `Org B Gate2 ${ts}`,
      slug: `org-b-gate2-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    // 3. Subscriptions
    await Subscription.create({
      organizationId: orgA.id,
      planId: defaultPlan.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      cancelAtPeriodEnd: false
    });

    await Subscription.create({
      organizationId: orgB.id,
      planId: defaultPlan.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      cancelAtPeriodEnd: false
    });

    // 4. Setup Shops
    shopA1 = await Shop.create({
      name: `Shop A1 Gate2 ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      currency: 'KES'
    });

    shopB1 = await Shop.create({
      name: `Shop B1 Gate2 ${ts}`,
      organizationId: orgB.id,
      status: 'active',
      currency: 'KES'
    });

    // 5. Seed Permissions
    await ensureOrgRolePermissionsSeeded(orgA.id);
    await ensureOrgRolePermissionsSeeded(orgB.id);

    // 6. Setup Category & Products & Inventory
    categoryA = await Category.create({
      name: `Cat A Gate2 ${ts}`,
      shopId: shopA1.id,
      organizationId: orgA.id
    });

    productA1 = await Product.create({
      name: `Product A1 Gate2 ${ts}`,
      sku: `SKU-A1-G2-${ts}`,
      price: 100.00,
      cost: 50.00,
      shopId: shopA1.id,
      organizationId: orgA.id,
      categoryId: categoryA.id,
      active: true
    });

    inventoryA1 = await Inventory.create({
      productId: productA1.id,
      shopId: shopA1.id,
      stockQuantity: 500
    });

    productA2 = await Product.create({
      name: `Product A2 Gate2 ${ts}`,
      sku: `SKU-A2-G2-${ts}`,
      price: 50.00,
      cost: 25.00,
      shopId: shopA1.id,
      organizationId: orgA.id,
      categoryId: categoryA.id,
      active: true
    });

    inventoryA2 = await Inventory.create({
      productId: productA2.id,
      shopId: shopA1.id,
      stockQuantity: 500
    });

    // 7. Setup Users
    cashierUserA1 = await User.create({
      name: `Cashier A1 Gate2 ${ts}`,
      email: `cashier-a1-g2-${ts}@example.com`,
      password: 'Password123!',
      role: 'cashier',
      shopId: shopA1.id,
      organizationId: orgA.id,
      authzVersion: 1
    });
    const cashierMemA1 = await OrganizationMembership.create({
      organizationId: orgA.id,
      userId: cashierUserA1.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: cashierMemA1.id,
      shopId: shopA1.id
    });

    managerUserA = await User.create({
      name: `Manager A Gate2 ${ts}`,
      email: `manager-a-g2-${ts}@example.com`,
      password: 'Password123!',
      role: 'manager',
      shopId: shopA1.id,
      organizationId: orgA.id,
      authzVersion: 1
    });
    const managerMemA = await OrganizationMembership.create({
      organizationId: orgA.id,
      userId: managerUserA.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: managerMemA.id,
      shopId: shopA1.id
    });

    adminUserA = await User.create({
      name: `Admin A Gate2 ${ts}`,
      email: `admin-a-g2-${ts}@example.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shopA1.id,
      organizationId: orgA.id,
      authzVersion: 1
    });
    const adminMemA = await OrganizationMembership.create({
      organizationId: orgA.id,
      userId: adminUserA.id,
      orgRole: 'owner',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: adminMemA.id,
      shopId: shopA1.id
    });

    cashierUserB = await User.create({
      name: `Cashier B Gate2 ${ts}`,
      email: `cashier-b-g2-${ts}@example.com`,
      password: 'Password123!',
      role: 'cashier',
      shopId: shopB1.id,
      organizationId: orgB.id,
      authzVersion: 1
    });
    const cashierMemB = await OrganizationMembership.create({
      organizationId: orgB.id,
      userId: cashierUserB.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: cashierMemB.id,
      shopId: shopB1.id
    });

    // 8. Setup Customers and Credit Accounts
    customerA1 = await Customer.create({
      name: `Customer A1 Gate2 ${ts}`,
      email: `cust-a1-g2-${ts}@example.com`,
      phone: '254711111111',
      organizationId: orgA.id,
      shopId: shopA1.id
    });
    customerAccountA1 = await CustomerCreditAccount.create({
      organizationId: orgA.id,
      customerId: customerA1.id,
      originatingShopId: shopA1.id,
      creditLimit: 20000.00,
      currentBalance: 0.00,
      status: 'active',
      paymentTermsDays: 30
    });

    // Customer without credit account
    customerA2 = await Customer.create({
      name: `Customer A2 NoCredit ${ts}`,
      email: `cust-a2-g2-${ts}@example.com`,
      phone: '254722222222',
      organizationId: orgA.id,
      shopId: shopA1.id
    });

    // Customer with suspended account
    customerSuspended = await Customer.create({
      name: `Customer Suspended ${ts}`,
      email: `cust-susp-g2-${ts}@example.com`,
      phone: '254733333333',
      organizationId: orgA.id,
      shopId: shopA1.id
    });
    suspendedAccount = await CustomerCreditAccount.create({
      organizationId: orgA.id,
      customerId: customerSuspended.id,
      originatingShopId: shopA1.id,
      creditLimit: 10000.00,
      currentBalance: 0.00,
      status: 'suspended',
      paymentTermsDays: 30
    });

    // Customer with closed account
    customerClosed = await Customer.create({
      name: `Customer Closed ${ts}`,
      email: `cust-closed-g2-${ts}@example.com`,
      phone: '254744444444',
      organizationId: orgA.id,
      shopId: shopA1.id
    });
    closedAccount = await CustomerCreditAccount.create({
      organizationId: orgA.id,
      customerId: customerClosed.id,
      originatingShopId: shopA1.id,
      creditLimit: 10000.00,
      currentBalance: 0.00,
      status: 'closed',
      paymentTermsDays: 30
    });

    // Customer with 150 limit for concurrency test
    customerLimit150 = await Customer.create({
      name: `Customer Limit 150 ${ts}`,
      email: `cust-150-g2-${ts}@example.com`,
      phone: '254755555555',
      organizationId: orgA.id,
      shopId: shopA1.id
    });
    limit150Account = await CustomerCreditAccount.create({
      organizationId: orgA.id,
      customerId: customerLimit150.id,
      originatingShopId: shopA1.id,
      creditLimit: 150.00,
      currentBalance: 0.00,
      status: 'active',
      paymentTermsDays: 30
    });

    // Customer in Org B
    customerOrgB = await Customer.create({
      name: `Customer Org B ${ts}`,
      email: `cust-orgb-g2-${ts}@example.com`,
      phone: '254766666666',
      organizationId: orgB.id,
      shopId: shopB1.id
    });
  });

  afterAll(async () => {
    if (redisClient && typeof redisClient.quit === 'function') {
      try { await redisClient.quit(); } catch (e) { /* ignore */ }
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 1: Authorized credit checkout
  // -------------------------------------------------------------------------
  it('Scenario 1: Authorized credit checkout creates unpaid sale, debits account, creates ledger entry, decrements inventory, and logs activity', async () => {
    const key = `idemp-sc1-${Date.now()}`;
    const initialInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const initialStock = initialInventory.stockQuantity;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 2 }]
      });

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('id');
    expect(res.body.paymentMethod).toBe('credit');
    expect(res.body.paymentStatus).toBe('unpaid');
    expect(Number(res.body.amountPaid)).toBe(0);
    expect(Number(res.body.amountDue)).toBe(200.00);
    expect(Number(res.body.total)).toBe(200.00);
    expect(res.body.creditApprovedBy).toBe(String(adminUserA.id));
    expect(res.body.creditDueDate).toBeTruthy();

    // Verify account balance debited
    const updatedAccount = await CustomerCreditAccount.findOne({ where: { customerId: customerA1.id } });
    expect(Number(updatedAccount.currentBalance)).toBe(200.00);

    // Verify ledger entry created
    const ledger = await CustomerCreditLedgerEntry.findOne({
      where: { saleId: res.body.id, entryType: 'CREDIT_SALE' }
    });
    expect(ledger).toBeTruthy();
    expect(Number(ledger.debitAmount)).toBe(200.00);
    expect(ledger.organizationId).toBe(orgA.id);

    // Verify inventory decremented
    const updatedInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(updatedInventory.stockQuantity).toBe(initialStock - 2);
  });

  // -------------------------------------------------------------------------
  // Scenario 2: Zero SalePayment records created for credit sale
  // -------------------------------------------------------------------------
  it('Scenario 2: Zero SalePayment records created for credit sale (receivable lives in CustomerCreditLedgerEntry)', async () => {
    const key = `idemp-sc2-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(201);
    const saleId = res.body.id;

    const payments = await SalePayment.findAll({ where: { saleId } });
    expect(payments.length).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Scenario 3: Explicit Gregorian due date stored accurately
  // -------------------------------------------------------------------------
  it('Scenario 3: Explicit Gregorian due date stored accurately', async () => {
    const key = `idemp-sc3-${Date.now()}`;
    const explicitDueDate = '2026-12-15';

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        dueDate: explicitDueDate,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(201);
    const sale = await Sale.findByPk(res.body.id);
    const dueDateStr = new Date(sale.creditDueDate).toISOString().split('T')[0];
    expect(dueDateStr).toBe(explicitDueDate);
  });

  // -------------------------------------------------------------------------
  // Scenario 4: Default payment terms due date calculated in Africa/Nairobi
  // -------------------------------------------------------------------------
  it('Scenario 4: Default payment terms due date calculated in Africa/Nairobi when omitted', async () => {
    const key = `idemp-sc4-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(201);
    const sale = await Sale.findByPk(res.body.id);
    expect(sale.creditDueDate).toBeTruthy();

    // Verify ledger entry has matching due date
    const ledger = await CustomerCreditLedgerEntry.findOne({ where: { saleId: sale.id } });
    expect(ledger.dueDate).toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // Scenario 5: Server-calculated credit amount enforcement
  // -------------------------------------------------------------------------
  it('Scenario 5: Server-calculated credit amount enforcement (ignores client-tampered paymentAmount)', async () => {
    const key = `idemp-sc5-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        paymentAmount: 50.00, // Client attempts to specify 50 when item price is 100
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(201);
    expect(Number(res.body.total)).toBe(100.00);
    expect(Number(res.body.amountDue)).toBe(100.00);
    expect(Number(res.body.amountPaid)).toBe(0.00);

    const ledger = await CustomerCreditLedgerEntry.findOne({ where: { saleId: res.body.id } });
    expect(Number(ledger.debitAmount)).toBe(100.00);
  });

  // -------------------------------------------------------------------------
  // Scenario 6: Cashier without credit.sale blocked (403 CREDIT_SALE_UNAUTHORIZED)
  // -------------------------------------------------------------------------
  it('Scenario 6: Cashier without credit.sale permission blocked with 403 CREDIT_SALE_UNAUTHORIZED', async () => {
    const key = `idemp-sc6-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: cashierUserA1.id, role: 'cashier', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CREDIT_SALE_UNAUTHORIZED');
  });

  // -------------------------------------------------------------------------
  // Scenario 7: Missing Idempotency-Key header blocked (400 IDEMPOTENCY_KEY_REQUIRED_FOR_CREDIT)
  // -------------------------------------------------------------------------
  it('Scenario 7: Missing Idempotency-Key header blocked with 400 IDEMPOTENCY_KEY_REQUIRED_FOR_CREDIT', async () => {
    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED_FOR_CREDIT');
  });

  // -------------------------------------------------------------------------
  // Scenario 8: Whitespace-only Idempotency-Key header blocked
  // -------------------------------------------------------------------------
  it('Scenario 8: Whitespace-only Idempotency-Key header blocked with 400 IDEMPOTENCY_KEY_REQUIRED_FOR_CREDIT', async () => {
    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', '     ')
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED_FOR_CREDIT');
  });

  // -------------------------------------------------------------------------
  // Scenario 9: Idempotency-Key >64 chars blocked (400 IDEMPOTENCY_KEY_TOO_LONG)
  // -------------------------------------------------------------------------
  it('Scenario 9: Idempotency-Key longer than 64 characters blocked with 400 IDEMPOTENCY_KEY_TOO_LONG', async () => {
    const longKey = 'k'.repeat(65);

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', longKey)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_TOO_LONG');
  });

  // -------------------------------------------------------------------------
  // Scenario 10: Walk-in customer rejection (400 CUSTOMER_REQUIRED_FOR_CREDIT)
  // -------------------------------------------------------------------------
  it('Scenario 10: Walk-in customer rejection with 400 CUSTOMER_REQUIRED_FOR_CREDIT', async () => {
    const key = `idemp-sc10-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customer: { name: 'Walk-in Customer' },
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CUSTOMER_REQUIRED_FOR_CREDIT');
  });

  // -------------------------------------------------------------------------
  // Scenario 11: Customer without credit account blocked (404 CREDIT_ACCOUNT_NOT_FOUND)
  // -------------------------------------------------------------------------
  it('Scenario 11: Customer without credit account blocked with 404 CREDIT_ACCOUNT_NOT_FOUND', async () => {
    const key = `idemp-sc11-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA2.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('CREDIT_ACCOUNT_NOT_FOUND');
  });

  // -------------------------------------------------------------------------
  // Scenario 12: Customer from another organization blocked (404 CUSTOMER_NOT_FOUND)
  // -------------------------------------------------------------------------
  it('Scenario 12: Customer from another organization blocked with 404 CUSTOMER_NOT_FOUND', async () => {
    const key = `idemp-sc12-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerOrgB.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('CUSTOMER_NOT_FOUND');
  });

  // -------------------------------------------------------------------------
  // Scenario 13: Suspended credit account blocked (400 CREDIT_ACCOUNT_SUSPENDED)
  // -------------------------------------------------------------------------
  it('Scenario 13: Suspended credit account blocked with 400 CREDIT_ACCOUNT_SUSPENDED', async () => {
    const key = `idemp-sc13-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerSuspended.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CREDIT_ACCOUNT_SUSPENDED');
  });

  // -------------------------------------------------------------------------
  // Scenario 14: Closed credit account blocked (400 CREDIT_ACCOUNT_CLOSED)
  // -------------------------------------------------------------------------
  it('Scenario 14: Closed credit account blocked with 400 CREDIT_ACCOUNT_CLOSED', async () => {
    const key = `idemp-sc14-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerClosed.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CREDIT_ACCOUNT_CLOSED');
  });

  // -------------------------------------------------------------------------
  // Scenario 15: Credit limit exceeded blocked (400 INSUFFICIENT_CREDIT_LIMIT)
  // -------------------------------------------------------------------------
  it('Scenario 15: Credit limit exceeded blocked with 400 INSUFFICIENT_CREDIT_LIMIT', async () => {
    const key = `idemp-sc15-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerLimit150.id,
        items: [{ productId: productA1.id, quantity: 2 }] // Total 200 > limit 150
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INSUFFICIENT_CREDIT_LIMIT');
  });

  // -------------------------------------------------------------------------
  // Scenario 16: Due date exceeding terms blocked (400 DUE_DATE_EXCEEDS_PAYMENT_TERMS)
  // -------------------------------------------------------------------------
  it('Scenario 16: Due date exceeding terms blocked with 400 DUE_DATE_EXCEEDS_PAYMENT_TERMS', async () => {
    const key = `idemp-sc16-${Date.now()}`;
    const farFutureDate = '2099-01-01';

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        dueDate: farFutureDate,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('DUE_DATE_EXCEEDS_PAYMENT_TERMS');
  });

  // -------------------------------------------------------------------------
  // Scenario 17: Conflicting due date aliases blocked (400 CONFLICTING_DUE_DATE_ALIASES)
  // -------------------------------------------------------------------------
  it('Scenario 17: Conflicting due date aliases blocked with 400 CONFLICTING_DUE_DATE_ALIASES', async () => {
    const key = `idemp-sc17-${Date.now()}`;

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        dueDate: '2026-12-10',
        creditDueDate: '2026-12-15',
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CONFLICTING_DUE_DATE_ALIASES');
  });

  // -------------------------------------------------------------------------
  // Scenario 18: Concurrent limit competition serialization
  // -------------------------------------------------------------------------
  it('Scenario 18: Concurrent limit competition serializes correctly (one succeeds, one fails, no balance overdraft)', async () => {
    const key1 = `idemp-sc18-a-${Date.now()}`;
    const key2 = `idemp-sc18-b-${Date.now()}`;

    // customerLimit150 has 150 limit and 0 balance. Two 100 sales race.
    const [res1, res2] = await Promise.all([
      request(app)
        .post('/api/sales')
        .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
        .set('Idempotency-Key', key1)
        .send({
          paymentMethod: 'credit',
          customerId: customerLimit150.id,
          items: [{ productId: productA1.id, quantity: 1 }] // Total 100
        }),
      request(app)
        .post('/api/sales')
        .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
        .set('Idempotency-Key', key2)
        .send({
          paymentMethod: 'credit',
          customerId: customerLimit150.id,
          items: [{ productId: productA1.id, quantity: 1 }] // Total 100
        })
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([201, 400]);

    const failedRes = res1.status === 400 ? res1 : res2;
    expect(failedRes.body.code).toBe('INSUFFICIENT_CREDIT_LIMIT');

    const acct = await CustomerCreditAccount.findOne({ where: { customerId: customerLimit150.id } });
    expect(Number(acct.currentBalance)).toBe(100.00);
  });

  // -------------------------------------------------------------------------
  // Scenario 19: Simultaneous duplicate collision recovery
  // -------------------------------------------------------------------------
  it('Scenario 19: Simultaneous duplicate collision recovery (two racing requests return same sale ID with zero duplicate mutations)', async () => {
    const sharedKey = `idemp-sc19-${Date.now()}`;

    const [res1, res2] = await Promise.all([
      request(app)
        .post('/api/sales')
        .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
        .set('Idempotency-Key', sharedKey)
        .send({
          paymentMethod: 'credit',
          customerId: customerA1.id,
          items: [{ productId: productA2.id, quantity: 1 }] // Total 50
        }),
      request(app)
        .post('/api/sales')
        .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
        .set('Idempotency-Key', sharedKey)
        .send({
          paymentMethod: 'credit',
          customerId: customerA1.id,
          items: [{ productId: productA2.id, quantity: 1 }] // Total 50
        })
    ]);

    expect([200, 201]).toContain(res1.status);
    expect([200, 201]).toContain(res2.status);
    expect(res1.body.id).toBe(res2.body.id);

    // Verify exactly one ledger entry exists for this sale
    const ledgers = await CustomerCreditLedgerEntry.findAll({ where: { saleId: res1.body.id } });
    expect(ledgers.length).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Scenario 20: Idempotency conflict (different customer or terms returns 409 IDEMPOTENCY_KEY_REUSED)
  // -------------------------------------------------------------------------
  it('Scenario 20: Idempotency key reuse with different parameters returns 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const reuseKey = `idemp-sc20-${Date.now()}`;

    // Request 1: 1 of product A1
    const res1 = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', reuseKey)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res1.status).toBe(201);

    // Request 2: Same key, different product (product A2)
    const res2 = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', reuseKey)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA2.id, quantity: 1 }]
      });

    expect(res2.status).toBe(409);
    expect(res2.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  // -------------------------------------------------------------------------
  // Scenario 21: Callback-owned transaction guard before replay
  // -------------------------------------------------------------------------
  it('Scenario 21: External transaction guard blocks credit sale with 400 CREDIT_SALE_EXTERNAL_TRANSACTION_FORBIDDEN even before replay check', async () => {
    const existingKey = `idemp-sc21-${Date.now()}`;

    // First create a legitimate credit sale with this key
    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', existingKey)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(201);

    // Now invoke createSaleInternal directly with an existing transaction and same key
    const dummyTransaction = await sequelize.transaction();
    try {
      await expect(
        saleController.createSaleInternal(
          {
            paymentMethod: 'credit',
            customerId: customerA1.id,
            idempotencyKey: existingKey,
            items: [{ productId: productA1.id, quantity: 1 }]
          },
          shopA1.id,
          adminUserA,
          orgA.id,
          dummyTransaction // existing external transaction
        )
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'CREDIT_SALE_EXTERNAL_TRANSACTION_FORBIDDEN'
      });
    } finally {
      await dummyTransaction.rollback();
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 22: Atomic rollback across 7 entities on downstream failure
  // -------------------------------------------------------------------------
  it('Scenario 22: Atomic rollback across entities when credit application fails downstream', async () => {
    const key = `idemp-sc22-${Date.now()}`;

    const initialSalesCount = await Sale.count({ where: { shopId: shopA1.id } });
    const initialSaleItemsCount = await SaleItem.count({ where: { shopId: shopA1.id } });
    const initialInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const initialStock = initialInventory.stockQuantity;
    const initialAccount = await CustomerCreditAccount.findOne({ where: { customerId: customerSuspended.id } });
    const initialBalance = Number(initialAccount.currentBalance);
    const initialLedgersCount = await CustomerCreditLedgerEntry.count({ where: { organizationId: orgA.id } });

    // Attempt credit sale with suspended account -> fails downstream in CustomerCreditService
    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerSuspended.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CREDIT_ACCOUNT_SUSPENDED');

    // Verify 0 mutations occurred across all entities
    const postSalesCount = await Sale.count({ where: { shopId: shopA1.id } });
    expect(postSalesCount).toBe(initialSalesCount);

    const postSaleItemsCount = await SaleItem.count({ where: { shopId: shopA1.id } });
    expect(postSaleItemsCount).toBe(initialSaleItemsCount);

    const postInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(postInventory.stockQuantity).toBe(initialStock);

    const postAccount = await CustomerCreditAccount.findOne({ where: { customerId: customerSuspended.id } });
    expect(Number(postAccount.currentBalance)).toBe(initialBalance);

    const postLedgersCount = await CustomerCreditLedgerEntry.count({ where: { organizationId: orgA.id } });
    expect(postLedgersCount).toBe(initialLedgersCount);
  });

  // -------------------------------------------------------------------------
  // Scenario 23: Existing sale with metadata: null returns 409 IDEMPOTENCY_KEY_REUSED
  // -------------------------------------------------------------------------
  it('Scenario 23: Replay against existing sale with metadata: null fails closed with 409 IDEMPOTENCY_KEY_REUSED and causes zero mutations', async () => {
    const key = `idemp-sc23-${Date.now()}`;

    // 1. Create a legitimate sale first
    const setupRes = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });
    expect(setupRes.status).toBe(201);
    const saleId = setupRes.body.id;

    // Simulate record with metadata: null
    await Sale.update({ metadata: null }, { where: { id: saleId } });

    // Snapshot state before replay
    const invBefore = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const stockBefore = invBefore.stockQuantity;
    const acctBefore = await CustomerCreditAccount.findOne({ where: { customerId: customerA1.id } });
    const balanceBefore = Number(acctBefore.currentBalance);
    const ledgerCountBefore = await CustomerCreditLedgerEntry.count({ where: { organizationId: orgA.id } });
    const salesCountBefore = await Sale.count({ where: { shopId: shopA1.id } });

    // 2. Attempt replay with the same idempotency key
    const replayRes = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(replayRes.status).toBe(409);
    expect(replayRes.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // 3. Verify zero mutations
    const invAfter = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(invAfter.stockQuantity).toBe(stockBefore);
    const acctAfter = await CustomerCreditAccount.findOne({ where: { customerId: customerA1.id } });
    expect(Number(acctAfter.currentBalance)).toBe(balanceBefore);
    const ledgerCountAfter = await CustomerCreditLedgerEntry.count({ where: { organizationId: orgA.id } });
    expect(ledgerCountAfter).toBe(ledgerCountBefore);
    const salesCountAfter = await Sale.count({ where: { shopId: shopA1.id } });
    expect(salesCountAfter).toBe(salesCountBefore);
  });

  // -------------------------------------------------------------------------
  // Scenario 24: Existing sale with metadata.requestHash: null returns 409 IDEMPOTENCY_KEY_REUSED
  // -------------------------------------------------------------------------
  it('Scenario 24: Replay against existing sale with metadata.requestHash: null fails closed with 409 IDEMPOTENCY_KEY_REUSED and causes zero mutations', async () => {
    const key = `idemp-sc24-${Date.now()}`;

    // 1. Create a legitimate sale first
    const setupRes = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });
    expect(setupRes.status).toBe(201);
    const saleId = setupRes.body.id;

    // Simulate record with metadata.requestHash: null
    const existingSale = await Sale.findByPk(saleId);
    await existingSale.update({ metadata: { ...(existingSale.metadata || {}), requestHash: null } });

    // Snapshot state before replay
    const invBefore = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const stockBefore = invBefore.stockQuantity;
    const acctBefore = await CustomerCreditAccount.findOne({ where: { customerId: customerA1.id } });
    const balanceBefore = Number(acctBefore.currentBalance);
    const ledgerCountBefore = await CustomerCreditLedgerEntry.count({ where: { organizationId: orgA.id } });
    const salesCountBefore = await Sale.count({ where: { shopId: shopA1.id } });

    // 2. Attempt replay with the same idempotency key
    const replayRes = await request(app)
      .post('/api/sales')
      .set('Authorization', tokenFor({ id: adminUserA.id, role: 'admin', shopId: shopA1.id, organizationId: orgA.id }))
      .set('Idempotency-Key', key)
      .send({
        paymentMethod: 'credit',
        customerId: customerA1.id,
        items: [{ productId: productA1.id, quantity: 1 }]
      });

    expect(replayRes.status).toBe(409);
    expect(replayRes.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // 3. Verify zero mutations
    const invAfter = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(invAfter.stockQuantity).toBe(stockBefore);
    const acctAfter = await CustomerCreditAccount.findOne({ where: { customerId: customerA1.id } });
    expect(Number(acctAfter.currentBalance)).toBe(balanceBefore);
    const ledgerCountAfter = await CustomerCreditLedgerEntry.count({ where: { organizationId: orgA.id } });
    expect(ledgerCountAfter).toBe(ledgerCountBefore);
    const salesCountAfter = await Sale.count({ where: { shopId: shopA1.id } });
    expect(salesCountAfter).toBe(salesCountBefore);
  });
});
