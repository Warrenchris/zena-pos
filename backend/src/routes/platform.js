'use strict';

const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const {
  Organization,
  Subscription,
  Plan,
  Shop,
  User,
  OrganizationMembership,
  SubscriptionInvoice,
  BillingNotificationLog,
  PlatformAuditLog,
  sequelize
} = require('../models');
const tokenRevocationService = require('../services/tokenRevocationService');
const entitlementService = require('../services/entitlementService');
const billingNotificationService = require('../services/billingNotificationService');
const getClientIp = require('../utils/getClientIp');
const {
  requirePlatformSuperAdmin,
  platformRateLimiter
} = require('../middleware/requirePlatformSuperAdmin');
const logger = require('../utils/logger');

// Apply distributed rate limiter and super-admin authentication
router.use(platformRateLimiter);
router.use(requirePlatformSuperAdmin);

/**
 * Clamps pagination parameters to safe boundaries.
 * Max limit is strictly enforced at 100 (ADD 2).
 */
function getPaginationParams(query) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const rawLimit = parseInt(query.limit, 10) || 20;
  const limit = Math.min(100, Math.max(1, rawLimit));
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

/**
 * GET /api/platform/overview
 * Platform-wide SaaS summary metrics for operators.
 */
router.get('/overview', async (req, res) => {
  try {
    const [
      totalOrgs,
      activeOrgs,
      trialingOrgs,
      pastDueOrgs,
      suspendedOrgs,
      canceledOrgs,
      totalShops,
      totalUsers,
      recentSignups
    ] = await Promise.all([
      Organization.count(),
      Organization.count({ where: { status: 'active' } }),
      Organization.count({ where: { status: { [Op.in]: ['trialing', 'trial'] } } }),
      Organization.count({ where: { status: 'past_due' } }),
      Organization.count({ where: { status: 'suspended' } }),
      Organization.count({ where: { status: 'canceled' } }),
      Shop.count(),
      User.count({ where: { role: { [Op.ne]: 'super_admin' } } }),
      Organization.count({
        where: {
          createdAt: {
            [Op.gte]: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
          }
        }
      })
    ]);

    // Subscriptions count by plan
    const subscriptions = await Subscription.findAll({
      where: { status: 'active' },
      include: [{ model: Plan, attributes: ['code', 'name', 'priceMonthly', 'currency'] }]
    });

    let estimatedMRR = 0;
    const planCounts = {};

    for (const sub of subscriptions) {
      const planCode = sub.Plan?.code || 'unknown';
      planCounts[planCode] = (planCounts[planCode] || 0) + 1;

      const monthlyPrice = Number(sub.Plan?.priceMonthly || 0);
      estimatedMRR += monthlyPrice;
    }

    // Invoices summary
    const paidInvoicesCount = await SubscriptionInvoice.count({ where: { status: 'paid' } });
    const paidInvoicesSum = await SubscriptionInvoice.sum('amount', { where: { status: 'paid' } }) || 0;

    res.json({
      organizations: {
        total: totalOrgs,
        active: activeOrgs,
        trialing: trialingOrgs,
        pastDue: pastDueOrgs,
        suspended: suspendedOrgs,
        canceled: canceledOrgs,
        recentSignups30d: recentSignups
      },
      infrastructure: {
        totalShops,
        totalUsers
      },
      revenue: {
        activePaidSubscriptions: subscriptions.length,
        estimatedMRR: Math.round(estimatedMRR * 100) / 100,
        currency: 'KES',
        paidInvoicesCount,
        totalRevenuePaid: Math.round(paidInvoicesSum * 100) / 100
      },
      planDistribution: planCounts
    });
  } catch (error) {
    logger.error('Error fetching platform overview:', error);
    res.status(500).json({ error: 'Failed to fetch platform overview' });
  }
});

/**
 * GET /api/platform/organizations
 * Paginated tenant list with search, status filtering, and plan details.
 * Max limit capped at 100 (ADD 2).
 */
