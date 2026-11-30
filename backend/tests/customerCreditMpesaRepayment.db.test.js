'use strict';

const sequelize = require('../src/config/database');
const {
  Organization,
  Shop,
  Customer,
  CustomerCreditAccount,
  CustomerCreditPayment,
  CustomerCreditLedgerEntry,
  MpesaIncomingPayment,
  SystemSettings,
  ActivityLog
} = require('../src/models');
const CustomerCreditService = require('../src/services/CustomerCreditService');

describe('Gate 4: verified C2B M-Pesa credit repayments', () => {
  let organization;
  let shop;
  let otherShop;
  let customer;
  let account;
  let testShortcode;
  let receiptSequence;

  beforeAll(async () => {
    await sequelize.authenticate();
  });

  beforeEach(async () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
    organization = await Organization.create({
      name: `M-Pesa Credit Org ${suffix}`,
      slug: `mpesa-credit-${suffix}`,
      status: 'active',
      currency: 'KES'
    });
    shop = await Shop.create({
      name: `M-Pesa Credit Shop ${suffix}`,
      organizationId: organization.id,
      active: true
    });
    otherShop = await Shop.create({
      name: `M-Pesa Other Shop ${suffix}`,
      organizationId: organization.id,
      active: true
    });
    testShortcode = `G4${String(Date.now()).slice(-8)}${Math.floor(Math.random() * 9)}`;
    await SystemSettings.create({ shopId: shop.id, paybillNumber: testShortcode });
    customer = await Customer.create({
      name: 'M-Pesa Credit Customer',
      email: `mpesa-credit-${suffix}@example.test`,
      phone: `+2547${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`,
      organizationId: organization.id,
      shopId: shop.id,
      active: true
    });
    account = await CustomerCreditAccount.create({
      organizationId: organization.id,
      customerId: customer.id,
      originatingShopId: shop.id,
      creditLimit: 10000,
      currentBalance: 2000,
      status: 'active',
      paymentTermsDays: 30
    });
    receiptSequence = 0;
  });

  const createIncoming = async (overrides = {}) => {
    receiptSequence += 1;
    const defaultMsisdn = customer.phone ? customer.phone.replace(/^\+/, '') : '254700000000';
    return MpesaIncomingPayment.create({
      transactionId: `MPESA_GATE4_${Date.now()}_${receiptSequence}`,
      amount: '750.00',
      msisdn: defaultMsisdn,
      billRefNumber: 'CREDIT-ACCOUNT',
      transactionTime: '20261125120000',
      shopId: shop.id,
      status: 'unclaimed',
      rawPayload: { BusinessShortCode: testShortcode },
      ...overrides
    });
  };

  const claim = (incoming, overrides = {}) => CustomerCreditService.recordMpesaRepayment({
    customerId: customer.id,
    organizationId: organization.id,
    transactionId: incoming.transactionId,
    authorizedShopIds: [shop.id],
    actor: null,
    ...overrides
  });

  it('records only the confirmed amount and reduces the account balance exactly once', async () => {
    const incoming = await createIncoming({ amount: '750.25' });
    const result = await claim(incoming);

    expect(result.idempotent).toBe(false);
    expect(Number(result.payment.amount)).toBe(750.25);
    expect(result.payment.paymentMethod).toBe('mpesa');
    expect(result.payment.paymentReference).toBe(incoming.transactionId);
    expect(Number(result.account.currentBalance)).toBe(1249.75);

    const storedIncoming = await MpesaIncomingPayment.findByPk(incoming.id);
    expect(storedIncoming.status).toBe('claimed');
    expect(storedIncoming.claimedByCreditPaymentId).toBe(result.payment.id);
    expect(await CustomerCreditPayment.count({ where: { paymentReference: incoming.transactionId } })).toBe(1);
    expect(await CustomerCreditLedgerEntry.count({ where: { paymentId: result.payment.id, entryType: 'REPAYMENT' } })).toBe(1);
    expect(await ActivityLog.count({ where: { action: 'CUSTOMER_CREDIT_MPESA_REPAYMENT_RECORDED', entityId: String(result.payment.id) } })).toBe(1);
  });

  it('returns a safe idempotent replay for the same customer and receipt', async () => {
    const incoming = await createIncoming();
    const first = await claim(incoming);
    const replay = await claim(incoming);

    expect(replay.idempotent).toBe(true);
    expect(replay.payment.id).toBe(first.payment.id);
    expect(Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance)).toBe(1250);
    expect(await CustomerCreditPayment.count({ where: { paymentReference: incoming.transactionId } })).toBe(1);
  });

  it('rejects receipts outside the caller authorized branch scope', async () => {
    const incoming = await createIncoming();
    await expect(CustomerCreditService.recordMpesaRepayment({
      customerId: customer.id,
      organizationId: organization.id,
      transactionId: incoming.transactionId,
      authorizedShopIds: [otherShop.id]
    })).rejects.toMatchObject({ statusCode: 404, code: 'MPESA_PAYMENT_NOT_FOUND' });
    expect((await MpesaIncomingPayment.findByPk(incoming.id)).status).toBe('unclaimed');
  });

  it('rejects legacy incoming records without stored shortcode evidence', async () => {
    const incoming = await createIncoming({ rawPayload: null });
    await expect(claim(incoming)).rejects.toMatchObject({
      statusCode: 409,
      code: 'MPESA_SHORTCODE_UNVERIFIED'
    });
    expect((await MpesaIncomingPayment.findByPk(incoming.id)).status).toBe('unclaimed');
  });

  it('rejects an incoming record whose callback shortcode maps to a different branch', async () => {
    const incoming = await createIncoming({
      rawPayload: { BusinessShortCode: 'UNMAPPED-OLD-SHORTCODE' }
    });
    await expect(claim(incoming)).rejects.toMatchObject({
      statusCode: 409,
      code: 'MPESA_SHORTCODE_MISMATCH'
    });
    expect((await MpesaIncomingPayment.findByPk(incoming.id)).status).toBe('unclaimed');
  });

  it('rejects a receipt already claimed by the sale workflow', async () => {
    const incoming = await createIncoming({ status: 'claimed' });
    await expect(claim(incoming)).rejects.toMatchObject({
      statusCode: 409,
      code: 'MPESA_PAYMENT_ALREADY_CLAIMED'
    });
    expect(await CustomerCreditPayment.count({ where: { paymentReference: incoming.transactionId } })).toBe(0);
  });

  it('accepts a confirmed M-Pesa amount greater than the outstanding balance as Prepaid credit', async () => {
    const incoming = await createIncoming({ amount: '2500.00' });
    const res = await claim(incoming);
    expect(res.success).toBe(true);
    expect(res.previousBalance).toBe(2000);
    expect(res.newBalance).toBe(-500);
    expect(res.account.prepaidBalance).toBe(500);
    expect(res.account.isPrepaid).toBe(true);
    expect(Number(res.payment.unallocatedAmount)).toBe(2500);
    expect(Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance)).toBe(-500);
    expect((await MpesaIncomingPayment.findByPk(incoming.id)).status).toBe('claimed');
  });

  it('rolls back payment, ledger, account and incoming-claim changes when audit logging fails', async () => {
    const incoming = await createIncoming();
    const auditSpy = jest.spyOn(ActivityLog, 'create').mockRejectedValueOnce(new Error('audit unavailable'));
    try {
      await expect(claim(incoming)).rejects.toThrow('audit unavailable');
    } finally {
      auditSpy.mockRestore();
    }
    expect(Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance)).toBe(2000);
    expect((await MpesaIncomingPayment.findByPk(incoming.id)).status).toBe('unclaimed');
    expect(await CustomerCreditPayment.count({ where: { paymentReference: incoming.transactionId } })).toBe(0);
  });

  it('serializes simultaneous claims of the same receipt and records the repayment once', async () => {
    const incoming = await createIncoming();
    const results = await Promise.all([claim(incoming), claim(incoming)]);
    expect(results.filter(result => result.idempotent).length).toBe(1);
    expect(results[0].payment.id).toBe(results[1].payment.id);
    expect(Number((await CustomerCreditAccount.findByPk(account.id)).currentBalance)).toBe(1250);
    expect(await CustomerCreditPayment.count({ where: { paymentReference: incoming.transactionId } })).toBe(1);
  });

});
