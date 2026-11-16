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

describe('Sale Status and restoreSaleInventoryIfNeeded Behaviour Pin', () => {
  let org;
  let shop;
  let testUser;
  let product;

  beforeAll(async () => {
    await sequelize.authenticate();

    org = await Organization.create({
      name: 'Status Pin Org ' + Date.now(),
      slug: 'status-pin-org-' + Date.now(),
      currency: 'KES',
      status: 'active'
    });

    shop = await Shop.create({
      name: 'Status Pin Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });

    await SystemSettings.create({ shopId: shop.id, taxRate: 0, taxInclusive: false });

    testUser = await User.create({
      name: 'Status Auditor',
      email: `auditor-${Date.now()}@statuspin.com`,
      password: 'hashedPassword123',
      role: 'cashier',
      organizationId: org.id,
      shopId: shop.id
    });

    product = await Product.create({
      name: 'Status Pin Product',
      sku: 'STATUS-PIN-' + Date.now(),
      price: 100.0,
      cost: 50.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    await Inventory.create({
      productId: product.id,
      shopId: shop.id,
      stockQuantity: 500
    });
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

  it('1. saleController.createSaleInternal sets status: "completed" and saleStatus: "completed"', async () => {
    const saleData = {
      items: [{ productId: product.id, quantity: 1, price: 100.0 }],
      paymentMethod: 'cash',
      paymentAmount: 100.0,
      total: 100.0,
      idempotencyKey: `status-internal-${Date.now()}`
    };

    const sale = await saleController.createSaleInternal(saleData, shop.id, testUser, org.id);
    expect(sale).toBeDefined();

    const dbSale = await Sale.findByPk(sale.id);
    expect(dbSale.status).toBe('completed');
    expect(dbSale.saleStatus).toBe('completed');
  });

  it('2. EnhancedSaleService.createSplitPaymentSale sets status: "completed" and saleStatus: "completed"', async () => {
    const splitBody = {
      items: [{ productId: product.id, quantity: 1, price: 100.0 }],
      payments: [
        { paymentMethod: 'cash', amount: 50.0 },
        { paymentMethod: 'card', amount: 50.0, gatewayRef: `ref-status-split-${Date.now()}` }
      ],
      total: 100.0,
      idempotencyKey: `status-split-${Date.now()}`
    };

    const req = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };
    const sale = await EnhancedSaleService.createSplitPaymentSale(splitBody, req);
    expect(sale).toBeDefined();

    const dbSale = await Sale.findByPk(sale.id);
    expect(dbSale.status).toBe('completed');
    expect(dbSale.saleStatus).toBe('completed');
  });

  it('3. unfulfilled sale statuses (pending, confirmed, processing) return from cancellation without reversing financials', async () => {
    // Create an unfulfilled sale in 'pending' status with payment record
    const unfulfilledSale = await Sale.create({
      shopId: shop.id,
      organizationId: org.id,
      invoiceNumber: `20261115-PENDING-${Date.now()}`,
      status: 'pending',
      saleStatus: 'pending',
      fulfillmentStatus: 'pending',
      total: 100.0,
      paymentAmount: 100.0,
      paymentMethod: 'cash'
    });

    await SalePayment.create({
      saleId: unfulfilledSale.id,
      shopId: shop.id,
      paymentMethod: 'cash',
      amount: 100.0,
      status: 'completed',
      paidAt: new Date()
    });

    // Update sale to cancelled using updateSale
    const req = {
      params: { id: unfulfilledSale.id },
      body: { status: 'cancelled' },
      user: testUser,
      shopId: shop.id,
      organizationId: org.id
    };

    let responseJson = null;
    let statusCode = 200;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { responseJson = data; return res; }
    };

    await saleController.updateSale(req, res);
    expect(statusCode).toBe(200);

    // Verify cancellation payment reversal (CANCEL-...) was NOT created because
    // isUnfulfilledStatus && sale.paymentStatus !== 'completed' returns early
    const cancelPayments = await SalePayment.findAll({
      where: {
        saleId: unfulfilledSale.id,
        amount: { [sequelize.Sequelize.Op.lt]: 0 }
      }
    });

    // Exactly 0 reversal payments created (pinned behaviour)
    expect(cancelPayments.length).toBe(0);
  });
});
