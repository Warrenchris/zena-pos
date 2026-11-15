const { Op } = require('sequelize');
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
  Plan,
  Subscription
} = require('../src/models');
const saleController = require('../src/controllers/saleController');
const EnhancedSaleService = require('../src/services/EnhancedSaleService');

describe('POS-P0-01 Regression: Duplicate Product Lines Stock Depletion Integrity', () => {
  let org;
  let shop;
  let testUser;
  let product;
  let inventory;

  beforeAll(async () => {
    await sequelize.authenticate();

    org = await Organization.create({
      name: 'P0 Regression Org ' + Date.now(),
      slug: 'p0-regression-org-' + Date.now(),
      currency: 'KES',
      status: 'active'
    });

    const plan = await Plan.findOne();
    if (plan) {
      await Subscription.create({
        organizationId: org.id,
        planId: plan.id,
        status: 'active',
        billingCycle: 'monthly',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date('2099-12-31')
      });
    }

    shop = await Shop.create({
      name: 'P0 Regression Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });

    testUser = await User.create({
      name: 'Regression User',
      email: `regressor-${Date.now()}@p0test.com`,
      password: 'hashedPassword123',
      role: 'cashier',
      organizationId: org.id,
      shopId: shop.id
    });

    product = await Product.create({
      name: 'Audit Widget P',
      sku: 'SKU-REGRESS-' + Date.now(),
      price: 50.0,
      cost: 25.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    inventory = await Inventory.create({
      productId: product.id,
      shopId: shop.id,
      stockQuantity: 3
    });
  });

  afterAll(async () => {
    try {
      if (shop) await StockMovement.destroy({ where: { shopId: shop.id } });
      if (shop) await SalePayment.destroy({ where: { shopId: shop.id } });
      if (shop) await SaleItem.destroy({ where: { shopId: shop.id } });
      if (shop) await Sale.destroy({ where: { shopId: shop.id } });
      if (product) await Inventory.destroy({ where: { productId: product.id } });
      if (product) await Product.destroy({ where: { id: product.id } });
      if (shop) await ActivityLog.destroy({ where: { shopId: shop.id } });
      if (testUser) await User.destroy({ where: { id: testUser.id } });
      if (shop) await Shop.destroy({ where: { id: shop.id } });
      if (org) {
        await Subscription.destroy({ where: { organizationId: org.id } });
        await Organization.destroy({ where: { id: org.id } });
      }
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

  async function resetInventoryAndClearSales(initialStock) {
    await StockMovement.destroy({ where: { shopId: shop.id } });
    await SalePayment.destroy({ where: { shopId: shop.id } });
    await SaleItem.destroy({ where: { shopId: shop.id } });
    await Sale.destroy({ where: { shopId: shop.id } });
    await Inventory.update(
      { stockQuantity: initialStock },
      { where: { productId: product.id, shopId: shop.id } }
    );
  }

  it('1. saleController.createSaleInternal with stock=3 and duplicate items [qty 2, qty 2] is rejected with 409', async () => {
    await resetInventoryAndClearSales(3);

    const saleData = {
      items: [
        { productId: product.id, quantity: 2, price: 50.0 },
        { productId: product.id, quantity: 2, price: 50.0 }
      ],
      paymentMethod: 'cash',
      paymentAmount: 200.0,
      total: 200.0,
      change: 0
    };

    let threw = false;
    let thrownError = null;

    try {
      await saleController.createSaleInternal(saleData, shop.id, testUser, org.id);
    } catch (err) {
      threw = true;
      thrownError = err;
    }

    expect(threw).toBe(true);
    expect(thrownError.statusCode).toBe(409);
    expect(thrownError.message).toContain('Insufficient stock for product');

    const updatedInventory = await Inventory.findOne({
      where: { productId: product.id, shopId: shop.id }
    });
    expect(parseFloat(updatedInventory.stockQuantity)).toBe(3);

    const movements = await StockMovement.findAll({
      where: { productId: product.id, shopId: shop.id }
    });
    expect(movements.length).toBe(0);

    const salesCount = await Sale.count({ where: { shopId: shop.id } });
    expect(salesCount).toBe(0);
  });

  it('2. saleController.createSaleInternal with stock=10 and duplicate items [qty 2, qty 2] ends at 6 with single chained movement', async () => {
    await resetInventoryAndClearSales(10);

    const saleData = {
      items: [
        { productId: product.id, quantity: 2, price: 50.0 },
        { productId: product.id, quantity: 2, price: 50.0 }
      ],
      paymentMethod: 'cash',
      paymentAmount: 200.0,
      total: 200.0,
      change: 0
    };

    const saleResult = await saleController.createSaleInternal(saleData, shop.id, testUser, org.id);
    expect(saleResult).toBeDefined();

    const updatedInventory = await Inventory.findOne({
      where: { productId: product.id, shopId: shop.id }
    });
    expect(parseFloat(updatedInventory.stockQuantity)).toBe(6);

    const movements = await StockMovement.findAll({
      where: { productId: product.id, shopId: shop.id },
      order: [['id', 'ASC']]
    });
    expect(movements.length).toBe(1);
    expect(parseFloat(movements[0].quantity)).toBe(-4);
    expect(parseFloat(movements[0].previousStock)).toBe(10);
    expect(parseFloat(movements[0].newStock)).toBe(6);

    const saleItems = await SaleItem.findAll({ where: { saleId: saleResult.id } });
    expect(saleItems.length).toBe(2);
  });

  it('3. EnhancedSaleService.createSplitPaymentSale with stock=3 and duplicate items [qty 2, qty 2] is rejected with 409', async () => {
    await resetInventoryAndClearSales(3);

    const body = {
      items: [
        { productId: product.id, quantity: 2, price: 50.0 },
        { productId: product.id, quantity: 2, price: 50.0 }
      ],
      payments: [
        { paymentMethod: 'cash', amount: 100.0 },
        { paymentMethod: 'card', amount: 100.0, gatewayRef: 'card-ref-split-regress-3' }
      ],
      total: 200.0
    };

    const fakeReq = {
      user: testUser,
      shopId: shop.id,
      organizationId: org.id,
      header: () => null
    };

    let threw = false;
    let thrownError = null;

    try {
      await EnhancedSaleService.createSplitPaymentSale(body, fakeReq);
    } catch (err) {
      threw = true;
      thrownError = err;
    }

    expect(threw).toBe(true);
    expect(thrownError.statusCode).toBe(409);
    expect(thrownError.message).toContain('Insufficient stock for product');

    const updatedInventory = await Inventory.findOne({
      where: { productId: product.id, shopId: shop.id }
    });
    expect(parseFloat(updatedInventory.stockQuantity)).toBe(3);

    const movements = await StockMovement.findAll({
      where: { productId: product.id, shopId: shop.id }
    });
    expect(movements.length).toBe(0);

    const salesCount = await Sale.count({ where: { shopId: shop.id } });
    expect(salesCount).toBe(0);
  });

  it('4. EnhancedSaleService.createSplitPaymentSale with stock=10 and duplicate items [qty 2, qty 2] ends at 6 with single chained movement', async () => {
    await resetInventoryAndClearSales(10);

    const body = {
      items: [
        { productId: product.id, quantity: 2, price: 50.0 },
        { productId: product.id, quantity: 2, price: 50.0 }
      ],
      payments: [
        { paymentMethod: 'cash', amount: 100.0 },
        { paymentMethod: 'card', amount: 100.0, gatewayRef: 'card-ref-split-regress-10' }
      ],
      total: 200.0
    };

    const fakeReq = {
      user: testUser,
      shopId: shop.id,
      organizationId: org.id,
      header: () => null
    };

    const saleResult = await EnhancedSaleService.createSplitPaymentSale(body, fakeReq);
    expect(saleResult).toBeDefined();

    const updatedInventory = await Inventory.findOne({
      where: { productId: product.id, shopId: shop.id }
    });
    expect(parseFloat(updatedInventory.stockQuantity)).toBe(6);

    const movements = await StockMovement.findAll({
      where: { productId: product.id, shopId: shop.id },
      order: [['id', 'ASC']]
    });
    expect(movements.length).toBe(1);
    expect(parseFloat(movements[0].quantity)).toBe(-4);
    expect(parseFloat(movements[0].previousStock)).toBe(10);
    expect(parseFloat(movements[0].newStock)).toBe(6);

    const saleItems = await SaleItem.findAll({ where: { saleId: saleResult.id } });
    expect(saleItems.length).toBe(2);
  });
});