router.get('/organizations', async (req, res) => {
  try {
    const { page, limit, offset } = getPaginationParams(req.query);
    const { status, plan: planFilter, search } = req.query;

    const orgWhere = {};
    if (status) {
      orgWhere.status = status;
    }
    if (search) {
      orgWhere[Op.or] = [
        { name: { [Op.like]: `%${search}%` } },
        { slug: { [Op.like]: `%${search}%` } }
      ];
    }

    const subInclude = {
      model: Subscription,
      required: false,
      include: [{ model: Plan, attributes: ['id', 'code', 'name', 'priceMonthly', 'currency'] }]
    };

    if (planFilter) {
      subInclude.required = true;
      subInclude.include[0].where = { code: planFilter };
    }

    const { count, rows } = await Organization.findAndCountAll({
      where: orgWhere,
      include: [
        subInclude,
        {
          model: Shop,
          attributes: ['id', 'name', 'active'],
          required: false
        },
        {
          model: OrganizationMembership,
          where: { orgRole: 'owner', status: 'active' },
          required: false,
          include: [{ model: User, attributes: ['id', 'name', 'email', 'emailVerifiedAt'] }]
        }
      ],
      distinct: true,
      order: [['createdAt', 'DESC']],
      limit,
      offset
    });

    const organizations = rows.map((org) => {
      const ownerMembership = org.OrganizationMemberships?.[0];
      const ownerUser = ownerMembership?.User;
      const sub = org.Subscription;

      return {
        id: org.id,
        name: org.name,
        slug: org.slug,
        status: org.status,
        currency: org.currency,
        deletedAt: org.deletedAt || null,
        createdAt: org.createdAt,
        shopCount: org.Shops?.length || 0,
        subscription: sub ? {
          id: sub.id,
          status: sub.status,
          billingCycle: sub.billingCycle,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          trialEndsAt: sub.trialEndsAt,
          plan: sub.Plan ? {
            id: sub.Plan.id,
            code: sub.Plan.code,
            name: sub.Plan.name,
            priceMonthly: sub.Plan.priceMonthly,
            currency: sub.Plan.currency
          } : null
        } : null,
        owner: ownerUser ? {
          id: ownerUser.id,
          name: ownerUser.name,
          email: ownerUser.email,
          emailVerified: Boolean(ownerUser.emailVerifiedAt)
        } : null
      };
    });

    res.json({
      organizations,
      pagination: {
        page,
        limit,
        total: count,
        totalPages: Math.ceil(count / limit)
      }
    });
  } catch (error) {
    logger.error('Error listing organizations for platform:', error);
    res.status(500).json({ error: 'Failed to list organizations' });
  }
});

/**
 * GET /api/platform/organizations/:id
 * Deep-dive profile of an individual tenant organization.
 */
