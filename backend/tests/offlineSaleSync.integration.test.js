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
  Subscription
} = require('../src/models');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');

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

describe('Phase 2B.2.2 Gate 1: Offline Synchronization Separation Integration Tests', () => {
  let orgA, orgB;
  let shopA1, shopB1;
  let cashierUserA1, managerUserA, cashierUserB;
  let defaultPlan;
  let categoryA, productA1, inventoryA1;
  let customerA1;

  beforeAll(async () => {
    await sequelize.authenticate();

    const ts = Date.now() + '_' + Math.floor(Math.random() * 100000);

    // 1. Subscription Plan
    defaultPlan = await Plan.findOne();

    // 2. Setup Organizations
    orgA = await Organization.create({
      name: `Org A Sync ${ts}`,
      slug: `org-a-sync-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    orgB = await Organization.create({
      name: `Org B Sync ${ts}`,
      slug: `org-b-sync-${ts}`,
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
      name: `Shop A1 Sync ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      currency: 'KES'
    });

    shopB1 = await Shop.create({
      name: `Shop B1 Sync ${ts}`,
      organizationId: orgB.id,
      status: 'active',
      currency: 'KES'
    });

    // 5. Seed Permissions
    await ensureOrgRolePermissionsSeeded(orgA.id);
    await ensureOrgRolePermissionsSeeded(orgB.id);

    // 6. Setup Category & Product & Inventory
    categoryA = await Category.create({
      name: `Cat A Sync ${ts}`,
      shopId: shopA1.id,
      organizationId: orgA.id
    });

    productA1 = await Product.create({
      name: `Product A1 Sync ${ts}`,
      sku: `SKU-A1-SYNC-${ts}`,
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
      stockQuantity: 100
    });

    // 7. Setup Users
    cashierUserA1 = await User.create({
      name: `Cashier A1 Sync ${ts}`,
      email: `cashier-a1-sync-${ts}@example.com`,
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
      name: `Manager A Sync ${ts}`,
      email: `manager-a-sync-${ts}@example.com`,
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

    cashierUserB = await User.create({
      name: `Cashier B Sync ${ts}`,
      email: `cashier-b-sync-${ts}@example.com`,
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

    // 8. Setup Registered Customer in Org A
    customerA1 = await Customer.create({
      name: `Customer Sync ${ts}`,
      email: `cust-sync-${ts}@example.com`,
      phone: '254712345678',
      organizationId: orgA.id,
      shopId: shopA1.id
    });
  });

  afterAll(async () => {
    if (redisClient && typeof redisClient.quit === 'function') {
      try { await redisClient.quit(); } catch (e) { /* ignore */ }
    }
  });

  // -------------------------------------------------------------------------
  // 1. Offline cash sale synchronization
  // -------------------------------------------------------------------------
  test('1. Offline cash sale synchronization succeeds via POST /api/sales/sync', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 2, price: 100.00 }],
      total: 200.00,
      paymentMethod: 'cash',
      paymentAmount: 200.00,
      idempotencyKey
    };

    const initialInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('id');
    expect(res.body.paymentMethod).toBe('cash');
    expect(res.body.paymentStatus).toBe('completed');

    // Verify inventory decremented
    const updatedInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(updatedInventory.stockQuantity).toBe(initialInventory.stockQuantity - 2);

    // Verify Sale and SalePayment created
    const createdSale = await Sale.findByPk(res.body.id);
    expect(createdSale).not.toBeNull();
    const payments = await SalePayment.findAll({ where: { saleId: res.body.id } });
    expect(payments.length).toBeGreaterThanOrEqual(1);
    expect(payments[0].paymentMethod).toBe('cash');
  });

  // -------------------------------------------------------------------------
  // 2. Offline credit sale rejection
  // -------------------------------------------------------------------------
  test('2. Offline credit sale rejection via POST /api/sales/sync returns 400 OFFLINE_PAYMENT_METHOD_UNSUPPORTED', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'credit',
      paymentAmount: 100.00,
      customerId: customerA1.id,
      idempotencyKey
    };

    const initialInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const initialSaleCount = await Sale.count({ where: { shopId: shopA1.id } });
    const initialPaymentCount = await SalePayment.count({ where: { shopId: shopA1.id } });
    const initialMovementCount = await StockMovement.count({ where: { shopId: shopA1.id } });

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
    expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');

    // Assert zero database mutations across all entities
    expect(await Sale.count({ where: { shopId: shopA1.id } })).toBe(initialSaleCount);
    expect(await SalePayment.count({ where: { shopId: shopA1.id } })).toBe(initialPaymentCount);
    expect(await StockMovement.count({ where: { shopId: shopA1.id } })).toBe(initialMovementCount);

    const postInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(postInventory.stockQuantity).toBe(initialInventory.stockQuantity);
  });

  // -------------------------------------------------------------------------
  // 3. Offline split cash-plus-credit rejection
  // -------------------------------------------------------------------------
  test('3. Offline split cash-plus-credit rejection returns 400 OFFLINE_PAYMENT_METHOD_UNSUPPORTED', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'split',
      payments: [
        { paymentMethod: 'cash', amount: 40.00 },
        { paymentMethod: 'credit', amount: 60.00 }
      ],
      customerId: customerA1.id,
      idempotencyKey
    };

    const initialInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const initialSaleCount = await Sale.count({ where: { shopId: shopA1.id } });

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
    expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');

    // Assert zero mutations
    expect(await Sale.count({ where: { shopId: shopA1.id } })).toBe(initialSaleCount);
    const postInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(postInventory.stockQuantity).toBe(initialInventory.stockQuantity);
  });

  // -------------------------------------------------------------------------
  // 4. Client-supplied isOfflineSync: false cannot bypass restriction
  // -------------------------------------------------------------------------
  test('4. Client-supplied isOfflineSync: false in body cannot bypass restriction on /sync', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      isOfflineSync: false,
      isOnline: true,
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'credit',
      customerId: customerA1.id,
      idempotencyKey
    };

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
    expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');
  });

  // -------------------------------------------------------------------------
  // 5. Client-supplied headers cannot bypass restriction
  // -------------------------------------------------------------------------
  test('5. Client-supplied headers cannot bypass restriction on /sync', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'credit',
      customerId: customerA1.id,
      idempotencyKey
    };

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .set('x-offline-sync', 'false')
      .set('x-online-checkout', 'true')
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
    expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');
  });

  // -------------------------------------------------------------------------
  // 5b. Offline mobile / M-Pesa sale rejection
  // -------------------------------------------------------------------------
  test('5b. Offline mobile/M-Pesa payment rejection via POST /api/sales/sync returns 400 OFFLINE_PAYMENT_METHOD_UNSUPPORTED', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'mobile',
      paymentAmount: 100.00,
      mpesaReference: 'QWE1234567',
      idempotencyKey
    };

    const initialInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const initialSaleCount = await Sale.count({ where: { shopId: shopA1.id } });
    const initialPaymentCount = await SalePayment.count({ where: { shopId: shopA1.id } });

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
    expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');

    // Assert zero mutations
    expect(await Sale.count({ where: { shopId: shopA1.id } })).toBe(initialSaleCount);
    expect(await SalePayment.count({ where: { shopId: shopA1.id } })).toBe(initialPaymentCount);
    const postInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(postInventory.stockQuantity).toBe(initialInventory.stockQuantity);
  });

  // -------------------------------------------------------------------------
  // 5c. Offline card sale rejection
  // -------------------------------------------------------------------------
  test('5c. Offline card payment rejection via POST /api/sales/sync returns 400 OFFLINE_PAYMENT_METHOD_UNSUPPORTED', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'card',
      paymentAmount: 100.00,
      gatewayRef: 'CARD-REF-FABRICATED-999',
      idempotencyKey
    };

    const initialInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const initialSaleCount = await Sale.count({ where: { shopId: shopA1.id } });

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
    expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');

    expect(await Sale.count({ where: { shopId: shopA1.id } })).toBe(initialSaleCount);
    const postInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(postInventory.stockQuantity).toBe(initialInventory.stockQuantity);
  });

  // -------------------------------------------------------------------------
  // 5d. Offline check and store_credit payment rejection
  // -------------------------------------------------------------------------
  test('5d. Offline check and store_credit payment rejection via POST /api/sales/sync returns 400 OFFLINE_PAYMENT_METHOD_UNSUPPORTED', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    for (const method of ['check', 'store_credit']) {
      const idempotencyKey = crypto.randomUUID();
      const payload = {
        items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
        total: 100.00,
        paymentMethod: method,
        paymentAmount: 100.00,
        idempotencyKey
      };

      const res = await request(app)
        .post('/api/sales/sync')
        .set('Authorization', token)
        .set('Idempotency-Key', idempotencyKey)
        .send(payload);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
      expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');
    }
  });

  // -------------------------------------------------------------------------
  // 5e. Offline split payment rejection (cash + card)
  // -------------------------------------------------------------------------
  test('5e. Offline split cash-plus-card rejection returns 400 OFFLINE_PAYMENT_METHOD_UNSUPPORTED', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'cash',
      payments: [
        { paymentMethod: 'cash', amount: 50.00 },
        { paymentMethod: 'card', amount: 50.00, gatewayRef: 'CARD-SPLIT-REF' }
      ],
      idempotencyKey
    };

    const initialSaleCount = await Sale.count({ where: { shopId: shopA1.id } });

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
    expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');
    expect(await Sale.count({ where: { shopId: shopA1.id } })).toBe(initialSaleCount);
  });

  // -------------------------------------------------------------------------
  // 5f. Offline rejection when payments array is present even if single cash entry
  // -------------------------------------------------------------------------
  test('5f. Offline rejection when payments array is populated returns 400 OFFLINE_PAYMENT_METHOD_UNSUPPORTED', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'cash',
      payments: [
        { paymentMethod: 'cash', amount: 100.00 }
      ],
      idempotencyKey
    };

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
    expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');
  });

  // -------------------------------------------------------------------------
  // 5g. Offline rejection when paymentMethod is missing, null, or undefined
  // -------------------------------------------------------------------------
  test('5g. Offline rejection when paymentMethod is omitted, null, or undefined (no inferred cash)', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    for (const testVal of [undefined, null]) {
      const idempotencyKey = crypto.randomUUID();
      const payload = {
        items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
        total: 100.00,
        idempotencyKey
      };
      if (testVal !== undefined) {
        payload.paymentMethod = testVal;
      }

      const res = await request(app)
        .post('/api/sales/sync')
        .set('Authorization', token)
        .set('Idempotency-Key', idempotencyKey)
        .send(payload);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
      expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');
    }
  });

  // -------------------------------------------------------------------------
  // 5h. Offline rejection when paymentMethod is non-string or whitespace only
  // -------------------------------------------------------------------------
  test('5h. Offline rejection when paymentMethod is non-string, empty, or whitespace-only', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    for (const invalidMethod of [123, true, {}, '', '   ']) {
      const idempotencyKey = crypto.randomUUID();
      const payload = {
        items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
        total: 100.00,
        paymentMethod: invalidMethod,
        idempotencyKey
      };

      const res = await request(app)
        .post('/api/sales/sync')
        .set('Authorization', token)
        .set('Idempotency-Key', idempotencyKey)
        .send(payload);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('OFFLINE_PAYMENT_METHOD_UNSUPPORTED');
      expect(res.body.error).toBe('Offline synchronization only supports cash sales. Non-cash and split payments are forbidden.');
    }
  });

  // -------------------------------------------------------------------------
  // 5i. Case-insensitivity and whitespace normalization for cash
  // -------------------------------------------------------------------------
  test('5i. Case-insensitivity and whitespace normalization for cash succeeds on /sync', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    for (const cashVariant of ['  CASH  ', 'Cash', 'CASH']) {
      const idempotencyKey = crypto.randomUUID();
      const payload = {
        items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
        total: 100.00,
        paymentMethod: cashVariant,
        paymentAmount: 100.00,
        idempotencyKey
      };

      const res = await request(app)
        .post('/api/sales/sync')
        .set('Authorization', token)
        .set('Idempotency-Key', idempotencyKey)
        .send(payload);

      expect(res.status).toBe(201);
      expect(res.body).toHaveProperty('id');
      expect(res.body.paymentMethod).toBe('cash');
    }
  });

  // -------------------------------------------------------------------------
  // 6. Normal online cash checkout remains functional
  // -------------------------------------------------------------------------
  test('6. Normal online cash checkout via POST /api/sales remains functional', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'cash',
      paymentAmount: 100.00,
      idempotencyKey
    };

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('id');
    expect(res.body.paymentMethod).toBe('cash');
    expect(res.body.paymentStatus).toBe('completed');
  });

  // -------------------------------------------------------------------------
  // 6b. Normal online card checkout via POST /api/sales remains functional
  // -------------------------------------------------------------------------
  test('6b. Normal online card checkout via POST /api/sales remains functional', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'card',
      paymentAmount: 100.00,
      paymentReference: `CARD-ONLINE-${Date.now()}`,
      idempotencyKey
    };

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('id');
    expect(res.body.paymentMethod).toBe('card');
  });

  // -------------------------------------------------------------------------
  // 7. Authentication middleware is enforced on /sync
  // -------------------------------------------------------------------------
  test('7. Unauthenticated request to /sync returns HTTP 401', async () => {
    const res = await request(app)
      .post('/api/sales/sync')
      .send({
        items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
        total: 100.00,
        paymentMethod: 'cash'
      });

    expect(res.status).toBe(401);
  });

  // -------------------------------------------------------------------------
  // 8. Authorization and shop isolation are enforced on /sync
  // -------------------------------------------------------------------------
  test('8. Authorization and shop isolation are enforced on /sync (HTTP 403 SHOP_ACCESS_DENIED)', async () => {
    // Cashier B is assigned to Shop B1 in Org B, attempting to access Shop A1
    const token = tokenFor({
      id: cashierUserB.id,
      organizationId: orgB.id,
      shopId: shopB1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const res = await request(app)
      .post(`/api/sales/sync?shopId=${shopA1.id}`)
      .set('Authorization', token)
      .send({
        items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
        total: 100.00,
        paymentMethod: 'cash'
      });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SHOP_ACCESS_DENIED');
  });

  // -------------------------------------------------------------------------
  // 9. Subscription middleware is enforced on /sync
  // -------------------------------------------------------------------------
  test('9. Subscription middleware is enforced on /sync (HTTP 403 SUBSCRIPTION_REQUIRED)', async () => {
    // Create organization without an active subscription (Zero Sub triggers entitlement test check)
    const ts = Date.now() + '_' + Math.floor(Math.random() * 10000);
    const unsubsOrg = await Organization.create({
      name: `Zero Sub Org ${ts}`,
      slug: `zero-sub-org-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    const unsubsShop = await Shop.create({
      name: `Unsubscribed Shop ${ts}`,
      organizationId: unsubsOrg.id,
      status: 'active',
      currency: 'KES'
    });

    const unsubsUser = await User.create({
      name: `Unsubscribed Cashier ${ts}`,
      email: `unsub-cashier-${ts}@example.com`,
      password: 'Password123!',
      role: 'cashier',
      shopId: unsubsShop.id,
      organizationId: unsubsOrg.id,
      authzVersion: 1
    });
    const unsubsMem = await OrganizationMembership.create({
      organizationId: unsubsOrg.id,
      userId: unsubsUser.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: unsubsMem.id,
      shopId: unsubsShop.id
    });

    const token = tokenFor({
      id: unsubsUser.id,
      organizationId: unsubsOrg.id,
      shopId: unsubsShop.id,
      role: 'cashier',
      authzVersion: 1
    });

    const res = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .send({
        items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
        total: 100.00,
        paymentMethod: 'cash'
      });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SUBSCRIPTION_REQUIRED');
  });

  // -------------------------------------------------------------------------
  // 10. Repeated synchronization with same idempotency key preserves idempotency
  // -------------------------------------------------------------------------
  test('10. Repeated synchronization with the same idempotency key does not duplicate sales or inventory deductions', async () => {
    const token = tokenFor({
      id: cashierUserA1.id,
      organizationId: orgA.id,
      shopId: shopA1.id,
      role: 'cashier',
      authzVersion: 1
    });

    const idempotencyKey = crypto.randomUUID();
    const payload = {
      items: [{ productId: productA1.id, quantity: 1, price: 100.00 }],
      total: 100.00,
      paymentMethod: 'cash',
      paymentAmount: 100.00,
      idempotencyKey
    };

    const initialInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    const initialSaleCount = await Sale.count({ where: { shopId: shopA1.id } });

    // First submission
    const res1 = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(res1.status).toBe(201);
    const saleId1 = res1.body.id;

    const midInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(midInventory.stockQuantity).toBe(initialInventory.stockQuantity - 1);
    expect(await Sale.count({ where: { shopId: shopA1.id } })).toBe(initialSaleCount + 1);

    // Duplicate re-submission with identical payload and key
    const res2 = await request(app)
      .post('/api/sales/sync')
      .set('Authorization', token)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect([200, 201]).toContain(res2.status);
    expect(res2.body.id).toBe(saleId1);

    // Assert NO additional sale was created and NO additional inventory was decremented
    expect(await Sale.count({ where: { shopId: shopA1.id } })).toBe(initialSaleCount + 1);
    const finalInventory = await Inventory.findOne({ where: { productId: productA1.id, shopId: shopA1.id } });
    expect(finalInventory.stockQuantity).toBe(midInventory.stockQuantity);
  });
});
