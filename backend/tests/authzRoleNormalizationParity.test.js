'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const app = require('../src/app');
const {
  User,
  Employee,
  Shop,
  ShopAccess,
  Organization,
  OrganizationMembership,
  Subscription,
  Plan,
  RolePermission
} = require('../src/models');
const logger = require('../src/utils/logger');
const permissionCache = require('../src/services/permissionCache');
const authzContextCacheService = require('../src/services/authzContextCacheService');
const tokenRevocationService = require('../src/services/tokenRevocationService');
const { getRequestActor } = require('../src/utils/requestAuthState');
const billingRoutes = require('../src/routes/billingRoutes');
const customerCreditRoutes = require('../src/routes/customerCreditRoutes');
const brandRoutes = require('../src/routes/brandRoutes');
const {
  UI_AUTHORITATIVE_PERMISSIONS,
  resolveEffectiveRole,
  resolveEffectivePermissions
} = require('../src/utils/authzRoleNormalization');

/**
 * Verbatim inline role resolution from UPDATED origin/master (after PR #65) authzContext.js Step 6.
 * Note: tokenRole === 'super_admin' && !isEmployee is handled separately in authzContext before this step.
 */
function masterInlineResolveRole({ tokenRole, orgRole, rawRole }) {
  let effectiveRole = null;
  if (tokenRole === 'customer') {
    effectiveRole = 'customer';
  } else if (orgRole === 'owner') {
    effectiveRole = 'admin';
  } else if (orgRole === 'admin') {
    effectiveRole = 'org_admin';
  } else if (orgRole === 'billing_admin') {
    effectiveRole = 'billing_admin';
  } else if (orgRole === 'member') {
    const lowerRaw = String(rawRole).toLowerCase();
    if (lowerRaw === 'manager') {
      effectiveRole = 'manager';
    } else {
      effectiveRole = 'cashier';
    }
  } else {
    effectiveRole = String(rawRole).toLowerCase();
  }
  return effectiveRole;
}

/**
 * Verbatim inline permission resolution from UPDATED origin/master (after PR #65) authzContext.js Step 8.
 * Note: super_admin is handled separately in authzContext before this step and receives empty permissions.
 * This function only handles tenant roles.
 */
async function masterInlineResolvePermissions({ effectiveRole, orgRole, organizationId }) {
  let permissionList = [];
  if (effectiveRole === 'admin' || orgRole === 'owner') {
    permissionList = ['all'];
  } else if (effectiveRole === 'billing_admin') {
    permissionList = ['view_invoices', 'manage_billing'];
  } else {
    try {
      permissionList = await permissionCache.getRolePermissions(effectiveRole, organizationId);
    } catch (err) {
      logger.warn(`[AUTHZ] Error getting permissions for ${effectiveRole}:`, err.message);
    }
    if (!permissionList || permissionList.length === 0) {
      const { ROLE_PERMISSIONS } = require('../src/middleware/rolePermissions');
      permissionList = ROLE_PERMISSIONS[effectiveRole] || [];
    }
  }
  return permissionList;
}

/**
 * Builds an Express app whose authzContext middleware uses masterInlineResolveRole +
 * masterInlineResolvePermissions instead of authzRoleNormalization, while mounting the
 * exact same billing, credit, and brand route modules.
 */