router.get('/organizations/:id', async (req, res) => {
  try {
    const orgId = parseInt(req.params.id, 10);
    if (!orgId) {
      return res.status(400).json({ error: 'Valid organization ID required' });
    }

    const org = await Organization.findByPk(orgId, {
      include: [
        {
          model: Subscription,
          include: [{ model: Plan }]
        },
        {
          model: Shop,
          attributes: ['id', 'name', 'phone', 'address', 'active', 'createdAt']
        },
        {
          model: OrganizationMembership,
          where: { status: 'active' },
          required: false,
          include: [{ model: User, attributes: ['id', 'name', 'email', 'role', 'active', 'emailVerifiedAt', 'createdAt'] }]
        }
      ]
    });

    if (!org) {
      return res.status(404).json({ error: 'Organization not found' });
    }

    // Invoices and Notifications history
    const [recentInvoices, recentNotifications, memberCount, recentPaidInvoices] = await Promise.all([
      SubscriptionInvoice.findAll({
        where: { organizationId: orgId },
        include: [{ model: Plan, attributes: ['code', 'name'] }],
        order: [['createdAt', 'DESC']],
        limit: 10
      }),
      BillingNotificationLog.findAll({
        where: { organizationId: orgId },
        order: [['createdAt', 'DESC']],
        limit: 10
      }),
      OrganizationMembership.count({
        where: { organizationId: orgId, status: 'active' }
      }),
      SubscriptionInvoice.findAll({
        where: { organizationId: orgId, status: 'paid' },
        order: [['createdAt', 'DESC']],
        limit: 50
      })
    ]);

    const heldPaidInvoices = (recentPaidInvoices || [])
      .filter((inv) => {
        let meta = inv.metadata;
        if (typeof meta === 'string') {
          try {
            meta = JSON.parse(meta);
          } catch (_) {
            meta = null;
          }
        }
        return Boolean(meta && meta.heldByPlatform === true);
      })
      .map((inv) => ({
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        amount: inv.amount,
        currency: inv.currency,
        paidAt: inv.paidAt || inv.updatedAt,
        updatedAt: inv.updatedAt
      }));

    const plan = org.Subscription?.Plan;
    const quotaUsage = {
      shops: {
        current: org.Shops?.length || 0,
        limit: plan?.maxShops ?? 1
      },
      users: {
        current: memberCount,
        limit: plan?.maxUsers ?? 2
      }
    };

    res.json({
      organization: {
        id: org.id,
        name: org.name,
        slug: org.slug,
        status: org.status,
        currency: org.currency,
        deletedAt: org.deletedAt || null,
        createdAt: org.createdAt,
        updatedAt: org.updatedAt
      },
      subscription: org.Subscription ? {
        id: org.Subscription.id,
        status: org.Subscription.status,
        billingCycle: org.Subscription.billingCycle,
        manualHold: Boolean(org.Subscription.manualHold),
        currentPeriodStart: org.Subscription.currentPeriodStart,
        currentPeriodEnd: org.Subscription.currentPeriodEnd,
        trialEndsAt: org.Subscription.trialEndsAt,
        cancelAtPeriodEnd: org.Subscription.cancelAtPeriodEnd,
        lastPaymentMethod: org.Subscription.lastPaymentMethod,
        lastPaymentDate: org.Subscription.lastPaymentDate,
        plan: plan ? {
          id: plan.id,
          code: plan.code,
          name: plan.name,
          priceMonthly: plan.priceMonthly,
          currency: plan.currency,
          maxShops: plan.maxShops,
          maxUsers: plan.maxUsers,
          features: plan.features
        } : null
      } : null,
      quotaUsage,
      shops: org.Shops || [],
      members: (org.OrganizationMemberships || []).map((m) => ({
        membershipId: m.id,
        orgRole: m.orgRole,
        status: m.status,
        user: m.User ? {
          id: m.User.id,
          name: m.User.name,
          email: m.User.email,
          role: m.User.role,
          active: m.User.active,
          emailVerified: Boolean(m.User.emailVerifiedAt)
        } : null
      })),
      recentInvoices,
      heldPaidInvoices,
      recentNotifications
    });
  } catch (error) {
    logger.error(`Error fetching organization ${req.params.id} for platform:`, error);
    res.status(500).json({ error: 'Failed to fetch organization details' });
  }
});

/**
 * GET /api/platform/plans
 * List of subscription plans and their active subscriber counts.
 */
router.get('/plans', async (req, res) => {
  try {
    const plans = await Plan.findAll({
      order: [['priceMonthly', 'ASC']]
    });

    const planStats = await Promise.all(
      plans.map(async (plan) => {
        const activeSubscribers = await Subscription.count({
          where: {
            planId: plan.id,
            status: { [Op.in]: ['active', 'trialing'] }
          }
        });
        return {
          id: plan.id,
          name: plan.name,
          code: plan.code,
          priceMonthly: plan.priceMonthly,
          currency: plan.currency,
          maxShops: plan.maxShops,
          maxUsers: plan.maxUsers,
          features: plan.features,
          isActive: plan.isActive,
          activeSubscribers
        };
      })
    );

    res.json({ plans: planStats });
  } catch (error) {
    logger.error('Error fetching plans for platform:', error);
    res.status(500).json({ error: 'Failed to fetch plans' });
  }
});

/**
 * GET /api/platform/invoices
 * Platform-wide invoice log across all organizations.
 * Max limit capped at 100 (ADD 2).
 */
