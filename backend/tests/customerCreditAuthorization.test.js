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
  Customer,
  Plan,
  Subscription,
  CustomerCreditAccount
} = require('../src/models');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const { invalidateOrgEntitlements } = require('../src/services/entitlementService');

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

describe('Stage 2A: Customer Credit Route Authorization Integration Tests', () => {
  let orgA, orgB;
  let shopA1, shopA2, shopB1;
  let ownerUserA, delegatedAdminA, managerA1, cashierA1, employeeA1;
  let managerB1;
  let customerA1, customerB1;
  let planEnterprise;

  beforeAll(async () => {
    await sequelize.authenticate();

    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

    // 1. Subscription Plan
    [planEnterprise] = await Plan.findOrCreate({
      where: { code: 'enterprise_credit_auth' },
      defaults: {
        name: 'Enterprise Credit Auth',
        code: 'enterprise_credit_auth',
        price: 9999,
        interval: 'monthly',
        maxUsers: 1000,
        maxShops: 100,
        maxProducts: 10000,
        features: { all: true, customers: true, credit: true }
      }
    });

    // 2. Organizations
    orgA = await Organization.create({
      name: `Org A Credit Auth ${ts}`,
      slug: `org-a-credit-auth-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    orgB = await Organization.create({
      name: `Org B Credit Auth ${ts}`,
      slug: `org-b-credit-auth-${ts}`,
      status: 'active',
      currency: 'KES'
    });

    // 3. Subscriptions
    await Subscription.create({
      organizationId: orgA.id,
      planId: planEnterprise.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      features: { all: true, customers: true, credit: true }
    });

    await Subscription.create({
      organizationId: orgB.id,
      planId: planEnterprise.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      features: { all: true, customers: true, credit: true }
    });

    // 4. Shops
    shopA1 = await Shop.create({
      name: `Shop A1 ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      currency: 'KES'
    });

    shopA2 = await Shop.create({
      name: `Shop A2 ${ts}`,
      organizationId: orgA.id,
      status: 'active',
      currency: 'KES'
    });

    shopB1 = await Shop.create({
      name: `Shop B1 ${ts}`,
      organizationId: orgB.id,
      status: 'active',
      currency: 'KES'
    });

    // 5. Seed Database-Backed RolePermissions
    await ensureOrgRolePermissionsSeeded(orgA.id);
    await ensureOrgRolePermissionsSeeded(orgB.id);

    // 6. Users & Employees
    // Org A Owner (Admin)
    ownerUserA = await User.create({
      name: `Owner A ${ts}`,
      email: `owner.a.${ts}@example.com`,
      password: 'HashedPassword123!',
      role: 'admin',
      shopId: shopA1.id,
      active: true,
      authzVersion: 1
    });

    await OrganizationMembership.create({
      organizationId: orgA.id,
      userId: ownerUserA.id,
      orgRole: 'owner',
      status: 'active'
    });

    // Org A Delegated Admin (orgRole='admin')
    delegatedAdminA = await Employee.create({
      firstName: 'Delegated',
      lastName: `Admin A ${ts}`,
      email: `del.admin.a.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 70000,
      position: 'manager',
      status: 'active',
      shopId: shopA1.id,
      organizationId: orgA.id,
      isActive: true,
      authzVersion: 1
    });

    const memDelAdmin = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: delegatedAdminA.id,
      orgRole: 'admin',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memDelAdmin.id,
      shopId: shopA1.id,
      role: 'manager'
    });

    // Org A Manager (Shop A1 ONLY)
    managerA1 = await Employee.create({
      firstName: 'Manager',
      lastName: `A1 ${ts}`,
      email: `mgr.a1.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 50000,
      position: 'manager',
      status: 'active',
      shopId: shopA1.id,
      organizationId: orgA.id,
      isActive: true,
      authzVersion: 1
    });

    const memMgrA1 = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: managerA1.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memMgrA1.id,
      shopId: shopA1.id,
      role: 'manager'
    });

    // Org A Cashier (Shop A1)
    cashierA1 = await Employee.create({
      firstName: 'Cashier',
      lastName: `A1 ${ts}`,
      email: `cashier.a1.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 30000,
      position: 'cashier',
      status: 'active',
      shopId: shopA1.id,
      organizationId: orgA.id,
      isActive: true,
      authzVersion: 1
    });

    const memCashierA1 = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: cashierA1.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memCashierA1.id,
      shopId: shopA1.id,
      role: 'cashier'
    });

    // Org A Ordinary Employee (Shop A1)
    employeeA1 = await Employee.create({
      firstName: 'Staff',
      lastName: `A1 ${ts}`,
      email: `staff.a1.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 28000,
      position: 'employee',
      status: 'active',
      shopId: shopA1.id,
      organizationId: orgA.id,
      isActive: true,
      authzVersion: 1
    });

    const memEmpA1 = await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: employeeA1.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memEmpA1.id,
      shopId: shopA1.id,
      role: 'cashier'
    });

    // Org B Manager (Shop B1)
    managerB1 = await Employee.create({
      firstName: 'Manager',
      lastName: `B1 ${ts}`,
      email: `mgr.b1.${ts}@example.com`,
      password: 'HashedPassword123!',
      salary: 50000,
      position: 'manager',
      status: 'active',
      shopId: shopB1.id,
      organizationId: orgB.id,
      isActive: true,
      authzVersion: 1
    });

    const memMgrB1 = await OrganizationMembership.create({
      organizationId: orgB.id,
      employeeId: managerB1.id,
      orgRole: 'member',
      status: 'active'
    });

    await ShopAccess.create({
      membershipId: memMgrB1.id,
      shopId: shopB1.id,
      role: 'manager'
    });

    // 7. Customers
    customerA1 = await Customer.create({
      name: 'John Kamau',
      email: `john.kamau.${ts}@example.com`,
      phone: `+254712${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: orgA.id,
      shopId: shopA1.id,
      active: true
    });

    customerB1 = await Customer.create({
      name: 'Brian Otieno',
      email: `brian.otieno.${ts}@example.com`,
      phone: `+254713${Math.floor(100000 + Math.random() * 900000)}`,
      organizationId: orgB.id,
      shopId: shopB1.id,
      active: true
    });
  });

  const tokenOwnerA = () => tokenFor({
    id: ownerUserA.id,
    role: 'admin',
    shopId: shopA1.id,
    authzVersion: 1,
    isEmployee: false
  });

  const tokenDelAdminA = () => tokenFor({
    id: delegatedAdminA.id,
    role: 'manager',
    shopId: shopA1.id,
    authzVersion: 1,
    isEmployee: true
  });

  const tokenManagerA1 = () => tokenFor({
    id: managerA1.id,
    role: 'manager',
    shopId: shopA1.id,
    authzVersion: 1,
    isEmployee: true
  });

  const tokenCashierA1 = () => tokenFor({
    id: cashierA1.id,
    role: 'cashier',
    shopId: shopA1.id,
    authzVersion: 1,
    isEmployee: true
  });

  const tokenEmployeeA1 = () => tokenFor({
    id: employeeA1.id,
    role: 'employee',
    shopId: shopA1.id,
    authzVersion: 1,
    isEmployee: true
  });

  const tokenManagerB1 = () => tokenFor({
    id: managerB1.id,
    role: 'manager',
    shopId: shopB1.id,
    authzVersion: 1,
    isEmployee: true
  });

  describe('1. Organization Admin Credit Governance', () => {
    it('should allow org admin to initialize a credit account', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', tokenOwnerA())
        .send({ creditLimit: 25000.00 });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.account.creditLimit).toBe(25000.00);
      expect(res.body.account.availableCredit).toBe(25000.00);
    });

    it('should return 409 ACCOUNT_ALREADY_EXISTS with existing limit and terms on a second POST', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', tokenOwnerA())
        .send({ creditLimit: 99000.00, paymentTermsDays: 60 });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('ACCOUNT_ALREADY_EXISTS');
      expect(res.body.account).toEqual(expect.objectContaining({
        creditLimit: 25000.00,
        paymentTermsDays: 30,
        status: 'active'
      }));
    });

    it('should handle concurrent double-POST race with one 201 and one 409 ACCOUNT_ALREADY_EXISTS', async () => {
      const raceCustomer = await Customer.create({
        organizationId: orgA.id,
        shopId: shopA1.id,
        name: 'Concurrent Init Customer',
        email: `race-${Date.now()}@test.com`,
        phone: `+254799${String(Date.now()).slice(-6)}`
      });

      const [res1, res2] = await Promise.all([
        request(app)
          .post(`/api/customers/${raceCustomer.id}/credit-account`)
          .set('Authorization', tokenOwnerA())
          .send({ creditLimit: 5000.00, paymentTermsDays: 30 }),
        request(app)
          .post(`/api/customers/${raceCustomer.id}/credit-account`)
          .set('Authorization', tokenOwnerA())
          .send({ creditLimit: 5000.00, paymentTermsDays: 30 })
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);

      const conflictRes = res1.status === 409 ? res1 : res2;
      expect(conflictRes.body.code).toBe('ACCOUNT_ALREADY_EXISTS');
      expect(conflictRes.body.account).toEqual(expect.objectContaining({
        creditLimit: 5000.00,
        paymentTermsDays: 30,
        status: 'active'
      }));
    });

    it('should allow org admin to view credit account', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', tokenOwnerA());

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.account.creditLimit).toBe(25000.00);
    });

    it('should allow delegated org admin to update credit limit', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenDelAdminA())
        .send({ creditLimit: 35000.00, reason: 'Approved limit expansion' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.account.creditLimit).toBe(35000.00);
    });

    it('should allow org admin to manage the same shared credit account across multiple authorized branches', async () => {
      // Admin operating from Branch A1 updates limit to 40000
      const tokenOwnerShopA1 = tokenFor({
        id: ownerUserA.id,
        role: 'admin',
        shopId: shopA1.id,
        authzVersion: 1,
        isEmployee: false
      });

      const resA1 = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenOwnerShopA1)
        .send({ creditLimit: 40000.00, reason: 'Admin update from Branch A1' });

      expect(resA1.status).toBe(200);
      expect(resA1.body.account.creditLimit).toBe(40000.00);

      // Same Admin operating from Branch A2 updates limit to 45000 on the same shared account
      const tokenOwnerShopA2 = tokenFor({
        id: ownerUserA.id,
        role: 'admin',
        shopId: shopA2.id,
        authzVersion: 1,
        isEmployee: false
      });

      const resA2 = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenOwnerShopA2)
        .send({ creditLimit: 45000.00, reason: 'Admin update from Branch A2' });

      expect(resA2.status).toBe(200);
      expect(resA2.body.account.creditLimit).toBe(45000.00);
      expect(resA2.body.account.id).toBe(resA1.body.account.id); // Same shared organization account
    });
  });

  describe('2. Branch Manager Authority Within Authorized Scope', () => {
    it('should allow branch manager in authorized branch to update credit limit', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenManagerA1())
        .send({ creditLimit: 50000.00, reason: 'Store manager review' });

      expect(res.status).toBe(200);
      expect(res.body.account.creditLimit).toBe(50000.00);
    });

    it('should allow branch manager in authorized branch to update account status', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/status`)
        .set('Authorization', tokenManagerA1())
        .send({ status: 'suspended', reason: 'Delinquent review' });

      expect(res.status).toBe(200);
      expect(res.body.account.status).toBe('suspended');

      // Restore to active
      await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/status`)
        .set('Authorization', tokenManagerA1())
        .send({ status: 'active', reason: 'Review complete' });
    });

    it('should deny branch manager when attempting to operate under unauthorized branch scope (SHOP_ACCESS_DENIED)', async () => {
      // Manager A1 has access only to shopA1; trying to operate under shopA2 token scope
      const tokenShopA2 = tokenFor({
        id: managerA1.id,
        role: 'manager',
        shopId: shopA2.id,
        authzVersion: 1,
        isEmployee: true
      });

      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenShopA2)
        .send({ creditLimit: 60000.00, reason: 'Unauthorized branch attempt' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('SHOP_ACCESS_DENIED');
    });
  });

  describe('3. Cashier & Employee Least Privilege Policy', () => {
    it('should allow cashier to view customer credit account balance', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', tokenCashierA1());

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.account.customerId).toBe(customerA1.id);
    });

    it('should deny cashier from creating a credit account (403 PERMISSION_DENIED)', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', tokenCashierA1())
        .send({ creditLimit: 10000.00 });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PERMISSION_DENIED');
    });

    it('should deny cashier from modifying credit limit (403 PERMISSION_DENIED)', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenCashierA1())
        .send({ creditLimit: 99999.00, reason: 'Illegitimate limit change' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PERMISSION_DENIED');
    });

    it('should deny cashier from changing account status (403 PERMISSION_DENIED)', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/status`)
        .set('Authorization', tokenCashierA1())
        .send({ status: 'closed', reason: 'Illegitimate status change' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PERMISSION_DENIED');
    });

    it('should allow ordinary employee to view credit account', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', tokenEmployeeA1());

      expect(res.status).toBe(200);
      expect(res.body.account.customerId).toBe(customerA1.id);
    });

    it('should deny ordinary employee from modifying credit limit (403 PERMISSION_DENIED)', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenEmployeeA1())
        .send({ creditLimit: 99999.00 });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PERMISSION_DENIED');
    });
  });

  describe('4. Cross-Organization Isolation & Anti-Oracle Defense', () => {
    it('should reject Org B manager querying Org A customer with 404 anti-oracle error', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', tokenManagerB1());

      expect(res.status).toBe(404);
      expect(res.body.code).toBe('CUSTOMER_NOT_FOUND');
    });

    it('should reject Org B manager attempting to update Org A customer limit with 404', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenManagerB1())
        .send({ creditLimit: 100000.00 });

      expect(res.status).toBe(404);
      expect(res.body.code).toBe('CUSTOMER_NOT_FOUND');
    });

    it('should reject client-supplied foreign organizationId in request body with 403 TENANT_MISMATCH', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenManagerA1())
        .send({
          creditLimit: 55000.00,
          organizationId: orgB.id,
          reason: 'Attempted tenant injection'
        });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('TENANT_MISMATCH');
    });

    it('should strictly preserve organization tenancy when updating credit limit', async () => {
      const res = await request(app)
        .post(`/api/customers/${customerA1.id}/credit-account/limit`)
        .set('Authorization', tokenManagerA1())
        .send({
          creditLimit: 55000.00,
          organizationId: orgA.id,
          shopId: shopA1.id,
          reason: 'Legitimate limit update'
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.account.organizationId).toBe(orgA.id);
      expect(res.body.account.creditLimit).toBe(55000.00);
    });
  });

  describe('5. Authentication & Subscription Guards', () => {
    it('should reject request without authentication token with 401', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account`);

      expect(res.status).toBe(401);
    });

    it('should reject request with invalid token with 401', async () => {
      const res = await request(app)
        .get(`/api/customers/${customerA1.id}/credit-account`)
        .set('Authorization', 'Bearer invalid-token-string');

      expect(res.status).toBe(401);
    });

    it('should reject non-owner request when organization subscription is suspended with 403', async () => {
      // Suspend Org A subscription
      const sub = await Subscription.findOne({ where: { organizationId: orgA.id } });
      await sub.update({ status: 'suspended' });
      await invalidateOrgEntitlements(orgA.id);

      try {
        const res = await request(app)
          .get(`/api/customers/${customerA1.id}/credit-account`)
          .set('Authorization', tokenManagerA1());

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ORGANIZATION_SUSPENDED');
      } finally {
        // Restore subscription
        await sub.update({ status: 'active' });
        await invalidateOrgEntitlements(orgA.id);
      }
    });
  });

  describe('6. Permission Matrix Enforcement for Credit Permissions', () => {
    const ENFORCED_CREDIT_PERMS = [
      'credit.view',
      'credit.report.view',
      'credit.limit.manage',
      'credit.sale',
      'credit.repayment.collect',
      'credit.payment.allocate'
    ];

    it('GET /api/permissions/matrix returns enforced: true for the six credit permissions', async () => {
      const res = await request(app)
        .get('/api/permissions/matrix')
        .set('Authorization', tokenOwnerA());

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const byName = Object.fromEntries(res.body.permissions.map((p) => [p.name, p]));
      for (const name of ENFORCED_CREDIT_PERMS) {
        expect(byName[name]).toBeDefined();
        expect(byName[name].enforced).toBe(true);
        expect(typeof byName[name].description).toBe('string');
        expect(byName[name].description.length).toBeGreaterThan(0);
      }
      if (byName['credit.writeoff']) {
        expect(byName['credit.writeoff'].enforced).toBe(false);
      }
    });

    it('PUT /api/permissions/matrix accepts updates to the six credit permissions and ignores unknown permission names', async () => {
      try {
        const grantRes = await request(app)
          .put('/api/permissions/matrix')
          .set('Authorization', tokenOwnerA())
          .send({
            updates: [
              { role: 'cashier', permissionName: 'credit.sale', enabled: true },
              { role: 'cashier', permissionName: 'credit.unknown_fake_perm', enabled: true }
            ]
          });

        expect(grantRes.status).toBe(200);
        expect(grantRes.body.success).toBe(true);
        expect(grantRes.body.matrix.cashier['credit.sale']).toBe(true);
        expect(grantRes.body.matrix.cashier['credit.unknown_fake_perm']).toBeUndefined();
      } finally {
        await request(app)
          .put('/api/permissions/matrix')
          .set('Authorization', tokenOwnerA())
          .send({
            updates: [{ role: 'cashier', permissionName: 'credit.sale', enabled: false }]
          });
      }
    });
  });
});
