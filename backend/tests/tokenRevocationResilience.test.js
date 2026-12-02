'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const redisClient = require('../src/config/redis');
const logger = require('../src/utils/logger');
const tokenRevocationService = require('../src/services/tokenRevocationService');
const entitlementService = require('../src/services/entitlementService');
const { requirePlatformSuperAdmin } = require('../src/middleware/requirePlatformSuperAdmin');
const { User, Organization, Plan, Subscription, PlatformAuditLog } = require('../src/models');

function signToken(payload) {
  const privateKey = process.env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n');
  return jwt.sign(payload, privateKey, { algorithm: 'RS256', expiresIn: '1h' });
}

describe('Batch 1b H4: Token Revocation & Org Lifecycle Redis Resilience', () => {
  let superAdmin;
  let org;
  let sub;
  let plan;

  beforeAll(async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    superAdmin = await User.create({
      name: 'Resilience SuperAdmin',
      email: `sa-resilience-${suffix}@test.com`,
      password: 'Password123!',
      role: 'super_admin',
      shopId: null,
      active: true,
      emailVerifiedAt: new Date(),
      authzVersion: 1
    });

    plan = await Plan.findOne({ where: { code: 'starter' } });
    if (!plan) {
      plan = await Plan.create({
        code: 'starter',
        name: 'Starter',
        monthlyPrice: 1000,
        yearlyPrice: 10000,
        maxShops: 1,
        maxUsers: 5,
        maxProducts: 500,
        features: {}
      });
    }

    org = await Organization.create({
      name: `Resilience Org ${suffix}`,
      slug: `resilience-org-${suffix}`,
      status: 'active',
      ownerUserId: superAdmin.id
    });

    sub = await Subscription.create({
      organizationId: org.id,
      planId: plan.id,
      status: 'active',
      billingCycle: 'monthly',
      manualHold: false,
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    });
  });

  afterAll(async () => {
    if (org) {
      await PlatformAuditLog.destroy({ where: { organizationId: org.id } });
      await Subscription.destroy({ where: { organizationId: org.id } });
      await Organization.destroy({ where: { id: org.id }, force: true });
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(`auth_status:org:${org.id}`);
        await redisClient.del(`cache:entitlements:org:${org.id}`);
      }
    }
    if (superAdmin) {
      await User.destroy({ where: { id: superAdmin.id } });
    }
    tokenRevocationService.clearInMemoryRevokedTokens();
  });

  beforeEach(() => {
    tokenRevocationService.clearInMemoryRevokedTokens();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('_resolveOrgStatus fail-closed semantics', () => {
    it('returns unavailable and logs ALERT when DB/entitlement lookup throws', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(`auth_status:org:${org.id}`);
      }
      jest.spyOn(entitlementService, 'getOrganizationEntitlements').mockRejectedValue(new Error('DB connection lost'));

      const status = await tokenRevocationService._resolveOrgStatus(org.id);
      expect(status).toBe('unavailable');
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('[AUTH-01][ALERT]'),
        expect.stringContaining('DB connection lost')
      );
    });

    it('returns HTTP 503 STATUS_UNAVAILABLE (not 403 ORGANIZATION_SUSPENDED) to tenant requests on transient DB error', async () => {
      jest.spyOn(logger, 'error').mockImplementation(() => {});
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(`auth_status:org:${org.id}`);
      }
      jest.spyOn(entitlementService, 'getOrganizationEntitlements').mockRejectedValue(new Error('Transient MySQL timeout'));

      const tenantToken = signToken({
        id: superAdmin.id,
        role: 'cashier',
        isEmployee: false,
        organizationId: org.id,
        shopId: 1,
        authzVersion: 1
      });

      const res = await request(app)
        .get('/api/expenses')
        .set('Authorization', `Bearer ${tenantToken}`);

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('STATUS_UNAVAILABLE');
    });

    it('returns suspended and logs ALERT when organization does not exist', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      const nonexistentOrgId = 999999991;
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(`auth_status:org:${nonexistentOrgId}`);
      }

      const status = await tokenRevocationService._resolveOrgStatus(nonexistentOrgId);
      expect(status).toBe('suspended');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('[AUTH-01][ALERT]'));
    });
  });

  describe('Logout & JTI revocation when Redis throws', () => {
    it('keeps locally revoked JTI blocked via bounded in-process denylist while failing open for unrevoked tenant JTIs', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      jest.spyOn(redisClient, 'setex').mockRejectedValue(new Error('Redis ECONNREFUSED'));
      jest.spyOn(redisClient, 'get').mockRejectedValue(new Error('Redis ECONNREFUSED'));

      const revokedJti = `jti-logout-${Date.now()}`;
      const otherJti = `jti-other-${Date.now()}`;
      const exp = Math.floor(Date.now() / 1000) + 3600;

      const revokeResult = await tokenRevocationService.revokeToken(revokedJti, exp);
      expect(revokeResult).toEqual({ synced: false });

      // Locally revoked JTI is still blocked even while Redis throws
      expect(await tokenRevocationService.isTokenRevoked(revokedJti)).toBe(true);

      // Tenant default fails open for unrevoked JTI (avoids total tenant outage) and emits ALERT
      expect(await tokenRevocationService.isTokenRevoked(otherJti)).toBe(false);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('[AUTH-01][ALERT]'),
        expect.stringContaining('Redis ECONNREFUSED')
      );
    });

    it('returns HTTP 503 REVOCATION_STORE_UNAVAILABLE on platform routes when Redis throws during JTI check', async () => {
      jest.spyOn(logger, 'error').mockImplementation(() => {});
      jest.spyOn(redisClient, 'get').mockRejectedValue(new Error('Redis timeout'));

      const token = signToken({
        id: superAdmin.id,
        role: 'super_admin',
        shopId: null,
        authzVersion: 1,
        jti: `jti-platform-${Date.now()}`
      });

      const req = {
        header: jest.fn().mockReturnValue(`Bearer ${token}`),
        shopId: null,
        organizationId: null
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis()
      };
      const next = jest.fn();

      await requirePlatformSuperAdmin(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        code: 'REVOCATION_STORE_UNAVAILABLE'
      }));
    });
  });

  describe('Platform lifecycle Redis failure & 24h tombstone repair sequence', () => {
    it('retries setOrgStatus once and returns 200 with cacheSynced: false and warning when Redis throws on suspend', async () => {
      jest.spyOn(logger, 'error').mockImplementation(() => {});
      const setexSpy = jest.spyOn(redisClient, 'setex').mockRejectedValue(new Error('Redis down'));
      jest.spyOn(redisClient, 'del').mockRejectedValue(new Error('Redis down'));

      // Ensure org starts active
      await org.update({ status: 'active' });
      await sub.update({ status: 'active', manualHold: false });

      const saToken = signToken({
        id: superAdmin.id,
        role: 'super_admin',
        shopId: null,
        authzVersion: 1
      });

      const res = await request(app)
        .post(`/api/platform/organizations/${org.id}/suspend`)
        .set('Authorization', `Bearer ${saToken}`)
        .send({ reason: 'Testing Redis failure during suspension' });

      expect(res.status).toBe(200);
      expect(res.body.cacheSynced).toBe(false);
      expect(res.body.warning).toEqual(expect.stringContaining('refreshCache: true'));
      // Retried once => 2 attempts to setex for auth_status:org:<id>
      const orgStatusCalls = setexSpy.mock.calls.filter(([k]) => k === `auth_status:org:${org.id}`);
      expect(orgStatusCalls.length).toBe(2);
    });

    it('repairs a stale 24h suspended tombstone when reactivated with refreshCache: true after Redis recovers', async () => {
      // Reset DB + Redis to active before running the full audit sequence
      await Organization.update({ status: 'active' }, { where: { id: org.id } });
      await Subscription.update({ status: 'active', manualHold: false }, { where: { id: sub.id } });
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(`auth_status:org:${org.id}`);
      }

      const saToken = signToken({
        id: superAdmin.id,
        role: 'super_admin',
        shopId: null,
        authzVersion: 1
      });

      // Step 1: Suspend with Redis UP -> writes 24h 'suspended' tombstone in Redis
      const suspendRes = await request(app)
        .post(`/api/platform/organizations/${org.id}/suspend`)
        .set('Authorization', `Bearer ${saToken}`)
        .send({ reason: 'Audit tombstone test step 1' });

      expect(suspendRes.status).toBe(200);
      expect(suspendRes.body.cacheSynced).toBe(true);
      if (redisClient && redisClient.status === 'ready') {
        expect(await redisClient.get(`auth_status:org:${org.id}`)).toBe('suspended');
      }

      // Step 2: Reactivate while Redis is DOWN -> DB commits active, Redis still holds stale 'suspended'
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      const setexSpy = jest.spyOn(redisClient, 'setex').mockRejectedValue(new Error('Redis outage during reactivate'));
      const delSpy = jest.spyOn(redisClient, 'del').mockRejectedValue(new Error('Redis outage during reactivate'));

      const reactivateDownRes = await request(app)
        .post(`/api/platform/organizations/${org.id}/reactivate`)
        .set('Authorization', `Bearer ${saToken}`)
        .send({ reason: 'Audit tombstone test step 2' });

      expect(reactivateDownRes.status).toBe(200);
      expect(reactivateDownRes.body.cacheSynced).toBe(false);
      expect(reactivateDownRes.body.warning).toBeTruthy();

      // Step 3: Redis recovers (restore mocks), stale 'suspended' tombstone is still in Redis
      setexSpy.mockRestore();
      delSpy.mockRestore();
      errorSpy.mockRestore();
      if (redisClient && redisClient.status === 'ready') {
        expect(await redisClient.get(`auth_status:org:${org.id}`)).toBe('suspended');
      }

      // Step 4: Reactivate again WITHOUT refreshCache -> preserves 409 conflict
      const conflictRes = await request(app)
        .post(`/api/platform/organizations/${org.id}/reactivate`)
        .set('Authorization', `Bearer ${saToken}`)
        .send({ reason: 'Audit tombstone test step 4' });

      expect(conflictRes.status).toBe(409);

      // Step 5: Reactivate again WITH refreshCache: true -> repairs Redis cache & returns 200
      const repairRes = await request(app)
        .post(`/api/platform/organizations/${org.id}/reactivate`)
        .set('Authorization', `Bearer ${saToken}`)
        .send({ reason: 'Audit tombstone repair step 5', refreshCache: true });

      expect(repairRes.status).toBe(200);
      expect(repairRes.body.alreadyActive).toBe(true);
      expect(repairRes.body.cacheSynced).toBe(true);
      expect(repairRes.body.warning).toBeUndefined();
      if (redisClient && redisClient.status === 'ready') {
        expect(await redisClient.get(`auth_status:org:${org.id}`)).toBe('active');
      }
    });
  });
});
