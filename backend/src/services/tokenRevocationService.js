'use strict';

const redisClient = require('../config/redis');
const logger = require('../utils/logger');
const User = require('../models/User');
const Employee = require('../models/Employee');
const Organization = require('../models/Organization');
const { getRequestActor, getRequestOrgStatus } = require('../utils/requestAuthState');

const STATUS_CACHE_TTL = 300; // 5 minutes for active status
const TOMBSTONE_CACHE_TTL = 86400; // 24 hours for inactive/suspended status
const IN_MEMORY_REVOKED_MAX_SIZE = 10000;
const inMemoryCutoffs = new Map();
const inMemoryAuthzVersions = new Map();
const inMemoryRevokedJtis = new Map(); // jti -> expiresAtMs

function pruneInMemoryRevokedJtis(nowMs = Date.now()) {
  for (const [key, expiresAt] of inMemoryRevokedJtis.entries()) {
    if (expiresAt <= nowMs) {
      inMemoryRevokedJtis.delete(key);
    }
  }
}

function recordInMemoryRevokedJti(jti, ttlSeconds) {
  const nowMs = Date.now();
  if (inMemoryRevokedJtis.size >= IN_MEMORY_REVOKED_MAX_SIZE) {
    pruneInMemoryRevokedJtis(nowMs);
    if (inMemoryRevokedJtis.size >= IN_MEMORY_REVOKED_MAX_SIZE) {
      const oldestKey = inMemoryRevokedJtis.keys().next().value;
      if (oldestKey !== undefined) inMemoryRevokedJtis.delete(oldestKey);
    }
  }
  inMemoryRevokedJtis.set(jti, nowMs + Math.max(1, ttlSeconds) * 1000);
}

function isInMemoryRevokedJti(jti) {
  const expiresAt = inMemoryRevokedJtis.get(jti);
  if (expiresAt === undefined) return false;
  if (expiresAt <= Date.now()) {
    inMemoryRevokedJtis.delete(jti);
    return false;
  }
  return true;
}

