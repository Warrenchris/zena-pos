const jwt = require('jsonwebtoken');
const { validationResult } = require('express-validator');
const fs = require('fs');
const path = require('path');
const User = require('../models/User');
const Employee = require('../models/Employee');
const emailService = require('../services/emailService');

// Helper to retrieve private key dynamically
const getPrivateKey = () => (process.env.JWT_PRIVATE_KEY || '').replace(/\\n/g, '\n');
const crypto = require('crypto');
const { getFrontendUrl } = require('../utils/frontendUrl');
const Shop = require('../models/Shop');
const { sequelize, Organization, OrganizationMembership, ShopAccess, Subscription, Plan } = require('../models');
const { buildAuthPayload, resolveAuthRole } = require('../utils/serializeAuthResponse');
const {
  UI_AUTHORITATIVE_PERMISSIONS,
  resolveEffectiveRole,
  resolveEffectivePermissions
} = require('../utils/authzRoleNormalization');
const logger = require('../utils/logger');

async function resolveAuthPermissionsSafe({ isEmployee = false, tokenRole, orgRole, rawRole, organizationId }) {
  try {
    if (tokenRole === 'super_admin' && !isEmployee) {
      return {
        permissions: ['all'],
        managedPermissions: [...UI_AUTHORITATIVE_PERMISSIONS]
      };
    }
    const effectiveRole = resolveEffectiveRole({
      tokenRole,
      orgRole,
      rawRole: rawRole || 'cashier'
    });
    const permissions = await resolveEffectivePermissions({
      effectiveRole,
      orgRole,
      organizationId,
      seedIfMissing: false
    });
    return {
      permissions,
      managedPermissions: [...UI_AUTHORITATIVE_PERMISSIONS]
    };
  } catch (err) {
    logger.warn('Failed to hydrate effective permissions for auth response:', err.message);
    return { permissions: null, managedPermissions: null };
  }
}
const tokenRevocationService = require('../services/tokenRevocationService');
const { isIntegerId } = require('../utils/idKind');
const getClientIp = require('../utils/getClientIp');
const { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } = require('../constants/legal');

class PlanNotFoundError extends Error {
  constructor(planCode = 'growth') {
    super(`Subscription plan '${planCode}' not found`);
    this.name = 'PlanNotFoundError';
    this.planCode = planCode;
  }
}

class UserAlreadyExistsError extends Error {
  constructor(message = 'User already exists') {
    super(message);
    this.name = 'UserAlreadyExistsError';
  }
}

exports.PlanNotFoundError = PlanNotFoundError;
exports.UserAlreadyExistsError = UserAlreadyExistsError;

