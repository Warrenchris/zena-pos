'use strict';

const CustomerCreditService = require('../services/CustomerCreditService');
const CustomerCreditValidationService = require('../services/CustomerCreditValidationService');
const { Customer } = require('../models');
const logger = require('../utils/logger');

/**
 * Controller handling Customer Credit Account Management & Limit Governance.
 */
class CustomerCreditController {
  /**
   * Helper to parse and validate customerId from route parameters.
   */
  static parseCustomerId(req) {
    const rawId = req.params?.customerId || req.params?.id;
    const parsed = parseInt(rawId, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      const err = new Error('Invalid customer ID. Must be a positive integer.');
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  }

  /**
   * Helper to resolve authenticated actor (user or employee).
   */
  static resolveActor(req) {
    if (req.authz?.identity?.isEmployee) {
      return {
        id: req.authz.identity.employeeId,
        isEmployee: true,
        name: req.authz.identity.employeeName || req.user?.name || 'Employee'
      };
    }
    return {
      id: req.authz?.identity?.userId || req.user?.id,
      isEmployee: false,
      name: req.user?.name || req.user?.email || 'User'
    };
  }

  /**
   * Shared handler for organization receivables reports. Scope is derived only
   * from the authenticated authorization context; request query/body cannot
   * widen the branch set.
   */
  static async getReceivablesReport(req, res, reportType) {
    try {
      const organizationId = req.authz?.tenant?.organizationId;
      if (!organizationId) {
        return res.status(403).json({ error: 'Authoritative tenant context is required.', code: 'AUTHZ_CONTEXT_REQUIRED' });
      }

      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');
      let authorizedShopIds = [];
      if (isOwner) {
        const { Shop } = require('../models');
        const shops = await Shop.findAll({
          where: { organizationId, active: true },
          attributes: ['id']
        });
        authorizedShopIds = shops.map(shop => Number(shop.id));
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length > 0) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      } else if (req.authz?.scope?.activeShopId) {
        authorizedShopIds = [Number(req.authz.scope.activeShopId)];
      } else if (req.shopId) {
        authorizedShopIds = [Number(req.shopId)];
      }

      if (!authorizedShopIds.length) {
        return res.status(403).json({
          error: 'Access denied: no authorized branches are available for receivables reporting.',
          code: 'FORBIDDEN_BRANCH_ACCESS'
        });
      }

      let asOf = new Date();
      if (req.query?.asOf !== undefined) {
        const parsed = CustomerCreditService.validateAndParseCalendarDate(req.query.asOf, 'Report date');
        asOf = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day, 12, 0, 0));
      }

