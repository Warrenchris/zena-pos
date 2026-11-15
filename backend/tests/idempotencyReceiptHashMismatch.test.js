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
});