exports.register = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { name, email, password, shop } = req.body;
    const normalizedEmail = String(email || '').trim().toLowerCase();

    // Atomic transaction: existence checks, Organization, Shop, User, OrganizationMembership, and Subscription
    const { user, createdShop, createdOrg } = await sequelize.transaction(async (t) => {
      const userExists = await User.findOne({ where: { email: normalizedEmail }, transaction: t });
      const empExists = await Employee.findOne({ where: { email: normalizedEmail }, transaction: t });
      if (userExists || empExists) {
        throw new UserAlreadyExistsError();
      }

      let createdOrg = null;
      let newShop = null;

      if (shop?.name) {
        const cleanName = (shop.name || 'org')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'org';
        const slug = `${cleanName}-${Date.now()}`;

        createdOrg = await Organization.create({
          name: shop.name,
          slug,
          status: 'trialing',
          currency: 'KES'
        }, { transaction: t });

        newShop = await Shop.create({
          name: shop.name,
          address: shop.address || null,
          phone: shop.phone || null,
          organizationId: createdOrg.id
        }, { transaction: t });
      }

      const consentDate = new Date();
      const consentIp = getClientIp(req);
      const consentUserAgent = (req.headers['user-agent'] || '').slice(0, 255) || null;

      // AUT-01: Initial self-registered tenant creator is authoritatively 'admin'
      const createdUser = await User.create({
        name,
        email: normalizedEmail,
        password,
        role: 'admin',
        shopId: newShop?.id,
        emailVerifiedAt: null,
        acceptedTermsAt: consentDate,
        termsVersion: CURRENT_TERMS_VERSION,
        acceptedPrivacyAt: consentDate,
        privacyVersion: CURRENT_PRIVACY_VERSION,
        consentIp,
        consentUserAgent
      }, { transaction: t });

      if (createdOrg) {
        await OrganizationMembership.create({
          organizationId: createdOrg.id,
          userId: createdUser.id,
          orgRole: 'owner',
          status: 'active'
        }, { transaction: t });

        // Phase 6c: Provision 14-day trial on Growth plan
        const growthPlan = await Plan.findOne({
          where: { code: 'growth' },
          transaction: t
        });

        if (!growthPlan) {
          throw new PlanNotFoundError('growth');
        }

        const now = new Date();
        const trialEndsAt = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);

        await Subscription.create({
          organizationId: createdOrg.id,
          planId: growthPlan.id,
          status: 'trialing',
          billingCycle: 'monthly',
          currentPeriodStart: now,
          currentPeriodEnd: trialEndsAt,
          trialEndsAt: trialEndsAt,
          cancelAtPeriodEnd: false
        }, { transaction: t });
      }

      return { user: createdUser, createdShop: newShop, createdOrg };
    });

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const sentAt = new Date();

    try {
      await user.update({
        emailVerificationTokenHash: tokenHash,
        emailVerificationExpiresAt: expiresAt,
        emailVerificationSentAt: sentAt
      });

      const frontendUrl = getFrontendUrl();
      const verificationUrl = `${frontendUrl}/verify-email?token=${rawToken}`;

      emailService.sendVerificationEmail({ to: user.email, verificationUrl })
        .catch((emailErr) => {
          logger.error('Failed to send verification email on register:', emailErr.message);
        });
    } catch (err) {
      logger.error('Failed to save email verification token on register:', err.message);
    }

    const jti = crypto.randomUUID();
    const token = jwt.sign(
      { 
        id: user.id, 
        role: user.role, 
        shopId: createdShop?.id,
        organizationId: createdOrg?.id || createdShop?.organizationId || null,
        isEmployee: false,
        orgRole: createdOrg ? 'owner' : null,
        authzVersion: user.authzVersion || 1,
        jti
      },
      getPrivateKey(),
      { 
        algorithm: 'RS256',
        expiresIn: process.env.JWT_EXPIRES_IN || '2h'
      }
    );

    const authPayload = buildAuthPayload({
      user,
      shop: createdShop,
      orgRole: createdOrg ? 'owner' : null,
      organizationId: createdOrg?.id || createdShop?.organizationId || null
    });

    res.status(201).json({
      ...authPayload,
      token
    });
  } catch (error) {
    if (error instanceof UserAlreadyExistsError || error.name === 'UserAlreadyExistsError') {
      return res.status(400).json({ error: 'User already exists' });
    }

    if (error instanceof PlanNotFoundError || error.name === 'PlanNotFoundError') {
      logger.error(`Registration error: plan '${error.planCode || 'growth'}' not found`, {
        planCode: error.planCode || 'growth'
      });
      return res.status(503).json({ error: 'Registration is temporarily unavailable.' });
    }

    const isUniqueConstraint = error.name === 'SequelizeUniqueConstraintError' || error.name === 'UniqueConstraintError';
    const hasEmailField = Boolean(
      (error.fields && (
        error.fields.email !== undefined ||
        error.fields['Users.email'] !== undefined ||
        error.fields['users.email'] !== undefined ||
        (Array.isArray(error.fields) && (error.fields.includes('email') || error.fields.includes('Users.email') || error.fields.includes('users.email')))
      )) ||
      (Array.isArray(error.errors) && error.errors.some(e => e.path === 'email' || e.path === 'Users.email' || e.path === 'users.email')) ||
      (error.parent && error.parent.code === 'ER_DUP_ENTRY' && /email/i.test(error.parent.sqlMessage || ''))
    );

    if (isUniqueConstraint && hasEmailField) {
      return res.status(400).json({ error: 'User already exists' });
    }

    logger.error('Registration error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.login = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    // First try to find a user
    let user = await User.findOne({ where: { email }, include: [{ model: Shop, attributes: ['id', 'name', 'address', 'phone', 'organizationId', 'kraPin'] }] });
    let isEmployee = false;
    
    // If no user found, try to find an employee
    if (!user) {
      const employee = await Employee.findOne({ where: { email }, include: [{ model: Shop, attributes: ['id', 'name', 'address', 'phone', 'organizationId', 'kraPin'] }] });
      if (employee) {
        const isValidPassword = await employee.validatePassword(password);
        if (isValidPassword && employee.status === 'active') {
          isEmployee = true;
          user = {
            id: employee.id,
            name: `${employee.firstName} ${employee.lastName}`,
            email: employee.email,
            role: resolveAuthRole(employee.position),
            position: employee.position,
            shopId: employee.shopId,
            Shop: employee.Shop,
            isEmployee: true
          };
        }
      }
    }

    // If neither user nor valid employee found
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // For regular users, validate password and status
    if (!isEmployee) {
      const isValidPassword = await user.validatePassword(password);
      if (!isValidPassword) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }

      if (!user.active) {
        return res.status(401).json({ error: 'Account is deactivated' });
      }
    }

      try {
        const jti = crypto.randomUUID();
        const cutoff = await tokenRevocationService.getUserTokenCutoff(user.id, !!user.isEmployee);
        const nowSec = Math.floor(Date.now() / 1000);
        const iat = cutoff !== null ? Math.max(nowSec, cutoff + 1) : nowSec;

    // Resolve orgRole BEFORE minting the JWT so the role claim is authoritative.
    // Membership invariant: platform super_admin never carries orgRole,
    // organizationId, or shopId in either JWT claims or auth responses.
    const isSuperAdmin = !isEmployee && user.role === 'super_admin';
    let orgRole = null;
    let subscriptionStatus = null;
    const orgId = isSuperAdmin ? null : (user.Shop?.organizationId || null);
    if (!isSuperAdmin) {
      const membershipWhere = {
        status: 'active',
        ...(isEmployee ? { employeeId: user.id } : { userId: user.id })
      };
      if (orgId) {
        membershipWhere.organizationId = orgId;
      }
      const membership = await OrganizationMembership.findOne({ where: membershipWhere });
      orgRole = membership?.orgRole || (isEmployee ? 'member' : null);
    }

    // Re-resolve employee role with orgRole context so org_admin is reflected
    // in both JWT claim and API response. Non-employees keep User.role as-is.
    const resolvedRole = isEmployee
      ? resolveAuthRole(user.position || user.role, orgRole)
      : user.role;

        const jwtPayload = {
          id: user.id,
          role: resolvedRole,
          shopId: isSuperAdmin ? null : user.shopId,
          organizationId: orgId || null,
          isEmployee: !!user.isEmployee,
          ...(isSuperAdmin ? {} : { orgRole }),
          authzVersion: user.authzVersion || 1,
          jti,
          iat
        };

        const token = jwt.sign(
          jwtPayload,
          getPrivateKey(),
          {
            algorithm: 'RS256',
            expiresIn: process.env.JWT_EXPIRES_IN || '2h'
          }
        );

    // Resolve authoritative subscription status if organization exists
    if (orgId) {
      try {
        const entitlementService = require('../services/entitlementService');
        const entitlements = await entitlementService.getOrganizationEntitlements(orgId);
        if (entitlements?.subscription) {
          subscriptionStatus = entitlementService.getEffectiveSubscriptionStatus(entitlements.subscription);
          if (subscriptionStatus === 'suspended' || subscriptionStatus === 'canceled') {
            // Block non-owner/non-admin employees from operational login
            if (orgRole !== 'owner' && user.role !== 'admin') {
              return res.status(403).json({
                error: 'Organization subscription is suspended. Contact the organization owner for renewal.',
                code: 'ORGANIZATION_SUSPENDED',
                isSuspended: true
              });
            }
          }
        }
      } catch (subErr) {
        logger.warn('Failed to evaluate subscription status on login:', subErr.message);
      }
    }

    const { permissions, managedPermissions } = await resolveAuthPermissionsSafe({
      isEmployee,
      tokenRole: resolvedRole,
      orgRole,
      rawRole: isEmployee ? (user.position || user.role) : user.role,
      organizationId: orgId
    });

    const authPayload = buildAuthPayload({
      user: isEmployee ? null : user,
      employee: isEmployee ? user : null,
      shop: isSuperAdmin ? null : user.Shop,
      orgRole: isSuperAdmin ? null : orgRole,
      organizationId: orgId,
      subscriptionStatus,
      permissions,
      managedPermissions
    });

    res.json({
      ...authPayload,
      token
    });
      } catch (error) {
        logger.error('JWT signing error:', error);
        return res.status(500).json({ error: 'Authentication service error' });
      }
  } catch (error) {
    logger.error('Login error:', error);
    res.status(500).json({ error: 'Server error', details: error.message });
  }
};

