jest.setTimeout(60000);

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
  SystemSettings,
  InvoiceSequence
} = require('../src/models');
const EnhancedSaleService = require('../src/services/EnhancedSaleService');
const saleController = require('../src/controllers/saleController');

describe('Sequential Invoice Sequence Desynchronization Regression', () => {
  let org;
  let shop;
  let testUser;
  let product1, product2, product3, product4;
  let dateStr;

  beforeAll(async () => {
    await sequelize.authenticate();

    dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');

    org = await Organization.create({
      name: 'Desync Audit Org ' + Date.now(),
      slug: 'desync-org-' + Date.now(),
      currency: 'KES',
      status: 'active'
    });

    shop = await Shop.create({
      name: 'Fresh Desync Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });

    await SystemSettings.create({ shopId: shop.id, taxRate: 0, taxInclusive: false });

    testUser = await User.create({
      name: 'Desync Auditor',
      email: `auditor-${Date.now()}@desync.com`,
      password: 'hashedPassword123',
      role: 'cashier',
      organizationId: org.id,
      shopId: shop.id
    });

    // 4 different products with 10,000 units stock each
    product1 = await Product.create({
      name: 'Product 1 (Step 1)',
      sku: 'DESYNC-P1-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    product2 = await Product.create({
      name: 'Product 2 (Step 2)',
      sku: 'DESYNC-P2-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    product3 = await Product.create({
      name: 'Product 3 (Step 3)',
      sku: 'DESYNC-P3-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    product4 = await Product.create({
      name: 'Product 4 (Step 4)',
      sku: 'DESYNC-P4-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    await Inventory.create({ productId: product1.id, shopId: shop.id, stockQuantity: 10000 });
    await Inventory.create({ productId: product2.id, shopId: shop.id, stockQuantity: 10000 });
    await Inventory.create({ productId: product3.id, shopId: shop.id, stockQuantity: 10000 });
    await Inventory.create({ productId: product4.id, shopId: shop.id, stockQuantity: 10000 });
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
        await InvoiceSequence.destroy({ where: { shopId: shop.id } });
        if (testUser) await User.destroy({ where: { id: testUser.id } });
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

  it('all 4 sequential sales commit with sequential invoice numbers 0001-0004 and sequence === 4', async () => {
    // Step 1: createSaleInternal (Product 1) → invoice 0001
    const step1Result = await saleController.createSaleInternal(
      {
        items: [{ productId: product1.id, quantity: 1, price: 50.0 }],
        paymentMethod: 'cash',
        paymentAmount: 50.0,
        total: 50.0,
        idempotencyKey: `desync-step1-${Date.now()}`
      },
      shop.id,
      testUser,
      org.id
    );

    // Step 2: createSplitPaymentSale (Product 2) → invoice 0002
    const req2 = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };
    const step2Result = await EnhancedSaleService.createSplitPaymentSale(
      {
        items: [{ productId: product2.id, quantity: 1, price: 50.0 }],
        payments: [
          { paymentMethod: 'cash', amount: 25.0 },
          { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-step2-${Date.now()}` }
        ],
        total: 50.0,
        idempotencyKey: `desync-step2-${Date.now()}`
      },
      req2
    );

    // Step 3: createSaleInternal (Product 3) → invoice 0003
    const step3Result = await saleController.createSaleInternal(
      {
        items: [{ productId: product3.id, quantity: 1, price: 50.0 }],
        paymentMethod: 'cash',
        paymentAmount: 50.0,
        total: 50.0,
        idempotencyKey: `desync-step3-${Date.now()}`
      },
      shop.id,
      testUser,
      org.id
    );

    // Step 4: createSaleInternal (Product 4) → invoice 0004
    const step4Result = await saleController.createSaleInternal(
      {
        items: [{ productId: product4.id, quantity: 1, price: 50.0 }],
        paymentMethod: 'cash',
        paymentAmount: 50.0,
        total: 50.0,
        idempotencyKey: `desync-step4-${Date.now()}`
      },
      shop.id,
      testUser,
      org.id
    );

    // All 4 steps must commit successfully
    expect(step1Result).not.toBeNull();
    expect(step2Result).not.toBeNull();
    expect(step3Result).not.toBeNull();
    expect(step4Result).not.toBeNull();

    // Invoice numbers must be sequential: 0001, 0002, 0003, 0004
    expect(step1Result.invoiceNumber).toBe(`${dateStr}-0001`);
    expect(step2Result.invoiceNumber).toBe(`${dateStr}-0002`);
    expect(step3Result.invoiceNumber).toBe(`${dateStr}-0003`);
    expect(step4Result.invoiceNumber).toBe(`${dateStr}-0004`);

    // InvoiceSequences.currentSequence must be 4 after all 4 steps
    const seqRecord = await InvoiceSequence.findOne({ where: { shopId: shop.id, date: dateStr } });
    expect(seqRecord).not.toBeNull();
    expect(seqRecord.currentSequence).toBe(4);
  });
});
