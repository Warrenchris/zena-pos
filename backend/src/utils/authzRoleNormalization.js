'use strict';

const logger = require('./logger');
const permissionCache = require('../services/permissionCache');

/**
 * Permissions for which the frontend treats the server-supplied `user.permissions`
 * array as authoritative (both grants and revokes).
 *
 * Gradual rollout: ONLY the six customer-credit permissions are UI-authoritative.
 * Legacy operational permissions (create_sales, manage_settings, view_own_sales,
 * process_refunds) remain governed by static ROLE_PERMISSIONS in the UI until
 * existing org role rows are audited.
 */
const UI_AUTHORITATIVE_PERMISSIONS = Object.freeze([
  'credit.view',
  'credit.report.view',
  'credit.limit.manage',
  'credit.sale',
  'credit.repayment.collect',
  'credit.payment.allocate'
]);

/**
 * Canonical role-normalization function shared by authzContext / authorize.js,
 * GET /api/permissions/me, and authController (login / getProfile / switchShop).
 *
 * Maps (tokenRole, orgRole, rawRole) -> effective operational role.
 */
function resolveEffectiveRole({ tokenRole = null, orgRole = null, rawRole = null } = {}) {
  if (tokenRole === 'customer') {
    return 'customer';
  }
  if (orgRole === 'owner') {
    return 'admin';
  }
  if (orgRole === 'admin') {
    return 'org_admin';
  }
  if (orgRole === 'billing_admin') {
    return 'billing_admin';
  }
  if (orgRole === 'member') {
    const lowerRaw = String(rawRole || '').trim().toLowerCase();
    if (lowerRaw === 'manager') {
      return 'manager';
    }
    return 'cashier';
  }
  const lowerFallback = String(rawRole || tokenRole || '').trim().toLowerCase();
  if (lowerFallback === 'employee') {
    return 'cashier';
  }
  return lowerFallback;
}

/**
 * Canonical effective-permission resolver shared by authzContext and auth/permissions endpoints.
 * Uses permissionCache.getRolePermissions (Redis + DB) with static ROLE_PERMISSIONS fallback.
 */
async function resolveEffectivePermissions({
  effectiveRole,
  orgRole = null,
  organizationId = null,
  seedIfMissing = true
} = {}) {
  if (effectiveRole === 'super_admin' || effectiveRole === 'admin' || orgRole === 'owner') {
    return ['all'];
  }
  if (effectiveRole === 'billing_admin') {
    return ['view_invoices', 'manage_billing'];
  }

  let permissionList = [];
  try {
    permissionList = await permissionCache.getRolePermissions(effectiveRole, organizationId, { seedIfMissing });
  } catch (err) {
    logger.warn(`[AUTHZ] Error getting permissions for ${effectiveRole}:`, err.message);
  }

  if (!permissionList || permissionList.length === 0) {
    const { ROLE_PERMISSIONS } = require('../middleware/rolePermissions');
    permissionList = ROLE_PERMISSIONS[effectiveRole] || [];
  }

  return Array.isArray(permissionList) ? [...permissionList] : [];
}

module.exports = {
  UI_AUTHORITATIVE_PERMISSIONS,
  resolveEffectiveRole,
  resolveEffectivePermissions
};