// Request password reset - in dev we simply log the token
exports.forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;

    // B1: Look up User first (unchanged path).
    let account = await User.findOne({ where: { email } });
    let isEmployee = false;

    if (!account) {
      // B1: Fall back to Employee lookup.
      const employee = await Employee.findOne({ where: { email } });
      if (employee && employee.status === 'active') {
        account = employee;
        isEmployee = true;
      }
      // Inactive employee or unknown email → fall through to generic 200, no email.
    }

    if (!account) {
      // Hide account existence (covers not-found and inactive-employee cases).
      return res.json({ message: 'If the email exists, a reset link has been sent.' });
    }

    // Create a short-lived token. Carry isEmployee so resetPassword routes to the
    // correct model — it already reads this claim (see resetPassword implementation).
    const jti = crypto.randomUUID();
    const tokenPayload = { id: account.id, purpose: 'password_reset', jti };
    if (isEmployee) tokenPayload.isEmployee = true;

    const token = jwt.sign(
      tokenPayload,
      getPrivateKey(),
      {
        algorithm: 'RS256',
        expiresIn: '15m'
      }
    );

    const resetBaseUrl = getFrontendUrl();
    const resetUrl = `${resetBaseUrl}/reset-password?token=${token}`;

    // Dispatch email asynchronously without awaiting to prevent response timing enumeration (SEC-04)
    emailService.sendPasswordReset({ to: account.email, resetUrl })
      .catch((emailError) => {
        // Never leak whether the email actually sent; log server-side only, and never log the token itself.
        logger.error('Failed to send password reset email:', emailError.message);
      });

    return res.json({ message: 'If the email exists, a reset link has been sent.' });
  } catch (error) {
    return res.status(500).json({ error: 'Server error' });
  }
};

