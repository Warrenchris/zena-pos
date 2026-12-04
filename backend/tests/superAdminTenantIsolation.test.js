'use strict';

const crypto = require('crypto');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const {
  sequelize,
  Organization,
  Shop,
  User,
  Employee,
  OrganizationMembership,
  Category,
  Expense,
  Product,
  StockMovement
} = require('../src/models');
const { evaluateAuthorization } = require('../src/middleware/authorize');
const { requireTenantScope, buildTenantWhere } = require('../src/utils/tenantScope');
const stockTransferService = require('../src/services/stockTransferService');
const getPrivateKey = () => (process.env.JWT_PRIVATE_KEY || '').replace(/\\n/g, '\n');

// Explicit mount-prefix map matching backend/src/app.js (Express 5 has no app._router)
const NON_PLATFORM_MOUNTS = [
  ['/api/auth', '../src/routes/auth'],
  ['/api/products', '../src/routes/products'],
  ['/api/categories', '../src/routes/categories'],
  ['/api/sales/split', '../src/routes/splitSales'],
  ['/api/sales', '../src/routes/sales'],
  ['/api/customers', '../src/routes/customers'],
  ['/api/expenses', '../src/routes/expenses'],
  ['/api/users', '../src/routes/users'],
  ['/api/shop', '../src/routes/shop'],
  ['/api/shops', '../src/routes/shop'],
  ['/api/organizations', '../src/routes/organizationRoutes'],
  ['/api/employees', '../src/routes/employees'],
  ['/api/insights', '../src/routes/insights'],
  ['/api/reports', '../src/routes/reports'],
  ['/api/activity', '../src/routes/activity'],
  ['/api/brands', '../src/routes/brandRoutes'],
  ['/api/units', '../src/routes/unitRoutes'],
  ['/api/analytics', '../src/routes/analytics'],
  ['/api/ai', '../src/routes/aiProxy'],
  ['/api/system/health', '../src/routes/systemHealth'],
  ['/api/dashboard', '../src/routes/dashboard'],
  ['/api/settings', '../src/routes/settings'],
  ['/api/invoices', '../src/routes/invoiceRoutes'],
  ['/api/mpesa', '../src/routes/mpesaRoutes'],
  ['/api/mpesa/c2b', '../src/routes/c2bRoutes'],
  ['/api/c2b', '../src/routes/c2bRoutes'],
  ['/api/payments/c2b', '../src/routes/c2bRoutes'],
  ['/api/card', '../src/routes/cardRoutes'],
  ['/api/held-carts', '../src/routes/heldCartRoutes'],
  ['/api/coupons', '../src/routes/coupons'],
  ['/api/discounts', '../src/routes/discounts'],
  ['/api/purchases', '../src/routes/purchases'],
  ['/api/purchase-orders', '../src/routes/purchaseOrders'],
  ['/api/suppliers', '../src/routes/suppliers'],
  ['/api/permissions', '../src/routes/permissions'],
  ['/api/billing', '../src/routes/billingRoutes'],
  ['/api/transfers', '../src/routes/transfers']
];

// Explicit allowlist of non-platform routes that do NOT return 403 to super_admin,
// with per-entry justification. Every other mounted route MUST return 403.
const NON_403_ALLOWLIST = {
  // Authenticated super_admin self-service routes (4):
  'GET /api/auth/profile': 'Authenticated self-service: operator profile hydration on app load',
  'POST /api/auth/logout': 'Authenticated self-service: operator session token revocation',
  'POST /api/auth/change-password': 'Authenticated self-service: operator password rotation',
  'POST /api/auth/resend-verification': 'Authenticated self-service: operator email verification resend',
  // Public unauthenticated auth routes (5):
  'POST /api/auth/register': 'Public unauthenticated route (no auth middleware)',
  'POST /api/auth/login': 'Public unauthenticated route (no auth middleware)',
  'POST /api/auth/forgot-password': 'Public unauthenticated route (no auth middleware)',
  'POST /api/auth/reset-password': 'Public unauthenticated route (no auth middleware)',
  'POST /api/auth/verify-email': 'Public unauthenticated route (no auth middleware)',
  // Public unauthenticated health & catalog routes (3):
  'GET /api/ai/status': 'Public unauthenticated AI service health probe',
  'GET /api/system/health': 'Public unauthenticated system health probe',
  'GET /api/billing/plans': 'Public unauthenticated pricing catalog',
  // Public unauthenticated signature-verified payment webhooks (3):
  'POST /api/mpesa/callback': 'External webhook authenticated by callback token, not JWT (returns 401)',
  'POST /api/billing/mpesa/callback': 'External webhook authenticated by callback token, not JWT (returns 401)',
  'POST /api/billing/flutterwave/webhook': 'External webhook authenticated by verif-hash, not JWT (returns 401)'
};

