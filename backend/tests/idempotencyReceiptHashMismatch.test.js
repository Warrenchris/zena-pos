const sequelize = require('../src/config/database');
const {
  Shop,
  Organization,
  Product,
  Inventory,
  Sale,
  SaleItem,
  SalePayment,
  StockMovement,
  ActivityLog,
  User,
  SystemSettings
} = require('../src/models');
const saleController = require('../src/controllers/saleController');
const EnhancedSaleService = require('../src/services/EnhancedSaleService');

describe('Item 5: Idempotency Key Reused with Different Payload on Receipt/Token Match', () => {
  let org;
  let shop;
  let testUser;
  let product1, product2;

  beforeAll(async () => {
    await sequelize.authenticate();

    org = await Organization.create({
      name: 'Idem Hash Org ' + Date.now(),
      slug: 'idem-hash-org-' + Date.now(),
      currency: 'KES',
      status: 'active'
    });

    shop = await Shop.create({
      name: 'Idem Hash Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });

    await SystemSettings.create({ shopId: shop.id, taxRate: 0, taxInclusive: false });

    testUser = await User.create({
      name: 'Idem Hash Auditor',
      email: `auditor-${Date.now()}@idemhash.com`,
      password: 'hashedPassword123',
      role: 'cashier',
      organizationId: org.id,
      shopId: shop.id
    });

    product1 = await Product.create({
      name: 'Product 1',
      sku: 'IDEM-P1-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    product2 = await Product.create({
      name: 'Product 2',
      sku: 'IDEM-P2-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    await Inventory.create({ productId: product1.id, shopId: shop.id, stockQuantity: 500 });
    await Inventory.create({ productId: product2.id, shopId: shop.id, stockQuantity: 500 });
  });

  afterAll(async () => {
    try {
      if (shop) {
        await StockMovement.destroy({ where: { shopId: shop.id } });
        await SalePayment.destroy({ where: { shopId: shop.id } });
        await SaleItem.destroy({ where: { shopId: shop.id } });
        await Sale.destroy({ where: { shopId: shop.id } });
        await Inventory.destroy({ where: { shopId: shop.id } });
        await Product.destroy({ where: { shopId: shop.id } });
        await SystemSettings.destroy({ where: { shopId: shop.id } });
        await ActivityLog.destroy({ where: { shopId: shop.id } });
        await User.destroy({ where: { id: testUser.id } });
        await Shop.destroy({ where: { id: shop.id } });
      }
      if (org) await Organization.destroy({ where: { id: org.id } });
    } catch (e) {
      console.warn('Cleanup error:', e.message);
    }

    try {
      const redisClient = require('../src/config/redis');
      if (redisClient && redisClient.status !== 'end') {
        await redisClient.quit();
      }
    } catch (e) {}

    try {
      await sequelize.close();
    } catch (e) {}
  });

  it('1. createSaleInternal throws 409 IDEMPOTENCY_KEY_REUSED when receiptNumber matches same key with different payload', async () => {
    const key = `idem-key-receipt-${Date.now()}`;
    const receiptNum = 'R-TEST-000001';

    // First call: creates sale
    const saleData1 = {
      items: [{ productId: product1.id, quantity: 1, price: 50.0 }],
      paymentMethod: 'cash',
      paymentAmount: 50.0,
      total: 50.0,
      receiptNumber: receiptNum,
      idempotencyKey: key
    };

    const firstSale = await saleController.createSaleInternal(saleData1, shop.id, testUser, org.id);
    expect(firstSale).toBeDefined();

    // Second call: same receiptNumber, same key, DIFFERENT payload (total 100 with product 2)
    const saleData2 = {
      items: [{ productId: product2.id, quantity: 2, price: 50.0 }],
      paymentMethod: 'cash',
      paymentAmount: 100.0,
      total: 100.0,
      receiptNumber: receiptNum,
      idempotencyKey: key
    };

    let threw = false;
    let thrownError = null;
    try {
      await saleController.createSaleInternal(saleData2, shop.id, testUser, org.id);
    } catch (err) {
      threw = true;
      thrownError = err;
    }

    expect(threw).toBe(true);
    expect(thrownError.statusCode).toBe(409);
    expect(thrownError.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('2. EnhancedSaleService.createSplitPaymentSale throws 409 IDEMPOTENCY_KEY_REUSED on receiptNumber hash mismatch', async () => {
    const key = `idem-key-split-${Date.now()}`;
    const receiptNum = 'R-TEST-000002';

    // First call: creates split sale
    const body1 = {
      items: [{ productId: product1.id, quantity: 1, price: 50.0 }],
      payments: [
        { paymentMethod: 'cash', amount: 25.0 },
        { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-idem1-${Date.now()}` }
      ],
      total: 50.0,
      receiptNumber: receiptNum,
      idempotencyKey: key
    };

    const req1 = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };
    const firstSplit = await EnhancedSaleService.createSplitPaymentSale(body1, req1);
    expect(firstSplit).toBeDefined();

    // Second call: same receiptNumber, same key, DIFFERENT total / items
    const body2 = {
      items: [{ productId: product2.id, quantity: 2, price: 50.0 }],
      payments: [
        { paymentMethod: 'cash', amount: 50.0 },
        { paymentMethod: 'card', amount: 50.0, gatewayRef: `ref-idem2-${Date.now()}` }
      ],
      total: 100.0,
      receiptNumber: receiptNum,
      idempotencyKey: key
    };

    let threw = false;
    let thrownError = null;
    try {
      await EnhancedSaleService.createSplitPaymentSale(body2, req1);
    } catch (err) {
      threw = true;
      thrownError = err;
    }

    expect(threw).toBe(true);
    expect(thrownError.statusCode).toBe(409);
    expect(thrownError.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('3. Split sale race: returns existing sale when first idempotency lookup misses, no transaction leak', async () => {
    const key = `race-idem-key-${Date.now()}`;
    const receiptNum = 'R-RACE-000001';

    const splitBody = {
      items: [{ productId: product1.id, quantity: 1, price: 50.0 }],
      payments: [
        { paymentMethod: 'cash', amount: 25.0 },
        { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-race1-${Date.now()}` }
      ],
      total: 50.0,
      receiptNumber: receiptNum,
      idempotencyKey: key
    };

    const req = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };

    // Pre-insert a sale with the same idempotencyKey, receiptNumber, and matching requestHash
    const { generateSaleFingerprint } = require('../src/utils/idempotencyUtils');
    const requestHash = generateSaleFingerprint({ ...splitBody, payments: splitBody.payments, paymentMethod: 'split' }, shop.id);

    const preInserted = await Sale.create({
      shopId: shop.id,
      organizationId: org.id,
      invoiceNumber: `20261115-RACE-${Date.now()}`,
      receiptNumber: receiptNum,
      idempotencyKey: key,
      status: 'completed',
      saleStatus: 'completed',
      total: 50.0,
      paymentAmount: 50.0,
      paymentMethod: 'split',
      metadata: { requestHash }
    });

    // Stub Sale.findOne so the FIRST lookup by idempotencyKey returns null
    const originalFindOne = Sale.findOne;
    let firstCall = true;
    jest.spyOn(Sale, 'findOne').mockImplementation(async function (options) {
      if (firstCall && options?.where?.idempotencyKey === key) {
        firstCall = false;
        return null;
      }
      return originalFindOne.apply(this, arguments);
    });

    try {
      // (1) Call createSplitPaymentSale - must return existing sale
      const result = await EnhancedSaleService.createSplitPaymentSale(splitBody, req);
      expect(result).toBeDefined();
      expect(result.id).toBe(preInserted.id);

      // (2) Lock-wait check on test connection: set innodb_lock_wait_timeout = 3
      // and assert no ER_LOCK_WAIT_TIMEOUT when acquiring exclusive lock on inventory
      await sequelize.query('SET SESSION innodb_lock_wait_timeout = 3');

      const testLockTx = await sequelize.transaction();
      try {
        await sequelize.query('SET SESSION innodb_lock_wait_timeout = 3', { transaction: testLockTx });
        await Inventory.findOne({
          where: { productId: product1.id, shopId: shop.id },
          lock: testLockTx.LOCK.UPDATE,
          transaction: testLockTx
        });
        await testLockTx.commit();
      } catch (lockErr) {
        try { await testLockTx.rollback(); } catch (_) {}
        expect(lockErr?.original?.code).not.toBe('ER_LOCK_WAIT_TIMEOUT');
        expect(lockErr?.parent?.code).not.toBe('ER_LOCK_WAIT_TIMEOUT');
        throw lockErr;
      }

      // A second, normal createSplitPaymentSale on the same shop and same products
      // commits without lock wait timeout
      const secondBody = {
        items: [{ productId: product1.id, quantity: 1, price: 50.0 }],
        payments: [
          { paymentMethod: 'cash', amount: 25.0 },
          { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-second-${Date.now()}` }
        ],
        total: 50.0,
        idempotencyKey: `race-second-${Date.now()}`
      };

      let secondError = null;
      let secondSale = null;
      try {
        secondSale = await EnhancedSaleService.createSplitPaymentSale(secondBody, req);
      } catch (err) {
        secondError = err;
      }

      expect(secondError).toBeNull();
      if (secondError) {
        expect(secondError.original?.code).not.toBe('ER_LOCK_WAIT_TIMEOUT');
        expect(secondError.parent?.code).not.toBe('ER_LOCK_WAIT_TIMEOUT');
      }
      expect(secondSale).toBeDefined();
    } finally {
      Sale.findOne.mockRestore();
    }
  });

  it('4. Split sale race: throws 409 IDEMPOTENCY_KEY_REUSED on hash mismatch with no leftover transaction', async () => {
    const key = `race-mismatch-key-${Date.now()}`;
    const receiptNum = 'R-RACE-000002';

    const splitBody = {
      items: [{ productId: product1.id, quantity: 1, price: 50.0 }],
      payments: [
        { paymentMethod: 'cash', amount: 25.0 },
        { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-race2-${Date.now()}` }
      ],
      total: 50.0,
      receiptNumber: receiptNum,
      idempotencyKey: key
    };

    const req = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };

    // Pre-insert with a DIFFERENT requestHash
    await Sale.create({
      shopId: shop.id,
      organizationId: org.id,
      invoiceNumber: `20261115-RACE2-${Date.now()}`,
      receiptNumber: receiptNum,
      idempotencyKey: key,
      status: 'completed',
      saleStatus: 'completed',
      total: 50.0,
      paymentAmount: 50.0,
      paymentMethod: 'split',
      metadata: { requestHash: 'completely-different-hash-value' }
    });

    // Stub Sale.findOne so the FIRST lookup by idempotencyKey returns null
    const originalFindOne = Sale.findOne;
    let firstCall = true;
    jest.spyOn(Sale, 'findOne').mockImplementation(async function (options) {
      if (firstCall && options?.where?.idempotencyKey === key) {
        firstCall = false;
        return null;
      }
      return originalFindOne.apply(this, arguments);
    });

    let threw = false;
    let thrownError = null;
    try {
      await EnhancedSaleService.createSplitPaymentSale(splitBody, req);
    } catch (err) {
      threw = true;
      thrownError = err;
    } finally {
      Sale.findOne.mockRestore();
    }

    expect(threw).toBe(true);
    expect(thrownError.statusCode).toBe(409);
    expect(thrownError.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Lock-wait check on test connection: set innodb_lock_wait_timeout = 3
    // and assert no ER_LOCK_WAIT_TIMEOUT when acquiring exclusive lock on inventory
    await sequelize.query('SET SESSION innodb_lock_wait_timeout = 3');

    const testLockTx = await sequelize.transaction();
    try {
      await sequelize.query('SET SESSION innodb_lock_wait_timeout = 3', { transaction: testLockTx });
      await Inventory.findOne({
        where: { productId: product1.id, shopId: shop.id },
        lock: testLockTx.LOCK.UPDATE,
        transaction: testLockTx
      });
      await testLockTx.commit();
    } catch (lockErr) {
      try { await testLockTx.rollback(); } catch (_) {}
      expect(lockErr?.original?.code).not.toBe('ER_LOCK_WAIT_TIMEOUT');
      expect(lockErr?.parent?.code).not.toBe('ER_LOCK_WAIT_TIMEOUT');
      throw lockErr;
    }
  });
});