// Reset password using token
exports.resetPassword = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array(), error: errors.array()[0]?.msg });
    }

    const { token, password } = req.body;
    const decoded = jwt.verify(token, getPrivateKey(), { algorithms: ['RS256'] });
    if (decoded.purpose !== 'password_reset') {
      return res.status(400).json({ error: 'Invalid token purpose' });
    }
    if (decoded.jti && await tokenRevocationService.isTokenRevoked(decoded.jti)) {
      return res.status(400).json({ error: 'Reset token has already been used or revoked' });
    }

    let account = null;
    let isEmployee = !!decoded.isEmployee;
    if (isEmployee) {
      if (typeof decoded.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded.id)) {
        return res.status(400).json({ error: 'Invalid token' });
      }
      account = await Employee.findByPk(decoded.id);
    } else {
      if (!/^\d+$/.test(String(decoded.id))) {
        return res.status(400).json({ error: 'Invalid token' });
      }
      account = await User.findByPk(decoded.id);
    }

    if (!account) return res.status(400).json({ error: 'Invalid token' });
    account.password = password;
    await account.save();
    if (decoded.jti) {
      await tokenRevocationService.revokeToken(decoded.jti, decoded.exp);
    }

    // AUTH-03: Invalidate all existing active sessions for this account upon password reset
    await tokenRevocationService.revokeAllUserTokens(account.id, isEmployee);

    return res.json({ message: 'Password updated successfully' });
  } catch (error) {
    return res.status(400).json({ error: 'Invalid or expired token' });
  }
};

