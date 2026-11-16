jest.setTimeout(300000);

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
  SystemSettings
} = require('../src/models');
const EnhancedSaleService = require('../src/services/EnhancedSaleService');
const saleController = require('../src/controllers/saleController');

describe('POS-P1-02 Lock-Order Deadlock Concurrency Regression with Forced Interleave', () => {
  let org;
  let shop1;
  let shop2;
  let testUser1;
  let testUser2;
  let productA1, productB1;
  let productA2, productB2;
  let inventorySpy;

  const originalFindOne = Inventory.findOne;

  beforeAll(async () => {
    await sequelize.authenticate();

    org = await Organization.create({
      name: 'Deadlock Regression Org ' + Date.now(),
      slug: 'deadlock-regress-' + Date.now(),
      currency: 'KES',
      status: 'active'
    });

    shop1 = await Shop.create({
      name: 'Deadlock Split Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });

    shop2 = await Shop.create({
      name: 'Deadlock Single Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });

    await SystemSettings.create({ shopId: shop1.id, taxRate: 0, taxInclusive: false });
    await SystemSettings.create({ shopId: shop2.id, taxRate: 0, taxInclusive: false });

    testUser1 = await User.create({
      name: 'Split Deadlock Auditor',
      email: `auditor1-${Date.now()}@deadlock.com`,
      password: 'hashedPassword123',
      role: 'cashier',
      organizationId: org.id,
      shopId: shop1.id
    });

    testUser2 = await User.create({
      name: 'Single Deadlock Auditor',
      email: `auditor2-${Date.now()}@deadlock.com`,
      password: 'hashedPassword123',
      role: 'cashier',
      organizationId: org.id,
      shopId: shop2.id
    });

    productA1 = await Product.create({
      name: 'Split Product A',
      sku: 'SPLIT-PA-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop1.id,
      organizationId: org.id,
      active: true
    });

    productB1 = await Product.create({
      name: 'Split Product B',
      sku: 'SPLIT-PB-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop1.id,
      organizationId: org.id,
      active: true
    });

    await Inventory.create({ productId: productA1.id, shopId: shop1.id, stockQuantity: 50000 });
    await Inventory.create({ productId: productB1.id, shopId: shop1.id, stockQuantity: 50000 });

    productA2 = await Product.create({
      name: 'Single Product A',
      sku: 'SINGLE-PA-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop2.id,
      organizationId: org.id,
      active: true
    });

    productB2 = await Product.create({
      name: 'Single Product B',
      sku: 'SINGLE-PB-' + Date.now(),
      price: 50.0,
      cost: 20.0,
      shopId: shop2.id,
      organizationId: org.id,
      active: true
    });

    await Inventory.create({ productId: productA2.id, shopId: shop2.id, stockQuantity: 50000 });
    await Inventory.create({ productId: productB2.id, shopId: shop2.id, stockQuantity: 50000 });

    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');

    await Sale.create({
      shopId: shop1.id,
      organizationId: org.id,
      invoiceNumber: `${dateStr}-0001`,
      subtotal: 100,
      total: 100,
      paymentAmount: 100,
      change: 0,
      taxAmount: 0,
      cashierName: 'Setup Auditor 1',
      paymentMethod: 'cash',
      saleStatus: 'completed'
    });

    await Sale.create({
      shopId: shop2.id,
      organizationId: org.id,
      invoiceNumber: `${dateStr}-0001`,
      subtotal: 100,
      total: 100,
      paymentAmount: 100,
      change: 0,
      taxAmount: 0,
      cashierName: 'Setup Auditor 2',
      paymentMethod: 'cash',
      saleStatus: 'completed'
    });

    inventorySpy = jest.spyOn(Inventory, 'findOne').mockImplementation(async function(options) {
      const result = await originalFindOne.call(this, options);
      if (options && options.lock) {
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      return result;
    });
  });

  afterAll(async () => {
    if (inventorySpy) {
      inventorySpy.mockRestore();
    }

    try {
      if (shop1) {
        await StockMovement.destroy({ where: { shopId: shop1.id } });
        await SalePayment.destroy({ where: { shopId: shop1.id } });
        await SaleItem.destroy({ where: { shopId: shop1.id } });
        await Sale.destroy({ where: { shopId: shop1.id } });
        await Inventory.destroy({ where: { shopId: shop1.id } });
        await Product.destroy({ where: { shopId: shop1.id } });
        await SystemSettings.destroy({ where: { shopId: shop1.id } });
        await ActivityLog.destroy({ where: { shopId: shop1.id } });
        await User.destroy({ where: { id: testUser1.id } });
        await Shop.destroy({ where: { id: shop1.id } });
      }

      if (shop2) {
        await StockMovement.destroy({ where: { shopId: shop2.id } });
        await SalePayment.destroy({ where: { shopId: shop2.id } });
        await SaleItem.destroy({ where: { shopId: shop2.id } });
        await Sale.destroy({ where: { shopId: shop2.id } });
        await Inventory.destroy({ where: { shopId: shop2.id } });
        await Product.destroy({ where: { shopId: shop2.id } });
        await SystemSettings.destroy({ where: { shopId: shop2.id } });
        await ActivityLog.destroy({ where: { shopId: shop2.id } });
        await User.destroy({ where: { id: testUser2.id } });
        await Shop.destroy({ where: { id: shop2.id } });
      }

      if (org) {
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

  it('Part 1: EnhancedSaleService.createSplitPaymentSale (sorted items ascending) with 300ms interleave - 20 runs, 0 deadlocks', async () => {
    const TOTAL_RUNS = 20;
    let deadlockRunsCount = 0;
    let otherErrorRunsCount = 0;
    let bothCommittedRunsCount = 0;

    for (let run = 1; run <= TOTAL_RUNS; run++) {
      const body1 = {
        items: [
          { productId: productA1.id, quantity: 1, price: 50.0 },
          { productId: productB1.id, quantity: 1, price: 50.0 }
        ],
        payments: [
          { paymentMethod: 'cash', amount: 50.0 },
          { paymentMethod: 'card', amount: 50.0, gatewayRef: `ref-p1-r${run}-c1` }
        ],
        total: 100.0,
        idempotencyKey: `interleave-p1-r${run}-c1-${Date.now()}`
      };

      const body2 = {
        items: [
          { productId: productB1.id, quantity: 1, price: 50.0 },
          { productId: productA1.id, quantity: 1, price: 50.0 }
        ],
        payments: [
          { paymentMethod: 'cash', amount: 50.0 },
          { paymentMethod: 'card', amount: 50.0, gatewayRef: `ref-p1-r${run}-c2` }
        ],
        total: 100.0,
        idempotencyKey: `interleave-p1-r${run}-c2-${Date.now()}`
      };

      const req1 = {
        user: testUser1,
        shopId: shop1.id,
        organizationId: org.id,
        header: () => null
      };

      const req2 = {
        user: testUser1,
        shopId: shop1.id,
        organizationId: org.id,
        header: () => null
      };

      const call1 = async () => {
        try {
          const sale = await EnhancedSaleService.createSplitPaymentSale(body1, req1);
          return { success: true, sale, errDetails: null };
        } catch (err) {
          const original = err.original || err.parent || {};
          return {
            success: false,
            sale: null,
            errDetails: {
              code: original.code || err.code || null,
              errno: original.errno || err.errno || null,
              sqlMessage: original.sqlMessage || err.sqlMessage || null,
              sql: err.sql || original.sql || err.parent?.sql || null,
              message: err.message || String(err)
            }
          };
        }
      };

      const call2 = async () => {
        try {
          const sale = await EnhancedSaleService.createSplitPaymentSale(body2, req2);
          return { success: true, sale, errDetails: null };
        } catch (err) {
          const original = err.original || err.parent || {};
          return {
            success: false,
            sale: null,
            errDetails: {
              code: original.code || err.code || null,
              errno: original.errno || err.errno || null,
              sqlMessage: original.sqlMessage || err.sqlMessage || null,
              sql: err.sql || original.sql || err.parent?.sql || null,
              message: err.message || String(err)
            }
          };
        }
      };

      const [res1, res2] = await Promise.all([call1(), call2()]);

      const isDeadlock1 = res1.errDetails && (res1.errDetails.errno === 1213 || res1.errDetails.code === 'ER_LOCK_DEADLOCK');
      const isDeadlock2 = res2.errDetails && (res2.errDetails.errno === 1213 || res2.errDetails.code === 'ER_LOCK_DEADLOCK');
      const hasDeadlock = isDeadlock1 || isDeadlock2;

      const hasOtherError = (!res1.success && !isDeadlock1) || (!res2.success && !isDeadlock2);
      const bothCommitted = res1.success && res2.success;

      if (hasDeadlock) deadlockRunsCount++;
      else if (hasOtherError) otherErrorRunsCount++;
      else if (bothCommitted) bothCommittedRunsCount++;
    }

    expect(deadlockRunsCount).toBe(0);
    expect(bothCommittedRunsCount).toBe(TOTAL_RUNS);
  });

  it('Part 2: saleController.createSaleInternal (sorted items ascending) with 300ms interleave - 20 runs, 0 deadlocks', async () => {
    const TOTAL_RUNS = 20;
    let deadlockRunsCount = 0;
    let otherErrorRunsCount = 0;
    let bothCommittedRunsCount = 0;

    for (let run = 1; run <= TOTAL_RUNS; run++) {
      const saleData1 = {
        items: [
          { productId: productA2.id, quantity: 1, price: 50.0 },
          { productId: productB2.id, quantity: 1, price: 50.0 }
        ],
        paymentMethod: 'cash',
        paymentAmount: 100.0,
        total: 100.0,
        idempotencyKey: `interleave-p2-r${run}-c1-${Date.now()}`
      };

      const saleData2 = {
        items: [
          { productId: productB2.id, quantity: 1, price: 50.0 },
          { productId: productA2.id, quantity: 1, price: 50.0 }
        ],
        paymentMethod: 'cash',
        paymentAmount: 100.0,
        total: 100.0,
        idempotencyKey: `interleave-p2-r${run}-c2-${Date.now()}`
      };

      const call1 = async () => {
        try {
          const sale = await saleController.createSaleInternal(saleData1, shop2.id, testUser2, org.id);
          return { success: true, sale, errDetails: null };
        } catch (err) {
          const original = err.original || err.parent || {};
          return {
            success: false,
            sale: null,
            errDetails: {
              code: original.code || err.code || null,
              errno: original.errno || err.errno || null,
              sqlMessage: original.sqlMessage || err.sqlMessage || null,
              sql: err.sql || original.sql || err.parent?.sql || null,
              message: err.message || String(err)
            }
          };
        }
      };

      const call2 = async () => {
        try {
          const sale = await saleController.createSaleInternal(saleData2, shop2.id, testUser2, org.id);
          return { success: true, sale, errDetails: null };
        } catch (err) {
          const original = err.original || err.parent || {};
          return {
            success: false,
            sale: null,
            errDetails: {
              code: original.code || err.code || null,
              errno: original.errno || err.errno || null,
              sqlMessage: original.sqlMessage || err.sqlMessage || null,
              sql: err.sql || original.sql || err.parent?.sql || null,
              message: err.message || String(err)
            }
          };
        }
      };

      const [res1, res2] = await Promise.all([call1(), call2()]);

      const isDeadlock1 = res1.errDetails && (res1.errDetails.errno === 1213 || res1.errDetails.code === 'ER_LOCK_DEADLOCK');
      const isDeadlock2 = res2.errDetails && (res2.errDetails.errno === 1213 || res2.errDetails.code === 'ER_LOCK_DEADLOCK');
      const hasDeadlock = isDeadlock1 || isDeadlock2;

      const hasOtherError = (!res1.success && !isDeadlock1) || (!res2.success && !isDeadlock2);
      const bothCommitted = res1.success && res2.success;

      if (hasDeadlock) deadlockRunsCount++;
      else if (hasOtherError) otherErrorRunsCount++;
      else if (bothCommitted) bothCommittedRunsCount++;
    }

    expect(deadlockRunsCount).toBe(0);
    expect(bothCommittedRunsCount).toBe(TOTAL_RUNS);
  });
});
