'use strict';

const { Shop } = require('../models');

class TenantScopeError extends Error {
  constructor(message = 'Tenant context required.', statusCode = 403, code = 'TENANT_CONTEXT_REQUIRED') {
    super(message);
    this.name = 'TenantScopeError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Resolves canonical tenant scope (organizationId, shopId) from request context.
 * Prefers req.authz, then req.organizationId / req.shopId, then req.user.
 * Hydrates organizationId from Shop when only shopId is present.
 */
async function resolveTenantScope(req) {
  let organizationId =
    req.authz?.tenant?.organizationId ??
    req.organizationId ??
    req.user?.organizationId ??
    null;

  const shopId =
    req.authz?.scope?.activeShopId ??
    req.shopId ??
    req.user?.shopId ??
    null;

  if (!organizationId && shopId) {
    const shop = await Shop.findByPk(shopId, { attributes: ['organizationId'] });
    organizationId = shop?.organizationId || null;
  }

  return {
    organizationId: organizationId || null,
    shopId: shopId || null
  };
}

/**
 * Fails closed with 403 TENANT_CONTEXT_REQUIRED if neither organizationId
 * nor shopId is present.
 */
function assertTenantScope(scope) {
  if (!scope || (!scope.organizationId && !scope.shopId)) {
    throw new TenantScopeError('Tenant context required.', 403, 'TENANT_CONTEXT_REQUIRED');
  }
  return scope;
}

/**
 * Resolves tenant scope and sends 403 TENANT_CONTEXT_REQUIRED if missing.
 * Returns { organizationId, shopId } on success, or null if response was sent.
 */
async function requireTenantScope(req, res) {
  const scope = await resolveTenantScope(req);
  if (!scope.organizationId && !scope.shopId) {
    res.status(403).json({
      error: 'Tenant context required.',
      code: 'TENANT_CONTEXT_REQUIRED'
    });
    return null;
  }
  return scope;
}

/**
 * Builds a Sequelize `where` clause guaranteed to include tenant scoping.
 * Throws TenantScopeError (403 TENANT_CONTEXT_REQUIRED) if both ids are absent.
 *
 * @param {{ organizationId?: number|null, shopId?: number|null }} scope
 * @param {Object} baseWhere
 * @param {{ mode?: 'both' | 'orgOrShop' }} options
 */
function buildTenantWhere(scope, baseWhere = {}, options = {}) {
  assertTenantScope(scope);
  const mode = options.mode || 'orgOrShop';
  const where = { ...baseWhere };

  if (mode === 'both') {
    if (scope.organizationId) where.organizationId = scope.organizationId;
    if (scope.shopId) where.shopId = scope.shopId;
  } else {
    if (scope.organizationId) {
      where.organizationId = scope.organizationId;
    } else if (scope.shopId) {
      where.shopId = scope.shopId;
    }
  }

  return where;
}

module.exports = {
  TenantScopeError,
  resolveTenantScope,
  assertTenantScope,
  requireTenantScope,
  buildTenantWhere
};