router.get('/invoices', async (req, res) => {
  try {
    const { page, limit, offset } = getPaginationParams(req.query);
    const { status, paymentChannel, search } = req.query;

    const where = {};
    if (status) where.status = status;
    if (paymentChannel) where.paymentChannel = paymentChannel;
    if (search) {
      where[Op.or] = [
        { invoiceNumber: { [Op.like]: `%${search}%` } },
        { paymentReference: { [Op.like]: `%${search}%` } }
      ];
    }

    const { count, rows } = await SubscriptionInvoice.findAndCountAll({
      where,
      include: [
        { model: Organization, attributes: ['id', 'name', 'slug'] },
        { model: Plan, attributes: ['id', 'code', 'name'] }
      ],
      order: [['createdAt', 'DESC']],
      limit,
      offset
    });

    res.json({
      invoices: rows,
      pagination: {
        page,
        limit,
        total: count,
        totalPages: Math.ceil(count / limit)
      }
    });
  } catch (error) {
    logger.error('Error fetching invoices for platform:', error);
    res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

/**
 * GET /api/platform/notifications
 * Audit log of billing notification dispatches across organizations.
 * Max limit capped at 100 (ADD 2).
 */
router.get('/notifications', async (req, res) => {
  try {
    const { page, limit, offset } = getPaginationParams(req.query);
    const { eventType, status, organizationId } = req.query;

    const where = {};
    if (eventType) where.eventType = eventType;
    if (status) where.status = status;
    if (organizationId) where.organizationId = parseInt(organizationId, 10);

    const { count, rows } = await BillingNotificationLog.findAndCountAll({
      where,
      include: [
        { model: Organization, attributes: ['id', 'name', 'slug'] }
      ],
      order: [['createdAt', 'DESC']],
      limit,
      offset
    });

    res.json({
      notifications: rows,
      pagination: {
        page,
        limit,
        total: count,
        totalPages: Math.ceil(count / limit)
      }
    });
  } catch (error) {
    logger.error('Error fetching notification logs for platform:', error);
    res.status(500).json({ error: 'Failed to fetch notification logs' });
  }
});


/**
 * Validates lifecycle transition reason: required, min 10 chars, max 500.
 */
function validateLifecycleReason(reason) {
  if (!reason || typeof reason !== 'string') {
    return 'Reason is required and must be a text string.';
  }
  const trimmed = reason.trim();
  if (trimmed.length < 10) {
    return 'Reason must be at least 10 characters long.';
  }
  if (trimmed.length > 500) {
    return 'Reason must not exceed 500 characters.';
  }
  return null;
}

/**
 * Syncs organization status and invalidates entitlements in Redis with one retry.
 * Never throws so callers can report cacheSynced + warning without returning 500.
 */
async function syncOrgLifecycleCaches(orgId, targetStatus) {
  let statusSynced = false;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await tokenRevocationService.setOrgStatus(orgId, targetStatus);
      if (res && res.synced) {
        statusSynced = true;
        break;
      }
    } catch (err) {
      logger.error(`[PLATFORM-LIFECYCLE][ALERT] Attempt ${attempt} failed updating cached status for org ${orgId} (${targetStatus}):`, err);
    }
  }

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await entitlementService.invalidateOrgEntitlements(orgId);
      break;
    } catch (err) {
      logger.error(`[PLATFORM-LIFECYCLE][ALERT] Attempt ${attempt} failed invalidating entitlements for org ${orgId}:`, err);
    }
  }

  return {
    cacheSynced: statusSynced,
    ...(statusSynced ? {} : {
      warning: 'Organization state updated in database, but Redis cache synchronization failed. Retry with refreshCache: true once Redis recovers.'
    })
  };
}

/**
 * POST /api/platform/organizations/:id/suspend
 * Suspends an organization and its subscription with a manual hold.
 */