function walkRouter(router, prefix, out = []) {
  const stack = router?.stack || [];
  for (const layer of stack) {
    if (layer.route) {
      const routePath = typeof layer.route.path === 'string' ? layer.route.path : String(layer.route.path);
      const fullPath = (prefix + (routePath === '/' ? '' : routePath)).replace(/\/+/g, '/');
      const methods = Object.keys(layer.route.methods || {})
        .filter((m) => layer.route.methods[m] && m !== '_all')
        .map((m) => m.toUpperCase());
      for (const method of methods) {
        out.push({ method, template: fullPath });
      }
    } else if (layer.handle && Array.isArray(layer.handle.stack)) {
      const subPrefix = typeof layer.path === 'string' ? layer.path : '';
      walkRouter(layer.handle, (prefix + subPrefix).replace(/\/+/g, '/'), out);
    }
  }
  return out;
}

function signToken(payload) {
  return jwt.sign(
    {
      authzVersion: 1,
      jti: crypto.randomUUID(),
      ...payload
    },
    getPrivateKey(),
    { algorithm: 'RS256', expiresIn: '15m' }
  );
}

describe('Batch 1: Platform super_admin tenant isolation & fail-closed scoping', () => {
  const suffix = `b1-${Date.now()}`;
  let orgA, orgB, shopA, shopB, legacyShop;
  let superAdmin, superAdminForPwd;
  let ownerA, shopOnlyAdminA, legacyUser;
  let orgAdminEmpA, managerEmpA, cashierEmpA, orgOnlyEmpA, shopOnlyEmpA;
  let catA, catB, expA, expB, prodA, transferMoveA;

  const createdOrgIds = [];
  const createdShopIds = [];
  const createdUserIds = [];
  const createdEmpIds = [];

  beforeAll(async () => {
    orgA = await Organization.create({ name: `Org A ${suffix}`, slug: `org-a-${suffix}`, status: 'active' });
    orgB = await Organization.create({ name: `Org B ${suffix}`, slug: `org-b-${suffix}`, status: 'active' });
    const legacyOrg = await Organization.create({ name: `Legacy Org ${suffix}`, slug: `org-leg-${suffix}`, status: 'active' });
    createdOrgIds.push(orgA.id, orgB.id, legacyOrg.id);

    shopA = await Shop.create({ name: `Shop A ${suffix}`, organizationId: orgA.id, isActive: true });
    shopB = await Shop.create({ name: `Shop B ${suffix}`, organizationId: orgB.id, isActive: true });
    legacyShop = await Shop.create({ name: `Legacy Shop ${suffix}`, organizationId: legacyOrg.id, isActive: true });
    createdShopIds.push(shopA.id, shopB.id, legacyShop.id);

    superAdmin = await User.create({
      name: 'Super Admin Isolation',
      email: `sa-iso-${suffix}@test.local`,
      password: 'Password123!',
      role: 'super_admin',
      shopId: null,
      active: true,
      emailVerifiedAt: new Date()
    });
    superAdminForPwd = await User.create({
      name: 'Super Admin Pwd',
      email: `sa-pwd-${suffix}@test.local`,
      password: 'Password123!',
      role: 'super_admin',
      shopId: null,
      active: true,
      emailVerifiedAt: new Date()
    });
    ownerA = await User.create({
      name: 'Owner A',
      email: `owner-a-${suffix}@test.local`,
      password: 'Password123!',
      role: 'admin',
      shopId: shopA.id,
      active: true,
      emailVerifiedAt: new Date()
    });
    shopOnlyAdminA = await User.create({
      name: 'Shop Admin A',
      email: `shop-admin-a-${suffix}@test.local`,
      password: 'Password123!',
      role: 'admin',
      shopId: shopA.id,
      active: true,
      emailVerifiedAt: new Date()
    });
    legacyUser = await User.create({
      name: 'Legacy User',
      email: `legacy-${suffix}@test.local`,
      password: 'Password123!',
      role: 'admin',
      shopId: legacyShop.id,
      active: true,
      emailVerifiedAt: new Date()
    });
    createdUserIds.push(superAdmin.id, superAdminForPwd.id, ownerA.id, shopOnlyAdminA.id, legacyUser.id);

    await OrganizationMembership.create({ organizationId: orgA.id, userId: ownerA.id, orgRole: 'owner', status: 'active' });
    await OrganizationMembership.create({ organizationId: orgA.id, userId: shopOnlyAdminA.id, orgRole: 'admin', status: 'active' });

    orgAdminEmpA = await Employee.create({
      firstName: 'OrgAdmin',
      lastName: 'A',
      email: `orgadmin-a-${suffix}@test.local`,
      password: 'Password123!',
      position: 'admin',
      salary: 50000,
      shopId: shopA.id,
      status: 'active'
    });
    managerEmpA = await Employee.create({
      firstName: 'Manager',
      lastName: 'A',
      email: `mgr-a-${suffix}@test.local`,
      password: 'Password123!',
      position: 'manager',
      salary: 40000,
      shopId: shopA.id,
      status: 'active'
    });
    cashierEmpA = await Employee.create({
      firstName: 'Cashier',
      lastName: 'A',
      email: `cashier-a-${suffix}@test.local`,
      password: 'Password123!',
      position: 'cashier',
      salary: 25000,
      shopId: shopA.id,
      status: 'active'
    });
    orgOnlyEmpA = await Employee.create({
      firstName: 'OrgOnly',
      lastName: 'Emp',
      email: `orgonly-a-${suffix}@test.local`,
      password: 'Password123!',
      position: 'manager',
      salary: 40000,
      shopId: shopA.id,
      status: 'active'
    });
    shopOnlyEmpA = await Employee.create({
      firstName: 'ShopOnly',
      lastName: 'Emp',
      email: `shoponly-a-${suffix}@test.local`,
      password: 'Password123!',
      position: 'manager',
      salary: 40000,
      shopId: shopA.id,
      status: 'active'
    });
    createdEmpIds.push(orgAdminEmpA.id, managerEmpA.id, cashierEmpA.id, orgOnlyEmpA.id, shopOnlyEmpA.id);

    await OrganizationMembership.create({ organizationId: orgA.id, employeeId: orgAdminEmpA.id, orgRole: 'admin', status: 'active' });
    await OrganizationMembership.create({ organizationId: orgA.id, employeeId: managerEmpA.id, orgRole: 'member', status: 'active' });
    await OrganizationMembership.create({ organizationId: orgA.id, employeeId: cashierEmpA.id, orgRole: 'member', status: 'active' });
    await OrganizationMembership.create({ organizationId: orgA.id, employeeId: orgOnlyEmpA.id, orgRole: 'member', status: 'active' });
    await OrganizationMembership.create({ organizationId: orgA.id, employeeId: shopOnlyEmpA.id, orgRole: 'member', status: 'active' });

    catA = await Category.create({ name: `Cat A ${suffix}`, shopId: shopA.id, organizationId: orgA.id, active: true });
    catB = await Category.create({ name: `Cat B ${suffix}`, shopId: shopB.id, organizationId: orgB.id, active: true });

    expA = await Expense.create({
      description: `Expense A ${suffix}`,
      amount: 1000,
      category: 'other',
      date: new Date(),
      paymentMethod: 'cash',
      userId: ownerA.id,
      shopId: shopA.id,
      organizationId: orgA.id
    });
    expB = await Expense.create({
      description: `Expense B ${suffix}`,
      amount: 2500,
      category: 'other',
      date: new Date(),
      paymentMethod: 'cash',
      userId: ownerA.id,
      shopId: shopB.id,
      organizationId: orgB.id
    });

    prodA = await Product.create({
      name: `Prod A ${suffix}`,
      sku: `SKU-${suffix}`,
      price: 500,
      cost: 300,
      stock: 20,
      shopId: shopA.id,
      organizationId: orgA.id,
      categoryId: catA.id
    });

    transferMoveA = await StockMovement.create({
      productId: prodA.id,
      shopId: shopA.id,
      organizationId: orgA.id,
      userId: ownerA.id,
      type: 'TRANSFER',
      quantity: -5,
      previousStock: 20,
      newStock: 15,
      reason: 'Batch 1 transfer fixture'
    });
  });

  afterAll(async () => {
    if (transferMoveA) await StockMovement.destroy({ where: { id: transferMoveA.id }, force: true });
    if (prodA) await Product.destroy({ where: { id: prodA.id }, force: true });
    await Expense.destroy({ where: { organizationId: createdOrgIds }, force: true });
    await Expense.destroy({ where: { shopId: createdShopIds }, force: true });
    await Category.destroy({ where: { organizationId: createdOrgIds }, force: true });
    await Category.destroy({ where: { shopId: createdShopIds }, force: true });
    await OrganizationMembership.destroy({ where: { organizationId: createdOrgIds }, force: true });
    await Employee.destroy({ where: { id: createdEmpIds }, force: true });
    await User.destroy({ where: { id: createdUserIds }, force: true });
    await Shop.destroy({ where: { organizationId: createdOrgIds }, force: true });
    await Shop.destroy({ where: { id: createdShopIds }, force: true });
    await Organization.destroy({ where: { id: createdOrgIds }, force: true });
  });

  describe('1. Mounted-router super_admin isolation sweep', () => {
    it('denies super_admin with 403 SUPER_ADMIN_TENANT_FORBIDDEN on every non-allowlisted route and mutates nothing', async () => {
      const seen = new Set();
      const routes = [];
      for (const [prefix, modPath] of NON_PLATFORM_MOUNTS) {
        const router = require(path.join(__dirname, modPath));
        for (const item of walkRouter(router, prefix)) {
          const key = `${item.method} ${item.template}`;
          if (!seen.has(key)) {
            seen.add(key);
            routes.push(item);
          }
        }
      }

      expect(routes.length).toBeGreaterThanOrEqual(200);

      const expCountBefore = await Expense.count();
      const catCountBefore = await Category.count();
      const saToken = signToken({ id: superAdmin.id, role: 'super_admin', shopId: null, organizationId: null, email: superAdmin.email });

      const violations = [];
      for (const rt of routes) {
        const key = `${rt.method} ${rt.template}`;
        if (NON_403_ALLOWLIST[key]) continue;

        const concrete = rt.template.replace(/:([A-Za-z0-9_]+)/g, '1');
        const reqObj = request(app)[rt.method.toLowerCase()](concrete).set('Authorization', `Bearer ${saToken}`);
        if (['POST', 'PUT', 'PATCH'].includes(rt.method)) reqObj.send({});
        const res = await reqObj;

        if (res.status !== 403 || res.body?.code !== 'SUPER_ADMIN_TENANT_FORBIDDEN') {
          violations.push(`${key} -> ${res.status} (code=${res.body?.code || 'none'})`);
        }
      }

      expect(violations).toEqual([]);
      expect(await Expense.count()).toBe(expCountBefore);
      expect(await Category.count()).toBe(catCountBefore);
    }, 60000);
  });

  describe('2. Self-service allowlist and /api/platform still work for super_admin', () => {
    it('allows GET /api/auth/profile, POST /api/auth/change-password, POST /api/auth/logout, POST /api/auth/resend-verification and /api/platform', async () => {
      const saToken = signToken({ id: superAdmin.id, role: 'super_admin', shopId: null, organizationId: null, email: superAdmin.email });

      const profileRes = await request(app).get('/api/auth/profile').set('Authorization', `Bearer ${saToken}`);
      expect(profileRes.status).toBe(200);
      expect(profileRes.body.user.role).toBe('super_admin');
      expect(profileRes.body.user.organizationId).toBeNull();
      expect(profileRes.body.user.shopId).toBeNull();
      expect('orgRole' in profileRes.body.user).toBe(false);

      const resendRes = await request(app).post('/api/auth/resend-verification').set('Authorization', `Bearer ${saToken}`).send({});
      expect(resendRes.status).toBe(200);

      const platformRes = await request(app).get('/api/platform/organizations').set('Authorization', `Bearer ${saToken}`);
      expect(platformRes.status).toBe(200);

      // switch-shop MUST be denied
      const switchRes = await request(app).post('/api/auth/switch-shop').set('Authorization', `Bearer ${saToken}`).send({ shopId: shopA.id });
      expect(switchRes.status).toBe(403);
      expect(switchRes.body.code).toBe('SUPER_ADMIN_TENANT_FORBIDDEN');

      // change-password works on throwaway super_admin
      const pwdToken = signToken({ id: superAdminForPwd.id, role: 'super_admin', shopId: null, organizationId: null, email: superAdminForPwd.email });
      const pwdRes = await request(app)
        .post('/api/auth/change-password')
        .set('Authorization', `Bearer ${pwdToken}`)
        .send({ currentPassword: 'Password123!', newPassword: 'NewPassword123!', confirmPassword: 'NewPassword123!' });
      expect(pwdRes.status).toBe(200);

      // logout revokes token JTI
      const logoutToken = signToken({ id: superAdmin.id, role: 'super_admin', shopId: null, organizationId: null, email: superAdmin.email });
      const logoutRes = await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${logoutToken}`);
      expect(logoutRes.status).toBe(200);
      const afterLogout = await request(app).get('/api/auth/profile').set('Authorization', `Bearer ${logoutToken}`);
      expect(afterLogout.status).toBe(401);
    });
  });

  describe('3. authorize.js deny-by-default for super_admin', () => {
    const makeSaReq = () => ({
      user: { id: superAdmin.id, role: 'super_admin' },
      authz: { role: { effectiveRole: 'super_admin' }, tenant: null, scope: null }
    });

    it('denies super_admin by default on permission, empty, and tenant-role checks', async () => {
      for (const opts of [{}, { permission: 'view_sales' }, { roles: ['admin', 'manager'] }]) {
        const decision = await evaluateAuthorization(makeSaReq(), opts);
        expect(decision.allowed).toBe(false);
        expect(decision.status).toBe(403);
        expect(decision.code).toBe('SUPER_ADMIN_TENANT_FORBIDDEN');
      }
    });

    it('allows super_admin only via platformOnly or explicit super_admin role', async () => {
      expect((await evaluateAuthorization(makeSaReq(), { platformOnly: true })).allowed).toBe(true);
      expect((await evaluateAuthorization(makeSaReq(), { roles: ['super_admin'] })).allowed).toBe(true);
      expect((await evaluateAuthorization(makeSaReq(), { role: 'super_admin' })).allowed).toBe(true);
    });
  });

  describe('4. Fail-closed tenantScope, H8 fixtures, and Transfers fix', () => {
    it('returns 403 TENANT_CONTEXT_REQUIRED when both organizationId and shopId are missing', async () => {
      const mockRes = {
        statusCode: null,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; }
      };
      const scope = await requireTenantScope({ user: { id: 999 }, organizationId: null, shopId: null }, mockRes);
      expect(scope).toBeNull();
      expect(mockRes.statusCode).toBe(403);
      expect(mockRes.body.code).toBe('TENANT_CONTEXT_REQUIRED');

      expect(() => buildTenantWhere({ organizationId: null, shopId: null }, {})).toThrow('Tenant context required.');

      await expect(stockTransferService.listTransfers({ organizationId: null, shopId: null })).rejects.toMatchObject({
        name: 'TransferError',
        statusCode: 403,
        code: 'TENANT_CONTEXT_REQUIRED'
      });
    });

    it('blocks super_admin from expenses, categories, and transfers without modifying Org B rows', async () => {
      const saToken = signToken({ id: superAdmin.id, role: 'super_admin', shopId: null, organizationId: null, email: superAdmin.email });

      for (const reqPromise of [
        request(app).get('/api/expenses').set('Authorization', `Bearer ${saToken}`),
        request(app).put(`/api/expenses/${expB.id}`).set('Authorization', `Bearer ${saToken}`).send({ description: 'Hacked', amount: 1, category: 'other', paymentMethod: 'cash' }),
        request(app).delete(`/api/expenses/${expB.id}`).set('Authorization', `Bearer ${saToken}`),
        request(app).get('/api/categories').set('Authorization', `Bearer ${saToken}`),
        request(app).put(`/api/categories/${catB.id}`).set('Authorization', `Bearer ${saToken}`).send({ name: 'Hacked Cat' }),
        request(app).get('/api/transfers').set('Authorization', `Bearer ${saToken}`)
      ]) {
        const res = await reqPromise;
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('SUPER_ADMIN_TENANT_FORBIDDEN');
      }

      const freshExpB = await Expense.findByPk(expB.id);
      const freshCatB = await Category.findByPk(catB.id);
      expect(freshExpB.description).toBe(`Expense B ${suffix}`);
      expect(Number(freshExpB.amount)).toBe(2500);
      expect(freshCatB.name).toBe(`Cat B ${suffix}`);
    });

    it('returns 200 on GET /api/transfers for tenant A (User.email fix) and isolates Tenant A from Tenant B', async () => {
      const ownerAToken = signToken({
        id: ownerA.id,
        role: 'admin',
        orgRole: 'owner',
        shopId: shopA.id,
        organizationId: orgA.id,
        email: ownerA.email
      });

      const transfersRes = await request(app).get('/api/transfers').set('Authorization', `Bearer ${ownerAToken}`);
      expect(transfersRes.status).toBe(200);
      expect(Array.isArray(transfersRes.body.transfers)).toBe(true);
      expect(transfersRes.body.transfers.some((t) => t.id === transferMoveA.id)).toBe(true);
      const match = transfersRes.body.transfers.find((t) => t.id === transferMoveA.id);
      expect(match.user?.email).toBe(ownerA.email);

      // Tenant A cannot read/mutate Tenant B expenses or categories
      const getExpB = await request(app).get(`/api/expenses/${expB.id}`).set('Authorization', `Bearer ${ownerAToken}`);
      expect(getExpB.status).toBe(404);
      const putCatB = await request(app).put(`/api/categories/${catB.id}`).set('Authorization', `Bearer ${ownerAToken}`).send({ name: 'CrossTenant' });
      expect(putCatB.status).toBe(404);
    });
  });

  describe('5. Positive controls: all 7 legitimate tenant roles succeed without hitting 403 TENANT_CONTEXT_REQUIRED', () => {
    it('allows owner, org_admin, shop-only admin, manager, cashier, org-only/shop-only employee, and legacy single-shop user', async () => {
      const cases = [
        {
          label: 'owner',
          token: signToken({ id: ownerA.id, role: 'admin', orgRole: 'owner', shopId: shopA.id, organizationId: orgA.id, email: ownerA.email }),
          checkTransfers: true
        },
        {
          label: 'org_admin',
          token: signToken({ id: orgAdminEmpA.id, isEmployee: true, role: 'org_admin', orgRole: 'admin', shopId: shopA.id, organizationId: orgA.id, email: orgAdminEmpA.email }),
          checkTransfers: true
        },
        {
          label: 'admin (shop-only JWT)',
          token: signToken({ id: shopOnlyAdminA.id, role: 'admin', shopId: shopA.id, email: shopOnlyAdminA.email }),
          checkTransfers: true
        },
        {
          label: 'manager',
          token: signToken({ id: managerEmpA.id, isEmployee: true, role: 'manager', orgRole: 'member', shopId: shopA.id, organizationId: orgA.id, email: managerEmpA.email }),
          checkTransfers: true
        },
        {
          label: 'cashier',
          token: signToken({ id: cashierEmpA.id, isEmployee: true, role: 'cashier', orgRole: 'member', shopId: shopA.id, organizationId: orgA.id, email: cashierEmpA.email }),
          checkTransfers: false
        },
        {
          label: 'employee (org-only scope)',
          token: signToken({ id: orgOnlyEmpA.id, isEmployee: true, role: 'manager', orgRole: 'member', shopId: null, organizationId: orgA.id, email: orgOnlyEmpA.email }),
          checkTransfers: true
        },
        {
          label: 'employee (shop-only scope)',
          token: signToken({ id: shopOnlyEmpA.id, isEmployee: true, role: 'manager', orgRole: 'member', shopId: shopA.id, organizationId: null, email: shopOnlyEmpA.email }),
          checkTransfers: true
        },
        {
          label: 'legacy single-shop user',
          token: signToken({ id: legacyUser.id, role: 'admin', shopId: legacyShop.id, email: legacyUser.email }),
          checkTransfers: false
        }
      ];

      for (const c of cases) {
        const catRes = await request(app).get('/api/categories').set('Authorization', `Bearer ${c.token}`);
        expect(catRes.body?.code).not.toBe('TENANT_CONTEXT_REQUIRED');
        if (c.label !== 'legacy single-shop user' && c.label !== 'employee (org-only scope)') {
          expect(catRes.status).toBe(200);
        }

        if (c.label !== 'cashier' && c.label !== 'legacy single-shop user') {
          const expRes = await request(app).get('/api/expenses').set('Authorization', `Bearer ${c.token}`);
          expect(expRes.body?.code).not.toBe('TENANT_CONTEXT_REQUIRED');
          if (c.label !== 'employee (org-only scope)') {
            expect(expRes.status).toBe(200);
          }
        }

        if (c.checkTransfers) {
          const trRes = await request(app).get('/api/transfers').set('Authorization', `Bearer ${c.token}`);
          expect(trRes.body?.code).not.toBe('TENANT_CONTEXT_REQUIRED');
          if (c.label !== 'employee (org-only scope)') {
            expect(trRes.status).toBe(200);
          }
        }
      }

      // Org-only scope (organizationId without shopId) succeeds in tenantScope and stockTransferService.listTransfers
      const orgOnlyScope = await requireTenantScope(
        { user: { id: orgOnlyEmpA.id, isEmployee: true, organizationId: orgA.id, shopId: null }, organizationId: orgA.id, shopId: null },
        { status: () => ({ json: () => {} }) }
      );
      expect(orgOnlyScope).toEqual({ organizationId: orgA.id, shopId: null });
      const orgOnlyTransfers = await stockTransferService.listTransfers({ organizationId: orgA.id, shopId: null });
      expect(Array.isArray(orgOnlyTransfers.transfers)).toBe(true);
      expect(orgOnlyTransfers.transfers.some((t) => t.id === transferMoveA.id)).toBe(true);

      // Legacy single-shop user direct scope resolution (hydrates orgId from Shop, and buildTenantWhere accepts shopId-only)
      const legacyScope = await requireTenantScope(
        { user: { id: legacyUser.id, shopId: legacyShop.id }, shopId: legacyShop.id },
        { status: () => ({ json: () => {} }) }
      );
      expect(legacyScope.shopId).toBe(legacyShop.id);
      expect(buildTenantWhere({ organizationId: null, shopId: legacyShop.id }, { active: true }, { mode: 'orgOrShop' })).toEqual({
        active: true,
        shopId: legacyShop.id
      });
    });
  });

  describe('6. Membership invariant (code-only enforcement)', () => {
    it('rejects creating an OrganizationMembership for a super_admin userId', async () => {
      await expect(
        OrganizationMembership.create({
          organizationId: orgA.id,
          userId: superAdmin.id,
          orgRole: 'owner',
          status: 'active'
        })
      ).rejects.toMatchObject({
        code: 'SUPER_ADMIN_MEMBERSHIP_FORBIDDEN'
      });

      await expect(
        OrganizationMembership.bulkCreate([
          {
            organizationId: orgA.id,
            userId: superAdmin.id,
            orgRole: 'owner',
            status: 'active'
          }
        ])
      ).rejects.toMatchObject({
        code: 'SUPER_ADMIN_MEMBERSHIP_FORBIDDEN'
      });
    });

    it('omits orgRole from super_admin login response and JWT even if a legacy membership row exists in DB', async () => {
      const legacyId = crypto.randomUUID();
      await sequelize.query(
        'INSERT INTO OrganizationMemberships (id, organizationId, userId, orgRole, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, NOW(), NOW())',
        { replacements: [legacyId, orgA.id, superAdmin.id, 'owner', 'active'] }
      );

      try {
        const loginRes = await request(app)
          .post('/api/auth/login')
          .send({ email: superAdmin.email, password: 'Password123!' });

        expect(loginRes.status).toBe(200);
        expect(loginRes.body.user.role).toBe('super_admin');
        expect('orgRole' in loginRes.body.user).toBe(false);
        expect(loginRes.body.user.organizationId).toBeNull();
        expect(loginRes.body.user.shopId).toBeNull();
        expect(loginRes.body.shop).toBeNull();

        const decoded = jwt.decode(loginRes.body.token);
        expect(decoded.role).toBe('super_admin');
        expect('orgRole' in decoded).toBe(false);
        expect(decoded.organizationId).toBeNull();
        expect(decoded.shopId).toBeNull();
      } finally {
        await sequelize.query('DELETE FROM OrganizationMemberships WHERE id = ?', { replacements: [legacyId] });
      }
    });
  });
});
