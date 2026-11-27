'use strict';

const request = require('supertest');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const {
  Organization,
  OrganizationMembership,
  Shop,
  User,
  Customer,
  Product,
  Category,
  Inventory,
  Plan,
  Subscription,
  SystemSettings,
  Sale,
  CustomerCreditAccount,
  CustomerCreditPayment,
  CustomerCreditPaymentAllocation,
  CustomerCreditLedgerEntry,
  MpesaIncomingPayment,
  ActivityLog
} = require('../src/models');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const { invalidateOrgEntitlements } = require('../src/services/entitlementService');
const CustomerCreditService = require('../src/services/CustomerCreditService');

function tokenFor(payload) {
  const privateKey = process.env.JWT_PRIVATE_KEY
    ? process.env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n')
    : (fs.existsSync(path.join(__dirname, '../jwt_private_key.pem'))
      ? fs.readFileSync(path.join(__dirname, '../jwt_private_key.pem'), 'utf8')
      : '');
  const jti = payload.jti || crypto.randomUUID();
  const iat = payload.iat || Math.floor(Date.now() / 1000);
  return 'Bearer ' + jwt.sign({ jti, iat, ...payload }, privateKey, {
    algorithm: 'RS256',
    expiresIn: '2h'
  });
}

describe('Phase 3: Prepayments (D2), Suspended/Closed/Deactivated Repayments (D3), Delete Guard (D4), Validation & Auto-FIFO', () => {
  let org, shop, owner, product, shortcode;
  const ownerToken = () => tokenFor({
    id: owner.id,
    role: 'admin',
    isEmployee: false,
    shopId: shop.id,
    organizationId: org.id,
    authzVersion: 1
  });

  beforeAll(async () => {
    await sequelize.authenticate();
    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

    const [plan] = await Plan.findOrCreate({
      where: { code: 'enterprise_p3_val' },
      defaults: {
        name: 'Enterprise P3 Validation',
        code: 'enterprise_p3_val',
        maxUsers: 1000,
        maxShops: 100,
        features: { all: true, customers: true, credit: true }
      }
    });

    org = await Organization.create({
      name: `P3 Org ${ts}`,
      slug: `p3-org-${ts}`,
      status: 'active',
      currency: 'KES'
    });
    await Subscription.create({
      organizationId: org.id,
      planId: plan.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      features: { all: true, customers: true, credit: true }
    });
    invalidateOrgEntitlements(org.id);

    shop = await Shop.create({
      name: `P3 Shop ${ts}`,
      organizationId: org.id,
      status: 'active',
      active: true,
      currency: 'KES'
    });

    shortcode = `P3${String(Date.now()).slice(-7)}`;
    await SystemSettings.create({
      shopId: shop.id,
      paybillNumber: shortcode
    });

    owner = await User.create({
      name: `P3 Owner ${ts}`,
      email: `p3.owner.${ts}@example.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shop.id,
      active: true,
      authzVersion: 1
    });
    await OrganizationMembership.create({
      organizationId: org.id,
      userId: owner.id,
      orgRole: 'owner',
      status: 'active'
    });
    await ensureOrgRolePermissionsSeeded(org.id);

    const category = await Category.create({
      name: `P3 Cat ${ts}`,
      shopId: shop.id,
      organizationId: org.id
    });

    product = await Product.create({
      name: `P3 Product ${ts}`,
      sku: `P3-SKU-${ts}`,
      price: 400.00,
      cost: 200.00,
      shopId: shop.id,
      organizationId: org.id,
      CategoryId: category.id,
      active: true
    });
    await Inventory.create({
      productId: product.id,
      shopId: shop.id,
      stockQuantity: 100,
      reorderPoint: 5
    });
  });

  const makeCustomerAndAccount = async (overrides = {}) => {
    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    const customer = await Customer.create({
      name: `P3 Cust ${ts}`,
      email: `p3.c.${ts}@example.com`,
      phone: `+2547${String(Math.floor(10000000 + Math.random() * 89999999))}`,
      organizationId: org.id,
      shopId: shop.id,
      active: overrides.customerActive ?? true
    });
    const account = await CustomerCreditAccount.create({
      organizationId: org.id,
      customerId: customer.id,
      originatingShopId: shop.id,
      creditLimit: overrides.creditLimit ?? '1000.00',
      currentBalance: overrides.currentBalance ?? '0.00',
      status: overrides.status ?? 'active',
      paymentTermsDays: overrides.paymentTermsDays ?? 30
    });
    return { customer, account };
  };

  describe('1. D2 Overpayment as Prepayment & Auto-Consumption at Credit Checkout', () => {
    it('accepts cash and M-Pesa overpayments into negative Prepaid credit balance, auto-allocates open invoices, and applies prepaid credit to the next credit sale', async () => {
      const { customer, account } = await makeCustomerAndAccount({ creditLimit: '1000.00', currentBalance: '500.00' });

      // Existing open credit invoice for 500
      const openSale = await Sale.create({
        invoiceNumber: `P3-OPEN-${Date.now()}`,
        receiptNumber: `P3R-O-${Date.now().toString().slice(-6)}`,
        total: 500.00,
        amountPaid: 0.00,
        amountDue: 500.00,
        paymentAmount: 0.00,
        paymentMethod: 'credit',
        paymentStatus: 'unpaid',
        saleStatus: 'completed',
        status: 'completed',
        creditApprovedBy: String(owner.id),
        creditDueDate: new Date(Date.now() + 86400000),
        customerId: customer.id,
        shopId: shop.id
      });
      await CustomerCreditLedgerEntry.create({
        creditAccountId: account.id,
        organizationId: org.id,
        shopId: shop.id,
        customerId: customer.id,
        saleId: openSale.id,
        entryType: 'CREDIT_SALE',
        debitAmount: 500.00,
        creditAmount: 0.00,
        previousBalance: 0.00,
        runningBalance: 500.00,
        idempotencyKey: `p3_cs_${Date.now()}`
      });

      // Cash overpayment of 800 settles the 500 invoice and leaves -300 Prepaid credit
      const cashPay = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments`)
        .set('Authorization', ownerToken())
        .set('Idempotency-Key', `p3-cash-over-${Date.now()}`)
        .send({ amount: '800.00' });

      expect(cashPay.status).toBe(201);
      expect(cashPay.body.newBalance).toBe(-300);
      expect(cashPay.body.receipt.allocatedAmount).toBe(500);
      expect(cashPay.body.receipt.unallocatedAmount).toBe(300);
      expect(cashPay.body.receipt.prepaymentAmount).toBe(300);
      expect(cashPay.body.account.isPrepaid).toBe(true);
      expect(cashPay.body.account.prepaidBalance).toBe(300);
      expect(cashPay.body.account.availableCredit).toBe(1300);

      const settledOpenSale = await Sale.findByPk(openSale.id);
      expect(Number(settledOpenSale.amountDue)).toBe(0);
      expect(settledOpenSale.paymentStatus).toBe('completed');

      // Now claim M-Pesa receipt of 200 -> deepens Prepaid credit to -500 without rejecting or stranding
      const receiptCode = `P3OVER${Date.now()}`;
      const localDigits = `254${String(customer.phone).replace(/^\+?254/, '').replace(/^0/, '')}`;
      await MpesaIncomingPayment.create({
        transactionId: receiptCode,
        amount: '200.00',
        msisdn: localDigits,
        shopId: shop.id,
        status: 'unclaimed',
        rawPayload: { BusinessShortCode: shortcode, MSISDN: localDigits }
      });

      const mpesaPay = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${receiptCode}/claim`)
        .set('Authorization', ownerToken())
        .send({});
      expect(mpesaPay.status).toBe(201);
      expect(mpesaPay.body.newBalance).toBe(-500);
      expect(mpesaPay.body.receipt.prepaymentAmount).toBe(200);
      expect(mpesaPay.body.account.availableCredit).toBe(1500);

      // Next credit sale of 800 (2 items @ 400): balance goes from -500 -> +300,
      // and 500 prepaid credit is automatically allocated so amountPaid=500, amountDue=300!
      const saleRes = await request(app)
        .post('/api/sales')
        .set('Authorization', ownerToken())
        .set('Idempotency-Key', `p3-sale-prepaid-${Date.now()}`)
        .send({
          items: [{ productId: product.id, quantity: 2, price: 400 }],
          total: 800,
          paymentMethod: 'credit',
          customerId: customer.id
        });
      expect(saleRes.status).toBe(201);

      const newSaleId = saleRes.body.sale?.id || saleRes.body.id;
      const newSale = await Sale.findByPk(newSaleId);
      expect(Number(newSale.amountPaid)).toBe(500);
      expect(Number(newSale.amountDue)).toBe(300);
      expect(newSale.paymentStatus).toBe('partially_paid');
      expect(Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance)).toBe(300);

      // Refund 800 on that invoice -> D1 consistency check must pass cleanly (300 receivable reduced, 500 cash refunded)!
      const refundRes = await request(app)
        .post(`/api/sales/${newSale.id}/refund`)
        .set('Authorization', ownerToken())
        .set('Idempotency-Key', `p3-refund-prepaid-${Date.now()}`)
        .send({
          reason: 'Full return of prepaid-settled credit sale',
          items: [{ productId: product.id, quantity: 2, amount: 800, reason: 'Returned' }]
        });
      expect(refundRes.status).toBe(200);
      expect(Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance)).toBe(0);
    });
  });

  describe('2. D3 Repayments for Suspended, Closed & Deactivated Customers Without Auto-Reactivation', () => {
    it('allows cash and M-Pesa repayments on suspended, closed, and deactivated customer accounts while keeping credit sales blocked', async () => {
      const { customer: suspendedCust, account: suspendedAcc } = await makeCustomerAndAccount({
        currentBalance: '600.00',
        status: 'suspended'
      });

      const cashRes = await request(app)
        .post(`/api/customers/${suspendedCust.id}/credit-account/repayments`)
        .set('Authorization', ownerToken())
        .set('Idempotency-Key', `p3-susp-cash-${Date.now()}`)
        .send({ amount: '200.00' });
      expect(cashRes.status).toBe(201);
      expect(cashRes.body.newBalance).toBe(400);
      expect((await CustomerCreditAccount.findByPk(suspendedAcc.id)).status).toBe('suspended');

      // Credit sale on suspended account still blocked!
      const blockedSale = await request(app)
        .post('/api/sales')
        .set('Authorization', ownerToken())
        .set('Idempotency-Key', `p3-susp-sale-${Date.now()}`)
        .send({
          items: [{ productId: product.id, quantity: 1, price: 400 }],
          total: 400,
          paymentMethod: 'credit',
          customerId: suspendedCust.id
        });
      expect(blockedSale.status).toBe(400);

      // Closed account + deactivated customer M-Pesa claim
      const { customer: closedDeactivatedCust, account: closedAcc } = await makeCustomerAndAccount({
        currentBalance: '300.00',
        status: 'closed',
        customerActive: false
      });
      const digits = `254${String(closedDeactivatedCust.phone).replace(/^\+?254/, '').replace(/^0/, '')}`;
      const receipt = `P3CLD${Date.now()}`;
      await MpesaIncomingPayment.create({
        transactionId: receipt,
        amount: '300.00',
        msisdn: digits,
        shopId: shop.id,
        status: 'unclaimed',
        rawPayload: { BusinessShortCode: shortcode, MSISDN: digits }
      });

      const claimClosed = await request(app)
        .post(`/api/customers/${closedDeactivatedCust.id}/credit-account/repayments/mpesa/${receipt}/claim`)
        .set('Authorization', ownerToken())
        .send({});
      expect(claimClosed.status).toBe(201);
      expect(claimClosed.body.newBalance).toBe(0);
      expect((await CustomerCreditAccount.findByPk(closedAcc.id)).status).toBe('closed');
    });
  });

  describe('3. D4 Customer Delete/Deactivate Guard & Account Close Guard', () => {
    it('blocks customer delete and deactivate when balance > 0, balance < 0 (prepaid), or open invoices exist, and allows delete once settled', async () => {
      // Case A: balance > 0
      const { customer: debtor, account: debtorAcc } = await makeCustomerAndAccount({ currentBalance: '400.00' });
      const delDebt = await request(app).delete(`/api/customers/${debtor.id}`).set('Authorization', ownerToken());
      expect(delDebt.status).toBe(409);
      expect(delDebt.body.code).toBe('CUSTOMER_HAS_CREDIT_OBLIGATIONS');

      const putDeactivate = await request(app)
        .put(`/api/customers/${debtor.id}`)
        .set('Authorization', ownerToken())
        .send({ name: debtor.name, active: false });
      expect(putDeactivate.status).toBe(409);
      expect(putDeactivate.body.code).toBe('CUSTOMER_HAS_CREDIT_OBLIGATIONS');

      // Block closing account while non-zero
      const closeDebt = await request(app)
        .post(`/api/customers/${debtor.id}/credit-account/status`)
        .set('Authorization', ownerToken())
        .send({ status: 'closed' });
      expect(closeDebt.status).toBe(409);
      expect(closeDebt.body.code).toBe('ACCOUNT_HAS_NON_ZERO_BALANCE');

      // Case B: balance < 0 (prepaid credit)
      await debtorAcc.update({ currentBalance: '-150.00' });
      const delPrepaid = await request(app).delete(`/api/customers/${debtor.id}`).set('Authorization', ownerToken());
      expect(delPrepaid.status).toBe(409);
      expect(delPrepaid.body.code).toBe('CUSTOMER_HAS_CREDIT_OBLIGATIONS');

      const closePrepaid = await request(app)
        .post(`/api/customers/${debtor.id}/credit-account/status`)
        .set('Authorization', ownerToken())
        .send({ status: 'closed' });
      expect(closePrepaid.status).toBe(409);
      expect(closePrepaid.body.code).toBe('ACCOUNT_HAS_NON_ZERO_BALANCE');

      // Case C: balance === 0 but open credit invoice exists
      await debtorAcc.update({ currentBalance: '0.00' });
      const orphanSale = await Sale.create({
        invoiceNumber: `P3-INV-DEL-${Date.now()}`,
        receiptNumber: `P3R-D-${Date.now().toString().slice(-6)}`,
        total: 100.00,
        amountPaid: 0.00,
        amountDue: 100.00,
        paymentAmount: 0.00,
        paymentMethod: 'credit',
        paymentStatus: 'unpaid',
        saleStatus: 'completed',
        status: 'completed',
        creditApprovedBy: String(owner.id),
        customerId: debtor.id,
        shopId: shop.id
      });
      const delOpenInv = await request(app).delete(`/api/customers/${debtor.id}`).set('Authorization', ownerToken());
      expect(delOpenInv.status).toBe(409);
      expect(delOpenInv.body.code).toBe('CUSTOMER_HAS_CREDIT_OBLIGATIONS');

      // Verify updateAccountStatus returns accurate outstandingSaleCount instead of hardcoded 0
      const suspendRes = await request(app)
        .post(`/api/customers/${debtor.id}/credit-account/status`)
        .set('Authorization', ownerToken())
        .send({ status: 'suspended', reason: 'Checking DTO count' });
      expect(suspendRes.status).toBe(200);
      expect(suspendRes.body.account.outstandingSaleCount).toBe(1);

      // Settle invoice -> now closing account & deleting customer both succeed
      await orphanSale.update({ amountDue: 0.00, amountPaid: 100.00, paymentStatus: 'completed' });
      const closeOk = await request(app)
        .post(`/api/customers/${debtor.id}/credit-account/status`)
        .set('Authorization', ownerToken())
        .send({ status: 'closed', reason: 'Settled' });
      expect(closeOk.status).toBe(200);
      expect(closeOk.body.account.status).toBe('closed');
      expect(closeOk.body.account.outstandingSaleCount).toBe(0);

      const delOk = await request(app).delete(`/api/customers/${debtor.id}`).set('Authorization', ownerToken());
      expect(delOk.status).toBe(200);
    });
  });

  describe('4. Strict Limit/Terms Validation, Terms Edit Endpoint & Statement id Ordering', () => {
    it('validates paymentTermsDays (1..365) on creation and PATCH/POST terms endpoints, and validates creditLimit (<= 99,999,999.99)', async () => {
      const ts = `val_${Date.now()}`;
      const cust = await Customer.create({
        name: `P3 Terms ${ts}`,
        email: `p3.terms.${ts}@example.com`,
        phone: `+2547${String(Math.floor(10000000 + Math.random() * 89999999))}`,
        organizationId: org.id,
        shopId: shop.id,
        active: true
      });

      // Invalid terms at account creation
      const badCreateTerms = await request(app)
        .post(`/api/customers/${cust.id}/credit-account`)
        .set('Authorization', ownerToken())
        .send({ creditLimit: 5000, paymentTermsDays: 366 });
      expect(badCreateTerms.status).toBe(400);
      expect(badCreateTerms.body.code).toBe('INVALID_PAYMENT_TERMS_DAYS');

      // Invalid creditLimit strings & overflow
      for (const badLimit of ['1e3', '0x10', '100000000.00', true]) {
        const badLimRes = await request(app)
          .post(`/api/customers/${cust.id}/credit-account`)
          .set('Authorization', ownerToken())
          .send({ creditLimit: badLimit, paymentTermsDays: 30 });
        expect(badLimRes.status).toBe(400);
        expect(badLimRes.body.code).toBe('INVALID_CREDIT_LIMIT');
      }

      // Valid creation
      const createOk = await request(app)
        .post(`/api/customers/${cust.id}/credit-account`)
        .set('Authorization', ownerToken())
        .send({ creditLimit: '99999999.99', paymentTermsDays: 45 });
      expect(createOk.status).toBe(201);
      expect(createOk.body.account.paymentTermsDays).toBe(45);
      expect(createOk.body.account.creditLimit).toBe(99999999.99);

      // Update terms via PATCH /terms
      const badPatchTerms = await request(app)
        .patch(`/api/customers/${cust.id}/credit-account/terms`)
        .set('Authorization', ownerToken())
        .send({ paymentTermsDays: 0 });
      expect(badPatchTerms.status).toBe(400);
      expect(badPatchTerms.body.code).toBe('INVALID_PAYMENT_TERMS_DAYS');

      const patchTermsOk = await request(app)
        .patch(`/api/customers/${cust.id}/credit-account/terms`)
        .set('Authorization', ownerToken())
        .send({ paymentTermsDays: 90, reason: 'Approved seasonal extension' });
      expect(patchTermsOk.status).toBe(200);
      expect(patchTermsOk.body.account.paymentTermsDays).toBe(90);

      const termsLog = await ActivityLog.findOne({
        where: { action: 'CUSTOMER_CREDIT_TERMS_UPDATED', entityId: String(patchTermsOk.body.account.id) }
      });
      expect(termsLog).not.toBeNull();
    });

    it('orders statement ledger entries strictly by primary key id ASC even when createdAt timestamps collide', async () => {
      const { customer, account } = await makeCustomerAndAccount({ currentBalance: '0.00' });
      const sameTimestamp = new Date('2026-11-26T10:00:00.000Z');

      const e1 = await CustomerCreditLedgerEntry.create({
        creditAccountId: account.id,
        organizationId: org.id,
        shopId: shop.id,
        customerId: customer.id,
        entryType: 'CREDIT_SALE',
        debitAmount: 500.00,
        creditAmount: 0.00,
        previousBalance: 0.00,
        runningBalance: 500.00,
        idempotencyKey: `p3_ord1_${Date.now()}`,
        createdAt: sameTimestamp
      });
      const e2 = await CustomerCreditLedgerEntry.create({
        creditAccountId: account.id,
        organizationId: org.id,
        shopId: shop.id,
        customerId: customer.id,
        entryType: 'REPAYMENT',
        debitAmount: 0.00,
        creditAmount: 700.00,
        previousBalance: 500.00,
        runningBalance: -200.00,
        idempotencyKey: `p3_ord2_${Date.now()}`,
        createdAt: sameTimestamp
      });
      await account.update({ currentBalance: '-200.00' });

      const stmtRes = await request(app)
        .get(`/api/customers/${customer.id}/credit-account/statement?from=2026-11-26&to=2026-11-26`)
        .set('Authorization', ownerToken());
      expect(stmtRes.status).toBe(200);
      expect(stmtRes.body.statement.transactions.map(t => t.id)).toEqual([e1.id, e2.id]);
      expect(stmtRes.body.statement.transactions[1].balanceLabel).toBe('Prepaid credit');
      expect(stmtRes.body.statement.summary.closingBalance).toBe(-200);
      expect(stmtRes.body.statement.summary.closingPrepaidCredit).toBe(200);
      expect(stmtRes.body.statement.summary.closingBalanceLabel).toBe('Prepaid credit');
    });

    it('rejects oversized repayment amounts and balance overflows with clean 400 errors instead of DB 500s', async () => {
      const { customer, account } = await makeCustomerAndAccount({ currentBalance: '500.00' });

      for (const oversized of ['100000000.00', '999999999999.00']) {
        const res = await request(app)
          .post(`/api/customers/${customer.id}/credit-account/repayments`)
          .set('Authorization', ownerToken())
          .set('Idempotency-Key', `p3-oversize-${Date.now()}-${Math.random()}`)
          .send({ amount: oversized });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_REPAYMENT_AMOUNT');
      }

      // Valid single payment amount (20M) against existing -90M prepaid balance would overflow DECIMAL(10,2) (-110M) -> 400
      await account.update({ currentBalance: '-90000000.00' });
      const balOverflow = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments`)
        .set('Authorization', ownerToken())
        .set('Idempotency-Key', `p3-bal-overflow-${Date.now()}`)
        .send({ amount: '20000000.00' });
      expect(balOverflow.status).toBe(400);
      expect(balOverflow.body.code).toBe('REPAYMENT_EXCEEDS_BALANCE_LIMIT');
    });
  });
});