router.post('/organizations/:id/suspend', async (req, res) => {
  const reasonError = validateLifecycleReason(req.body?.reason);
  if (reasonError) {
    return res.status(400).json({ error: reasonError });
  }

  const orgId = parseInt(req.params.id, 10);
  if (isNaN(orgId)) {
    return res.status(400).json({ error: 'Valid organization ID required' });
  }

  const t = await sequelize.transaction();
  let org = null;
  let sub = null;
  let auditRow = null;

  try {
    org = await Organization.findByPk(orgId, {
      include: [{ model: Subscription, include: [{ model: Plan }] }],
      transaction: t,
      lock: t.LOCK.UPDATE
    });

    if (!org) {
      await t.rollback();
      return res.status(404).json({ error: 'Organization not found' });
    }

    if (org.deletedAt) {
      await t.rollback();
      return res.status(409).json({ error: 'Cannot modify lifecycle of a closed or deleted organization.' });
    }

    sub = org.Subscription;

    if (org.status === 'suspended' && sub?.manualHold === true) {
      await t.rollback();
      return res.status(409).json({ error: 'Organization is already suspended under manual hold.' });
    }
    if (org.status === 'canceled') {
      await t.rollback();
      return res.status(409).json({ error: 'Cannot suspend an organization that is canceled/deactivated. Reactivate first.' });
    }

    const fromStatus = org.status;
    const fromSubStatus = sub?.status || null;
    const fromManualHold = sub?.manualHold || false;

    await org.update({ status: 'suspended' }, { transaction: t });

    if (sub) {
      await sub.update({ status: 'suspended', manualHold: true }, { transaction: t });
    }

    auditRow = await PlatformAuditLog.create({
      actorUserId: req.user.id,
      organizationId: org.id,
      action: 'ORGANIZATION_SUSPENDED',
      fromStatus,
      toStatus: 'suspended',
      reason: req.body.reason.trim(),
      ip: getClientIp(req),
      metadata: {
        fromSubscriptionStatus: fromSubStatus,
        toSubscriptionStatus: 'suspended',
        fromManualHold,
        toManualHold: true
      }
    }, { transaction: t });

    await t.commit();
  } catch (err) {
    if (t && !t.finished) {
      await t.rollback();
    }
    logger.error('Error suspending organization ' + orgId + ':', err);
    return res.status(500).json({ error: 'Failed to suspend organization' });
  }

  const { cacheSynced, warning } = await syncOrgLifecycleCaches(org.id, 'suspended');

  return res.status(200).json({
    message: 'Organization suspended successfully.',
    cacheSynced,
    ...(warning ? { warning } : {}),
    organization: {
      id: org.id,
      name: org.name,
      status: 'suspended'
    },
    subscription: sub ? {
      id: sub.id,
      status: 'suspended',
      manualHold: true
    } : null,
    auditLog: auditRow
  });
});

/**
 * POST /api/platform/organizations/:id/deactivate
 * Deactivates an organization and its subscription with a manual hold.
 */