      const report = await CustomerCreditService.getReceivablesOverview({
        organizationId,
        authorizedShopIds,
        asOf
      });
      const payload = reportType === 'ageing'
        ? {
          asOfDate: report.asOfDate,
          timezone: report.timezone,
          scope: report.scope,
          summary: report.summary,
          ageing: report.ageing,
          exceptions: report.exceptions
        }
        : {
          asOfDate: report.asOfDate,
          timezone: report.timezone,
          scope: report.scope,
          summary: report.summary,
          reconciliation: report.reconciliation,
          ageing: report.ageing,
          exceptions: report.exceptions,
          topCustomers: report.topCustomers
        };
      return res.status(200).json({ success: true, report: payload });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) logger.error('[CustomerCreditController.getReceivablesReport] Error:', err);
      return res.status(statusCode).json({
        error: err.message || 'Failed to retrieve receivables report',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  static async getReceivablesOverview(req, res) {
    return CustomerCreditController.getReceivablesReport(req, res, 'overview');
  }

  static async getReceivablesAgeing(req, res) {
    return CustomerCreditController.getReceivablesReport(req, res, 'ageing');
  }

  /**
   * GET /api/customers/:customerId/credit-account/statement
   * Returns an immutable-ledger statement scoped to the actor's authorized branches.
   */
  static async getCustomerCreditStatement(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz?.tenant?.organizationId;
      if (!organizationId) {
        return res.status(403).json({ error: 'Authoritative tenant context is required.', code: 'AUTHZ_CONTEXT_REQUIRED' });
      }

      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');
      let authorizedShopIds = [];
      if (isOwner) {
        const { Shop } = require('../models');
        const shops = await Shop.findAll({ where: { organizationId, active: true }, attributes: ['id'] });
        authorizedShopIds = shops.map(shop => Number(shop.id));
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length > 0) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      } else if (req.authz?.scope?.activeShopId) {
        authorizedShopIds = [Number(req.authz.scope.activeShopId)];
      } else if (req.shopId) {
        authorizedShopIds = [Number(req.shopId)];
      }

      if (authorizedShopIds.length === 0) {
        return res.status(403).json({
          error: 'Access denied: You do not have authorization to view credit statements for this branch.',
          code: 'FORBIDDEN_BRANCH_ACCESS'
        });
      }

      const fromRaw = req.query?.from;
      const toRaw = req.query?.to;
      let fromDate = null;
      let toDateExclusive = null;
      const toUtcStart = (dateParts) => new Date(Date.UTC(dateParts.year, dateParts.month - 1, dateParts.day) - (3 * 60 * 60 * 1000));
      if (fromRaw) {
        const parsed = CustomerCreditService.validateAndParseCalendarDate(fromRaw, 'Statement start date');
        fromDate = toUtcStart(parsed);
      }
      if (toRaw) {
        const parsed = CustomerCreditService.validateAndParseCalendarDate(toRaw, 'Statement end date');
        toDateExclusive = new Date(toUtcStart(parsed).getTime() + 86400000);
      }
      if (fromDate && toDateExclusive && fromDate >= toDateExclusive) {
        return res.status(400).json({ error: 'Statement start date must not be after its end date.', code: 'INVALID_STATEMENT_PERIOD' });
      }

      const statement = await CustomerCreditService.getCustomerCreditStatement({
        customerId,
        organizationId,
        authorizedShopIds,
        fromDate,
        toDateExclusive
      });
      return res.status(200).json({ success: true, statement });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) logger.error('[CustomerCreditController.getCustomerCreditStatement] Error:', err);
      return res.status(statusCode).json({
        error: err.message || 'Failed to retrieve customer credit statement',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  /**
   * GET /api/customers/:customerId/credit-account
   *
   * Retrieves credit account details, current balance, available credit,
   * status, and outstanding sale count.
   */
  static async getCreditAccount(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz.tenant.organizationId;

      // Anti-oracle check: verify customer exists in this organization
      const customer = await Customer.findOne({
        where: { id: customerId, organizationId }
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);

      const account = await CustomerCreditService.getCreditAccount({
        customerId,
        organizationId
      });

      if (!account) {
        return res.status(404).json({
          error: 'Credit account not found',
          code: 'CREDIT_ACCOUNT_NOT_FOUND',
          customerId
        });
      }

      return res.status(200).json({
        success: true,
        account
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.getCreditAccount] Error:', err);
      }
      return res.status(statusCode).json({
        error: err.message || 'Failed to retrieve credit account',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  /**
   * GET /api/customers/:customerId/credit-account/sales
   *
   * Retrieves paginated credit sales for a customer with amounts, status, and due dates.
   * Enforces branch authorization scoping from trusted server-side authorization context.
   * Requires 'credit.view' permission.
   */
  static async getCustomerCreditSales(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz?.tenant?.organizationId;
      if (!organizationId) {
        return res.status(403).json({
          error: 'Authoritative tenant context is required.',
          code: 'AUTHZ_CONTEXT_REQUIRED'
        });
      }

      // Anti-oracle check: verify customer exists in this organization
      const customer = await Customer.findOne({
        where: { id: customerId, organizationId }
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);

      // Derive authorized shop scope from trusted server-side authorization context
      // Strictly restrict universal cross-branch bypass to organization owners (orgRole === 'owner')
      // org_admin and branch managers normalize to scoped branch access and do NOT receive universal bypass
      let authorizedShopIds = [];
      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');

      if (isOwner) {
        const { Shop } = require('../models');
        const orgShops = await Shop.findAll({
          where: { organizationId, active: true },
          attributes: ['id']
        });
        authorizedShopIds = orgShops.map(s => s.id);
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length > 0) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      } else if (req.authz?.scope?.activeShopId) {
        authorizedShopIds = [Number(req.authz.scope.activeShopId)];
      } else if (req.shopId) {
        authorizedShopIds = [Number(req.shopId)];
      }

      // Defense-in-depth: If client requested a specific shopId query param,
      // it must be within their authorizedShopIds; otherwise fail closed (empty set)
      const requestedShopId = req.query?.shopId;
      if (requestedShopId !== undefined && requestedShopId !== null && requestedShopId !== '') {
        const parsedShopId = parseInt(requestedShopId, 10);
        if (Number.isSafeInteger(parsedShopId) && authorizedShopIds.includes(parsedShopId)) {
          authorizedShopIds = [parsedShopId];
        } else {
          // Untrusted / unauthorized branch query -> fail closed
          authorizedShopIds = [];
        }
      }

      // If authorizedShopIds is empty (e.g. unauthorized branch request or zero access),
      // fail closed immediately with 403 Forbidden to guarantee zero accidental cross-branch leakage
      if (authorizedShopIds.length === 0) {
        return res.status(403).json({
          error: 'Access denied: You do not have authorization to view credit records for this branch.',
          code: 'FORBIDDEN_BRANCH_ACCESS'
        });
      }

      const {
        page = 1,
        limit = 10,
        status = 'outstanding',
        sortBy = 'createdAt',
        sortOrder = 'DESC'
      } = req.query;

      const result = await CustomerCreditService.getCustomerCreditSales({
        customerId,
        organizationId,
        authorizedShopIds,
        page: parseInt(page, 10) || 1,
        limit: parseInt(limit, 10) || 10,
        status,
        sortBy,
        sortOrder
      });

      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.getCustomerCreditSales] Error:', err);
      }
      return res.status(statusCode).json({
        error: err.message || 'Failed to retrieve customer credit sales',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  /**
   * POST /api/customers/:customerId/credit-account
   *
   * Creates or safely initializes a customer credit account for the organization.
   */
  static async createCreditAccount(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz.tenant.organizationId;
      const shopId = req.authz.scope.activeShopId || req.shopId;
      const actor = CustomerCreditController.resolveActor(req);

      const { creditLimit = 0.00, paymentTermsDays = 30, notes = null } = req.body || {};

      // Anti-oracle check: verify customer exists in this organization
      const customer = await Customer.findOne({
        where: { id: customerId, organizationId }
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
      CustomerCreditValidationService.validateCustomerEligibleForCredit(customer);

      const account = await CustomerCreditService.createCreditAccount({
        customerId,
        organizationId,
        originatingShopId: shopId,
        creditLimit,
        paymentTermsDays,
        notes,
        actor
      });

      return res.status(201).json({
        success: true,
        message: 'Customer credit account initialized successfully',
        account
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.createCreditAccount] Error:', err);
      }
      const payload = {
        error: err.message || 'Failed to initialize credit account',
        code: err.code || 'SERVER_ERROR'
      };
      if (err.existingAccount) {
        payload.account = err.existingAccount;
      }
      return res.status(statusCode).json(payload);
    }
  }

  /**
   * POST /api/customers/:customerId/credit-account/limit
   *
   * Updates customer credit limit transactionally with audit attribution.
   */
  static async updateCreditLimit(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz.tenant.organizationId;
      const shopId = req.authz.scope.activeShopId || req.shopId;
      const actor = CustomerCreditController.resolveActor(req);

      const { creditLimit, reason } = req.body || {};

      if (creditLimit === undefined || creditLimit === null) {
        return res.status(400).json({
          error: 'creditLimit is required',
          code: 'MISSING_CREDIT_LIMIT'
        });
      }

      // Anti-oracle check: verify customer exists in this organization
      const customer = await Customer.findOne({
        where: { id: customerId, organizationId }
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);

      const updatedAccount = await CustomerCreditService.updateCreditLimit({
        customerId,
        organizationId,
        shopId,
        newLimit: creditLimit,
        reason,
        actor
      });

      return res.status(200).json({
        success: true,
        message: 'Credit limit updated successfully',
        account: updatedAccount
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.updateCreditLimit] Error:', err);
      }
      return res.status(statusCode).json({
        error: err.message || 'Failed to update credit limit',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  /**
   * GET /api/customers/:customerId/credit-account/repayments
   * Lists repayment receipts recorded in the actor's authorized branches.
   */
  static async getCustomerCreditPayments(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz?.tenant?.organizationId;
      if (!organizationId) {
        return res.status(403).json({ error: 'Authoritative tenant context is required.', code: 'AUTHZ_CONTEXT_REQUIRED' });
      }
      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');
      let authorizedShopIds = [];
      if (isOwner) {
        const { Shop } = require('../models');
        const shops = await Shop.findAll({ where: { organizationId, active: true }, attributes: ['id'] });
        authorizedShopIds = shops.map(shop => Number(shop.id));
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length > 0) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      } else if (req.authz?.scope?.activeShopId) {
        authorizedShopIds = [Number(req.authz.scope.activeShopId)];
      }
      const result = await CustomerCreditService.getCustomerCreditPayments({
        customerId,
        organizationId,
        authorizedShopIds,
        page: req.query?.page,
        limit: req.query?.limit
      });
      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) logger.error('[CustomerCreditController.getCustomerCreditPayments] Error:', err);
      return res.status(statusCode).json({
        error: err.message || 'Failed to retrieve customer credit repayments',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  /**
   * POST /api/customers/:customerId/credit-account/repayments/:paymentId/allocate
   * Allocate a completed repayment to outstanding invoices visible to this actor.
   */
  static async allocateRepaymentFIFO(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz?.tenant?.organizationId;
      const paymentId = Number(req.params?.paymentId);
      if (!organizationId || !Number.isSafeInteger(paymentId) || paymentId <= 0) {
        return res.status(400).json({
          error: 'Valid organization and repayment context are required.',
          code: 'INVALID_ALLOCATION_CONTEXT'
        });
      }

      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');
      let authorizedShopIds = [];
      if (isOwner) {
        const { Shop } = require('../models');
        const shops = await Shop.findAll({
          where: { organizationId, active: true },
          attributes: ['id']
        });
        authorizedShopIds = shops.map(shop => Number(shop.id));
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length > 0) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      } else if (req.authz?.scope?.activeShopId) {
        authorizedShopIds = [Number(req.authz.scope.activeShopId)];
      } else if (req.shopId) {
        authorizedShopIds = [Number(req.shopId)];
      }

      if (authorizedShopIds.length === 0) {
        return res.status(403).json({
          error: 'Access denied: You do not have authorization to allocate credit repayments for this branch.',
          code: 'FORBIDDEN_BRANCH_ACCESS'
        });
      }

      const result = await CustomerCreditService.allocateRepaymentFIFO({
        customerId,
        organizationId,
        paymentId,
        authorizedShopIds,
        actor: CustomerCreditController.resolveActor(req),
        notes: req.body?.notes
      });

      return res.status(200).json({
        success: true,
        idempotent: Boolean(result.idempotent),
        noEligibleInvoices: Boolean(result.noEligibleInvoices),
        payment: {
          id: result.payment.id,
          amount: Number(result.payment.amount),
          allocatedAmount: result.allocatedAmount,
          unallocatedAmount: result.unallocatedAmount,
          status: result.payment.status
        },
        allocations: result.allocations.map(allocation => ({
          id: allocation.id,
          saleId: allocation.saleId,
          allocatedAmount: Number(allocation.allocatedAmount),
          notes: allocation.notes || null
        })),
        allocatedThisRequest: result.allocatedThisRequest ?? 0,
        remainingInvoiceCount: result.remainingInvoiceCount,
        accountBalance: result.accountBalance
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.allocateRepaymentFIFO] Error:', err);
      }
      return res.status(statusCode).json({
        error: err.message || 'Failed to allocate customer credit repayment',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  /**
   * GET /api/customers/:customerId/credit-account/repayments/mpesa/:transactionId
   * Look up a confirmed C2B receipt without claiming or mutating it.
   */
  static async lookupMpesaRepayment(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz?.tenant?.organizationId;
      if (!organizationId) {
        return res.status(403).json({ error: 'Authoritative tenant context is required.', code: 'AUTHZ_CONTEXT_REQUIRED' });
      }
      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');
      let authorizedShopIds = [];
      if (isOwner) {
        const { Shop } = require('../models');
        const shops = await Shop.findAll({ where: { organizationId, active: true }, attributes: ['id'] });
        authorizedShopIds = shops.map(shop => Number(shop.id));
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      } else if (req.authz?.scope?.activeShopId) {
        authorizedShopIds = [Number(req.authz.scope.activeShopId)];
      }

      const payment = await CustomerCreditService.getConfirmedMpesaPayment({
        customerId,
        organizationId,
        transactionId: req.params?.transactionId,
        authorizedShopIds
      });
      return res.status(200).json({ success: true, payment });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) logger.error('[CustomerCreditController.lookupMpesaRepayment] Error:', err);
      return res.status(statusCode).json({
        error: err.message || 'Failed to look up confirmed M-Pesa payment',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  /**
   * POST /api/customers/:customerId/credit-account/repayments/mpesa/:transactionId/claim
   * Claim a Safaricom-confirmed C2B receipt as a credit repayment.
   */
  static async claimMpesaRepayment(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz?.tenant?.organizationId;
      if (!organizationId) {
        return res.status(403).json({ error: 'Authoritative tenant context is required.', code: 'AUTHZ_CONTEXT_REQUIRED' });
      }
      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');
      let authorizedShopIds = [];
      if (isOwner) {
        const { Shop } = require('../models');
        const shops = await Shop.findAll({ where: { organizationId, active: true }, attributes: ['id'] });
        authorizedShopIds = shops.map(shop => Number(shop.id));
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      } else if (req.authz?.scope?.activeShopId) {
        authorizedShopIds = [Number(req.authz.scope.activeShopId)];
      }

      const actorCanOverrideMsisdn = Boolean(
        isOwner ||
        req.authz?.tenant?.isOrgAdmin ||
        req.authz?.permissions?.has?.('credit.limit.manage') ||
        req.authz?.permissions?.has?.('manage_sales') ||
        ['admin', 'manager'].includes(req.authz?.role?.effectiveRole || req.user?.role)
      );

      const result = await CustomerCreditService.recordMpesaRepayment({
        customerId,
        organizationId,
        transactionId: req.params?.transactionId,
        authorizedShopIds,
        actor: CustomerCreditController.resolveActor(req),
        notes: req.body?.notes,
        overrideReason: req.body?.overrideReason ?? req.body?.managerOverrideReason ?? null,
        actorCanOverrideMsisdn
      });
      return res.status(result.idempotent ? 200 : 201).json({
        success: true,
        idempotent: result.idempotent,
        receipt: {
          receiptNumber: `CRP-${result.payment.id}`,
          paymentId: result.payment.id,
          customerId,
          amount: Number(result.payment.amount),
          allocatedAmount: Number(result.payment.allocatedAmount || 0),
          unallocatedAmount: Number(result.payment.unallocatedAmount || 0),
          prepaymentAmount: Number(result.payment.metadata?.prepaymentAmount || 0),
          paymentMethod: 'mpesa',
          paymentReference: result.payment.paymentReference,
          paidAt: result.payment.paidAt,
          status: result.payment.status,
          notes: result.payment.notes || null
        },
        previousBalance: result.previousBalance,
        newBalance: result.newBalance,
        allocation: result.allocation || null,
        account: result.account
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) logger.error('[CustomerCreditController.claimMpesaRepayment] Error:', err);
      return res.status(statusCode).json({
        error: err.message || 'Failed to claim confirmed M-Pesa repayment',
        code: err.code || 'SERVER_ERROR',
        ...(err.details ? { details: err.details } : {})
      });
    }
  }

  /**
   * POST /api/customers/:customerId/credit-account/repayments
   * Records a cash repayment. Payment allocation is deliberately deferred to a later gate.
   */
  static async recordCashRepayment(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz?.tenant?.organizationId;
      const shopId = Number(req.authz?.scope?.activeShopId);
      const actor = CustomerCreditController.resolveActor(req);
      if (!organizationId || !Number.isSafeInteger(shopId) || shopId <= 0) {
        return res.status(403).json({
          error: 'Authoritative organization and active branch context are required.',
          code: 'AUTHZ_CONTEXT_REQUIRED'
        });
      }

      const body = req.body || {};
      if (body.paymentMethod !== undefined && String(body.paymentMethod).trim().toLowerCase() !== 'cash') {
        return res.status(400).json({
          error: 'This endpoint accepts cash repayments only.',
          code: 'UNSUPPORTED_REPAYMENT_METHOD'
        });
      }

      const customer = await Customer.findOne({
        where: { id: customerId, organizationId }
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
      CustomerCreditValidationService.validateCustomerEligibleForCredit(customer, 'repayment');

      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');
      let authorizedShopIds = [shopId];
      if (isOwner) {
        const { Shop } = require('../models');
        const shops = await Shop.findAll({ where: { organizationId, active: true }, attributes: ['id'] });
        authorizedShopIds = shops.map(shop => Number(shop.id));
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length > 0) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      }

      const result = await CustomerCreditService.recordCashRepayment({
        customerId,
        organizationId,
        shopId,
        authorizedShopIds,
        amount: body.amount,
        idempotencyKey: req.get('Idempotency-Key'),
        paymentReference: body.paymentReference,
        notes: body.notes,
        actor
      });

      const payment = result.payment;
      return res.status(result.idempotent ? 200 : 201).json({
        success: true,
        idempotent: result.idempotent,
        receipt: {
          receiptNumber: `CRP-${payment.id}`,
          paymentId: payment.id,
          customerId,
          customerName: customer.name,
          amount: Number(payment.amount),
          allocatedAmount: Number(payment.allocatedAmount || 0),
          unallocatedAmount: Number(payment.unallocatedAmount || 0),
          prepaymentAmount: Number(payment.metadata?.prepaymentAmount || 0),
          paymentMethod: 'cash',
          paymentReference: payment.paymentReference || null,
          paidAt: payment.paidAt,
          status: payment.status,
          notes: payment.notes || null
        },
        previousBalance: result.previousBalance,
        newBalance: result.newBalance,
        allocation: result.allocation || null,
        account: result.account
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.recordCashRepayment] Error:', err);
      }
      return res.status(statusCode).json({
        error: err.message || 'Failed to record cash repayment',
        code: err.code || 'SERVER_ERROR',
        ...(err.details ? { details: err.details } : {})
      });
    }
  }

  /**
   * POST /api/customers/:customerId/credit-account/write-off
   * Admin/Owner-approved bad-debt write-off reducing account & FIFO open invoices.
   */
  static async writeOffDebt(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz?.tenant?.organizationId;
      const shopId = Number(req.authz?.scope?.activeShopId || req.shopId);
      const actor = CustomerCreditController.resolveActor(req);

      if (!organizationId || !Number.isSafeInteger(shopId) || shopId <= 0) {
        return res.status(403).json({
          error: 'Authoritative organization and active branch context are required.',
          code: 'AUTHZ_CONTEXT_REQUIRED'
        });
      }

      const isOwner = Boolean(req.authz?.tenant?.isOwner || req.user?.orgRole === 'owner');
      let authorizedShopIds = [shopId];
      if (isOwner) {
        const { Shop } = require('../models');
        const shops = await Shop.findAll({ where: { organizationId, active: true }, attributes: ['id'] });
        authorizedShopIds = shops.map((shop) => Number(shop.id));
      } else if (Array.isArray(req.authz?.scope?.accessibleShopIds) && req.authz.scope.accessibleShopIds.length > 0) {
        authorizedShopIds = req.authz.scope.accessibleShopIds.map(Number);
      }

      const body = req.body || {};
      const result = await CustomerCreditService.writeOffDebt({
        customerId,
        organizationId,
        shopId,
        authorizedShopIds,
        amount: body.amount,
        reason: body.reason,
        idempotencyKey: req.get('Idempotency-Key'),
        actor
      });

      return res.status(result.idempotent ? 200 : 201).json({
        success: true,
        idempotent: Boolean(result.idempotent),
        batchKey: result.batchKey,
        writtenOffAmount: result.writtenOffAmount,
        previousBalance: result.previousBalance,
        newBalance: result.newBalance,
        affectedInvoices: result.affectedInvoices || [],
        account: result.account
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.writeOffDebt] Error:', err);
      }
      return res.status(statusCode).json({
        error: err.message || 'Failed to write off customer debt',
        code: err.code || 'SERVER_ERROR',
        ...(err.details ? { details: err.details } : {})
      });
    }
  }

  /**
   * POST /api/customers/:customerId/credit-account/status
   *
   * Updates customer credit account status ('active', 'suspended', 'closed').
   */
  static async updateAccountStatus(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz.tenant.organizationId;
      const shopId = req.authz.scope.activeShopId || req.shopId;
      const actor = CustomerCreditController.resolveActor(req);

      const { status, reason } = req.body || {};

      if (!status) {
        return res.status(400).json({
          error: 'status is required',
          code: 'MISSING_STATUS'
        });
      }

      const customer = await Customer.findOne({
        where: { id: customerId, organizationId }
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);

      const updatedAccount = await CustomerCreditService.updateAccountStatus({
        customerId,
        organizationId,
        status,
        shopId,
        reason,
        actor
      });

      return res.status(200).json({
        success: true,
        message: 'Credit account status updated successfully',
        account: updatedAccount
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.updateAccountStatus] Error:', err);
      }
      return res.status(statusCode).json({
        error: err.message || 'Failed to update credit account status',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }

  /**
   * PATCH / POST /api/customers/:customerId/credit-account/terms
   *
   * Updates customer credit paymentTermsDays (1..365) with audit attribution.
   */
  static async updatePaymentTerms(req, res) {
    try {
      const customerId = CustomerCreditController.parseCustomerId(req);
      const organizationId = req.authz.tenant.organizationId;
      const shopId = req.authz.scope.activeShopId || req.shopId;
      const actor = CustomerCreditController.resolveActor(req);

      const { paymentTermsDays, reason } = req.body || {};

      const customer = await Customer.findOne({
        where: { id: customerId, organizationId }
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);

      const updatedAccount = await CustomerCreditService.updatePaymentTerms({
        customerId,
        organizationId,
        shopId,
        paymentTermsDays,
        reason,
        actor
      });

      return res.status(200).json({
        success: true,
        message: 'Payment terms updated successfully',
        account: updatedAccount
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      if (statusCode >= 500) {
        logger.error('[CustomerCreditController.updatePaymentTerms] Error:', err);
      }
      return res.status(statusCode).json({
        error: err.message || 'Failed to update payment terms',
        code: err.code || 'SERVER_ERROR'
      });
    }
  }
}

module.exports = CustomerCreditController;