// Revoke access token on logout
exports.logout = async (req, res) => {
  try {
    if (req.user?.jti) {
      await tokenRevocationService.revokeToken(req.user.jti, req.user.exp);
    }
    return res.json({ message: 'Logged out successfully' });
  } catch (err) {
    logger.error('Logout error:', err);
    return res.status(500).json({ error: 'Failed to logout' });
  }
};

// Get user profile
exports.getProfile = async (req, res) => {
  try {
    const { id: userId, isEmployee } = req.user;

    if (isEmployee) {
      // If token belongs to an employee, fetch from Employee model
      const employee = await Employee.findByPk(userId, {
        attributes: { exclude: ['password'] },
        include: [{ model: Shop, attributes: ['id', 'name', 'address', 'phone', 'organizationId', 'kraPin'] }]
      });

      if (!employee) {
        return res.status(404).json({ error: 'Employee not found' });
      }

      const empOrgId = req.organizationId || req.user.organizationId || employee.Shop?.organizationId;

      // Resolve the ACTIVE shop from the JWT's shopId claim (set by switchShop),
      // not just the employee's permanently-assigned Shop association. Without
      // this, a branch switch is reflected in req.shopId but getProfile keeps
      // reporting the employee's original/default branch after a page reload.
      let activeShop = employee.Shop;
      if (req.shopId && req.shopId !== employee.Shop?.id) {
        const switchedShop = await Shop.findOne({
          where: { id: req.shopId, organizationId: empOrgId },
          attributes: ['id', 'name', 'address', 'phone', 'organizationId', 'kraPin']
        });
        if (switchedShop) {
          activeShop = switchedShop;
        }
      }

      const empMembershipWhere = { employeeId: employee.id, status: 'active' };
      if (empOrgId) {
        empMembershipWhere.organizationId = empOrgId;
      }
      const empMembership = await OrganizationMembership.findOne({ where: empMembershipWhere });
      const empOrgRole = empMembership?.orgRole || 'member';

      const { permissions: empPermissions, managedPermissions: empManagedPermissions } =
        await resolveAuthPermissionsSafe({
          isEmployee: true,
          tokenRole: req.user.role,
          orgRole: empOrgRole,
          rawRole: employee.position || req.user.role,
          organizationId: empOrgId
        });

      const payload = buildAuthPayload({
        employee,
        shop: activeShop,
        orgRole: empOrgRole,
        organizationId: empOrgId,
        permissions: empPermissions,
        managedPermissions: empManagedPermissions
      });

      return res.json(payload);
    }

    // Regular user
    const user = await User.findByPk(userId, {
      attributes: { exclude: ['password'] },
      include: [{ model: Shop, attributes: ['id', 'name', 'address', 'phone', 'organizationId', 'kraPin'] }]
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isSuperAdmin = user.role === 'super_admin';
    const orgId = isSuperAdmin ? null : (req.organizationId || req.user.organizationId || user.Shop?.organizationId);

    // Resolve the ACTIVE shop from the JWT's shopId claim (set by switchShop),
    // not just User.shopId. switchShop mints a new token with a different
    // shopId claim but is a documented zero-DB-write operation, so User.shopId
    // in the database still points at the account's original/default branch.
    // Falling back to user.Shop here caused getProfile (called on every app
    // bootstrap/reload) to silently revert the active branch back to the
    // original one right after a user switched branches.
    let activeShop = isSuperAdmin ? null : user.Shop;
    if (!isSuperAdmin && req.shopId && req.shopId !== user.Shop?.id) {
      const switchedShop = await Shop.findOne({
        where: { id: req.shopId, organizationId: orgId },
        attributes: ['id', 'name', 'address', 'phone', 'organizationId', 'kraPin']
      });
      if (switchedShop) {
        activeShop = switchedShop;
      }
    }

    let orgRole = null;
    if (!isSuperAdmin) {
      const membershipWhere = { userId: user.id, status: 'active' };
      if (orgId) {
        membershipWhere.organizationId = orgId;
      }
      const membership = await OrganizationMembership.findOne({ where: membershipWhere });
      orgRole = membership?.orgRole || null;
    }

    const { permissions: userPermissions, managedPermissions: userManagedPermissions } =
      await resolveAuthPermissionsSafe({
        isEmployee: false,
        tokenRole: req.user.role,
        orgRole,
        rawRole: user.role,
        organizationId: orgId
      });

    const payload = buildAuthPayload({
      user,
      shop: activeShop,
      orgRole,
      organizationId: orgId,
      permissions: userPermissions,
      managedPermissions: userManagedPermissions
    });

    res.json(payload);
  } catch (error) {
    logger.error('Error in getProfile:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Authenticated user/employee change password
exports.changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;
    const { id: userId, isEmployee } = req.user;

    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ error: 'Current password, new password, and confirmation are required.' });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'New password and confirmation do not match.' });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
    }

    let account = null;
    if (isEmployee) {
      account = await Employee.findByPk(userId);
    } else {
      account = await User.findByPk(userId);
    }

    if (!account) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    // Verify current password
    const isValid = await account.validatePassword(currentPassword);
    if (!isValid) {
      return res.status(400).json({ error: 'Incorrect current password.' });
    }

    // Set new password (beforeUpdate hook will hash it)
    account.password = newPassword;
    await account.save();

    // AUTH-02: Invalidate all existing active sessions for this account upon password change
    await tokenRevocationService.revokeAllUserTokens(userId, isEmployee);

    return res.json({
      success: true,
      message: 'Password updated successfully.'
    });
  } catch (error) {
    logger.error('Error in changePassword:', error);
    return res.status(500).json({ error: 'Failed to change password.', details: error.message });
  }
};