router.post('/organizations/:id/deactivate', async (req, res) => {
  const reasonError = validateLifecycleReason(req.body?.reason);
  if (reasonError) {
    return res.status(400).json({ error: reasonError });
  }

  const orgId = parseInt(req.params.id, 10);
  if (isNaN(orgId)) {
    return res.status(400).json({ error: 'Valid organization ID required' });
  }

  const t = await sequelize.transaction();
  let org = null;
  let sub = null;
  let auditRow = null;

  try {
    org = await Organization.findByPk(orgId, {
      include: [{ model: Subscription, include: [{ model: Plan }] }],
      transaction: t,
      lock: t.LOCK.UPDATE
    });

    if (!org) {
      await t.rollback();
      return res.status(404).json({ error: 'Organization not found' });
    }

    if (org.deletedAt) {
      await t.rollback();
      return res.status(409).json({ error: 'Cannot modify lifecycle of a closed or deleted organization.' });
    }

    sub = org.Subscription;

    if (org.status === 'canceled' && sub?.manualHold === true) {
      await t.rollback();
      return res.status(409).json({ error: 'Organization is already deactivated under manual hold.' });
    }

    const fromStatus = org.status;
    const fromSubStatus = sub?.status || null;
    const fromManualHold = sub?.manualHold || false;

    await org.update({ status: 'canceled' }, { transaction: t });

    if (sub) {
      await sub.update({ status: 'canceled', manualHold: true }, { transaction: t });
    }

    auditRow = await PlatformAuditLog.create({
      actorUserId: req.user.id,
      organizationId: org.id,
      action: 'ORGANIZATION_DEACTIVATED',
      fromStatus,
      toStatus: 'canceled',
      reason: req.body.reason.trim(),
      ip: getClientIp(req),
      metadata: {
        fromSubscriptionStatus: fromSubStatus,
        toSubscriptionStatus: 'canceled',
        fromManualHold,
        toManualHold: true
      }
    }, { transaction: t });

    await t.commit();
  } catch (err) {
    if (t && !t.finished) {
      await t.rollback();
    }
    logger.error('Error deactivating organization ' + orgId + ':', err);
    return res.status(500).json({ error: 'Failed to deactivate organization' });
  }

  const { cacheSynced, warning } = await syncOrgLifecycleCaches(org.id, 'canceled');

  return res.status(200).json({
    message: 'Organization deactivated successfully.',
    cacheSynced,
    ...(warning ? { warning } : {}),
    organization: {
      id: org.id,
      name: org.name,
      status: 'canceled'
    },
    subscription: sub ? {
      id: sub.id,
      status: 'canceled',
      manualHold: true
    } : null,
    auditLog: auditRow
  });
});

/**
 * POST /api/platform/organizations/:id/reactivate
 * Reactivates an organization and releases manual hold.
 */
