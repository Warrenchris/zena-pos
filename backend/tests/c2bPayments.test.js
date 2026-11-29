'use strict';
const request = require('supertest');
const app = require('../src/app');
const {
  Shop, Category, Product, Inventory, Sale, User, Organization, SystemSettings, MpesaIncomingPayment
} = require('../src/models');
const jwt = require('jsonwebtoken');

function tokenFor(user) {
  const privateKey = process.env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n');
  return 'Bearer ' + jwt.sign(user, privateKey, { algorithm: 'RS256', expiresIn: '1h' });
}

describe('C2B: Customer to Business Direct Paybill / Till Payments', () => {
  let shop;
  let category;
  let product;
  let userToken;
  const testShortcode = '99174379';

  beforeAll(async () => {
    process.env.MPESA_CONSUMER_KEY = 'mock_consumer_key';
    process.env.MPESA_CONSUMER_SECRET = 'mock_consumer_secret';
    process.env.MPESA_SHORTCODE = testShortcode;
    process.env.MPESA_PASSKEY = 'mock_passkey';
    process.env.MPESA_CALLBACK_URL = 'https://api.zenapos.com/api/mpesa/callback';

    // Shop 1 from baseline
    shop = await Shop.findByPk(1);
    if (!shop) {
      shop = await Shop.create({ id: 1, name: 'C2B Test Shop', organizationId: 1, active: true });
    }
    const [c2bSettings] = await SystemSettings.findOrCreate({
      where: { shopId: shop.id },
      defaults: { paybillNumber: testShortcode }
    });
    await c2bSettings.update({ paybillNumber: testShortcode, tillNumber: null });

    [category] = await Category.findOrCreate({
      where: { shopId: shop.id },
      defaults: { name: 'C2B Test Category', shopId: shop.id }
    });

    [product] = await Product.findOrCreate({
      where: { shopId: shop.id, name: 'C2B Test Item' },
      defaults: {
        name: 'C2B Test Item',
        sku: `SKU-C2B-${Date.now()}`,
        barcode: `BARCODE-C2B-${Date.now()}`,
        price: 150.00,
        cost: 60.00,
        categoryId: category.id,
        shopId: shop.id,
        organizationId: 1
      }
    });

    const [inv] = await Inventory.findOrCreate({
      where: { productId: product.id, shopId: shop.id },
      defaults: { stockQuantity: 100, reorderPoint: 5 }
    });
    await inv.update({ stockQuantity: 100 });

    userToken = tokenFor({
      id: 1,
      email: 'shop1-admin@test.local',
      role: 'admin',
      shopId: shop.id,
      organizationId: 1
    });
  });

  describe('1. C2B Validation Webhook', () => {
    it('should immediately accept validation request with ResultCode 0', async () => {
      const res = await request(app)
        .post('/api/mpesa/c2b/validation')
        .send({
          TransactionType: 'Pay Bill',
          TransID: 'TEST_VAL_01',
          TransTime: '20261121120000',
          TransAmount: '150.00',
          BusinessShortCode: testShortcode,
          BillRefNumber: 'INV001',
          MSISDN: '254712345678'
        });

      expect(res.status).toBe(200);
      expect(res.body.ResultCode).toBe('0');
      expect(res.body.ResultDesc).toBe('Accepted');
    });

    it('should reject validation for an unmatched shortcode', async () => {
      const res = await request(app)
        .post('/api/mpesa/c2b/validation')
        .send({
          TransID: 'TEST_VAL_UNKNOWN',
          TransAmount: '150.00',
          BusinessShortCode: '99174380'
        });

      expect(res.status).toBe(200);
      expect(res.body.ResultCode).toBe('1');
    });
  });

  describe('2. C2B Confirmation Webhook & Idempotency', () => {
    const testReceipt = `TEST_C2B_${Date.now()}`;

    it('should store incoming payment and return ResultCode 0', async () => {
      const res = await request(app)
        .post('/api/mpesa/c2b/confirmation')
        .send({
          TransactionType: 'Pay Bill',
          TransID: testReceipt,
          TransTime: '20261121120000',
          TransAmount: '150.00',
          BusinessShortCode: testShortcode,
          BillRefNumber: 'INV001',
          MSISDN: '254712345678',
          FirstName: 'John',
          LastName: 'Doe',
          OrgAccountBalance: '5000.00'
        });

      expect(res.status).toBe(200);
      expect(res.body.ResultCode).toBe('0');

      // Verify DB record
      const stored = await MpesaIncomingPayment.findOne({ where: { transactionId: testReceipt } });
      expect(stored).not.toBeNull();
      expect(parseFloat(stored.amount)).toBe(150.00);
      expect(stored.status).toBe('unclaimed');
      expect(stored.firstName).toBe('John');
    });

    it('should handle duplicate confirmation idempotently without error', async () => {
      const res = await request(app)
        .post('/api/mpesa/c2b/confirmation')
        .send({
          TransactionType: 'Pay Bill',
          TransID: testReceipt,
          TransTime: '20261121120000',
          TransAmount: '150.00',
          BusinessShortCode: testShortcode,
          BillRefNumber: 'INV001',
          MSISDN: '254712345678'
        });

      expect(res.status).toBe(200);
      expect(res.body.ResultCode).toBe('0');

      const count = await MpesaIncomingPayment.count({ where: { transactionId: testReceipt } });
      expect(count).toBe(1);
    });

    it('should quarantine unmatched shortcodes without assigning an arbitrary shop', async () => {
      const receipt = `UNMATCHED_${Date.now()}`;
      const res = await request(app)
        .post('/api/mpesa/c2b/confirmation')
        .send({
          TransID: receipt,
          TransAmount: '50.00',
          BusinessShortCode: '99174380',
          BillRefNumber: 'CREDIT'
        });

      expect(res.status).toBe(200);
      const stored = await MpesaIncomingPayment.findOne({ where: { transactionId: receipt } });
      expect(stored).not.toBeNull();
      expect(stored.shopId).toBeNull();
      expect(stored.status).toBe('unclaimed');
    });

    it('should reject malformed monetary amounts without creating an incoming payment', async () => {
      const receipt = `BAD_AMOUNT_${Date.now()}`;
      const res = await request(app)
        .post('/api/mpesa/c2b/confirmation')
        .send({
          TransID: receipt,
          TransAmount: '1e3',
          BusinessShortCode: testShortcode
        });

      expect(res.status).toBe(400);
      expect(await MpesaIncomingPayment.count({ where: { transactionId: receipt } })).toBe(0);
    });
  });

  describe('3. Unclaimed Payments Query & Lookup', () => {
    const receiptToFind = `FIND_${Date.now()}`;

    beforeAll(async () => {
      await MpesaIncomingPayment.create({
        transactionId: receiptToFind,
        amount: 250.00,
        msisdn: '254742118572',
        billRefNumber: 'TABLE5',
        firstName: 'Warren',
        lastName: 'Chris',
        shopId: 1,
        status: 'unclaimed'
      });
    });

    it('should list unclaimed payments for cashier shop', async () => {
      const res = await request(app)
        .get('/api/mpesa/c2b/payments/unclaimed')
        .set('Authorization', userToken);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.payments)).toBe(true);
      const found = res.body.payments.find(p => p.transactionId === receiptToFind);
      expect(found).toBeDefined();
      expect(parseFloat(found.amount)).toBe(250.00);
    });

    it('should lookup payment by M-Pesa receipt code', async () => {
      const res = await request(app)
        .get(`/api/mpesa/c2b/payments/lookup/${receiptToFind}`)
        .set('Authorization', userToken);

      expect(res.status).toBe(200);
      expect(res.body.payment.transactionId).toBe(receiptToFind);
      expect(parseFloat(res.body.payment.amount)).toBe(250.00);
    });

    it('should return 404 for non-existent receipt code', async () => {
      const res = await request(app)
        .get('/api/mpesa/c2b/payments/lookup/NON_EXISTENT_CODE')
        .set('Authorization', userToken);

      expect(res.status).toBe(404);
    });
  });

  describe('4. Settle / Claim Payment against Sale', () => {
    const claimReceipt = `CLAIM_${Date.now()}`;

    beforeAll(async () => {
      await MpesaIncomingPayment.create({
        transactionId: claimReceipt,
        amount: 150.00,
        msisdn: '254700000000',
        billRefNumber: 'SALE_01',
        shopId: 1,
        status: 'unclaimed'
      });
    });

    it('should reject claim if paid amount is less than expected sale total', async () => {
      const res = await request(app)
        .post(`/api/mpesa/c2b/payments/${claimReceipt}/claim`)
        .set('Authorization', userToken)
        .send({
          expectedAmount: 300.00, // higher than 150.00
          saleData: { items: [], total: 300.00 }
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('less than sale total');
    });

    it('should claim payment, create sale, and update status to claimed', async () => {
      const res = await request(app)
        .post(`/api/mpesa/c2b/payments/${claimReceipt}/claim`)
        .set('Authorization', userToken)
        .send({
          expectedAmount: 150.00,
          saleData: {
            items: [
              {
                productId: product.id,
                quantity: 1,
                price: 150.00
              }
            ],
            total: 150.00,
            customer: { name: 'Direct Pay Customer', phone: '254700000000' }
          }
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.saleId).toBeDefined();

      const updated = await MpesaIncomingPayment.findOne({ where: { transactionId: claimReceipt } });
      expect(updated.status).toBe('claimed');
      expect(updated.claimedBySaleId).toBe(res.body.saleId);
    });

    it('should reject re-claiming an already claimed payment (409 Conflict)', async () => {
      const res = await request(app)
        .post(`/api/mpesa/c2b/payments/${claimReceipt}/claim`)
        .set('Authorization', userToken)
        .send({
          expectedAmount: 150.00,
          saleData: { items: [], total: 150.00 }
        });

      expect(res.status).toBe(409);
      expect(res.body.error).toContain('already been used');
    });
  });
});