exports.switchShop = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array(), error: errors.array()[0]?.msg });
    }

    const targetShopId = parseInt(req.body.shopId, 10);
    const orgId = req.organizationId ? parseInt(req.organizationId, 10) : (req.user?.organizationId ? parseInt(req.user.organizationId, 10) : null);
    if (!orgId) {
      return res.status(403).json({ error: 'Organization context required.' });
    }

    // 1. Fetch target Shop by shopId, confirm shop.organizationId === req.organizationId
    // Reject 404 if not found or organizationId mismatch (do not confirm existence of shop to unauthorized org)
    const shop = await Shop.findOne({
      where: {
        id: targetShopId,
        active: true
      }
    });

    if (!shop || shop.organizationId !== orgId) {
      return res.status(404).json({ error: 'Shop not found' });
    }

    // 2. Fetch caller's OrganizationMembership for req.organizationId
    const membershipWhere = {
      organizationId: orgId,
      status: 'active'
    };
    if (req.user.isEmployee) {
      membershipWhere.employeeId = req.user.id;
    } else {
      membershipWhere.userId = req.user.id;
    }

    const membership = await OrganizationMembership.findOne({ where: membershipWhere });
    if (!membership) {
      return res.status(403).json({ error: 'Active organization membership required.' });
    }

    // 3. Authorization:
    // IF membership.orgRole === 'owner': authorized, skip ShopAccess check entirely.
    // ELSE: query ShopAccess for (membershipId, shopId) — must find an active row, else 403.
    if (membership.orgRole === 'owner') {
      // Authorized by design — universal implicit access, zero ShopAccess check, zero DB writes
    } else {
      const access = await ShopAccess.findOne({
        where: {
          membershipId: membership.id,
          shopId: targetShopId
        }
      });
      if (!access) {
        return res.status(403).json({ error: 'Access denied to target shop' });
      }
    }

    // ZERO DATABASE WRITES — hard design invariant (no create, update, delete)

    // 4. Mint new RS256 JWT with the same claim shape as login
    // Fetch user/employee info to match login response structure
    let userEntity = null;
    let employeeEntity = null;
    if (req.user.isEmployee) {
      employeeEntity = await Employee.findByPk(req.user.id);
    } else {
      userEntity = await User.findByPk(req.user.id);
    }

    // Re-resolve role with orgRole context so org_admin is preserved across
    // shop switches. Non-employees keep their User.role from the DB entity.
    const switchedRole = req.user.isEmployee
      ? resolveAuthRole(employeeEntity?.position || req.user.role, membership.orgRole)
      : (userEntity?.role || req.user.role);

    const jti = crypto.randomUUID();
    const token = jwt.sign(
      {
        id: req.user.id,
        role: switchedRole,
        shopId: targetShopId,
        organizationId: orgId,
        isEmployee: !!req.user.isEmployee,
        orgRole: membership.orgRole,
        authzVersion: employeeEntity?.authzVersion || userEntity?.authzVersion || req.user.authzVersion || 1,
        jti
      },
      getPrivateKey(),
      {
        algorithm: 'RS256',
        expiresIn: process.env.JWT_EXPIRES_IN || '2h'
      }
    );

    const { permissions: switchedPermissions, managedPermissions: switchedManagedPermissions } =
      await resolveAuthPermissionsSafe({
        isEmployee: !!req.user.isEmployee,
        tokenRole: switchedRole,
        orgRole: membership.orgRole,
        rawRole: req.user.isEmployee ? (employeeEntity?.position || req.user.role) : (userEntity?.role || req.user.role),
        organizationId: orgId
      });

    const authPayload = buildAuthPayload({
      user: userEntity,
      employee: employeeEntity,
      shop,
      orgRole: membership.orgRole,
      organizationId: orgId,
      permissions: switchedPermissions,
      managedPermissions: switchedManagedPermissions
    });

    return res.status(200).json({
      message: 'Switched active shop successfully',
      token,
      ...authPayload
    });
  } catch (error) {
    logger.error('switchShop error:', error);
    return res.status(500).json({ error: 'Server error', details: error.message });
  }
};