const tokenRevocationService = {
  /**
   * Revoke a specific token JTI in Redis (and bounded in-process denylist) with TTL until token expiration.
   */
  async revokeToken(jti, exp = null) {
    if (!jti) return { synced: false };
    let ttl = TOMBSTONE_CACHE_TTL;
    if (exp) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      ttl = Math.max(1, exp - nowSeconds);
    }

    // Always record in bounded local process denylist so logout/revocation works even if Redis is down
    recordInMemoryRevokedJti(jti, ttl);

    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(`revoked_token:${jti}`, ttl, 'revoked');
        logger.info(`[AUTH-01] Token JTI ${jti} revoked in Redis (TTL: ${ttl}s).`);
        return { synced: true };
      }
      logger.error(`[AUTH-01][ALERT] Redis unavailable during revokeToken for ${jti} (status=${redisClient?.status || 'missing'}); recorded in local denylist only.`);
      return { synced: false };
    } catch (err) {
      logger.error(`[AUTH-01][ALERT] Redis error revoking token ${jti}; recorded in local denylist only:`, err.message);
      return { synced: false };
    }
  },

  /**
   * Check if a token JTI has been revoked.
   * When options.strict === true (platform/super_admin routes), throws REVOCATION_STORE_UNAVAILABLE
   * if Redis cannot be consulted so the caller can fail closed with HTTP 503.
   * For tenant routes (default), checks bounded in-process denylist and fails open on Redis outage
   * with an ALERT log to avoid a total tenant outage.
   */
  async isTokenRevoked(jti, options = {}) {
    if (!jti) return false;
    if (isInMemoryRevokedJti(jti)) {
      return true;
    }

    const strict = Boolean(options && options.strict);
    try {
      if (redisClient && redisClient.status === 'ready') {
        const val = await redisClient.get(`revoked_token:${jti}`);
        return val === 'revoked' || val === 'used';
      }
      logger.error(`[AUTH-01][ALERT] Redis unavailable checking revoked token ${jti} (status=${redisClient?.status || 'missing'}, strict=${strict}).`);
      if (strict) {
        const unavailableErr = new Error('Token revocation store unavailable');
        unavailableErr.code = 'REVOCATION_STORE_UNAVAILABLE';
        throw unavailableErr;
      }
      return false;
    } catch (err) {
      if (err && err.code === 'REVOCATION_STORE_UNAVAILABLE') {
        throw err;
      }
      logger.error(`[AUTH-01][ALERT] Redis error checking revoked token ${jti} (strict=${strict}):`, err.message);
      if (strict) {
        const unavailableErr = new Error('Token revocation store unavailable');
        unavailableErr.code = 'REVOCATION_STORE_UNAVAILABLE';
        throw unavailableErr;
      }
      return false;
    }
  },

  /**
   * Clear bounded in-process JTI denylist (primarily for testing cleanup).
   */
  clearInMemoryRevokedTokens() {
    inMemoryRevokedJtis.clear();
  },

  /**
   * Revoke all existing session tokens for a user or employee (AUTH-02, AUTH-03).
   * Sets a cutoff timestamp (in seconds). Any token issued at or before this cutoff is invalid.
   */
  async revokeAllUserTokens(id, isEmployee, cutoff = null) {
    if (!id) return;
    const cutoffSec = cutoff !== null ? Number(cutoff) : Math.floor(Date.now() / 1000);
    const key = `revoked_tokens_cutoff:${isEmployee ? 'employee' : 'user'}:${id}`;

    // In-memory cache for fallback & tests
    inMemoryCutoffs.set(key, cutoffSec);

    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(key, TOMBSTONE_CACHE_TTL, String(cutoffSec));
        logger.info(`[AUTH-02/03] All tokens for ${isEmployee ? 'employee' : 'user'} ${id} revoked before cutoff ${cutoffSec}.`);
      }
    } catch (err) {
      logger.warn(`[AUTH-02/03] Redis error revoking user tokens for ${id}:`, err.message);
    }
  },

  /**
   * Check if a token for a user/employee was issued before the revocation cutoff (AUTH-02, AUTH-03).
   */
  async isUserTokenRevoked(id, isEmployee, iat) {
    if (!id || iat === undefined || iat === null) return false;
    const key = `revoked_tokens_cutoff:${isEmployee ? 'employee' : 'user'}:${id}`;
    let cutoff = null;

    try {
      if (redisClient && redisClient.status === 'ready') {
        const val = await redisClient.get(key);
        if (val !== null && val !== undefined) {
          cutoff = Number(val);
        }
      }
    } catch (err) {
      logger.warn(`[AUTH-02/03] Redis error checking user token cutoff for ${id}:`, err.message);
    }

    // Fall back to in-memory cache if Redis didn't return a value
    if (cutoff === null && inMemoryCutoffs.has(key)) {
      cutoff = inMemoryCutoffs.get(key);
    }

    if (cutoff !== null) {
      return Number(iat) <= cutoff;
    }
    return false;
  },

  /**
   * Get the current revocation cutoff timestamp for a user/employee, if any.
   */
  async getUserTokenCutoff(id, isEmployee) {
    if (!id) return null;
    const key = `revoked_tokens_cutoff:${isEmployee ? 'employee' : 'user'}:${id}`;
    try {
      if (redisClient && redisClient.status === 'ready') {
        const val = await redisClient.get(key);
        if (val !== null && val !== undefined) return Number(val);
      }
    } catch (err) {
      logger.warn(`[AUTH-02/03] Redis error getting token cutoff for ${id}:`, err.message);
    }
    if (inMemoryCutoffs.has(key)) {
      return inMemoryCutoffs.get(key);
    }
    return null;
  },

  /**
   * Clear in-memory and Redis cutoff (primarily for testing cleanup).
   */
  async clearUserTokenCutoff(id, isEmployee) {
    if (!id) return;
    const key = `revoked_tokens_cutoff:${isEmployee ? 'employee' : 'user'}:${id}`;
    inMemoryCutoffs.delete(key);
    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(key);
      }
    } catch (err) {
      // ignore
    }
  },

  /**
   * Clear user/employee status from Redis cache (primarily for testing cleanup).
   */
  async clearUserStatus(id, isEmployee) {
    if (!id) return;
    const key = `auth_status:${isEmployee ? 'employee' : 'user'}:${id}`;
    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(key);
      }
    } catch (err) {
      // ignore
    }
  },

  /**
   * Mark user/employee status in Redis immediately (e.g., on deactivation, termination, or reactivation).
   */
  async setUserStatus(id, isEmployee, status) {
    if (!id) return;
    try {
      if (redisClient && redisClient.status === 'ready') {
        const key = `auth_status:${isEmployee ? 'employee' : 'user'}:${id}`;
        const ttl = status === 'active' ? STATUS_CACHE_TTL : TOMBSTONE_CACHE_TTL;
        await redisClient.setex(key, ttl, status);
        logger.info(`[AUTH-01] Updated cached status for ${isEmployee ? 'employee' : 'user'} ${id} to '${status}'.`);
      }
    } catch (err) {
      logger.warn(`[AUTH-01] Redis error setting user status for ${id}:`, err.message);
    }
  },

  /**
   * Get active status for user or employee. Checks Redis first, then DB fallback.
   */
  async getUserStatus(id, isEmployee, req = null) {
    if (!id) return 'inactive';
    const key = `auth_status:${isEmployee ? 'employee' : 'user'}:${id}`;
    
    // 1. Check Redis
    try {
      if (redisClient && redisClient.status === 'ready') {
        const cached = await redisClient.get(key);
        if (cached) return cached;
      }
    } catch (err) {
      logger.warn(`[AUTH-01] Redis error getting user status for ${id}:`, err.message);
    }

    // 2. Query MySQL fallback (shared per-request when req is provided)
    try {
      let status = 'inactive';
      if (isEmployee) {
        const emp = req
          ? await getRequestActor(req, id, true)
          : await Employee.findByPk(id, { attributes: ['id', 'status'] });
        status = emp && emp.status === 'active' ? 'active' : 'inactive';
      } else {
        const user = req
          ? await getRequestActor(req, id, false)
          : await User.findByPk(id, { attributes: ['id', 'active'] });
        status = user && user.active ? 'active' : 'inactive';
      }

      // Cache authoritative DB result in Redis
      if (redisClient && redisClient.status === 'ready') {
        const ttl = status === 'active' ? STATUS_CACHE_TTL : TOMBSTONE_CACHE_TTL;
        await redisClient.setex(key, ttl, status);
      }

      return status;
    } catch (dbErr) {
      logger.error(`[AUTH-01] DB error checking status for ${id}:`, dbErr.message);
      // Fail closed if DB check fails for safety
      return 'inactive';
    }
  },

  /**
   * Mark organization status in Redis (e.g. trialing, active, suspended, canceled).
   * Returns { synced: boolean } so callers can detect cache drift without throwing 500.
   */
  async setOrgStatus(orgId, status) {
    if (!orgId) return { synced: false };
    try {
      if (redisClient && redisClient.status === 'ready') {
        const key = `auth_status:org:${orgId}`;
        const ttl = status === 'active' || status === 'trialing' ? STATUS_CACHE_TTL : TOMBSTONE_CACHE_TTL;
        await redisClient.setex(key, ttl, status);
        logger.info(`[AUTH-01] Updated cached status for org ${orgId} to '${status}'.`);
        return { synced: true };
      }
      logger.error(`[AUTH-01][ALERT] Redis unavailable setting org status for ${orgId} to '${status}' (status=${redisClient?.status || 'missing'}).`);
      return { synced: false };
    } catch (err) {
      logger.error(`[AUTH-01][ALERT] Redis error setting org status for ${orgId} to '${status}':`, err.message);
      return { synced: false };
    }
  },

  /**
   * Internal resolver for organization status (Redis first, then DB fallback).
   * Fails closed to 'suspended' on missing organization or DB errors (never defaults to 'active').
   */
  async _resolveOrgStatus(orgId) {
    if (!orgId) return null;
    const key = `auth_status:org:${orgId}`;

    try {
      if (redisClient && redisClient.status === 'ready') {
        const cached = await redisClient.get(key);
        if (cached) return cached;
      }
    } catch (err) {
      logger.warn(`[AUTH-01] Redis error getting org status for ${orgId}:`, err.message);
    }

    try {
      let status = null;
      const entitlementService = require('./entitlementService');
      const entitlements = await entitlementService.getOrganizationEntitlements(orgId);
      if (entitlements?.subscription) {
        status = entitlementService.getEffectiveSubscriptionStatus(entitlements.subscription);
      } else {
        const org = await Organization.findByPk(orgId, { attributes: ['id', 'status'] });
        status = org?.status || null;
      }

      if (!status) {
        logger.error(`[AUTH-01][ALERT] Missing organization or status for org ${orgId}; failing closed to 'suspended'.`);
        return 'suspended';
      }

      try {
        if (redisClient && redisClient.status === 'ready') {
          const ttl = status === 'active' || status === 'trialing' ? STATUS_CACHE_TTL : TOMBSTONE_CACHE_TTL;
          await redisClient.setex(key, ttl, status);
        }
      } catch (cacheErr) {
        logger.warn(`[AUTH-01] Redis error caching resolved org status for ${orgId}:`, cacheErr.message);
      }

      return status;
    } catch (err) {
      logger.error(`[AUTH-01][ALERT] DB error getting organization status for ${orgId}; failing closed with STATUS_UNAVAILABLE:`, err.message);
      return 'unavailable';
    }
  },

  /**
   * Get organization status. Checks request-scoped cache when req is provided,
   * then Redis, then DB fallback.
   */
  async getOrgStatus(orgId, req = null) {
    if (!orgId) return null;
    if (req) {
      return getRequestOrgStatus(req, orgId, (targetOrgId) => this._resolveOrgStatus(targetOrgId));
    }
    return this._resolveOrgStatus(orgId);
  },

  /**
   * Get authoritative authorization version (epoch) for user or employee.
   * Checks Redis cache first, then DB fallback.
   */
  async getAuthzVersion(id, isEmployee, req = null) {
    if (!id) return 1;
    const key = `authz_version:${isEmployee ? 'employee' : 'user'}:${id}`;

    // 1. Check Redis cache
    try {
      if (redisClient && redisClient.status === 'ready') {
        const cached = await redisClient.get(key);
        if (cached !== null && cached !== undefined) {
          return Number(cached);
        }
      }
    } catch (err) {
      logger.warn(`[AUTHZ-EPOCH] Redis error getting authzVersion for ${id}:`, err.message);
    }

    // Check in-memory fallback cache (used when Redis is absent/down or in unit tests)
    if (inMemoryAuthzVersions.has(key)) {
      return inMemoryAuthzVersions.get(key);
    }

    // 2. Authoritative Database lookup (shared per-request when req is provided)
    try {
      let version = 1;
      if (isEmployee) {
        const emp = req
          ? await getRequestActor(req, id, true)
          : await Employee.findByPk(id, { attributes: ['id', 'authzVersion'] });
        if (emp && emp.authzVersion !== undefined && emp.authzVersion !== null) {
          version = Number(emp.authzVersion);
        }
      } else {
        const user = req
          ? await getRequestActor(req, id, false)
          : await User.findByPk(id, { attributes: ['id', 'authzVersion'] });
        if (user && user.authzVersion !== undefined && user.authzVersion !== null) {
          version = Number(user.authzVersion);
        }
      }

      // Store in memory
      inMemoryAuthzVersions.set(key, version);

      // Cache authoritative DB result in Redis
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(key, STATUS_CACHE_TTL, String(version));
      }

      return version;
    } catch (dbErr) {
      logger.error(`[AUTHZ-EPOCH] DB error checking authzVersion for ${id}:`, dbErr.message);
      throw dbErr;
    }
  },

  /**
   * Increment authoritative authzVersion in DB and invalidate/update cache.
   * Supports execution within an optional Sequelize transaction.
   */
  async incrementAuthzVersion(id, isEmployee, transaction = null) {
    if (!id) return 1;
    const key = `authz_version:${isEmployee ? 'employee' : 'user'}:${id}`;

    let updatedVersion = 1;
    if (isEmployee) {
      await Employee.increment('authzVersion', { by: 1, where: { id }, transaction });
      const emp = await Employee.findByPk(id, { attributes: ['authzVersion'], transaction });
      updatedVersion = emp ? Number(emp.authzVersion) : 1;
    } else {
      await User.increment('authzVersion', { by: 1, where: { id }, transaction });
      const user = await User.findByPk(id, { attributes: ['authzVersion'], transaction });
      updatedVersion = user ? Number(user.authzVersion) : 1;
    }

    const applyCacheUpdate = async () => {
      // Update in-memory fallback
      inMemoryAuthzVersions.set(key, updatedVersion);

      // Evict or update Redis cache
      try {
        if (redisClient && redisClient.status === 'ready') {
          await redisClient.setex(key, STATUS_CACHE_TTL, String(updatedVersion));
        }
      } catch (err) {
        logger.warn(`[AUTHZ-EPOCH] Redis error updating authzVersion for ${id}:`, err.message);
      }
    };

    if (transaction && typeof transaction.afterCommit === 'function') {
      transaction.afterCommit(applyCacheUpdate);
    } else {
      await applyCacheUpdate();
    }

    logger.info(`[AUTHZ-EPOCH] Incremented authzVersion for ${isEmployee ? 'employee' : 'user'} ${id} to ${updatedVersion}.`);
    return updatedVersion;
  },

  /**
   * Invalidate authzVersion in Redis and in-memory cache.
   */
  async invalidateAuthzVersionCache(id, isEmployee) {
    if (!id) return;
    const key = `authz_version:${isEmployee ? 'employee' : 'user'}:${id}`;
    inMemoryAuthzVersions.delete(key);
    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(key);
      }
    } catch (err) {
      logger.warn(`[AUTHZ-EPOCH] Redis error deleting authzVersion for ${id}:`, err.message);
    }
  },

  /**
   * Set authzVersion directly (primarily for testing and cache priming).
   */
  async setAuthzVersion(id, isEmployee, version) {
    if (!id) return;
    const key = `authz_version:${isEmployee ? 'employee' : 'user'}:${id}`;
    const verNum = Number(version);
    inMemoryAuthzVersions.set(key, verNum);
    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.setex(key, STATUS_CACHE_TTL, String(verNum));
      }
    } catch (err) {
      // ignore
    }
  },

  /**
   * Clear authzVersion from in-memory and Redis caches (primarily for testing cleanup).
   */
  async clearAuthzVersion(id, isEmployee) {
    if (!id) return;
    const key = `authz_version:${isEmployee ? 'employee' : 'user'}:${id}`;
    inMemoryAuthzVersions.delete(key);
    try {
      if (redisClient && redisClient.status === 'ready') {
        await redisClient.del(key);
      }
    } catch (err) {
      // ignore
    }
  }
};

module.exports = tokenRevocationService;
