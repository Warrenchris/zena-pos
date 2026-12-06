'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const {
  User,
  Employee,
  Shop,
  Organization,
  OrganizationMembership,
  ShopAccess,
  Category,
  Product,
  Inventory,
  Customer,
  Plan,
  Subscription,
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  Sale,
  SalePayment,
  SystemSettings,
  Permission,
  RolePermission
} = require('../src/models');
const CustomerCreditService = require('../src/services/CustomerCreditService');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const permissionCache = require('../src/services/permissionCache');
const { invalidateOrgEntitlements } = require('../src/services/entitlementService');
const writeOffMigration = require('../migrations/20261128100000-add-credit-writeoff-permission');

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

describe('Phase A1: Customer Credit Bad-Debt Write-Off Integrity', () => {
  let orgA;
  let shopA, shopA2;
  let ownerA, managerA, cashierA;
  let categoryA, prod200, prod300;
  let planEnterprise;

  const ownerAToken = (targetShopId = shopA.id) => tokenFor({
    id: ownerA.id,
    role: 'admin',
    isEmployee: false,
    shopId: targetShopId,
    organizationId: orgA.id,
    authzVersion: 1
  });

  const managerAToken = (targetShopId = shopA.id) => tokenFor({
    id: managerA.id,
    role: 'manager',
    isEmployee: true,
    shopId: targetShopId,
    organizationId: orgA.id,
    authzVersion: 1
  });

  const cashierAToken = () => tokenFor({
    id: cashierA.id,
    role: 'cashier',
    isEmployee: true,
    shopId: shopA.id,
    organizationId: orgA.id,
    authzVersion: 1
  });

  async function createCustomerAccount({ creditLimit = 50000 } = {}) {
    const tag = `${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
    const customer = await Customer.create({
      name: `WriteOff Cust ${tag}`,
      email: `wo.${tag}@example.com`,
      phone: `2547${String(Math.floor(10000000 + Math.random() * 89999999))}`,
      organizationId: orgA.id,
      shopId: shopA.id,
      active: true,
      loyaltyPoints: 0,
      totalPurchases: 0
    });

    const account = await CustomerCreditAccount.create({
      organizationId: orgA.id,
      customerId: customer.id,
      originatingShopId: shopA.id,
      creditLimit: creditLimit.toFixed(2),
      currentBalance: '0.00',
      status: 'active',
      paymentTermsDays: 30
    });

    return { customer, account };
  }

  async function createCreditSale({ customerId, productId, quantity = 1, shopHeaderId = null }) {
    const req = request(app)
      .post('/api/sales')
      .set('Authorization', ownerAToken(shopHeaderId || shopA.id))
      .set('Idempotency-Key', `wo-sale-${crypto.randomUUID()}`);

    if (shopHeaderId) {
      req.set('X-Shop-Id', String(shopHeaderId));
    }

    const res = await req.send({
      paymentMethod: 'credit',
      customerId,
      items: [{ productId, quantity }]
    });
    expect(res.status).toBe(201);
    return res.body.sale || res.body;
  }

  beforeAll(async () => {
    await sequelize.authenticate();
    const qi = sequelize.getQueryInterface();
    await writeOffMigration.up(qi);

    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    [planEnterprise] = await Plan.findOrCreate({
      where: { code: 'enterprise_a1_writeoff' },
      defaults: {
        name: 'Enterprise A1 WriteOff',
        code: 'enterprise_a1_writeoff',
        price: 9999,
        interval: 'monthly',
        maxUsers: 1000,
        maxShops: 100,
        features: { all: true, customers: true, credit: true }
      }
    });

    orgA = await Organization.create({
      name: `A1 WriteOff Org ${ts}`,
      slug: `a1-writeoff-org-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    await Subscription.create({
      organizationId: orgA.id,
      planId: planEnterprise.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      features: { all: true, customers: true, credit: true }
    });
    invalidateOrgEntitlements(orgA.id);

    shopA = await Shop.create({
      name: `A1 Shop A ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      active: true,
      currency: 'KES'
    });
    shopA2 = await Shop.create({
      name: `A1 Shop B ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      active: true,
      currency: 'KES'
    });

    for (const s of [shopA, shopA2]) {
      await SystemSettings.findOrCreate({
        where: { shopId: s.id },
        defaults: {
          shopId: s.id,
          systemName: `A1 Shop ${s.id}`,
          maxUnapprovedRefundAmount: 50000,
          returnWindowDays: 30
        }
      });
    }

    ownerA = await User.create({
      name: `A1 Owner ${ts}`,
      email: `a1.owner.${ts}@example.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shopA.id,
      organizationId: orgA.id,
      active: true,
      authzVersion: 1
    });
    await OrganizationMembership.create({
      organizationId: orgA.id,
      userId: ownerA.id,
      orgRole: 'owner',
      status: 'active'
    });

    managerA = await Employee.create({
      firstName: 'Manager',
      lastName: `A1 ${ts}`,
      email: `a1.mgr.${ts}@example.com`,
      password: 'Password123!',
      salary: 50000,
      position: 'manager',
      shopId: shopA.id,
      organizationId: orgA.id,
      status: 'active',
      authzVersion: 1
    });
    const memMgr = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: managerA.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: memMgr.id,
      shopId: shopA.id,
      role: 'manager'
    });

    cashierA = await Employee.create({
      firstName: 'Cashier',
      lastName: `A1 ${ts}`,
      email: `a1.cashier.${ts}@example.com`,
      password: 'Password123!',
      salary: 30000,
      position: 'cashier',
      shopId: shopA.id,
      organizationId: orgA.id,
      status: 'active',
      authzVersion: 1
    });
    const memCash = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: cashierA.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: memCash.id,
      shopId: shopA.id,
      role: 'cashier'
    });

    await ensureOrgRolePermissionsSeeded(orgA.id);
    await permissionCache.invalidateRoleCache('manager', orgA.id);
    await permissionCache.invalidateRoleCache('cashier', orgA.id);

    categoryA = await Category.create({
      name: `A1 Cat ${ts}`,
      shopId: shopA.id,
      organizationId: orgA.id
    });

    prod200 = await Product.create({
      name: `A1 Item 200 ${ts}`,
      sku: `A1-200-${ts}`,
      price: 200.00,
      cost: 100.00,
      shopId: shopA.id,
      organizationId: orgA.id,
      CategoryId: categoryA.id
    });
    prod300 = await Product.create({
      name: `A1 Item 300 ${ts}`,
      sku: `A1-300-${ts}`,
      price: 300.00,
      cost: 150.00,
      shopId: shopA.id,
      organizationId: orgA.id,
      CategoryId: categoryA.id
    });

    for (const targetShop of [shopA, shopA2]) {
      for (const p of [prod200, prod300]) {
        await Inventory.create({
          productId: p.id,
          shopId: targetShop.id,
          stockQuantity: 500,
          reorderPoint: 10
        });
      }
    }
  });

  test('enforces credit.writeoff permission (admin allowed, manager denied until opt-in, cashier denied) and org-wide scope when cross-branch invoices exist', async () => {
    const { customer } = await createCustomerAccount();
    await createCreditSale({ customerId: customer.id, productId: prod200.id, shopHeaderId: shopA.id });
    await createCreditSale({ customerId: customer.id, productId: prod300.id, shopHeaderId: shopA2.id });

    // Manager & cashier denied before explicit opt-in
    const mgrDenied = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', managerAToken())
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ amount: 100, reason: 'Manager attempt without permission' });
    expect(mgrDenied.status).toBe(403);

    const cashierDenied = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', cashierAToken())
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ amount: 100, reason: 'Cashier attempt without permission' });
    expect(cashierDenied.status).toBe(403);

    // Grant opt-in credit.writeoff to manager role for orgA
    const perm = await Permission.findOne({ where: { name: 'credit.writeoff' } });
    await RolePermission.findOrCreate({
      where: { organizationId: orgA.id, role: 'manager', permissionId: perm.id }
    });
    await permissionCache.invalidateRoleCache('manager', orgA.id);
    await permissionCache.invalidateRoleCache('cashier', orgA.id);

    // Branch-limited manager blocked because customer has open debt in shopA2
    const scopeBlocked = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', managerAToken())
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ amount: 200, reason: 'Branch manager write-off across branches' });
    expect(scopeBlocked.status).toBe(409);
    expect(scopeBlocked.body.code).toBe('WRITEOFF_REQUIRES_ORG_SCOPE');

    // Org owner succeeds across branches
    const ownerOk = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ amount: 500, reason: 'Owner approved full write-off across branches' });
    expect(ownerOk.status).toBe(201);
    expect(ownerOk.body.writtenOffAmount).toBe(500);
    expect(ownerOk.body.newBalance).toBe(0);
  });

  test('validates inputs, idempotency, append-only FIFO ADJUSTMENT rows, reporting separation, D4 closure, and ledger consistency', async () => {
    const { customer } = await createCustomerAccount();
    const sale1 = await createCreditSale({ customerId: customer.id, productId: prod200.id });
    const sale2 = await createCreditSale({ customerId: customer.id, productId: prod300.id });

    // Validation guards
    const badReason = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ amount: 100, reason: 'bad' });
    expect(badReason.status).toBe(400);
    expect(badReason.body.code).toBe('INVALID_WRITEOFF_REASON');

    const tooHigh = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ amount: 600, reason: 'Exceeds total balance' });
    expect(tooHigh.status).toBe(409);
    expect(tooHigh.body.code).toBe('WRITEOFF_EXCEEDS_ELIGIBLE_DEBT');

    // FIFO partial write-off of 350.00 across 200.00 (sale1) + 300.00 (sale2)
    const idemKey = `wo-idem-${crypto.randomUUID()}`;
    const woRes = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', idemKey)
      .send({ amount: 350, reason: 'Confirmed bad debt write-off Q4' });
    expect(woRes.status).toBe(201);
    expect(woRes.body.writtenOffAmount).toBe(350);
    expect(woRes.body.previousBalance).toBe(500);
    expect(woRes.body.newBalance).toBe(150);

    // Idempotent replay returns 200 without duplicating ADJUSTMENT rows
    const replayRes = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', idemKey)
      .send({ amount: 350, reason: 'Confirmed bad debt write-off Q4' });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.idempotent).toBe(true);
    expect(replayRes.body.writtenOffAmount).toBe(350);
    expect(replayRes.body.previousBalance).toBe(woRes.body.previousBalance);
    expect(replayRes.body.newBalance).toBe(woRes.body.newBalance);
    expect(replayRes.body.affectedInvoices).toEqual(woRes.body.affectedInvoices);

    // Check FIFO invoices & append-only ADJUSTMENT rows
    const reloadedSale1 = await Sale.findByPk(sale1.id);
    const reloadedSale2 = await Sale.findByPk(sale2.id);
    expect(Number(reloadedSale1.amountDue)).toBe(0);
    expect(Number(reloadedSale1.amountPaid)).toBe(0);
    expect(reloadedSale1.paymentStatus).toBe('completed');
    expect(Number(reloadedSale2.amountDue)).toBe(150);
    expect(Number(reloadedSale2.amountPaid)).toBe(0);
    expect(reloadedSale2.paymentStatus).toBe('unpaid');

    const adjustments = await CustomerCreditLedgerEntry.findAll({
      where: { organizationId: orgA.id, customerId: customer.id, entryType: 'ADJUSTMENT' },
      order: [['id', 'ASC']]
    });
    expect(adjustments).toHaveLength(2);
    expect(adjustments.every((e) => e.metadata?.adjustmentSubtype === 'BAD_DEBT_WRITEOFF')).toBe(true);
    expect(Number(adjustments[0].creditAmount)).toBe(200);
    expect(Number(adjustments[1].creditAmount)).toBe(150);

    // Verify ledger consistency on both sales (accounts for priorWriteOffCents)
    const { c1, c2 } = await sequelize.transaction(async (transaction) => {
      const account = await CustomerCreditAccount.findOne({
        where: { customerId: customer.id, organizationId: orgA.id },
        transaction
      });
      const r1 = await CustomerCreditService.verifySaleCreditLedgerConsistency({
        sale: reloadedSale1,
        account,
        organizationId: orgA.id,
        transaction
      });
      const r2 = await CustomerCreditService.verifySaleCreditLedgerConsistency({
        sale: reloadedSale2,
        account,
        organizationId: orgA.id,
        transaction
      });
      return { c1: r1, c2: r2 };
    });
    expect(c1.priorWriteOffCents).toBe(20000);
    expect(c1.saleAmountDueCents).toBe(0);
    expect(c2.priorWriteOffCents).toBe(15000);
    expect(c2.saleAmountDueCents).toBe(15000);

    // Reporting & Statement separation: write-offs shown separately, never in cash/mpesa collections
    const todayStr = CustomerCreditService.getCalendarDateParts(new Date(), 'Africa/Nairobi').dateStr;
    const overviewRes = await request(app)
      .get('/api/customers/credit/overview')
      .set('Authorization', ownerAToken());
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.report.summary.writtenOffTotal).toBeGreaterThanOrEqual(350);
    expect(overviewRes.body.report.reconciliation.accountLedgerVariance).toBe(0);

    const stmtRes = await request(app)
      .get(`/api/customers/${customer.id}/credit-account/statement`)
      .set('Authorization', ownerAToken());
    expect(stmtRes.status).toBe(200);
    expect(stmtRes.body.statement.summary.totalWrittenOff).toBe(350);
    expect(stmtRes.body.statement.transactions.filter((t) => t.type === 'BAD_DEBT_WRITEOFF')).toHaveLength(2);

    // Credit sales DTO exposes top-level writtenOffAmount without leaking raw metadata
    const salesDtoRes = await request(app)
      .get(`/api/customers/${customer.id}/credit-account/sales?status=all`)
      .set('Authorization', ownerAToken());
    expect(salesDtoRes.status).toBe(200);
    const dtoSale1 = salesDtoRes.body.sales.find((s) => Number(s.id) === Number(sale1.id));
    const dtoSale2 = salesDtoRes.body.sales.find((s) => Number(s.id) === Number(sale2.id));
    expect(dtoSale1.writtenOffAmount).toBe(200);
    expect(dtoSale2.writtenOffAmount).toBe(150);
    expect(dtoSale1.metadata).toBeUndefined();
    expect(dtoSale2.metadata).toBeUndefined();

    const addCalendarDays = (dateStr, days) => {
      const [year, month, day] = dateStr.split('-').map(Number);
      return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
    };
    // Span Nairobi yesterday through tomorrow so date-only bounds include records
    // created shortly after Nairobi midnight even when the server runs in UTC.
    const reportStartDate = addCalendarDays(todayStr, -1);
    const reportEndDate = addCalendarDays(todayStr, 1);

    const summaryRes = await request(app)
      .get(`/api/reports/sales-summary?startDate=${reportStartDate}&endDate=${reportEndDate}`)
      .set('Authorization', ownerAToken());
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.kpis.badDebtWrittenOff).toBeGreaterThanOrEqual(350);
    expect(summaryRes.body.kpis.totalCollected).toBe(0);

    // Complete write-off of remaining 150 unlocks D4 closure
    const finalWo = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ amount: 150, reason: 'Remaining balance uncollectible' });
    expect(finalWo.status).toBe(201);
    expect(finalWo.body.newBalance).toBe(0);

    const closeRes = await request(app)
      .post(`/api/customers/${customer.id}/credit-account/status`)
      .set('Authorization', ownerAToken())
      .send({ status: 'closed', reason: 'Written off cleanly' });
    expect(closeRes.status).toBe(200);

    // No fake drawer cash created by write-offs
    const creditSalePayments = await SalePayment.findAll({ where: { saleId: [sale1.id, sale2.id] } });
    expect(creditSalePayments).toHaveLength(0);
  });

  test('handles concurrent write-off vs repayment safely without negative amountDue or ledger drift', async () => {
    const { customer } = await createCustomerAccount();
    await createCreditSale({ customerId: customer.id, productId: prod300.id });

    const woReq = request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', `conc-wo-${crypto.randomUUID()}`)
      .send({ amount: 300, reason: 'Concurrent write-off check' });

    const payReq = request(app)
      .post(`/api/customers/${customer.id}/credit-account/repayments`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', `conc-pay-${crypto.randomUUID()}`)
      .send({ amount: 300, paymentMethod: 'cash', notes: 'Concurrent cash repayment' });

    const [woRes, payRes] = await Promise.all([woReq, payReq]);

    // Either write-off won first and repayment became prepaid credit (negative balance),
    // OR repayment won first and write-off rejected cleanly with NO_WRITEOFF_BALANCE.
    const account = await CustomerCreditAccount.findOne({ where: { customerId: customer.id, organizationId: orgA.id } });
    if (woRes.status === 201 && payRes.status === 201) {
      expect(Number(account.currentBalance)).toBe(-300);
    } else if (payRes.status === 201) {
      expect([400, 409]).toContain(woRes.status);
      expect(Number(account.currentBalance)).toBe(0);
    } else {
      throw new Error(`Unexpected concurrent status pair: wo=${woRes.status}, pay=${payRes.status}`);
    }

    const overview = await CustomerCreditService.getReceivablesOverview({
      organizationId: orgA.id,
      authorizedShopIds: [shopA.id, shopA2.id]
    });
    expect(overview.reconciliation.accountLedgerVariance).toBe(0);
  });

  test('handles concurrent write-off vs credit-sale refund safely under lock ordering without negative balance or ledger drift', async () => {
    const { customer } = await createCustomerAccount();
    const sale = await createCreditSale({ customerId: customer.id, productId: prod300.id });

    const woReq = request(app)
      .post(`/api/customers/${customer.id}/credit-account/write-off`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', `conc-woref-wo-${crypto.randomUUID()}`)
      .send({ amount: 300, reason: 'Concurrent write-off vs refund' });

    const refReq = request(app)
      .post(`/api/sales/${sale.id}/refund`)
      .set('Authorization', ownerAToken())
      .set('Idempotency-Key', `conc-woref-ref-${crypto.randomUUID()}`)
      .send({ items: [{ productId: prod300.id, quantity: 1, reasonCode: 'WRONG_ITEM' }] });

    const [woRes, refRes] = await Promise.all([woReq, refReq]);

    // Lock order is Account -> Sale: whichever acquires first reduces balance to 0;
    // the second must not double-reduce account.currentBalance below 0 unless prepaid/credit-note invariant holds,
    // and ledger reconciliation + consistency must pass cleanly.
    const account = await CustomerCreditAccount.findOne({ where: { customerId: customer.id, organizationId: orgA.id } });
    const reloadedSale = await Sale.findByPk(sale.id);
    expect(Number(reloadedSale.amountDue)).toBeGreaterThanOrEqual(0);
    expect([200, 201]).toContain(woRes.status === 201 ? woRes.status : refRes.status);
    if (woRes.status === 201 && refRes.status !== 200) {
      expect([400, 409]).toContain(refRes.status);
      expect(Number(account.currentBalance)).toBe(0);
    } else if (refRes.status === 200 && woRes.status !== 201) {
      expect([400, 409]).toContain(woRes.status);
      expect(Number(account.currentBalance)).toBe(0);
    }

    const overview = await CustomerCreditService.getReceivablesOverview({
      organizationId: orgA.id,
      authorizedShopIds: [shopA.id, shopA2.id]
    });
    expect(overview.reconciliation.accountLedgerVariance).toBe(0);
  });
});
