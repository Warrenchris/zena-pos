jest.setTimeout(120000);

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
  SystemSettings,
  InvoiceSequence
} = require('../src/models');
const EnhancedSaleService = require('../src/services/EnhancedSaleService');
const saleController = require('../src/controllers/saleController');

describe('Concurrent Sales Invoice Collision Regression (4 Concurrent Calls, No Overlapping Locks)', () => {
  let org;
  let shop;
  let testUser;
  let product1, product2, product3, product4;

  const extractErrorInfo = (err) => {
    if (!err) return null;
    const original = err.original || err.parent || {};
    const code = original.code || err.code || null;
    const errno = original.errno || err.errno || null;
    const sqlMessage = original.sqlMessage || err.sqlMessage || null;
    const sql = err.sql || original.sql || err.parent?.sql || null;
    const name = err.name || 'Error';
    const message = err.message || String(err);
    const fields = err.fields || null;

    const isDuplicateInvoice =
      (name === 'SequelizeUniqueConstraintError' || code === 'ER_DUP_ENTRY' || errno === 1062) &&
      (String(message).includes('unique_sales_shop_invoice_number') ||
       String(sqlMessage).includes('unique_sales_shop_invoice_number') ||
       (fields && fields.unique_sales_shop_invoice_number !== undefined));

    return {
      name,
      message,
      code,
      errno,
      sqlMessage,
      sql,
      isDuplicateInvoice,
      rawError: err
    };
  };

  beforeAll(async () => {
    await sequelize.authenticate();

    org = await Organization.create({
      name: 'Concurrent Sales Org ' + Date.now(),
      slug: 'concurrent-sales-org-' + Date.now(),
      currency: 'KES',
      status: 'active'
    });

    shop = await Shop.create({
      name: 'Concurrent Sales Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });

    await SystemSettings.create({ shopId: shop.id, taxRate: 0, taxInclusive: false });

    testUser = await User.create({
      name: 'Concurrent Sales Auditor',
      email: `concurrent-${Date.now()}@audit.com`,
      password: 'hashedPassword123',
      role: 'cashier',
      organizationId: org.id,
      shopId: shop.id
    });

    product1 = await Product.create({
      name: 'Audit Product 1',
      sku: 'CONC-P1-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    product2 = await Product.create({
      name: 'Audit Product 2',
      sku: 'CONC-P2-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    product3 = await Product.create({
      name: 'Audit Product 3',
      sku: 'CONC-P3-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    product4 = await Product.create({
      name: 'Audit Product 4',
      sku: 'CONC-P4-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    await Inventory.create({ productId: product1.id, shopId: shop.id, stockQuantity: 50000 });
    await Inventory.create({ productId: product2.id, shopId: shop.id, stockQuantity: 50000 });
    await Inventory.create({ productId: product3.id, shopId: shop.id, stockQuantity: 50000 });
    await Inventory.create({ productId: product4.id, shopId: shop.id, stockQuantity: 50000 });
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

  it('Scenario A: Fire 2 createSplitPaymentSale and 2 createSaleInternal concurrently (fresh shop, no prior sales today)', async () => {
    const splitBody1 = {
      items: [{ productId: product1.id, quantity: 1, price: 50.0 }],
      payments: [
        { paymentMethod: 'cash', amount: 25.0 },
        { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-fresh-s1-${Date.now()}` }
      ],
      total: 50.0,
      idempotencyKey: `fresh-split-1-${Date.now()}`
    };

    const splitBody2 = {
      items: [{ productId: product2.id, quantity: 1, price: 50.0 }],
      payments: [
        { paymentMethod: 'cash', amount: 25.0 },
        { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-fresh-s2-${Date.now()}` }
      ],
      total: 50.0,
      idempotencyKey: `fresh-split-2-${Date.now()}`
    };

    const internalData1 = {
      items: [{ productId: product3.id, quantity: 1, price: 50.0 }],
      paymentMethod: 'cash',
      paymentAmount: 50.0,
      total: 50.0,
      idempotencyKey: `fresh-internal-1-${Date.now()}`
    };

    const internalData2 = {
      items: [{ productId: product4.id, quantity: 1, price: 50.0 }],
      paymentMethod: 'cash',
      paymentAmount: 50.0,
      total: 50.0,
      idempotencyKey: `fresh-internal-2-${Date.now()}`
    };

    const reqSplit1 = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };
    const reqSplit2 = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };

    const runCall = async (fn, name) => {
      try {
        const sale = await fn();
        return { name, success: true, sale, error: null };
      } catch (err) {
        return { name, success: false, sale: null, error: extractErrorInfo(err) };
      }
    };

    const [rSplit1, rSplit2, rInternal1, rInternal2] = await Promise.all([
      runCall(() => EnhancedSaleService.createSplitPaymentSale(splitBody1, reqSplit1), 'Split Call 1 (P1)'),
      runCall(() => EnhancedSaleService.createSplitPaymentSale(splitBody2, reqSplit2), 'Split Call 2 (P2)'),
      runCall(() => saleController.createSaleInternal(internalData1, shop.id, testUser, org.id), 'Internal Call 1 (P3)'),
      runCall(() => saleController.createSaleInternal(internalData2, shop.id, testUser, org.id), 'Internal Call 2 (P4)')
    ]);

    const results = [rSplit1, rSplit2, rInternal1, rInternal2];
    const failedCalls = results.filter(r => !r.success);
    const dupInvoiceFailures = failedCalls.filter(r => r.error && r.error.isDuplicateInvoice);

    // No call should ever fail with a duplicate invoice number collision
    expect(dupInvoiceFailures.length).toBe(0);

    // Any committed sales must have unique invoice numbers
    const committedInvoices = results.filter(r => r.success).map(r => r.sale.invoiceNumber);
    expect(new Set(committedInvoices).size).toBe(committedInvoices.length);
  });

  it('Scenario B: Fire 2 createSplitPaymentSale and 2 createSaleInternal concurrently (with existing sales today)', async () => {
    for (let iter = 1; iter <= 5; iter++) {
      const splitBody1 = {
        items: [{ productId: product1.id, quantity: 1, price: 50.0 }],
        payments: [
          { paymentMethod: 'cash', amount: 25.0 },
          { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-exist-i${iter}-s1-${Date.now()}` }
        ],
        total: 50.0,
        idempotencyKey: `exist-iter${iter}-split-1-${Date.now()}`
      };

      const splitBody2 = {
        items: [{ productId: product2.id, quantity: 1, price: 50.0 }],
        payments: [
          { paymentMethod: 'cash', amount: 25.0 },
          { paymentMethod: 'card', amount: 25.0, gatewayRef: `ref-exist-i${iter}-s2-${Date.now()}` }
        ],
        total: 50.0,
        idempotencyKey: `exist-iter${iter}-split-2-${Date.now()}`
      };

      const internalData1 = {
        items: [{ productId: product3.id, quantity: 1, price: 50.0 }],
        paymentMethod: 'cash',
        paymentAmount: 50.0,
        total: 50.0,
        idempotencyKey: `exist-iter${iter}-internal-1-${Date.now()}`
      };

      const internalData2 = {
        items: [{ productId: product4.id, quantity: 1, price: 50.0 }],
        paymentMethod: 'cash',
        paymentAmount: 50.0,
        total: 50.0,
        idempotencyKey: `exist-iter${iter}-internal-2-${Date.now()}`
      };

      const reqSplit1 = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };
      const reqSplit2 = { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null };

      const runCall = async (fn, name) => {
        try {
          const sale = await fn();
          return { name, success: true, sale, error: null };
        } catch (err) {
          return { name, success: false, sale: null, error: extractErrorInfo(err) };
        }
      };

      const [rSplit1, rSplit2, rInternal1, rInternal2] = await Promise.all([
        runCall(() => EnhancedSaleService.createSplitPaymentSale(splitBody1, reqSplit1), `Split 1`),
        runCall(() => EnhancedSaleService.createSplitPaymentSale(splitBody2, reqSplit2), `Split 2`),
        runCall(() => saleController.createSaleInternal(internalData1, shop.id, testUser, org.id), `Internal 1`),
        runCall(() => saleController.createSaleInternal(internalData2, shop.id, testUser, org.id), `Internal 2`)
      ]);

      const results = [rSplit1, rSplit2, rInternal1, rInternal2];
      const failedCalls = results.filter(r => !r.success);

      expect(failedCalls.length).toBe(0);
      const invoiceNumbers = results.map(r => r.sale.invoiceNumber);
      expect(new Set(invoiceNumbers).size).toBe(4);
    }
  });
});
