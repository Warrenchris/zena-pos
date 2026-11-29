'use strict';

const EnhancedSaleService = require('../src/services/EnhancedSaleService');
const request = require('supertest');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const redisClient = require('../src/config/redis');
const {
  Organization,
  Shop,
  Category,
  Product,
  Inventory,
  User,
  Customer,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  Sale,
  SalePayment,
  PendingPayment
} = require('../src/models');

describe('Gate 3: split-payment credit checkout integration', () => {
  let organization;
  let shop;
  let category;
  let product;
  let customer;
  let account;
  let user;
  let suffix;

  beforeAll(async () => {
    await sequelize.authenticate();
    suffix = String(Date.now()) + '_' + String(Math.floor(Math.random() * 100000));

    organization = await Organization.create({
      name: 'Gate3 Split Credit Org ' + suffix,
      slug: 'gate3-split-credit-' + suffix,
      status: 'active',
      currency: 'KES'
    });

    shop = await Shop.create({
      name: 'Gate3 Split Credit Shop ' + suffix,
      organizationId: organization.id,
      status: 'active',
      currency: 'KES'
    });

    category = await Category.create({
      name: 'Gate3 Split Credit Category ' + suffix,
      shopId: shop.id,
      organizationId: organization.id
    });

    product = await Product.create({
      name: 'Gate3 Split Credit Product ' + suffix,
      sku: 'G3-SPLIT-' + suffix,
      price: 100,
      cost: 50,
      shopId: shop.id,
      organizationId: organization.id,
      categoryId: category.id,
      active: true
    });

    await Inventory.create({
      productId: product.id,
      shopId: shop.id,
      stockQuantity: 500
    });

    user = await User.create({
      name: 'Gate3 Split Credit Manager ' + suffix,
      email: 'gate3-split-' + suffix + '@example.com',
      password: 'Password123!',
      role: 'manager',
      shopId: shop.id,
      organizationId: organization.id,
      authzVersion: 1
    });

    customer = await Customer.create({
      name: 'Gate3 Split Credit Customer ' + suffix,
      email: 'gate3-customer-' + suffix + '@example.com',
      phone: '254700000001',
      organizationId: organization.id,
      shopId: shop.id
    });

    account = await CustomerCreditAccount.create({
      organizationId: organization.id,
      customerId: customer.id,
      originatingShopId: shop.id,
      creditLimit: 20000,
      currentBalance: 0,
      status: 'active',
      paymentTermsDays: 30
    });
  });

  afterAll(async () => {
    if (redisClient && typeof redisClient.quit === 'function') {
      try { await redisClient.quit(); } catch (error) { /* ignored */ }
    }
  });

  function makeRequest(key, permission = true) {
    const permissionSet = new Set(permission ? ['credit.sale'] : []);
    return {
      authz: {
        tenant: { organizationId: organization.id },
        scope: {
          activeShopId: shop.id,
          hasShopAccess: (shopId) => Number(shopId) === Number(shop.id)
        },
        identity: { id: user.id, isEmployee: false },
        permissions: permissionSet
      },
      user: { id: user.id, isEmployee: false, name: user.name },
      header: (name) => name.toLowerCase() === 'idempotency-key' ? key : undefined
    };
  }

  function makeBody(payments, overrides = {}) {
    return {
      items: [{ productId: product.id, quantity: 1 }],
      total: 100,
      customerId: customer.id,
      payments,
      ...overrides
    };
  }

  async function createPending(channel, checkoutRequestId, amount, saleData) {
    return PendingPayment.create({
      checkoutRequestId,
      orderId: 'gate3-order-' + checkoutRequestId,
      shopId: shop.id,
      amount,
      status: 'confirmed',
      paymentChannel: channel,
      saleData
    });
  }

  async function inventoryQuantity() {
    const row = await Inventory.findOne({ where: { productId: product.id, shopId: shop.id } });
    return Number(row.stockQuantity);
  }

  it('creates a cash-plus-credit sale with only the real cash leg in SalePayment', async () => {
    const beforeStock = await inventoryQuantity();
    const beforeBalance = Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance);
    const beforeLedgerCount = await CustomerCreditLedgerEntry.count({ where: { organizationId: organization.id } });

    const sale = await EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: '40.00' },
        { paymentMethod: 'credit', amount: '60.00' }
      ]),
      makeRequest('gate3-cash-credit-' + suffix)
    );

    expect(sale.paymentMethod).toBe('split');
    expect(sale.paymentStatus).toBe('partially_paid');
    expect(Number(sale.total)).toBe(100);
    expect(Number(sale.amountPaid)).toBe(40);
    expect(Number(sale.amountDue)).toBe(60);
    expect(Number(sale.paymentAmount)).toBe(40);
    expect(Number(sale.change)).toBe(0);
    expect(sale.creditDueDate).toBeTruthy();

    const payments = await SalePayment.findAll({ where: { saleId: sale.id } });
    expect(payments).toHaveLength(1);
    expect(payments[0].paymentMethod).toBe('cash');
    expect(Number(payments[0].amount)).toBe(40);

    const ledger = await CustomerCreditLedgerEntry.findOne({ where: { saleId: sale.id, entryType: 'CREDIT_SALE' } });
    expect(ledger).toBeTruthy();
    expect(Number(ledger.debitAmount)).toBe(60);
    expect(Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance)).toBe(beforeBalance + 60);
    expect(await inventoryQuantity()).toBe(beforeStock - 1);
    expect(await CustomerCreditLedgerEntry.count({ where: { organizationId: organization.id } })).toBe(beforeLedgerCount + 1);
  });

  it('preserves the existing non-credit cash split checkout contract', async () => {
    const key = 'gate3-legacy-cash-split-' + suffix;
    const legacyReq = {
      shopId: shop.id,
      organizationId: organization.id,
      user: { id: user.id, isEmployee: false, name: user.name },
      header: (name) => name.toLowerCase() === 'idempotency-key' ? key : undefined
    };
    const sale = await EnhancedSaleService.createSplitPaymentSale({
      items: [{ productId: product.id, quantity: 1 }],
      total: 100,
      payments: [
        { paymentMethod: 'cash', amount: 40 },
        { paymentMethod: 'cash', amount: 60 }
      ],
      idempotencyKey: key
    }, legacyReq);

    expect(sale.paymentMethod).toBe('split');
    expect(sale.paymentStatus).toBe('completed');
    const payments = await SalePayment.findAll({ where: { saleId: sale.id } });
    expect(payments).toHaveLength(2);
    expect(payments.reduce((sum, payment) => sum + Number(payment.amount), 0)).toBe(100);
  });

  it('accepts an exact confirmed M-Pesa leg, records the provider reference and atomically claims it', async () => {
    const receipt = 'MPESA-G3-' + suffix;
    const pending = await createPending('mpesa', 'MPESA-CHK-' + suffix, 40, {
      paymentReference: receipt,
      paymentProvider: 'mpesa',
      confirmedAmount: 40
    });

    const sale = await EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'mpesa', amount: 40, gatewayRef: receipt },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-mpesa-credit-' + suffix)
    );

    const payment = await SalePayment.findOne({ where: { saleId: sale.id } });
    expect(payment.paymentMethod).toBe('mpesa');
    expect(payment.gatewayRef).toBe(receipt);
    const claimed = await PendingPayment.findByPk(pending.id);
    expect(claimed.saleData.splitPaymentClaim.saleId).toBe(sale.id);
  });

  it('accepts a card leg only from a confirmed shop-scoped pending payment', async () => {
    const checkoutRef = 'CARD-CHK-' + suffix;
    const pending = await createPending('card', checkoutRef, 40, {
      currency: 'KES'
    });

    const sale = await EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'card', amount: 40, gatewayRef: checkoutRef },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-card-credit-' + suffix)
    );

    const payment = await SalePayment.findOne({ where: { saleId: sale.id } });
    expect(payment.paymentMethod).toBe('card');
    expect(payment.gatewayRef).toBe(checkoutRef);
    expect((await PendingPayment.findByPk(pending.id)).saleData.splitPaymentClaim.saleId).toBe(sale.id);
  });

  it('rejects an M-Pesa amount mismatch and rolls back inventory, receivables and sale writes', async () => {
    const receipt = 'MPESA-MISMATCH-' + suffix;
    const pending = await createPending('mpesa', 'MPESA-MISMATCH-CHK-' + suffix, 40, {
      paymentReference: receipt,
      paymentProvider: 'mpesa',
      confirmedAmount: 41
    });
    const beforeStock = await inventoryQuantity();
    const beforeBalance = Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance);
    const beforeSales = await Sale.count({ where: { shopId: shop.id } });
    const beforeLedger = await CustomerCreditLedgerEntry.count({ where: { organizationId: organization.id } });

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'mpesa', amount: 40, gatewayRef: receipt },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-mpesa-mismatch-' + suffix)
    )).rejects.toMatchObject({ statusCode: 409, code: 'GATEWAY_PAYMENT_AMOUNT_MISMATCH' });

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'mpesa', amount: 41, gatewayRef: receipt },
        { paymentMethod: 'credit', amount: 59 }
      ]),
      makeRequest('gate3-mpesa-over-requested-' + suffix)
    )).rejects.toMatchObject({ statusCode: 409, code: 'GATEWAY_PAYMENT_AMOUNT_MISMATCH' });

    expect(await inventoryQuantity()).toBe(beforeStock);
    expect(Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance)).toBe(beforeBalance);
    expect(await Sale.count({ where: { shopId: shop.id } })).toBe(beforeSales);
    expect(await CustomerCreditLedgerEntry.count({ where: { organizationId: organization.id } })).toBe(beforeLedger);
    expect((await PendingPayment.findByPk(pending.id)).saleData.splitPaymentClaim).toBeUndefined();
  });

  it('returns the same sale for concurrent identical gateway-backed idempotent submissions', async () => {
    const receipt = 'MPESA-CONCURRENT-REPLAY-' + suffix;
    const key = 'gate3-concurrent-gateway-replay-' + suffix;
    await createPending('mpesa', 'MPESA-CONCURRENT-REPLAY-CHK-' + suffix, 40, {
      paymentReference: receipt,
      paymentProvider: 'mpesa',
      confirmedAmount: 40
    });
    const body = makeBody([
      { paymentMethod: 'mpesa', amount: 40, gatewayRef: receipt },
      { paymentMethod: 'credit', amount: 60 }
    ]);

    const [first, second] = await Promise.all([
      EnhancedSaleService.createSplitPaymentSale(body, makeRequest(key)),
      EnhancedSaleService.createSplitPaymentSale(body, makeRequest(key))
    ]);

    expect(first.id).toBe(second.id);
    expect(await Sale.count({ where: { idempotencyKey: key, shopId: shop.id } })).toBe(1);
    const claimed = await PendingPayment.findOne({
      where: { checkoutRequestId: 'MPESA-CONCURRENT-REPLAY-CHK-' + suffix }
    });
    expect(claimed.saleData.splitPaymentClaim.saleId).toBe(first.id);
    expect(claimed.saleData.splitPaymentClaim.idempotencyKey).toBe(key);
  });

  it('rejects reuse of a previously claimed gateway payment', async () => {
    const receipt = 'MPESA-REUSE-' + suffix;
    await createPending('mpesa', 'MPESA-REUSE-CHK-' + suffix, 40, {
      paymentReference: receipt,
      paymentProvider: 'mpesa',
      confirmedAmount: 40
    });

    await EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'mpesa', amount: 40, gatewayRef: receipt },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-mpesa-first-' + suffix)
    );

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'mpesa', amount: 40, gatewayRef: receipt },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-mpesa-second-' + suffix)
    )).rejects.toMatchObject({ statusCode: 409, code: 'GATEWAY_PAYMENT_ALREADY_CLAIMED' });
  });

  it('replays an identical idempotent credit split without duplicate mutations', async () => {
    const key = 'gate3-replay-' + suffix;
    const body = makeBody([
      { paymentMethod: 'cash', amount: 30 },
      { paymentMethod: 'credit', amount: 70 }
    ]);
    const beforeSales = await Sale.count({ where: { shopId: shop.id } });
    const beforeLedger = await CustomerCreditLedgerEntry.count({ where: { organizationId: organization.id } });
    const first = await EnhancedSaleService.createSplitPaymentSale(body, makeRequest(key));
    const replay = await EnhancedSaleService.createSplitPaymentSale(body, makeRequest(key));

    expect(replay.id).toBe(first.id);
    expect(await Sale.count({ where: { shopId: shop.id } })).toBe(beforeSales + 1);
    expect(await CustomerCreditLedgerEntry.count({ where: { organizationId: organization.id } })).toBe(beforeLedger + 1);
  });

  it('rejects a reused idempotency key with a different payment breakdown', async () => {
    const key = 'gate3-conflict-' + suffix;
    await EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 40 },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest(key)
    );

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 50 },
        { paymentMethod: 'credit', amount: 50 }
      ]),
      makeRequest(key)
    )).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('fails closed for missing idempotency key, credit-only splits, multiple credit legs and missing permission', async () => {
    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 40 },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest(undefined)
    )).rejects.toMatchObject({ statusCode: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([{ paymentMethod: 'credit', amount: 100 }, { paymentMethod: 'credit', amount: 0.01 }]),
      makeRequest('gate3-credit-only-' + suffix)
    )).rejects.toMatchObject({ statusCode: 400 });

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 20 },
        { paymentMethod: 'credit', amount: 40 },
        { paymentMethod: 'credit', amount: 40 }
      ]),
      makeRequest('gate3-two-credit-' + suffix)
    )).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_CREDIT_LEG_COUNT' });

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 40 },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-no-permission-' + suffix, false)
    )).rejects.toMatchObject({ statusCode: 403, code: 'CREDIT_SALE_UNAUTHORIZED' });
  });

  it('fails closed when an existing split sale has missing or null request fingerprints', async () => {
    const nullMetadataKey = 'gate3-null-metadata-' + suffix;
    const nullHashKey = 'gate3-null-hash-' + suffix;
    const nullMetadataBody = makeBody([
      { paymentMethod: 'cash', amount: 40 },
      { paymentMethod: 'credit', amount: 60 }
    ]);
    const nullHashBody = makeBody([
      { paymentMethod: 'cash', amount: 30 },
      { paymentMethod: 'credit', amount: 70 }
    ]);

    const nullMetadataSale = await EnhancedSaleService.createSplitPaymentSale(
      nullMetadataBody,
      makeRequest(nullMetadataKey)
    );
    await nullMetadataSale.update({ metadata: null });
    await expect(EnhancedSaleService.createSplitPaymentSale(
      nullMetadataBody,
      makeRequest(nullMetadataKey)
    )).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });

    const nullHashSale = await EnhancedSaleService.createSplitPaymentSale(
      nullHashBody,
      makeRequest(nullHashKey)
    );
    await nullHashSale.update({ metadata: { requestHash: null } });
    await expect(EnhancedSaleService.createSplitPaymentSale(
      nullHashBody,
      makeRequest(nullHashKey)
    )).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('rejects overlong idempotency keys and caller-owned transactions', async () => {
    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 40 },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('x'.repeat(65))
    )).rejects.toMatchObject({ statusCode: 400, code: 'IDEMPOTENCY_KEY_TOO_LONG' });

    const req = makeRequest('gate3-caller-transaction-' + suffix);
    req.transaction = {};
    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 40 },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      req
    )).rejects.toMatchObject({ statusCode: 400, code: 'CALLER_TRANSACTION_UNSUPPORTED' });
  });

  it('supports multiple real payment methods plus one credit leg', async () => {
    const receipt = 'MPESA-MULTI-' + suffix;
    await createPending('mpesa', 'MPESA-MULTI-CHK-' + suffix, 20, {
      paymentReference: receipt,
      paymentProvider: 'mpesa',
      confirmedAmount: 20
    });

    const sale = await EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 20 },
        { paymentMethod: 'mpesa', amount: 20, gatewayRef: receipt },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-multi-real-credit-' + suffix)
    );

    const payments = await SalePayment.findAll({ where: { saleId: sale.id } });
    expect(payments).toHaveLength(2);
    expect(payments.map((payment) => payment.paymentMethod).sort()).toEqual(['cash', 'mpesa']);
    expect(Number(sale.amountPaid)).toBe(40);
    expect(Number(sale.amountDue)).toBe(60);
  });

  it('serializes concurrent credit-limit consumption and permits only the request within the shared limit', async () => {
    const concurrentCustomer = await Customer.create({
      name: 'Gate3 Concurrent Credit Customer ' + suffix,
      email: 'gate3-concurrent-' + suffix + '@example.com',
      phone: '254700000002',
      organizationId: organization.id,
      shopId: shop.id
    });
    const concurrentAccount = await CustomerCreditAccount.create({
      organizationId: organization.id,
      customerId: concurrentCustomer.id,
      originatingShopId: shop.id,
      creditLimit: 60,
      currentBalance: 0,
      status: 'active',
      paymentTermsDays: 30
    });

    const requestBody = makeBody([
      { paymentMethod: 'cash', amount: 40 },
      { paymentMethod: 'credit', amount: 60 }
    ], { customerId: concurrentCustomer.id });

    const outcomes = await Promise.allSettled([
      EnhancedSaleService.createSplitPaymentSale(requestBody, makeRequest('gate3-concurrent-a-' + suffix)),
      EnhancedSaleService.createSplitPaymentSale(requestBody, makeRequest('gate3-concurrent-b-' + suffix))
    ]);

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
    expect(rejected.reason.code).toBe('INSUFFICIENT_CREDIT_LIMIT');
    expect(Number((await CustomerCreditAccount.findByPk(concurrentAccount.id)).currentBalance)).toBe(60);
    expect(await CustomerCreditLedgerEntry.count({ where: { customerId: concurrentCustomer.id, entryType: 'CREDIT_SALE' } })).toBe(1);
  });

  it('rejects overpayment and cash change when credit is part of the split', async () => {
    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 45 },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-overpayment-' + suffix)
    )).rejects.toMatchObject({ statusCode: 400, code: 'SPLIT_PAYMENT_TOTAL_MISMATCH' });

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 40 },
        { paymentMethod: 'credit', amount: 60 }
      ], { changeAmount: 5 }),
      makeRequest('gate3-cash-change-' + suffix)
    )).rejects.toMatchObject({ statusCode: 400, code: 'CASH_CHANGE_WITH_CREDIT_NOT_ALLOWED' });
  });

  it('rejects a shop and organization context mismatch without falling back to request body tenant IDs', async () => {
    const req = makeRequest('gate3-tenant-mismatch-' + suffix);
    req.authz.tenant.organizationId = organization.id + 100000;
    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'cash', amount: 40 },
        { paymentMethod: 'credit', amount: 60 }
      ], { organizationId: organization.id }),
      req
    )).rejects.toMatchObject({ statusCode: 404, code: 'SHOP_NOT_FOUND' });
  });

  it('persists the actual callback-confirmed M-Pesa amount for later split validation', async () => {
    const checkoutRequestId = 'MPESA-CALLBACK-' + suffix;
    const callbackToken = 'a'.repeat(64);
    const receipt = 'MPESA-CALLBACK-RECEIPT-' + suffix;
    const pending = await PendingPayment.create({
      checkoutRequestId,
      orderId: 'gate3-callback-order-' + suffix,
      shopId: shop.id,
      amount: 40,
      status: 'pending',
      paymentChannel: 'mpesa',
      saleData: { callbackToken }
    });

    const response = await request(app)
      .post('/api/mpesa/callback?token=' + callbackToken)
      .send({
        Body: {
          stkCallback: {
            CheckoutRequestID: checkoutRequestId,
            ResultCode: 0,
            ResultDesc: 'Success',
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 47.5 },
                { Name: 'MpesaReceiptNumber', Value: receipt }
              ]
            }
          }
        }
      });

    expect(response.status).toBe(200);
    const confirmed = await PendingPayment.findByPk(pending.id);
    expect(confirmed.status).toBe('confirmed');
    expect(Number(confirmed.saleData.confirmedAmount)).toBe(47.5);
    expect(confirmed.saleData.paymentReference).toBe(receipt);
    expect(confirmed.saleData.paymentProvider).toBe('mpesa');
  });

  it('rejects a confirmed gateway payment already tied to a standard sale', async () => {
    const receipt = 'MPESA-STANDARD-SALE-' + suffix;
    await createPending('mpesa', 'MPESA-STANDARD-SALE-CHK-' + suffix, 40, {
      items: [{ productId: product.id, quantity: 1 }],
      paymentReference: receipt,
      paymentProvider: 'mpesa',
      confirmedAmount: 40
    });

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'mpesa', amount: 40, gatewayRef: receipt },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-standard-payment-reuse-' + suffix)
    )).rejects.toMatchObject({ statusCode: 409, code: 'GATEWAY_PAYMENT_ALREADY_SETTLED' });
  });

  it('rejects an M-Pesa pending record without the actual callback-confirmed amount', async () => {
    const receipt = 'MPESA-NO-ACTUAL-' + suffix;
    await createPending('mpesa', 'MPESA-NO-ACTUAL-CHK-' + suffix, 40, {
      paymentReference: receipt,
      paymentProvider: 'mpesa'
    });

    await expect(EnhancedSaleService.createSplitPaymentSale(
      makeBody([
        { paymentMethod: 'mpesa', amount: 40, gatewayRef: receipt },
        { paymentMethod: 'credit', amount: 60 }
      ]),
      makeRequest('gate3-mpesa-no-actual-' + suffix)
    )).rejects.toMatchObject({ statusCode: 409, code: 'MPESA_CONFIRMATION_INCOMPLETE' });
  });
});
