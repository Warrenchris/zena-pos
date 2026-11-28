'use strict';

const request = require('supertest');
const app = require('../src/app');
const {
  User,
  Employee,
  Shop,
  Organization,
  OrganizationMembership,
  Permission,
  RolePermission
} = require('../src/models');
const permissionCache = require('../src/services/permissionCache');
const {
  UI_AUTHORITATIVE_PERMISSIONS,
  resolveEffectiveRole
} = require('../src/utils/authzRoleNormalization');

describe('Permission Hydration: GET /api/permissions/me, login/profile, role parity & cross-org isolation', () => {
  let orgA;
  let shopA;
  let ownerA;
  let ownerTokenA;
  let orgAdminEmpA;
  let orgAdminTokenA;
  let managerEmpA;
  let managerTokenA;
  let cashierEmpA;
  let cashierTokenA;
  let plainEmpA;
  let plainEmpTokenA;

  let orgB;
  let shopB;
  let cashierEmpB;
  let cashierTokenB;

  const createdOrgs = [];
  let createdCreditSalePerm = false;

  beforeAll(async () => {
    const ts = Date.now();
    if (permissionCache.clearAllCaches) {
      await permissionCache.clearAllCaches();
    }

    // Ensure credit.sale exists in Permissions table even when running on master pre-PR #60
    const [, created] = await Permission.findOrCreate({
      where: { name: 'credit.sale' },
      defaults: { name: 'credit.sale', description: 'Authorize & Issue Customer Credit Sales' }
    });
    createdCreditSalePerm = created;

    // --- Organization A ---
    orgA = await Organization.create({
      name: `PermMe Org A ${ts}`,
      slug: `permme-org-a-${ts}`,
      status: 'active'
    });
    createdOrgs.push(orgA);

    shopA = await Shop.create({
      name: `PermMe Shop A ${ts}`,
      organizationId: orgA.id,
      active: true
    });

    ownerA = await User.create({
      name: 'Owner A',
      email: `permme_owner_a_${ts}@test.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shopA.id,
      active: true
    });
    await OrganizationMembership.create({
      organizationId: orgA.id,
      userId: ownerA.id,
      orgRole: 'owner',
      status: 'active'
    });

    orgAdminEmpA = await Employee.create({
      firstName: 'OrgAdmin',
      lastName: 'A',
      email: `permme_orgadmin_a_${ts}@test.com`,
      password: 'Password123!',
      position: 'admin',
      salary: 50000,
      shopId: shopA.id,
      status: 'active'
    });
    await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: orgAdminEmpA.id,
      orgRole: 'admin',
      status: 'active'
    });

    managerEmpA = await Employee.create({
      firstName: 'Manager',
      lastName: 'A',
      email: `permme_manager_a_${ts}@test.com`,
      password: 'Password123!',
      position: 'manager',
      salary: 50000,
      shopId: shopA.id,
      status: 'active'
    });
    await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: managerEmpA.id,
      orgRole: 'member',
      status: 'active'
    });

    cashierEmpA = await Employee.create({
      firstName: 'Cashier',
      lastName: 'A',
      email: `permme_cashier_a_${ts}@test.com`,
      password: 'Password123!',
      position: 'cashier',
      salary: 35000,
      shopId: shopA.id,
      status: 'active'
    });
    await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: cashierEmpA.id,
      orgRole: 'member',
      status: 'active'
    });

    plainEmpA = await Employee.create({
      firstName: 'Staff',
      lastName: 'A',
      email: `permme_emp_a_${ts}@test.com`,
      password: 'Password123!',
      position: 'employee',
      salary: 30000,
      shopId: shopA.id,
      status: 'active'
    });
    await OrganizationMembership.create({
      organizationId: orgA.id,
      employeeId: plainEmpA.id,
      orgRole: 'member',
      status: 'active'
    });

    // --- Organization B ---
    orgB = await Organization.create({
      name: `PermMe Org B ${ts}`,
      slug: `permme-org-b-${ts}`,
      status: 'active'
    });
    createdOrgs.push(orgB);

    shopB = await Shop.create({
      name: `PermMe Shop B ${ts}`,
      organizationId: orgB.id,
      active: true
    });

    cashierEmpB = await Employee.create({
      firstName: 'Cashier',
      lastName: 'B',
      email: `permme_cashier_b_${ts}@test.com`,
      password: 'Password123!',
      position: 'cashier',
      salary: 35000,
      shopId: shopB.id,
      status: 'active'
    });
    await OrganizationMembership.create({
      organizationId: orgB.id,
      employeeId: cashierEmpB.id,
      orgRole: 'member',
      status: 'active'
    });

    const loginAs = async (email) => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email, password: 'Password123!' });
      expect(res.status).toBe(200);
      return res;
    };

    ownerTokenA = `Bearer ${(await loginAs(ownerA.email)).body.token}`;
    orgAdminTokenA = `Bearer ${(await loginAs(orgAdminEmpA.email)).body.token}`;
    managerTokenA = `Bearer ${(await loginAs(managerEmpA.email)).body.token}`;
    cashierTokenA = `Bearer ${(await loginAs(cashierEmpA.email)).body.token}`;
    plainEmpTokenA = `Bearer ${(await loginAs(plainEmpA.email)).body.token}`;
    cashierTokenB = `Bearer ${(await loginAs(cashierEmpB.email)).body.token}`;
  });

  afterAll(async () => {
    for (const org of createdOrgs) {
      await RolePermission.destroy({ where: { organizationId: org.id } }).catch(() => {});
      await OrganizationMembership.destroy({ where: { organizationId: org.id } }).catch(() => {});
      await Employee.destroy({ where: { shopId: org.id === orgA.id ? shopA.id : shopB.id } }).catch(() => {});
      await User.destroy({ where: { shopId: org.id === orgA.id ? shopA.id : shopB.id } }).catch(() => {});
      await Shop.destroy({ where: { organizationId: org.id } }).catch(() => {});
      await Organization.destroy({ where: { id: org.id } }).catch(() => {});
    }
    if (createdCreditSalePerm) {
      await Permission.destroy({ where: { name: 'credit.sale' } }).catch(() => {});
    }
  });

  it('exposes ONLY the six credit.* permissions in UI_AUTHORITATIVE_PERMISSIONS', () => {
    expect([...UI_AUTHORITATIVE_PERMISSIONS]).toEqual([
      'credit.view',
      'credit.report.view',
      'credit.limit.manage',
      'credit.sale',
      'credit.repayment.collect',
      'credit.payment.allocate'
    ]);
    expect(UI_AUTHORITATIVE_PERMISSIONS).not.toContain('create_sales');
    expect(UI_AUTHORITATIVE_PERMISSIONS).not.toContain('manage_settings');
    expect(UI_AUTHORITATIVE_PERMISSIONS).not.toContain('view_own_sales');
    expect(UI_AUTHORITATIVE_PERMISSIONS).not.toContain('process_refunds');
  });

  it('maintains role normalization parity across employee, org_admin, owner, admin, manager, and cashier', async () => {
    expect(resolveEffectiveRole({ orgRole: 'owner', rawRole: 'admin' })).toBe('admin');
    expect(resolveEffectiveRole({ orgRole: null, rawRole: 'admin' })).toBe('admin');
    expect(resolveEffectiveRole({ orgRole: 'admin', rawRole: 'admin' })).toBe('org_admin');
    expect(resolveEffectiveRole({ orgRole: 'member', rawRole: 'manager' })).toBe('manager');
    expect(resolveEffectiveRole({ orgRole: 'member', rawRole: 'cashier' })).toBe('cashier');
    expect(resolveEffectiveRole({ orgRole: 'member', rawRole: 'employee' })).toBe('cashier');

    const [ownerMe, orgAdminMe, managerMe, cashierMe, empMe] = await Promise.all([
      request(app).get('/api/permissions/me').set('Authorization', ownerTokenA),
      request(app).get('/api/permissions/me').set('Authorization', orgAdminTokenA),
      request(app).get('/api/permissions/me').set('Authorization', managerTokenA),
      request(app).get('/api/permissions/me').set('Authorization', cashierTokenA),
      request(app).get('/api/permissions/me').set('Authorization', plainEmpTokenA)
    ]);

    expect(ownerMe.status).toBe(200);
    expect(ownerMe.body.role).toBe('admin');
    expect(ownerMe.body.permissions).toEqual(['all']);
    expect(ownerMe.body.managedPermissions).toEqual([...UI_AUTHORITATIVE_PERMISSIONS]);

    expect(orgAdminMe.status).toBe(200);
    expect(orgAdminMe.body.role).toBe('org_admin');
    expect(orgAdminMe.body.permissions).toEqual(managerMe.body.permissions);

    expect(managerMe.status).toBe(200);
    expect(managerMe.body.role).toBe('manager');

    expect(cashierMe.status).toBe(200);
    expect(cashierMe.body.role).toBe('cashier');

    expect(empMe.status).toBe(200);
    expect(empMe.body.role).toBe('cashier');
    expect(empMe.body.permissions).toEqual(cashierMe.body.permissions);
  });

  it('rejects unauthenticated GET /api/permissions/me with 401', async () => {
    const res = await request(app).get('/api/permissions/me');
    expect(res.status).toBe(401);
  });

  it('includes permissions and managedPermissions in login and getProfile responses', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: cashierEmpA.email, password: 'Password123!' });

    expect(loginRes.status).toBe(200);
    expect(Array.isArray(loginRes.body.user.permissions)).toBe(true);
    expect(loginRes.body.user.managedPermissions).toEqual([...UI_AUTHORITATIVE_PERMISSIONS]);

    const profileRes = await request(app)
      .get('/api/auth/profile')
      .set('Authorization', `Bearer ${loginRes.body.token}`);

    expect(profileRes.status).toBe(200);
    expect(Array.isArray(profileRes.body.user.permissions)).toBe(true);
    expect(profileRes.body.user.managedPermissions).toEqual([...UI_AUTHORITATIVE_PERMISSIONS]);
  });

  it('reflects matrix grant & revoke immediately on GET /api/permissions/me without manual Redis flush and enforces cross-org isolation', async () => {
    // Baseline: cashier A and cashier B do NOT have credit.sale
    const beforeA = await request(app).get('/api/permissions/me').set('Authorization', cashierTokenA);
    const beforeB = await request(app).get('/api/permissions/me').set('Authorization', cashierTokenB);
    expect(beforeA.body.permissions).not.toContain('credit.sale');
    expect(beforeB.body.permissions).not.toContain('credit.sale');

    try {
      // Grant credit.sale to cashier in Org A via matrix API (no manual Redis flush)
      const grantRes = await request(app)
        .put('/api/permissions/matrix')
        .set('Authorization', ownerTokenA)
        .send({ updates: [{ role: 'cashier', permissionName: 'credit.sale', enabled: true }] });
      expect(grantRes.status).toBe(200);

      // Cashier A sees credit.sale immediately; Cashier B (Org B) does NOT
      const afterGrantA = await request(app).get('/api/permissions/me').set('Authorization', cashierTokenA);
      const afterGrantB = await request(app).get('/api/permissions/me').set('Authorization', cashierTokenB);
      expect(afterGrantA.status).toBe(200);
      expect(afterGrantA.body.permissions).toContain('credit.sale');
      expect(afterGrantB.status).toBe(200);
      expect(afterGrantB.body.permissions).not.toContain('credit.sale');
    } finally {
      // Revoke credit.sale from cashier in Org A
      const revokeRes = await request(app)
        .put('/api/permissions/matrix')
        .set('Authorization', ownerTokenA)
        .send({ updates: [{ role: 'cashier', permissionName: 'credit.sale', enabled: false }] });
      expect(revokeRes.status).toBe(200);
    }

    const afterRevokeA = await request(app).get('/api/permissions/me').set('Authorization', cashierTokenA);
    expect(afterRevokeA.status).toBe(200);
    expect(afterRevokeA.body.permissions).not.toContain('credit.sale');
  });
});