router.post('/organizations/:id/reactivate', async (req, res) => {
  const reasonError = validateLifecycleReason(req.body?.reason);
  if (reasonError) {
    return res.status(400).json({ error: reasonError });
  }

  const orgId = parseInt(req.params.id, 10);
  if (isNaN(orgId)) {
    return res.status(400).json({ error: 'Valid organization ID required' });
  }

  const t = await sequelize.transaction();
  let org = null;
  let sub = null;
  let auditRow = null;
  let newPeriodEndToSet = null;

  try {
    org = await Organization.findByPk(orgId, {
      include: [{ model: Subscription, include: [{ model: Plan }] }],
      transaction: t,
      lock: t.LOCK.UPDATE
    });

    if (!org) {
      await t.rollback();
      return res.status(404).json({ error: 'Organization not found' });
    }

    if (org.deletedAt) {
      await t.rollback();
      return res.status(409).json({ error: 'Cannot modify lifecycle of a closed or deleted organization.' });
    }

    sub = org.Subscription;

    if (org.status === 'active' && sub?.status === 'active' && sub?.manualHold === false) {
      await t.rollback();
      if (req.body?.refreshCache === true) {
        const { cacheSynced, warning } = await syncOrgLifecycleCaches(org.id, 'active');
        return res.status(200).json({
          message: 'Organization is already active; caches refreshed from database.',
          alreadyActive: true,
          cacheSynced,
          ...(warning ? { warning } : {}),
          organization: {
            id: org.id,
            name: org.name,
            status: 'active'
          },
          subscription: sub ? {
            id: sub.id,
            status: sub.status,
            manualHold: sub.manualHold,
            currentPeriodEnd: sub.currentPeriodEnd
          } : null
        });
      }
      return res.status(409).json({ error: 'Organization is already active and not on hold.' });
    }

    const now = new Date();
    const isGrandfathered = sub?.Plan?.code === 'grandfathered';
    const isPeriodLapsed = sub?.currentPeriodEnd && new Date(sub.currentPeriodEnd) <= now;

    if (!isGrandfathered && isPeriodLapsed) {
      if (!req.body?.newPeriodEnd) {
        await t.rollback();
        return res.status(400).json({ error: 'newPeriodEnd is required because the current subscription period has lapsed.' });
      }

      const parsedDate = new Date(req.body.newPeriodEnd);
      if (isNaN(parsedDate.getTime()) || parsedDate <= now) {
        await t.rollback();
        return res.status(400).json({ error: 'newPeriodEnd must be a valid future date.' });
      }

      const maxAllowedDate = new Date(now.getTime() + 400 * 24 * 60 * 60 * 1000);
      if (parsedDate > maxAllowedDate) {
        await t.rollback();
        return res.status(400).json({ error: 'newPeriodEnd cannot exceed 400 days in the future.' });
      }

      newPeriodEndToSet = parsedDate;
    }

    const fromStatus = org.status;
    const fromSubStatus = sub?.status || null;
    const fromManualHold = sub?.manualHold || false;

    await org.update({ status: 'active' }, { transaction: t });

    if (sub) {
      const subUpdates = { status: 'active', manualHold: false };
      if (newPeriodEndToSet) {
        subUpdates.currentPeriodEnd = newPeriodEndToSet;
      }
      await sub.update(subUpdates, { transaction: t });
    }

    auditRow = await PlatformAuditLog.create({
      actorUserId: req.user.id,
      organizationId: org.id,
      action: 'ORGANIZATION_REACTIVATED',
      fromStatus,
      toStatus: 'active',
      reason: req.body.reason.trim(),
      ip: getClientIp(req),
      metadata: {
        fromSubscriptionStatus: fromSubStatus,
        toSubscriptionStatus: 'active',
        fromManualHold,
        toManualHold: false,
        ...(newPeriodEndToSet ? { newPeriodEnd: newPeriodEndToSet.toISOString() } : {})
      }
    }, { transaction: t });

    await t.commit();
  } catch (err) {
    if (t && !t.finished) {
      await t.rollback();
    }
    logger.error('Error reactivating organization ' + orgId + ':', err);
    return res.status(500).json({ error: 'Failed to reactivate organization' });
  }

  const { cacheSynced, warning } = await syncOrgLifecycleCaches(org.id, 'active');

  try {
    billingNotificationService.notifyAccountReactivated({
      organizationId: org.id,
      subscription: sub
    }).catch(notifErr => logger.error('Failed to send reactivation notification for org ' + org.id + ':', notifErr));
  } catch (notifErr) {
    logger.error('Failed to invoke reactivation notification for org ' + org.id + ':', notifErr);
  }

  return res.status(200).json({
    message: 'Organization reactivated successfully.',
    cacheSynced,
    ...(warning ? { warning } : {}),
    organization: {
      id: org.id,
      name: org.name,
      status: 'active'
    },
    subscription: sub ? {
      id: sub.id,
      status: 'active',
      manualHold: false,
      currentPeriodEnd: sub.currentPeriodEnd
    } : null,
    auditLog: auditRow
  });
});

/**
 * GET /api/platform/organizations/:id/audit
 * Paginated platform audit logs for an organization. Limit capped at 100.
 */
router.get('/organizations/:id/audit', async (req, res) => {
  const orgId = parseInt(req.params.id, 10);
  if (isNaN(orgId)) {
    return res.status(400).json({ error: 'Valid organization ID required' });
  }

  try {
    const org = await Organization.findByPk(orgId, { attributes: ['id', 'name', 'slug'] });
    if (!org) {
      return res.status(404).json({ error: 'Organization not found' });
    }

    const { page, limit, offset } = getPaginationParams(req.query);

    const { count, rows } = await PlatformAuditLog.findAndCountAll({
      where: { organizationId: orgId },
      include: [
        { model: User, as: 'actor', attributes: ['id', 'name', 'email', 'role'] }
      ],
      order: [['createdAt', 'DESC']],
      limit,
      offset
    });

    return res.json({
      organization: org,
      auditLogs: rows,
      pagination: {
        page,
        limit,
        total: count,
        totalPages: Math.ceil(count / limit)
      }
    });
  } catch (error) {
    logger.error('Error fetching audit logs for organization ' + orgId + ':', error);
    return res.status(500).json({ error: 'Failed to fetch platform audit logs' });
  }
});

const appUpdateController = require('../controllers/appUpdateController');
router.get('/app-updates/manifest', appUpdateController.getAdminManifest);
router.post('/app-updates/manifest', appUpdateController.publishAdminManifest);

module.exports = router;