// Verify email address with single-use token
exports.verifyEmail = async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Invalid or expired verification token.' });
    }

    const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');

    const user = await User.findOne({
      where: { emailVerificationTokenHash: tokenHash }
    });

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired verification token.' });
    }

    if (user.emailVerificationExpiresAt && new Date() > new Date(user.emailVerificationExpiresAt)) {
      return res.status(400).json({ error: 'Invalid or expired verification token.' });
    }

    const now = new Date();
    await user.update({
      emailVerifiedAt: user.emailVerifiedAt || now,
      emailVerificationTokenHash: null,
      emailVerificationExpiresAt: null
    });

    return res.status(200).json({
      message: 'Email verified successfully.'
    });
  } catch (error) {
    logger.error('Error during email verification:', error);
    return res.status(500).json({ error: 'Server error' });
  }
};

// Resend email verification
exports.resendVerification = async (req, res) => {
  try {
    if (!req.user || !req.user.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (req.user.isEmployee || !isIntegerId(req.user.id)) {
      return res.status(400).json({ error: 'Email verification is not applicable to employee accounts.' });
    }

    const user = await User.findByPk(parseInt(req.user.id, 10));
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Already verified -> 200 no-op
    if (user.emailVerifiedAt) {
      return res.status(200).json({ message: 'Email is already verified.' });
    }

    // 60s cooldown via emailVerificationSentAt
    if (user.emailVerificationSentAt) {
      const COOLDOWN_MS = 60 * 1000;
      const elapsed = Date.now() - new Date(user.emailVerificationSentAt).getTime();
      if (elapsed < COOLDOWN_MS) {
        const retryAfterSeconds = Math.max(1, Math.ceil((COOLDOWN_MS - elapsed) / 1000));
        res.setHeader('Retry-After', retryAfterSeconds);
        return res.status(429).json({
          error: `Please wait ${retryAfterSeconds} seconds before requesting another verification email.`,
          retryAfter: `${retryAfterSeconds} seconds`
        });
      }
    }

    // Generate new 32-byte hex token, store sha256 hash, 24h expiry
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const sentAt = new Date();

    await user.update({
      emailVerificationTokenHash: tokenHash,
      emailVerificationExpiresAt: expiresAt,
      emailVerificationSentAt: sentAt
    });

    const frontendUrl = getFrontendUrl();
    const verificationUrl = `${frontendUrl}/verify-email?token=${rawToken}`;

    emailService.sendVerificationEmail({ to: user.email, verificationUrl })
      .catch((emailErr) => {
        logger.error('Failed to send verification email on resend:', emailErr.message);
      });

    return res.status(200).json({ message: 'Verification email sent.' });
  } catch (error) {
    logger.error('Error resending verification email:', error);
    return res.status(500).json({ error: 'Server error' });
  }
};