function buildMasterReferenceApp() {
  const Module = require('module');
  const authzPath = require.resolve('../src/middleware/authzContext');
  const refactoredSource = fs.readFileSync(authzPath, 'utf8');

  // Reconstruct the pre-refactor authzContext by substituting the original inline logic
  const masterSource = refactoredSource
    .replace(
      "const { resolveEffectiveRole, resolveEffectivePermissions } = require('../utils/authzRoleNormalization');\n",
      ''
    )
    .replace(
      "const { resolveEffectiveRole, resolveEffectivePermissions } = require('../utils/authzRoleNormalization');\r\n",
      ''
    )
    .replace(
      `      const permissionList = await resolveEffectivePermissions({\n        effectiveRole,\n        orgRole,\n        organizationId: cached.tenant.organizationId\n      });`,
      `      let permissionList = [];
      if (effectiveRole === 'admin' || orgRole === 'owner') {
        permissionList = ['all'];
      } else if (effectiveRole === 'billing_admin') {
        permissionList = ['view_invoices', 'manage_billing'];
      } else {
        try {
          permissionList = await permissionCache.getRolePermissions(effectiveRole, cached.tenant.organizationId);
        } catch (err) {
          logger.warn(\`[AUTHZ] Error getting permissions for \${effectiveRole}:\`, err.message);
        }
        if (!permissionList || permissionList.length === 0) {
          const { ROLE_PERMISSIONS } = require('./rolePermissions');
          permissionList = ROLE_PERMISSIONS[effectiveRole] || [];
        }
      }`
    )
    .replace(
      `      const permissionList = await resolveEffectivePermissions({\r\n        effectiveRole,\r\n        orgRole,\r\n        organizationId: cached.tenant.organizationId\r\n      });`,
      `      let permissionList = [];
      if (effectiveRole === 'admin' || orgRole === 'owner') {
        permissionList = ['all'];
      } else if (effectiveRole === 'billing_admin') {
        permissionList = ['view_invoices', 'manage_billing'];
      } else {
        try {
          permissionList = await permissionCache.getRolePermissions(effectiveRole, cached.tenant.organizationId);
        } catch (err) {
          logger.warn(\`[AUTHZ] Error getting permissions for \${effectiveRole}:\`, err.message);
        }
        if (!permissionList || permissionList.length === 0) {
          const { ROLE_PERMISSIONS } = require('./rolePermissions');
          permissionList = ROLE_PERMISSIONS[effectiveRole] || [];
        }
      }`
    )
    .replace(
      '    effectiveRole = resolveEffectiveRole({ tokenRole, orgRole, rawRole });',
      `    if (tokenRole === 'customer') {
      effectiveRole = 'customer';
    } else if (orgRole === 'owner') {
      effectiveRole = 'admin';
    } else if (orgRole === 'admin') {
      effectiveRole = 'org_admin';
    } else if (orgRole === 'billing_admin') {
      effectiveRole = 'billing_admin';
    } else if (orgRole === 'member') {
      const lowerRaw = String(rawRole).toLowerCase();
      if (lowerRaw === 'manager') {
        effectiveRole = 'manager';
      } else {
        effectiveRole = 'cashier';
      }
    } else {
      effectiveRole = String(rawRole).toLowerCase();
    }`
    )
    .replace(
      `    const permissionList = await resolveEffectivePermissions({\n      effectiveRole,\n      orgRole,\n      organizationId: organization.id\n    });`,
      `    let permissionList = [];
    if (effectiveRole === 'admin' || orgRole === 'owner') {
      permissionList = ['all'];
    } else if (effectiveRole === 'billing_admin') {
      permissionList = ['view_invoices', 'manage_billing'];
    } else {
      try {
        permissionList = await permissionCache.getRolePermissions(effectiveRole, organization.id);
      } catch (err) {
        logger.warn(\`[AUTHZ] Error getting permissions for \${effectiveRole}:\`, err.message);
      }
      if (!permissionList || permissionList.length === 0) {
        const { ROLE_PERMISSIONS } = require('./rolePermissions');
        permissionList = ROLE_PERMISSIONS[effectiveRole] || [];
      }
    }`
    )
    .replace(
      `    const permissionList = await resolveEffectivePermissions({\r\n      effectiveRole,\r\n      orgRole,\r\n      organizationId: organization.id\r\n    });`,
      `    let permissionList = [];
    if (effectiveRole === 'admin' || orgRole === 'owner') {
      permissionList = ['all'];
    } else if (effectiveRole === 'billing_admin') {
      permissionList = ['view_invoices', 'manage_billing'];
    } else {
      try {
        permissionList = await permissionCache.getRolePermissions(effectiveRole, organization.id);
      } catch (err) {
        logger.warn(\`[AUTHZ] Error getting permissions for \${effectiveRole}:\`, err.message);
      }
      if (!permissionList || permissionList.length === 0) {
        const { ROLE_PERMISSIONS } = require('./rolePermissions');
        permissionList = ROLE_PERMISSIONS[effectiveRole] || [];
      }
    }`
    );

  expect(masterSource).not.toContain('resolveEffectiveRole');
  expect(masterSource).not.toContain('resolveEffectivePermissions');

  const compiled = new Module(authzPath, module);
  compiled.filename = authzPath;
  compiled.paths = Module._nodeModulePaths(path.dirname(authzPath));
  compiled._compile(masterSource, authzPath);
  const masterAuthzContext = compiled.exports;

  // Temporarily swap auth.js's authzContext export while building fresh route instances
  const authModulePath = require.resolve('../src/middleware/auth');
  const billingRoutePath = require.resolve('../src/routes/billingRoutes');
  const creditRoutePath = require.resolve('../src/routes/customerCreditRoutes');
  const brandRoutePath = require.resolve('../src/routes/brandRoutes');

  const savedAuthModule = require.cache[authModulePath];
  const savedAuthzModule = require.cache[authzPath];
  const savedBilling = require.cache[billingRoutePath];
  const savedCredit = require.cache[creditRoutePath];
  const savedBrand = require.cache[brandRoutePath];

  try {
    require.cache[authzPath] = compiled;
    delete require.cache[authModulePath];
    delete require.cache[billingRoutePath];
    delete require.cache[creditRoutePath];
    delete require.cache[brandRoutePath];

    const refApp = express();
    refApp.use(express.json());
    refApp.use('/api/billing', require('../src/routes/billingRoutes'));
    refApp.use('/api/customers', require('../src/routes/customerCreditRoutes'));
    refApp.use('/api/brands', require('../src/routes/brandRoutes'));
    refApp.locals.masterAuthzContext = masterAuthzContext;
    return refApp;
  } finally {
    require.cache[authzPath] = savedAuthzModule;
    require.cache[authModulePath] = savedAuthModule;
    require.cache[billingRoutePath] = savedBilling;
    require.cache[creditRoutePath] = savedCredit;
    require.cache[brandRoutePath] = savedBrand;
  }
}

