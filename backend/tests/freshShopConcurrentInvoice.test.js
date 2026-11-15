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

describe('Fresh Shop Concurrent First Sales (Race on InvoiceSequences Creation)', () => {
  let org;
  let shop;
  let testUser;
  let product1, product2;

  beforeAll(async () => {
    await sequelize.authenticate();

    org = await Organization.create({
      name: 'Fresh Race Org ' + Date.now(),
      slug: 'fresh-race-org-' + Date.now(),
      currency: 'KES',
      status: 'active'
    });

    shop = await Shop.create({
      name: 'Fresh Race Shop ' + Date.now(),
      organizationId: org.id,
      currency: 'KES',
      status: 'active'
    });

    await SystemSettings.create({ shopId: shop.id, taxRate: 0, taxInclusive: false });

    testUser = await User.create({
      name: 'Race Cashier',
      email: `race-${Date.now()}@test.com`,
      password: 'hashedPassword123',
      role: 'cashier',
      organizationId: org.id,
      shopId: shop.id
    });

    product1 = await Product.create({
      name: 'Race Product 1',
      sku: 'RACE-P1-' + Date.now(),
      price: 100.0,
      cost: 40.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    product2 = await Product.create({
      name: 'Race Product 2',
      sku: 'RACE-P2-' + Date.now(),
      price: 100.0,
      cost: 40.0,
      shopId: shop.id,
      organizationId: org.id,
      active: true
    });

    await Inventory.create({ productId: product1.id, shopId: shop.id, stockQuantity: 1000 });
    await Inventory.create({ productId: product2.id, shopId: shop.id, stockQuantity: 1000 });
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
      // ignore
    }
  });

  it('exercises 2 simultaneous first sales on a fresh shop: both must commit with distinct invoice numbers', async () => {
    // Verify no InvoiceSequence exists yet for this shop
    const preSeq = await InvoiceSequence.findAll({ where: { shopId: shop.id } });
    expect(preSeq.length).toBe(0);

    const call1 = saleController.createSaleInternal({
      items: [{ productId: product1.id, quantity: 1, price: 100.0 }],
      paymentMethod: 'cash',
      paymentAmount: 100.0,
      total: 100.0,
      idempotencyKey: `race-sale-1-${Date.now()}`
    }, shop.id, testUser, org.id);

    const call2 = EnhancedSaleService.createSplitPaymentSale({
      items: [{ productId: product2.id, quantity: 1, price: 100.0 }],
      payments: [
        { paymentMethod: 'cash', amount: 50.0 },
        { paymentMethod: 'card', amount: 50.0, gatewayRef: `ref-race-${Date.now()}` }
      ],
      total: 100.0,
      idempotencyKey: `race-sale-2-${Date.now()}`
    }, { user: testUser, shopId: shop.id, organizationId: org.id, header: () => null });

    const [res1, res2] = await Promise.allSettled([call1, call2]);

    const errors = [res1, res2].filter(r => r.status === 'rejected').map(r => r.reason);
    if (errors.length > 0) {
      console.error('Race failure errors:', errors.map(e => ({
        name: e.name,
        message: e.message,
        original: e.original?.message
      })));
    }

    expect(res1.status).toBe('fulfilled');
    expect(res2.status).toBe('fulfilled');

    const inv1 = res1.value.invoiceNumber;
    const inv2 = res2.value.invoiceNumber;
    expect(inv1).not.toBe(inv2);

    const suffixes = [inv1, inv2].map(inv => parseInt(inv.split('-')[1], 10)).sort((a, b) => a - b);
    expect(suffixes).toEqual([1, 2]);

    const seqRecord = await InvoiceSequence.findOne({ where: { shopId: shop.id } });
    expect(seqRecord).not.toBeNull();
    expect(seqRecord.currentSequence).toBe(2);
  });
});
