'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const {
  Shop,
  Organization,
  Employee,
  Invoice,
  ActivityLog,
  OrganizationMembership,
  ShopAccess
} = require('../src/models');

function tokenFor(payload) {
  const privateKey = (process.env.JWT_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const jti = payload.jti || crypto.randomUUID();
  return 'Bearer ' + jwt.sign({ jti, ...payload }, privateKey, {
    algorithm: 'RS256',
    expiresIn: '2h'
  });
}

describe('Invoice Mark-Paid & Access Control Test Suite', () => {
  let orgA, orgB;
  let shopA, shopB, shopC;
  let cashierEmp, managerEmp, otherOrgManagerEmp, sameOrgShopCManagerEmp;
  let cashierToken, managerToken, otherOrgManagerToken, sameOrgShopCManagerToken;
  let cashierInvoice, managerInvoice;

  beforeAll(async () => {
    await sequelize.authenticate();
  }, 30000);

  beforeEach(async () => {
    const ts = Date.now() + '-' + Math.floor(Math.random() * 100000);

    // Organization A & Shop A
    orgA = await Organization.create({
      name: `Org A ${ts}`,
      slug: `org-a-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    shopA = await Shop.create({
      name: `Shop A ${ts}`,
      organizationId: orgA.id,
      active: true
    });

    // Cashier in Shop A
    cashierEmp = await Employee.create({
      id: crypto.randomUUID(),
      firstName: 'Cashier',
      lastName: `User ${ts}`,
      email: `cashier-${ts}@example.com`,
      password: 'password123',
      position: 'cashier',
      role: 'cashier',
      salary: 30000,
      status: 'active',
      shopId: shopA.id
    });

    const cashierMem = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: cashierEmp.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: cashierMem.id,
      shopId: shopA.id,
      role: 'cashier'
    });

    cashierToken = tokenFor({
      id: cashierEmp.id,
      role: 'cashier',
      shopId: shopA.id,
      organizationId: orgA.id,
      isEmployee: true
    });

    // Manager in Shop A
    managerEmp = await Employee.create({
      id: crypto.randomUUID(),
      firstName: 'Manager',
      lastName: `User ${ts}`,
      email: `manager-${ts}@example.com`,
      password: 'password123',
      position: 'manager',
      role: 'manager',
      salary: 60000,
      status: 'active',
      shopId: shopA.id
    });

    const mgrMem = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: managerEmp.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: mgrMem.id,
      shopId: shopA.id,
      role: 'manager'
    });

    managerToken = tokenFor({
      id: managerEmp.id,
      role: 'manager',
      shopId: shopA.id,
      organizationId: orgA.id,
      isEmployee: true
    });

    // Shop C in the SAME Organization A (Same-Tenant Cross-Shop Isolation)
    shopC = await Shop.create({
      name: `Shop C ${ts}`,
      organizationId: orgA.id,
      active: true
    });

    sameOrgShopCManagerEmp = await Employee.create({
      id: crypto.randomUUID(),
      firstName: 'ShopCManager',
      lastName: `User ${ts}`,
      email: `shop-c-mgr-${ts}@example.com`,
      password: 'password123',
      position: 'manager',
      role: 'manager',
      salary: 60000,
      status: 'active',
      shopId: shopC.id
    });

    const shopCMgrMem = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: sameOrgShopCManagerEmp.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: shopCMgrMem.id,
      shopId: shopC.id,
      role: 'manager'
    });

    sameOrgShopCManagerToken = tokenFor({
      id: sameOrgShopCManagerEmp.id,
      role: 'manager',
      shopId: shopC.id,
      organizationId: orgA.id,
      isEmployee: true
    });

    // Organization B & Shop B (Cross-Tenant Cross-Shop Isolation)
    orgB = await Organization.create({
      name: `Org B ${ts}`,
      slug: `org-b-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    shopB = await Shop.create({
      name: `Shop B ${ts}`,
      organizationId: orgB.id,
      active: true
    });

    otherOrgManagerEmp = await Employee.create({
      id: crypto.randomUUID(),
      firstName: 'OtherManager',
      lastName: `User ${ts}`,
      email: `other-mgr-${ts}@example.com`,
      password: 'password123',
      position: 'manager',
      role: 'manager',
      salary: 60000,
      status: 'active',
      shopId: shopB.id
    });

    const otherMgrMem = await OrganizationMembership.create({
      organizationId: orgB.id,
      employeeId: otherOrgManagerEmp.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: otherMgrMem.id,
      shopId: shopB.id,
      role: 'manager'
    });

    otherOrgManagerToken = tokenFor({
      id: otherOrgManagerEmp.id,
      role: 'manager',
      shopId: shopB.id,
      organizationId: orgB.id,
      isEmployee: true
    });

    // Create Invoices in Shop A: one owned by Cashier, one owned by Manager
    cashierInvoice = await Invoice.create({
      invoiceNumber: `INV-CASHIER-${ts}`,
      total: 1500,
      subtotal: 1500,
      tax: 0,
      discount: 0,
      status: 'pending',
      paymentMethod: 'cash',
      shopId: shopA.id,
      organizationId: orgA.id,
      employeeId: cashierEmp.id,
      userId: null
    });

    managerInvoice = await Invoice.create({
      invoiceNumber: `INV-MGR-${ts}`,
      total: 3500,
      subtotal: 3500,
      tax: 0,
      discount: 0,
      status: 'pending',
      paymentMethod: 'cash',
      shopId: shopA.id,
      organizationId: orgA.id,
      employeeId: managerEmp.id,
      userId: null
    });
  });

  // 1. cashier GET /api/invoices returns only own invoices
  test('cashier GET /api/invoices returns only own invoices and excludes others', async () => {
    const res = await request(app)
      .get('/api/invoices')
      .set('Authorization', cashierToken);

    expect(res.status).toBe(200);
    expect(res.body.invoices).toBeDefined();
    expect(res.body.invoices.length).toBe(1);
    const returnedNumbers = res.body.invoices.map(i => i.invoiceNumber);
    expect(returnedNumbers).toContain(cashierInvoice.invoiceNumber);
    expect(returnedNumbers).not.toContain(managerInvoice.invoiceNumber);

    // Verify manager gets both invoices
    const mgrRes = await request(app)
      .get('/api/invoices')
      .set('Authorization', managerToken);

    expect(mgrRes.status).toBe(200);
    expect(mgrRes.body.invoices.length).toBe(2);
    const mgrNumbers = mgrRes.body.invoices.map(i => i.invoiceNumber);
    expect(mgrNumbers).toContain(cashierInvoice.invoiceNumber);
    expect(mgrNumbers).toContain(managerInvoice.invoiceNumber);
  });

  // 2. cashier POST mark-paid -> 403 (invoice stays pending, no audit row)
  test('cashier POST mark-paid -> 403', async () => {
    const res = await request(app)
      .post(`/api/invoices/${cashierInvoice.id}/mark-paid`)
      .set('Authorization', cashierToken)
      .send({ paymentMethod: 'cash' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');

    const fresh = await Invoice.findByPk(cashierInvoice.id);
    expect(fresh.status).toBe('pending');

    const auditLogs = await ActivityLog.findAll({
      where: {
        action: 'MARK_INVOICE_PAID',
        entityId: cashierInvoice.id
      }
    });
    expect(auditLogs).toHaveLength(0);
  });

  // 3. manager mark-paid -> 200 with paymentDate set server-side and exactly one MARK_INVOICE_PAID audit row
  test('manager mark-paid -> 200 with paymentDate set server-side and exactly one MARK_INVOICE_PAID audit row', async () => {
    const beforeTime = new Date(Date.now() - 2000);

    const res = await request(app)
      .post(`/api/invoices/${managerInvoice.id}/mark-paid`)
      .set('Authorization', managerToken)
      .send({ paymentMethod: 'mobile' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('paid');
    expect(res.body.paymentMethod).toBe('mobile');
    expect(res.body.paymentDate).not.toBeNull();
    expect(new Date(res.body.paymentDate).getTime()).toBeGreaterThanOrEqual(beforeTime.getTime());

    // Verify database row
    const updated = await Invoice.findByPk(managerInvoice.id);
    expect(updated.status).toBe('paid');
    expect(updated.paymentMethod).toBe('mobile');
    expect(updated.paymentDate).not.toBeNull();

    // Verify exactly one MARK_INVOICE_PAID audit row with actor & shop isolation assertions
    const auditLogs = await ActivityLog.findAll({
      where: {
        action: 'MARK_INVOICE_PAID',
        entityId: managerInvoice.id
      }
    });
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].performedByEmployee).toBe(managerEmp.id);
    expect(auditLogs[0].userId).toBeNull();
    expect(auditLogs[0].shopId).toBe(shopA.id);
    expect(auditLogs[0].details).toContain('mobile');
    expect(auditLogs[0].details).toContain(managerInvoice.invoiceNumber);
  });

  // 4. repeat -> 200 with no second audit row and paymentMethod & paymentDate preserved
  test('repeat mark-paid -> 200 with no second audit row and paymentMethod preserved (idempotent)', async () => {
    // First payment: mobile
    const res1 = await request(app)
      .post(`/api/invoices/${managerInvoice.id}/mark-paid`)
      .set('Authorization', managerToken)
      .send({ paymentMethod: 'mobile' });
    expect(res1.status).toBe(200);
    expect(res1.body.paymentMethod).toBe('mobile');

    const invoiceAfterFirst = await Invoice.findByPk(managerInvoice.id);
    const dbPaymentDateFirst = new Date(invoiceAfterFirst.paymentDate).getTime();

    // Repeated payment: attempts to send card
    const res2 = await request(app)
      .post(`/api/invoices/${managerInvoice.id}/mark-paid`)
      .set('Authorization', managerToken)
      .send({ paymentMethod: 'card' });
    expect(res2.status).toBe(200);
    expect(res2.body.status).toBe('paid');
    expect(res2.body.paymentMethod).toBe('mobile');
    expect(new Date(res2.body.paymentDate).getTime()).toBe(dbPaymentDateFirst);

    // Verify in database: paymentMethod stays mobile and paymentDate is identical
    const freshInvoice = await Invoice.findByPk(managerInvoice.id);
    expect(freshInvoice.status).toBe('paid');
    expect(freshInvoice.paymentMethod).toBe('mobile');
    expect(new Date(freshInvoice.paymentDate).getTime()).toBe(dbPaymentDateFirst);

    // Audit logs must still have exactly 1 row
    const auditLogs = await ActivityLog.findAll({
      where: {
        action: 'MARK_INVOICE_PAID',
        entityId: managerInvoice.id
      }
    });
    expect(auditLogs).toHaveLength(1);
  });

  // 5. canceled invoice -> 409
  test('canceled invoice -> 409', async () => {
    const ts = Date.now();
    const canceledInvoice = await Invoice.create({
      invoiceNumber: `INV-CANCELED-${ts}`,
      total: 500,
      subtotal: 500,
      tax: 0,
      discount: 0,
      status: 'canceled',
      paymentMethod: 'cash',
      shopId: shopA.id,
      organizationId: orgA.id,
      employeeId: managerEmp.id,
      userId: null
    });

    const res = await request(app)
      .post(`/api/invoices/${canceledInvoice.id}/mark-paid`)
      .set('Authorization', managerToken)
      .send({ paymentMethod: 'cash' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/cannot mark a canceled invoice as paid/i);
  });

  // 6a. same-org different-shop manager -> 404 and invoice unchanged
  test('same-org different-shop manager -> 404 and invoice unchanged', async () => {
    const res = await request(app)
      .post(`/api/invoices/${managerInvoice.id}/mark-paid`)
      .set('Authorization', sameOrgShopCManagerToken)
      .send({ paymentMethod: 'cash' });

    expect(res.status).toBe(404);

    // Verify invoice remains pending and untouched in DB
    const fresh = await Invoice.findByPk(managerInvoice.id);
    expect(fresh.status).toBe('pending');
    expect(fresh.paymentDate).toBeNull();
    expect(fresh.paymentMethod).toBe('cash');
  });

  // 6b. other-org shop manager -> 404 and invoice unchanged
  test('other-org shop manager -> 404 and invoice unchanged', async () => {
    const res = await request(app)
      .post(`/api/invoices/${managerInvoice.id}/mark-paid`)
      .set('Authorization', otherOrgManagerToken)
      .send({ paymentMethod: 'cash' });

    expect(res.status).toBe(404);

    // Verify invoice remains pending and untouched in DB
    const fresh = await Invoice.findByPk(managerInvoice.id);
    expect(fresh.status).toBe('pending');
    expect(fresh.paymentDate).toBeNull();
    expect(fresh.paymentMethod).toBe('cash');
  });

  // 7. PUT with status "paid" -> 400
  test('PUT with status paid -> 400', async () => {
    const res = await request(app)
      .put(`/api/invoices/${managerInvoice.id}`)
      .set('Authorization', managerToken)
      .send({ status: 'paid' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/mark-paid/i);
  });

  // 8. PUT with "overdue" -> 400
  test('PUT with status overdue -> 400', async () => {
    const res = await request(app)
      .put(`/api/invoices/${managerInvoice.id}`)
      .set('Authorization', managerToken)
      .send({ status: 'overdue' });

    expect(res.status).toBe(400);
  });

  // 9. mark-paid with store_credit -> 400 (invoice stays pending, no audit row)
  test('mark-paid with store_credit -> 400 (disallowed payment method)', async () => {
    const res = await request(app)
      .post(`/api/invoices/${managerInvoice.id}/mark-paid`)
      .set('Authorization', managerToken)
      .send({ paymentMethod: 'store_credit' });

    expect(res.status).toBe(400);

    const fresh = await Invoice.findByPk(managerInvoice.id);
    expect(fresh.status).toBe('pending');

    const auditLogs = await ActivityLog.findAll({
      where: {
        action: 'MARK_INVOICE_PAID',
        entityId: managerInvoice.id
      }
    });
    expect(auditLogs).toHaveLength(0);
  });

  // 10. PUT ignores client-supplied paymentDate
  test('PUT ignores client-supplied paymentDate', async () => {
    const fakeDate = new Date('2020-01-01T00:00:00.000Z');
    const res = await request(app)
      .put(`/api/invoices/${managerInvoice.id}`)
      .set('Authorization', managerToken)
      .send({
        notes: 'Updated notes',
        paymentDate: fakeDate
      });

    expect(res.status).toBe(200);
    const fresh = await Invoice.findByPk(managerInvoice.id);
    expect(fresh.paymentDate).toBeNull();
  });

  // 11. cashier GET /api/invoices query filter bypass attempt still returns only own invoice
  test('cashier GET /api/invoices query filter bypass attempt still returns only own invoice', async () => {
    const res = await request(app)
      .get(`/api/invoices?employeeId=${managerEmp.id}&userId=1`)
      .set('Authorization', cashierToken);

    expect(res.status).toBe(200);
    expect(res.body.invoices).toBeDefined();
    expect(res.body.invoices.length).toBe(1);
    const returnedNumbers = res.body.invoices.map(i => i.invoiceNumber);
    expect(returnedNumbers).toContain(cashierInvoice.invoiceNumber);
    expect(returnedNumbers).not.toContain(managerInvoice.invoiceNumber);
  });

  // 12. cashier PUT /api/invoices/:id with {status:'canceled'} -> 403 and invoice stays pending
  test('cashier PUT /api/invoices/:id with status canceled -> 403 and invoice stays pending', async () => {
    const res = await request(app)
      .put(`/api/invoices/${cashierInvoice.id}`)
      .set('Authorization', cashierToken)
      .send({ status: 'canceled' });

    expect(res.status).toBe(403);

    const fresh = await Invoice.findByPk(cashierInvoice.id);
    expect(fresh.status).toBe('pending');
  });
});