describe('Authz Role & Permission Normalization Parity vs origin/master', () => {
  let org;
  let shop;
  let tokens = {};

  const TOKEN_ROLES = ['admin', 'manager', 'cashier', 'employee', 'super_admin', 'customer', null];
  const ORG_ROLES = ['owner', 'admin', 'billing_admin', 'member', null];
  const RAW_ROLES = ['manager', 'cashier', 'employee', 'super_admin', 'MANAGER', ' manager ', undefined];

  beforeAll(async () => {
    const ts = Date.now();
    await permissionCache.clearAllCaches();
    await authzContextCacheService.invalidateAll?.().catch?.(() => {});

    org = await Organization.create({
      name: `Parity Org ${ts}`,
      slug: `parity-org-${ts}`,
      status: 'active'
    });

    shop = await Shop.create({
      name: `Parity Shop ${ts}`,
      organizationId: org.id,
      active: true
    });

    const gfPlan = await Plan.findOne({ where: { code: 'grandfathered' } }) || await Plan.findOne();
    if (gfPlan) {
      await Subscription.create({
        organizationId: org.id,
        planId: gfPlan.id,
        status: 'active',
        billingCycle: 'yearly',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date('2099-12-31T23:59:59Z'),
        cancelAtPeriodEnd: false
      });
    }

    const ownerUser = await User.create({
      name: 'Parity Owner',
      email: `parity_owner_${ts}@test.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shop.id,
      active: true
    });
    await OrganizationMembership.create({
      organizationId: org.id,
      userId: ownerUser.id,
      orgRole: 'owner',
      status: 'active'
    });

    const createEmpWithRole = async (label, position, orgRole) => {
      const emp = await Employee.create({
        firstName: 'Parity',
        lastName: label,
        email: `parity_${label.toLowerCase()}_${ts}@test.com`,
        password: 'Password123!',
        position,
        salary: 40000,
        shopId: shop.id,
        status: 'active'
      });
      const mem = await OrganizationMembership.create({
        organizationId: org.id,
        employeeId: emp.id,
        orgRole,
        status: 'active'
      });
      await ShopAccess.create({
        membershipId: mem.id,
        shopId: shop.id
      });
      return emp;
    };

    const orgAdminEmp = await createEmpWithRole('OrgAdmin', 'admin', 'admin');
    const managerEmp = await createEmpWithRole('Manager', 'manager', 'member');
    const cashierEmp = await createEmpWithRole('Cashier', 'cashier', 'member');
    const plainEmp = await createEmpWithRole('Employee', 'employee', 'member');

    const loginAs = async (email) => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email, password: 'Password123!' });
      expect(res.status).toBe(200);
      return `Bearer ${res.body.token}`;
    };

    tokens = {
      admin: await loginAs(ownerUser.email),
      org_admin: await loginAs(orgAdminEmp.email),
      manager: await loginAs(managerEmp.email),
      cashier: await loginAs(cashierEmp.email),
      employee: await loginAs(plainEmp.email)
    };
  });

  afterAll(async () => {
    if (org) {
      await RolePermission.destroy({ where: { organizationId: org.id } }).catch(() => {});
      await Subscription.destroy({ where: { organizationId: org.id } }).catch(() => {});
      const mems = await OrganizationMembership.findAll({ where: { organizationId: org.id } });
      if (mems.length > 0) {
        await ShopAccess.destroy({ where: { membershipId: mems.map((m) => m.id) } }).catch(() => {});
      }
      await OrganizationMembership.destroy({ where: { organizationId: org.id } }).catch(() => {});
      if (shop) {
        await Employee.destroy({ where: { shopId: shop.id } }).catch(() => {});
        await User.destroy({ where: { shopId: shop.id } }).catch(() => {});
      }
      await Shop.destroy({ where: { organizationId: org.id } }).catch(() => {});
      await Organization.destroy({ where: { id: org.id } }).catch(() => {});
    }
    await tokenRevocationService.noop?.();
  });

  it('matches origin/master inline role & permission resolution across all 245 grid combinations', async () => {
    const differences = [];
    let checked = 0;

    for (const tokenRole of TOKEN_ROLES) {
      for (const orgRole of ORG_ROLES) {
        for (const rawRole of RAW_ROLES) {
          checked += 1;
          const expectedRole = masterInlineResolveRole({ tokenRole, orgRole, rawRole });
          const actualRole = resolveEffectiveRole({ tokenRole, orgRole, rawRole });

          const expectedPerms = await masterInlineResolvePermissions({
            effectiveRole: expectedRole,
            orgRole,
            organizationId: org.id
          });
          const actualPerms = await resolveEffectivePermissions({
            effectiveRole: actualRole,
            orgRole,
            organizationId: org.id
          });

          const roleMatch = actualRole === expectedRole;
          const permsMatch = JSON.stringify([...actualPerms].sort()) === JSON.stringify([...expectedPerms].sort());

          if (!roleMatch || !permsMatch) {
            differences.push({
              input: { tokenRole, orgRole, rawRole },
              expected: { effectiveRole: expectedRole, permissions: expectedPerms },
              actual: { effectiveRole: actualRole, permissions: actualPerms }
            });
          }
        }
      }
    }

    expect(checked).toBe(245);
    expect(differences).toEqual([]);
  });

  it('PR #65: super_admin rawRole outside early guard returns empty permissions (fail-closed)', async () => {
    // When tokenRole is NOT 'super_admin' but rawRole is 'super_admin', the shared resolver
    // should return effectiveRole='super_admin' but permissions=[] (no 'all' grant).
    // This matches PR #65's behavior where super_admin is only allowed via the early
    // tokenRole === 'super_admin' && !isEmployee guard in authzContext.
    const saRole = resolveEffectiveRole({ tokenRole: 'cashier', orgRole: null, rawRole: 'super_admin' });
    const saPerms = await resolveEffectivePermissions({ effectiveRole: saRole, orgRole: null, organizationId: org.id });
    expect(saRole).toBe('super_admin');
    expect(saPerms).toEqual([]);
  });

  it('never widens access on super_admin rawRole, untrimmed whitespace rawRole, undefined rawRole, or employee fallback', async () => {
    // 1. super_admin in Step 6/8 (outside early tokenRole === 'super_admin' && !isEmployee guard) must fail closed []
    const saRole = resolveEffectiveRole({ tokenRole: 'cashier', orgRole: null, rawRole: 'super_admin' });
    const saPerms = await resolveEffectivePermissions({ effectiveRole: saRole, orgRole: null, organizationId: org.id });
    expect(saRole).toBe('super_admin');
    expect(saPerms).toEqual([]);

    // 2. Untrimmed ' manager ' must NOT be promoted to 'manager'
    const paddedMemberRole = resolveEffectiveRole({ tokenRole: 'employee', orgRole: 'member', rawRole: ' manager ' });
    expect(paddedMemberRole).toBe('cashier');

    const paddedNullOrgRole = resolveEffectiveRole({ tokenRole: 'manager', orgRole: null, rawRole: ' manager ' });
    const paddedNullOrgPerms = await resolveEffectivePermissions({
      effectiveRole: paddedNullOrgRole,
      orgRole: null,
      organizationId: org.id
    });
    expect(paddedNullOrgRole).toBe(' manager ');
    expect(paddedNullOrgPerms).toEqual([]);

    // 3. undefined rawRole with orgRole=null must NOT fall back to tokenRole 'admin'
    const undefRole = resolveEffectiveRole({ tokenRole: 'admin', orgRole: null, rawRole: undefined });
    const undefPerms = await resolveEffectivePermissions({ effectiveRole: undefRole, orgRole: null, organizationId: org.id });
    expect(undefRole).toBe('undefined');
    expect(undefPerms).toEqual([]);

    // 4. rawRole='employee' with orgRole=null keeps effectiveRole='employee' matching master
    expect(resolveEffectiveRole({ tokenRole: 'employee', orgRole: null, rawRole: 'employee' })).toBe('employee');
  });

  it('produces identical HTTP status codes before (master authzContext) and after (refactored authzContext) across 5 roles on 3 protected routes', async () => {
    const masterApp = buildMasterReferenceApp();
    const roles = ['admin', 'org_admin', 'manager', 'cashier', 'employee'];
    const routes = [
      '/api/billing/invoices',
      '/api/customers/credit/overview',
      '/api/brands'
    ];

    const beforeMatrix = {};
    const afterMatrix = {};

    for (const role of roles) {
      beforeMatrix[role] = {};
      afterMatrix[role] = {};
      for (const route of routes) {
        const beforeRes = await request(masterApp).get(route).set('Authorization', tokens[role]);
        const afterRes = await request(app).get(route).set('Authorization', tokens[role]);
        beforeMatrix[role][route] = beforeRes.status;
        afterMatrix[role][route] = afterRes.status;
      }
    }

    expect(afterMatrix).toEqual(beforeMatrix);
    expect(afterMatrix).toEqual({
      admin: {
        '/api/billing/invoices': 200,
        '/api/customers/credit/overview': 200,
        '/api/brands': 200
      },
      org_admin: {
        '/api/billing/invoices': 403,
        '/api/customers/credit/overview': 200,
        '/api/brands': 200
      },
      manager: {
        '/api/billing/invoices': 403,
        '/api/customers/credit/overview': 200,
        '/api/brands': 200
      },
      cashier: {
        '/api/billing/invoices': 403,
        '/api/customers/credit/overview': 403,
        '/api/brands': 200
      },
      employee: {
        '/api/billing/invoices': 403,
        '/api/customers/credit/overview': 403,
        '/api/brands': 200
      }
    });
  });

  it('PR #65: super_admin gets 403 on tenant routes (matching updated master)', async () => {
    // Create a super_admin user for this test
    const ts = Date.now();
    const superAdminUser = await User.create({
      name: 'Parity SuperAdmin',
      email: `parity_sa_${ts}@test.com`,
      password: 'Password123!',
      role: 'super_admin',
      shopId: null,
      active: true
    });

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: superAdminUser.email, password: 'Password123!' });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.role).toBe('super_admin');
    expect(loginRes.body.user.organizationId).toBeNull();
    expect(loginRes.body.user.shopId).toBeNull();
    expect('orgRole' in loginRes.body.user).toBe(false);

    const saToken = `Bearer ${loginRes.body.token}`;

    // Super_admin should get 403 on tenant routes
    const tenantRoutes = [
      '/api/billing/invoices',
      '/api/customers/credit/overview',
      '/api/brands',
      '/api/categories',
      '/api/expenses'
    ];

    for (const route of tenantRoutes) {
      const res = await request(app).get(route).set('Authorization', saToken);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('SUPER_ADMIN_TENANT_FORBIDDEN');
    }

    // Cleanup
    await User.destroy({ where: { id: superAdminUser.id } });
  });

  it('compares org_admin backend /api/permissions/me against frontend roles.js for all six credit permissions', async () => {
    const meRes = await request(app)
      .get('/api/permissions/me')
      .set('Authorization', tokens.org_admin);

    expect(meRes.status).toBe(200);
    expect(meRes.body.role).toBe('org_admin');

    const rolesJsSource = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/constants/roles.js'),
      'utf8'
    );
    const orgAdminBlockMatch = rolesJsSource.match(
      /\[SYSTEM_ROLES\.ORG_ADMIN\]:\s*\{[\s\S]*?permissions:\s*\[([\s\S]*?)\]/
    );
    expect(orgAdminBlockMatch).not.toBeNull();
    const frontendOrgAdminPerms = Array.from(
      orgAdminBlockMatch[1].matchAll(/'([^']+)'/g),
      (m) => m[1]
    );

    for (const creditPerm of UI_AUTHORITATIVE_PERMISSIONS) {
      expect(meRes.body.permissions.includes(creditPerm)).toBe(true);
      expect(frontendOrgAdminPerms.includes(creditPerm)).toBe(true);
    }
  });
});
