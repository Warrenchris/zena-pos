'use strict';

const { Op, UniqueConstraintError } = require('sequelize');
const crypto = require('crypto');
const sequelize = require('../config/database');
const {
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerCreditPayment,
  CustomerCreditPaymentAllocation,
  Customer,
  Sale,
  Shop,
  ActivityLog
} = require('../models');
const CustomerCreditValidationService = require('./CustomerCreditValidationService');
const logger = require('../utils/logger');

const TIMEZONE_NAIROBI = 'Africa/Nairobi';
// Maximum magnitude representable in MySQL DECIMAL(10, 2) columns
const MAX_DECIMAL_10_2_CENTS = 9999999999;

/**
 * Shared eligibility contract for credit-sale invoices. Both account-level
 * outstanding counts and invoice lists must use this predicate so malformed
 * or legacy sales cannot inflate receivables counts.
 */
function buildCreditSaleBaseWhere({ customerId, shopIds }) {
  const where = {
    shopId: { [Op.in]: shopIds },
    status: { [Op.ne]: 'cancelled' },
    [Op.and]: [
      {
        // Cancelled, fully refunded, and failed sales are excluded.
        // Partially refunded sales remain eligible whenever amountDue > 0 so
        // open debt never vanishes from lists, allocation, or ageing reports.
        [Op.or]: [
          {
            saleStatus: {
              [Op.notIn]: ['cancelled', 'refunded', 'partially_refunded', 'partial_refund', 'failed']
            }
          },
          {
            saleStatus: { [Op.in]: ['partially_refunded', 'partial_refund'] },
            amountDue: { [Op.gt]: 0 }
          }
        ]
      },
      {
        [Op.or]: [
          { fulfillmentStatus: { [Op.ne]: 'failed' } },
          { fulfillmentStatus: null }
        ]
      },
      {
        amountDue: { [Op.ne]: null },
        amountPaid: { [Op.ne]: null }
      },
      {
        [Op.or]: [
          {
            paymentMethod: 'credit',
            creditApprovedBy: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: '' }] }
          },
          {
            paymentMethod: 'split',
            creditApprovedBy: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: '' }] }
          }
        ]
      }
    ]
  };
  if (customerId !== undefined && customerId !== null) where.customerId = customerId;
  return where;
}

function buildOutstandingCreditSaleWhere({ customerId, shopIds }) {
  return {
    ...buildCreditSaleBaseWhere({ customerId, shopIds }),
    paymentStatus: { [Op.in]: ['unpaid', 'partially_paid'] },
    amountDue: { [Op.gt]: 0 }
  };
}

/**
 * Parses and strictly validates a monetary input, returning integer cents.
 * Rejects non-finite values, booleans, empty strings, and precision > 2 decimals.
 * Handles signed values without floating-point conversion drift.
 *
 * @param {*} val - Monetary value (string or number)
 * @param {string} fieldName - Descriptive name for error messages
 * @returns {number} Signed integer minor units (cents)
 */
function parseMonetaryToCents(val, fieldName = 'Amount') {
  if (val === null || val === undefined || typeof val === 'boolean') {
    const err = new Error(`${fieldName} is required and must be a valid numeric amount`);
    err.statusCode = 400;
    err.code = 'INVALID_MONETARY_VALUE';
    throw err;
  }

  const str = String(val).trim();
  if (str === '') {
    const err = new Error(`${fieldName} cannot be empty`);
    err.statusCode = 400;
    err.code = 'INVALID_MONETARY_VALUE';
    throw err;
  }

  // Strictly reject exponential notation, hex, spaces or trailing characters
  if (!/^-?\d+(\.\d+)?$/.test(str)) {
    const err = new Error(`${fieldName} must be a valid decimal number`);
    err.statusCode = 400;
    err.code = 'INVALID_MONETARY_VALUE';
    throw err;
  }

  // Reject more than 2 decimal places
  if (/^-?\d+\.\d{3,}$/.test(str)) {
    const err = new Error(`${fieldName} cannot specify more than 2 decimal places`);
    err.statusCode = 400;
    err.code = 'INVALID_CURRENCY_PRECISION';
    throw err;
  }

  const isNegative = str.startsWith('-');
  const cleanStr = isNegative ? str.slice(1) : str;
  const [whole, fraction = ''] = cleanStr.split('.');
  const wholeInt = parseInt(whole, 10);
  const fracInt = parseInt(fraction.padEnd(2, '0'), 10);
  const centsMagnitude = wholeInt * 100 + fracInt;

  if (!Number.isSafeInteger(centsMagnitude)) {
    const err = new Error(`${fieldName} exceeds maximum allowable magnitude`);
    err.statusCode = 400;
    err.code = 'NUMERIC_OVERFLOW';
    throw err;
  }

  return isNegative ? -centsMagnitude : centsMagnitude;
}

const toCents = (val, fieldName = 'Amount') => parseMonetaryToCents(val, fieldName);
const toCurrency = (cents) => Number((cents / 100).toFixed(2));

/**
 * Returns normalized calendar date parts in the given timezone.
 */
function getCalendarDateParts(date = new Date(), timeZone = TIMEZONE_NAIROBI) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const dateStr = formatter.format(date);
  const [year, month, day] = dateStr.split('-').map(Number);
  return { dateStr, year, month, day };
}

/**
 * Adds integer calendar days to a date string in Africa/Nairobi.
 */
function addCalendarDays(year, month, day, daysToAdd) {
  const d = new Date(Date.UTC(year, month - 1, day + daysToAdd));
  return d.toISOString().slice(0, 10);
}

/**
 * Strictly parses and validates a calendar date in YYYY-MM-DD format.
 * Prevents silent JavaScript date rollover/normalization (e.g. 2026-02-31 or 2026-13-01).
 * Accurately verifies Gregorian leap years (e.g. 2024-02-29 is valid, 2025-02-29 is invalid).
 *
 * @param {*} dateStr - Raw date string
 * @param {string} fieldName - Descriptive field name for errors
 * @returns {{ dateStr: string, year: number, month: number, day: number }}
 */
function validateAndParseCalendarDate(dateStr, fieldName = 'Due date') {
  if (typeof dateStr !== 'string') {
    const err = new Error(`${fieldName} must be a string in YYYY-MM-DD format`);
    err.statusCode = 400;
    err.code = 'INVALID_DUE_DATE';
    throw err;
  }

  // Reject surrounding whitespace and require exact YYYY-MM-DD formatting
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const err = new Error(`${fieldName} must be formatted as YYYY-MM-DD`);
    err.statusCode = 400;
    err.code = 'INVALID_DUE_DATE';
    throw err;
  }

  const [year, month, day] = dateStr.split('-').map(Number);
  if (month < 1 || month > 12) {
    const err = new Error(`${fieldName} specifies an invalid calendar month (${month})`);
    err.statusCode = 400;
    err.code = 'INVALID_DUE_DATE';
    throw err;
  }

  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
  const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

  if (day < 1 || day > daysInMonth) {
    const err = new Error(
      `${fieldName} specifies an invalid calendar day (${day}) for month ${month} in year ${year}`
    );
    err.statusCode = 400;
    err.code = 'INVALID_DUE_DATE';
    throw err;
  }

  return { dateStr, year, month, day };
}

/**
 * CustomerCreditService
 *
 * Central domain service for Customer Credit & Accounts Receivable.
 * Enforces:
 * - Organization-wide customer credit account ownership.
 * - One credit account per customer per organization.
 * - Transactional pessimistic row locking on account mutations.
 * - Immutability of currentBalance during limit-management workflows.
 * - Multi-branch access to shared organization credit limits.
 */
class CustomerCreditService {
  static parseMonetaryToCents(val, fieldName) {
    return parseMonetaryToCents(val, fieldName);
  }

  static toCents(val, fieldName) {
    return toCents(val, fieldName);
  }

  static toCurrency(cents) {
    return toCurrency(cents);
  }

  static getCalendarDateParts(date, timeZone) {
    return getCalendarDateParts(date, timeZone);
  }

  static addCalendarDays(year, month, day, daysToAdd) {
    return addCalendarDays(year, month, day, daysToAdd);
  }

  static validateAndParseCalendarDate(dateStr, fieldName) {
    return validateAndParseCalendarDate(dateStr, fieldName);
  }
  /**
   * Formats a CustomerCreditAccount instance into a consistent DTO.
   *
   * @param {Object} account - Sequelize model instance
   * @param {number} outstandingSaleCount - Count of outstanding credit sales
   * @returns {Object} Clean account representation
   */
  static formatAccountDTO(account, outstandingSaleCount = 0) {
    if (!account) return null;

    const creditLimitCents = Math.round(parseFloat(account.creditLimit || 0) * 100);
    const currentBalanceCents = Math.round(parseFloat(account.currentBalance || 0) * 100);
    const creditLimit = creditLimitCents / 100;
    const currentBalance = currentBalanceCents / 100;
    const availableCredit = account.availableCredit !== undefined
      ? account.availableCredit
      : Math.max(0, creditLimitCents - currentBalanceCents) / 100;
    const isPrepaid = currentBalanceCents < 0;
    const prepaidBalance = isPrepaid ? Math.abs(currentBalanceCents) / 100 : 0;

    return {
      id: account.id,
      customerId: account.customerId,
      organizationId: account.organizationId,
      originatingShopId: account.originatingShopId,
      creditLimit,
      currentBalance,
      availableCredit,
      prepaidBalance,
      isPrepaid,
      balanceLabel: isPrepaid ? 'Prepaid credit' : 'Outstanding balance',
      status: account.status,
      paymentTermsDays: account.paymentTermsDays,
      outstandingSaleCount,
      notes: account.notes || null,
      metadata: account.metadata || {},
      createdAt: account.createdAt,
      updatedAt: account.updatedAt
    };
  }

  /**
   * Counts outstanding credit invoices across all branches in the organization.
   * Uses the same eligibility predicate as the invoice list endpoint.
   */
  static async countOutstandingCreditSales({ customerId, organizationId, transaction = null }) {
    const shops = await Shop.findAll({
      where: { organizationId },
      attributes: ['id'],
      raw: true,
      transaction
    });
    const shopIds = shops.map(shop => shop.id);
    if (shopIds.length === 0) return 0;

    return Sale.count({
      where: buildOutstandingCreditSaleWhere({ customerId, shopIds }),
      transaction
    });
  }

  /**
   * Retrieves an existing customer credit account for an organization.
   *
   * @param {Object} params
   * @param {number} params.customerId
   * @param {number} params.organizationId
   * @param {Object} [params.transaction]
   * @returns {Promise<Object|null>} Account DTO or null
   */
  static async getCreditAccount({ customerId, organizationId, transaction = null }) {
    const account = await CustomerCreditAccount.findOne({
      where: {
        customerId,
        organizationId
      },
      transaction
    });

    if (!account) {
      return null;
    }

    // Count only eligible outstanding credit invoices across this organization.
    const outstandingSaleCount = await this.countOutstandingCreditSales({
      customerId,
      organizationId,
      transaction
    });

    return this.formatAccountDTO(account, outstandingSaleCount);
  }

  /**
   * Safely retrieves an existing account or creates a new one if it does not exist.
   * Handles concurrent initialization races idempotently using database constraints.
   *
   * @param {Object} params
   * @param {number} params.customerId
   * @param {number} params.organizationId
   * @param {number} [params.originatingShopId]
   * @param {number} [params.creditLimit=0.00]
   * @param {number} [params.paymentTermsDays=30]
   * @param {string} [params.notes]
   * @param {Object} params.actor - Authenticated user/employee
   * @param {Object} [params.transaction]
   * @returns {Promise<Object>} Account DTO
   */
  static async getOrCreateCreditAccount({
    customerId,
    organizationId,
    originatingShopId = null,
    creditLimit = 0.00,
    paymentTermsDays = 30,
    notes = null,
    actor = null,
    transaction: externalTx = null
  }) {
    // 1. First check if account already exists
    const existing = await this.getCreditAccount({
      customerId,
      organizationId,
      transaction: externalTx
    });
    if (existing) {
      return existing;
    }

    // 2. Validate customer existence and eligibility
    const customer = await Customer.findOne({
      where: { id: customerId, organizationId },
      transaction: externalTx
    });
    CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
    CustomerCreditValidationService.validateCustomerEligibleForCredit(customer);

    // Validate initial credit limit and payment terms (1..365 days)
    const validLimit = CustomerCreditValidationService.validateCreditLimitAmount(creditLimit);
    const validTermsDays = CustomerCreditValidationService.validatePaymentTermsDays(paymentTermsDays);

    const runCreation = async (t) => {
      const newAccount = await CustomerCreditAccount.create({
        organizationId,
        customerId,
        originatingShopId,
        creditLimit: validLimit,
        currentBalance: 0.00,
        status: 'active',
        paymentTermsDays: validTermsDays,
        notes: notes ? String(notes).trim() : null,
        metadata: {
          createdVia: 'api',
          createdBy: actor ? actor.id : null,
          createdByType: actor && actor.isEmployee ? 'employee' : 'user',
          createdAt: new Date().toISOString()
        }
      }, { transaction: t });

      // Record activity log with atomic transaction guarantees (no silent error swallow)
      const logShopId = originatingShopId || null;
      if (!logShopId) {
        const error = new Error('Branch context (shopId) is required for audit attribution during credit account initialization.');
        error.statusCode = 400;
        error.code = 'AUDIT_BRANCH_REQUIRED';
        throw error;
      }

      const logData = {
        shopId: logShopId,
        action: 'CUSTOMER_CREDIT_ACCOUNT_CREATED',
        entity: 'CustomerCreditAccount',
        entityId: String(newAccount.id),
        details: `Credit account initialized for customer ${customerId} with limit ${validLimit.toFixed(2)}`
      };
      if (actor && actor.isEmployee) {
        logData.performedByEmployee = actor.id;
        logData.userId = null;
      } else {
        logData.userId = actor ? actor.id : null;
        logData.performedByEmployee = null;
      }
      await ActivityLog.create(logData, { transaction: t });

      return this.formatAccountDTO(newAccount, 0);
    };

    if (externalTx) {
      // When an external transaction is supplied, caller manages lifecycle and rollback.
      // Do not hide errors or query outside the caller's transaction scope.
      return await runCreation(externalTx);
    }

    // Managed transaction with safe post-rollback concurrency recovery
    try {
      return await sequelize.transaction(runCreation);
    } catch (err) {
      // Concurrency recovery: If another request created the account simultaneously,
      // the managed transaction has now completely rolled back.
      const isConcurrencyCollision = (
        err instanceof UniqueConstraintError ||
        err.name === 'SequelizeUniqueConstraintError' ||
        (typeof err.message === 'string' && err.message.includes('rollback has been called on this transaction')) ||
        (err.parent && (err.parent.errno === 1062 || err.parent.errno === 1213 || err.parent.code === 'ER_LOCK_DEADLOCK'))
      );

      if (isConcurrencyCollision) {
        logger.info(`[CustomerCreditService] Concurrent account creation collision for customer ${customerId}, querying existing account.`);
        const raceAccount = await CustomerCreditAccount.findOne({
          where: { customerId, organizationId }
        });
        if (raceAccount) {
          const outstandingSaleCount = await this.countOutstandingCreditSales({
            customerId,
            organizationId
          });
          return this.formatAccountDTO(raceAccount, outstandingSaleCount);
        }
      }
      // If error is not a concurrency collision, or if recovery could not find the account, preserve original error
      throw err;
    }
  }

  /**
   * Builds a standardized 409 ACCOUNT_ALREADY_EXISTS error with existing account summary.
   * @param {Object} existingAccount - Formatted account DTO
   * @returns {Error}
   */
  static buildAccountAlreadyExistsError(existingAccount) {
    const error = new Error('Customer already has a credit account');
    error.statusCode = 409;
    error.code = 'ACCOUNT_ALREADY_EXISTS';
    if (existingAccount) {
      error.existingAccount = {
        id: existingAccount.id,
        status: existingAccount.status,
        creditLimit: existingAccount.creditLimit,
        paymentTermsDays: existingAccount.paymentTermsDays
      };
    }
    return error;
  }

  /**
   * Explicitly creates a new customer credit account for the organization.
   * Unlike getOrCreateCreditAccount, fails with 409 ACCOUNT_ALREADY_EXISTS
   * (including existing creditLimit and paymentTermsDays) if an account already exists
   * or loses a concurrent creation race.
   *
   * @param {Object} params
   * @param {number} params.customerId
   * @param {number} params.organizationId
   * @param {number} [params.originatingShopId]
   * @param {number|string} [params.creditLimit=0.00]
   * @param {number} [params.paymentTermsDays=30]
   * @param {string} [params.notes]
   * @param {Object} params.actor - Authenticated user/employee
   * @param {Object} [params.transaction]
   * @returns {Promise<Object>} Newly created account DTO
   */
  static async createCreditAccount({
    customerId,
    organizationId,
    originatingShopId = null,
    creditLimit = 0.00,
    paymentTermsDays = 30,
    notes = null,
    actor = null,
    transaction: externalTx = null
  }) {
    // 1. Fail explicitly if account already exists
    const existing = await this.getCreditAccount({
      customerId,
      organizationId,
      transaction: externalTx
    });
    if (existing) {
      throw this.buildAccountAlreadyExistsError(existing);
    }

    // 2. Validate customer existence and eligibility
    const customer = await Customer.findOne({
      where: { id: customerId, organizationId },
      transaction: externalTx
    });
    CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
    CustomerCreditValidationService.validateCustomerEligibleForCredit(customer);

    // 3. Validate initial credit limit and payment terms (1..365 days)
    const validLimit = CustomerCreditValidationService.validateCreditLimitAmount(creditLimit);
    const validTermsDays = CustomerCreditValidationService.validatePaymentTermsDays(paymentTermsDays);

    const runCreation = async (t) => {
      const newAccount = await CustomerCreditAccount.create({
        organizationId,
        customerId,
        originatingShopId,
        creditLimit: validLimit,
        currentBalance: 0.00,
        status: 'active',
        paymentTermsDays: validTermsDays,
        notes: notes ? String(notes).trim() : null,
        metadata: {
          createdVia: 'api',
          createdBy: actor ? actor.id : null,
          createdByType: actor && actor.isEmployee ? 'employee' : 'user',
          createdAt: new Date().toISOString()
        }
      }, { transaction: t });

      const logShopId = originatingShopId || null;
      if (!logShopId) {
        const error = new Error('Branch context (shopId) is required for audit attribution during credit account initialization.');
        error.statusCode = 400;
        error.code = 'AUDIT_BRANCH_REQUIRED';
        throw error;
      }

      const logData = {
        shopId: logShopId,
        action: 'CUSTOMER_CREDIT_ACCOUNT_CREATED',
        entity: 'CustomerCreditAccount',
        entityId: String(newAccount.id),
        details: `Credit account initialized for customer ${customerId} with limit ${validLimit.toFixed(2)}`
      };
      if (actor && actor.isEmployee) {
        logData.performedByEmployee = actor.id;
        logData.userId = null;
      } else {
        logData.userId = actor ? actor.id : null;
        logData.performedByEmployee = null;
      }
      await ActivityLog.create(logData, { transaction: t });

      return this.formatAccountDTO(newAccount, 0);
    };

    if (externalTx) {
      return await runCreation(externalTx);
    }

    try {
      return await sequelize.transaction(runCreation);
    } catch (err) {
      const isConcurrencyCollision = (
        err instanceof UniqueConstraintError ||
        err.name === 'SequelizeUniqueConstraintError' ||
        (typeof err.message === 'string' && err.message.includes('rollback has been called on this transaction')) ||
        (err.parent && (err.parent.errno === 1062 || err.parent.errno === 1213 || err.parent.code === 'ER_LOCK_DEADLOCK'))
      );

      if (isConcurrencyCollision) {
        const raceAccount = await this.getCreditAccount({
          customerId,
          organizationId
        });
        if (raceAccount) {
          throw this.buildAccountAlreadyExistsError(raceAccount);
        }
      }
      throw err;
    }
  }

  /**
   * Transactionally updates a customer credit limit with pessimistic row locking
   * and complete audit logging.
   *
   * FINANCIAL INVARIANT:
   * This method modifies creditLimit ONLY. currentBalance is strictly preserved.
   *
   * @param {Object} params
   * @param {number} params.customerId
   * @param {number} params.organizationId
   * @param {number} [params.shopId]
   * @param {number|string} params.newLimit
   * @param {string} [params.reason]
   * @param {Object} params.actor - Authenticated user or employee
   * @param {Object} [params.transaction]
   * @returns {Promise<Object>} Updated account DTO
   */
  static async updateCreditLimit({
    customerId,
    organizationId,
    shopId = null,
    newLimit,
    reason = null,
    actor = null,
    transaction: externalTx = null
  }) {
    const validNewLimit = CustomerCreditValidationService.validateCreditLimitAmount(newLimit);

    const executeUpdate = async (t) => {
      // Pessimistic row locking on target account
      const account = await CustomerCreditAccount.findOne({
        where: {
          customerId,
          organizationId
        },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      if (!account) {
        const err = new Error('Credit account not found');
        err.statusCode = 404;
        err.code = 'CREDIT_ACCOUNT_NOT_FOUND';
        throw err;
      }

      CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);
      CustomerCreditValidationService.validateAccountStatus(account, 'modify_limit');

      const previousLimit = parseFloat(account.creditLimit || 0);

      // Financial invariant check: preserve currentBalance unchanged
      const preservedBalance = account.currentBalance;

      // Update limit
      account.creditLimit = validNewLimit;

      // Capture audit history on account metadata
      const existingMeta = account.metadata || {};
      const auditEntry = {
        previousLimit,
        newLimit: validNewLimit,
        changedAt: new Date().toISOString(),
        changedBy: actor ? actor.id : null,
        changedByType: actor && actor.isEmployee ? 'employee' : 'user',
        changedByName: actor ? (actor.name || actor.email || `ID ${actor.id}`) : 'Unknown',
        reason: reason ? String(reason).trim() : 'No reason provided'
      };

      const history = Array.isArray(existingMeta.limitAuditHistory)
        ? [...existingMeta.limitAuditHistory, auditEntry]
        : [auditEntry];

      account.metadata = {
        ...existingMeta,
        limitAuditHistory: history,
        lastLimitUpdatedAt: auditEntry.changedAt
      };

      await account.save({ transaction: t });

      // Guarantee balance was not mutated
      if (account.currentBalance !== preservedBalance) {
        throw new Error('CRITICAL INVARIANT VIOLATION: currentBalance was mutated during credit limit update.');
      }

      // Record ActivityLog entry with atomic transaction guarantees (no silent error swallow)
      const logShopId = shopId || account.originatingShopId;
      if (!logShopId) {
        const error = new Error('Branch context (shopId) is required for audit attribution during credit limit update.');
        error.statusCode = 400;
        error.code = 'AUDIT_BRANCH_REQUIRED';
        throw error;
      }

      const logData = {
        shopId: logShopId,
        action: 'CUSTOMER_CREDIT_LIMIT_UPDATED',
        entity: 'CustomerCreditAccount',
        entityId: String(account.id),
        details: `Credit limit updated from ${previousLimit.toFixed(2)} to ${validNewLimit.toFixed(2)}. Reason: ${auditEntry.reason}`
      };
      if (actor && actor.isEmployee) {
        logData.performedByEmployee = actor.id;
        logData.userId = null;
      } else {
        logData.userId = actor ? actor.id : null;
        logData.performedByEmployee = null;
      }
      await ActivityLog.create(logData, { transaction: t });

      const outstandingSaleCount = await this.countOutstandingCreditSales({
        customerId,
        organizationId,
        transaction: t
      });

      return CustomerCreditService.formatAccountDTO(account, outstandingSaleCount);
    };

    if (externalTx) {
      return executeUpdate(externalTx);
    } else {
      return sequelize.transaction(executeUpdate);
    }
  }

  /**
   * Updates account operational status ('active', 'suspended', 'closed')
   * with row-level transaction safety and activity logging.
   *
   * @param {Object} params
   * @param {number} params.customerId
   * @param {number} params.organizationId
   * @param {string} params.status - 'active' | 'suspended' | 'closed'
   * @param {number} [params.shopId]
   * @param {string} [params.reason]
   * @param {Object} params.actor
   * @param {Object} [params.transaction]
   * @returns {Promise<Object>} Updated account DTO
   */
  static async updateAccountStatus({
    customerId,
    organizationId,
    status,
    shopId = null,
    reason = null,
    actor = null,
    transaction: externalTx = null
  }) {
    const validStatuses = ['active', 'suspended', 'closed'];
    if (!validStatuses.includes(status)) {
      const err = new Error(`Invalid account status. Expected one of: ${validStatuses.join(', ')}`);
      err.statusCode = 400;
      err.code = 'INVALID_ACCOUNT_STATUS';
      throw err;
    }

    const executeStatusUpdate = async (t) => {
      const account = await CustomerCreditAccount.findOne({
        where: { customerId, organizationId },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      if (!account) {
        const err = new Error('Credit account not found');
        err.statusCode = 404;
        err.code = 'CREDIT_ACCOUNT_NOT_FOUND';
        throw err;
      }

      const outstandingSaleCount = await this.countOutstandingCreditSales({
        customerId,
        organizationId,
        transaction: t
      });

      if (status === 'closed') {
        const currentBalanceCents = parseMonetaryToCents(account.currentBalance, 'Current account balance');
        if (currentBalanceCents !== 0 || outstandingSaleCount > 0) {
          const err = new Error(
            currentBalanceCents < 0
              ? 'Cannot close credit account while customer holds a prepaid credit balance.'
              : 'Cannot close credit account while outstanding balance is non-zero or open credit invoices exist.'
          );
          err.statusCode = 409;
          err.code = 'ACCOUNT_HAS_NON_ZERO_BALANCE';
          err.details = {
            currentBalance: toCurrency(currentBalanceCents),
            outstandingSaleCount
          };
          throw err;
        }
      }

      const previousStatus = account.status;
      account.status = status;

      const existingMeta = account.metadata || {};
      const statusAuditEntry = {
        previousStatus,
        newStatus: status,
        changedAt: new Date().toISOString(),
        changedBy: actor ? actor.id : null,
        changedByType: actor && actor.isEmployee ? 'employee' : 'user',
        reason: reason ? String(reason).trim() : null
      };

      account.metadata = {
        ...existingMeta,
        lastStatusUpdate: statusAuditEntry
      };

      await account.save({ transaction: t });

      // Record ActivityLog entry with atomic transaction guarantees (no silent error swallow)
      const logShopId = shopId || account.originatingShopId;
      if (!logShopId) {
        const error = new Error('Branch context (shopId) is required for audit attribution during credit account status update.');
        error.statusCode = 400;
        error.code = 'AUDIT_BRANCH_REQUIRED';
        throw error;
      }

      const logData = {
        shopId: logShopId,
        action: 'CUSTOMER_CREDIT_STATUS_UPDATED',
        entity: 'CustomerCreditAccount',
        entityId: String(account.id),
        details: `Credit account status changed from ${previousStatus} to ${status}. Reason: ${reason || 'None provided'}`
      };
      if (actor && actor.isEmployee) {
        logData.performedByEmployee = actor.id;
        logData.userId = null;
      } else {
        logData.userId = actor ? actor.id : null;
        logData.performedByEmployee = null;
      }
      await ActivityLog.create(logData, { transaction: t });

      return CustomerCreditService.formatAccountDTO(account, outstandingSaleCount);
    };

    if (externalTx) {
      return executeStatusUpdate(externalTx);
    } else {
      return sequelize.transaction(executeStatusUpdate);
    }
  }

  /**
   * Transactionally updates paymentTermsDays (1..365) with pessimistic locking and audit logging.
   */
  static async updatePaymentTerms({
    customerId,
    organizationId,
    shopId = null,
    paymentTermsDays,
    reason = null,
    actor = null,
    transaction: externalTx = null
  }) {
    const validTermsDays = CustomerCreditValidationService.validatePaymentTermsDays(paymentTermsDays);

    const executeTermsUpdate = async (t) => {
      const account = await CustomerCreditAccount.findOne({
        where: { customerId, organizationId },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      if (!account) {
        const err = new Error('Credit account not found');
        err.statusCode = 404;
        err.code = 'CREDIT_ACCOUNT_NOT_FOUND';
        throw err;
      }

      CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);
      CustomerCreditValidationService.validateAccountStatus(account, 'modify_limit');

      const previousTermsDays = Number(account.paymentTermsDays || 30);
      const preservedBalance = account.currentBalance;
      account.paymentTermsDays = validTermsDays;

      const existingMeta = account.metadata || {};
      const auditEntry = {
        previousTermsDays,
        newTermsDays: validTermsDays,
        changedAt: new Date().toISOString(),
        changedBy: actor ? actor.id : null,
        changedByType: actor && actor.isEmployee ? 'employee' : 'user',
        reason: reason ? String(reason).trim() : null
      };
      const termsHistory = Array.isArray(existingMeta.termsAuditHistory)
        ? [...existingMeta.termsAuditHistory, auditEntry]
        : [auditEntry];
      account.metadata = {
        ...existingMeta,
        termsAuditHistory: termsHistory,
        lastTermsUpdatedAt: auditEntry.changedAt
      };

      await account.save({ transaction: t });

      if (account.currentBalance !== preservedBalance) {
        throw new Error('CRITICAL INVARIANT VIOLATION: currentBalance was mutated during payment terms update.');
      }

      const logShopId = shopId || account.originatingShopId;
      if (!logShopId) {
        const error = new Error('Branch context (shopId) is required for audit attribution during payment terms update.');
        error.statusCode = 400;
        error.code = 'AUDIT_BRANCH_REQUIRED';
        throw error;
      }

      const logData = {
        shopId: logShopId,
        action: 'CUSTOMER_CREDIT_TERMS_UPDATED',
        entity: 'CustomerCreditAccount',
        entityId: String(account.id),
        details: `Credit payment terms updated from ${previousTermsDays} days to ${validTermsDays} days. Reason: ${auditEntry.reason || 'None provided'}`
      };
      if (actor && actor.isEmployee) {
        logData.performedByEmployee = actor.id;
        logData.userId = null;
      } else {
        logData.userId = actor ? actor.id : null;
        logData.performedByEmployee = null;
      }
      await ActivityLog.create(logData, { transaction: t });

      const outstandingSaleCount = await this.countOutstandingCreditSales({
        customerId,
        organizationId,
        transaction: t
      });

      return CustomerCreditService.formatAccountDTO(account, outstandingSaleCount);
    };

    if (externalTx) {
      return executeTermsUpdate(externalTx);
    }
    return sequelize.transaction(executeTermsUpdate);
  }

  /**
   * Applies a credit sale transaction to a customer's credit account inside an existing transaction.
   *
   * FINANCIAL & SECURITY INVARIANTS:
   * 1. Transaction is strictly mandatory. Must be invoked within the caller's managed transaction.
   * 2. Integer cents arithmetic prevents floating-point precision drift. Rejects non-finite/malformed amounts.
   * 3. Requires a registered customer belonging to the authenticated organization.
   * 4. Reloads and pessimistically locks the Sale row inside transaction t.
   * 5. Validates Sale belongs to the same customer, branch, and organization (via Shop relation).
   * 6. Strictly enforces historical NULL rule: rejects sales with missing/NULL amountPaid.
   * 7. Enforces Sale eligibility: rejects cancelled sales and fully settled sales.
   * 8. Strictly checks account existence: does NOT implicitly create missing accounts (throws 404).
   * 9. Acquires pessimistic row lock (SELECT ... FOR UPDATE) on CustomerCreditAccount.
   * 10. Strictly enforces account status ('active') and available credit ceiling.
   * 11. Deterministic idempotency: generates bounded SHA-256 key, checks existing ledger before mutation,
   *     and returns idempotent replay without double-mutating balance.
   * 12. Calendar-day due date calculation in Africa/Nairobi: rejects past dates and due dates exceeding paymentTermsDays.
   * 13. Mutates account.currentBalance atomically by creditAmount in integer cents.
   * 14. Inserts immutable append-only CustomerCreditLedgerEntry (canonical entryType: 'CREDIT_SALE').
   * 15. Inserts ActivityLog within the transaction.
   *
   * @param {Object} params
   * @param {Object} params.sale - The Sale instance or object with ID
   * @param {number|string} params.creditAmount - The amount being purchased on credit
   * @param {number} params.customerId - Customer ID
   * @param {number} params.organizationId - Tenant organization ID
   * @param {number} params.shopId - Active shop/branch ID
   * @param {Object} params.actor - Authenticated user/employee
   * @param {Date|string} [params.dueDate] - Optional custom due date
   * @param {Object} params.transaction - Mandatory Sequelize transaction
   * @returns {Promise<Object>} Execution result { account, ledgerEntry, creditDueDate, creditAmount, previousBalance, newBalance, idempotent }
   */
  static async applyCreditSaleTransaction({
    sale,
    creditAmount,
    customerId,
    organizationId,
    shopId,
    actor,
    dueDate = null,
    transaction
  }) {
    // Invariant 1: Caller must provide transaction
    if (!transaction) {
      const err = new Error('Transaction is required for applyCreditSaleTransaction');
      err.statusCode = 500;
      err.code = 'TRANSACTION_REQUIRED';
      throw err;
    }

    // Invariant 2: Sale instance is required
    if (!sale || !sale.id) {
      const err = new Error('Valid sale instance with ID is required for credit application');
      err.statusCode = 400;
      err.code = 'INVALID_SALE_INSTANCE';
      throw err;
    }

    // Invariant 3: Validate registered customer & organization tenancy
    if (!customerId) {
      const err = new Error('A registered customer is required for credit sales. Walk-in credit sales are forbidden.');
      err.statusCode = 400;
      err.code = 'CUSTOMER_REQUIRED_FOR_CREDIT';
      throw err;
    }

    const customer = await Customer.findOne({
      where: { id: customerId, organizationId },
      transaction
    });

    if (!customer) {
      const err = new Error('Customer not found in this organization');
      err.statusCode = 404;
      err.code = 'CUSTOMER_NOT_FOUND';
      throw err;
    }

    // Invariant 4: Monetary validation (integer cents, non-floating-point, positive decimal)
    const creditAmountCents = parseMonetaryToCents(creditAmount, 'Credit amount');
    if (creditAmountCents <= 0) {
      const err = new Error('Credit amount must be greater than zero');
      err.statusCode = 400;
      err.code = 'INVALID_CREDIT_AMOUNT';
      throw err;
    }

    // Invariant 5: Reload and lock the Sale record inside caller transaction t
    const dbSale = await Sale.findByPk(sale.id, {
      transaction,
      lock: transaction.LOCK.UPDATE
    });

    if (!dbSale) {
      const err = new Error('Sale not found');
      err.statusCode = 404;
      err.code = 'SALE_NOT_FOUND';
      throw err;
    }

    // Verify Sale Customer
    if (dbSale.customerId !== customerId) {
      const err = new Error('Sale customer does not match the credit account customer');
      err.statusCode = 400;
      err.code = 'SALE_CUSTOMER_MISMATCH';
      throw err;
    }

    // Verify Sale Branch
    if (dbSale.shopId !== shopId) {
      const err = new Error('Sale branch does not match the active transaction branch');
      err.statusCode = 400;
      err.code = 'SALE_BRANCH_MISMATCH';
      throw err;
    }

    // Verify Branch belongs to Organization (Sale-Organization relation via Shop)
    const shop = await Shop.findOne({
      where: { id: dbSale.shopId, organizationId },
      transaction
    });

    if (!shop) {
      const err = new Error('Sale not found');
      err.statusCode = 404;
      err.code = 'SALE_NOT_FOUND';
      throw err;
    }

    // Invariant 6: Sale Eligibility & Historical NULL payment rule
    // Strict fail-closed Sale status validation: reject missing, null, empty, or whitespace-only status values
    if (
      dbSale.saleStatus === null ||
      dbSale.saleStatus === undefined ||
      typeof dbSale.saleStatus !== 'string' ||
      dbSale.saleStatus.trim() === ''
    ) {
      const err = new Error(
        `Sale saleStatus is required and cannot be null, empty, or whitespace. (current saleStatus: '${dbSale.saleStatus}')`
      );
      err.statusCode = 400;
      err.code = 'SALE_STATUS_INELIGIBLE';
      throw err;
    }

    if (
      dbSale.status === null ||
      dbSale.status === undefined ||
      typeof dbSale.status !== 'string' ||
      dbSale.status.trim() === ''
    ) {
      const err = new Error(
        `Sale status is required and cannot be null, empty, or whitespace. (current status: '${dbSale.status}')`
      );
      err.statusCode = 400;
      err.code = 'SALE_STATUS_INELIGIBLE';
      throw err;
    }

    const normSaleStatus = dbSale.saleStatus.trim().toLowerCase();
    const normStatus = dbSale.status.trim().toLowerCase();

    // Disallowed statuses: cancellations, all refund states, failures
    const DISALLOWED_SALE_STATUSES = new Set([
      'cancelled',
      'refunded',
      'partially_refunded',
      'partial_refund',
      'failed'
    ]);

    // Permitted operational statuses for credit application (fail-closed model)
    const PERMITTED_SALE_STATUSES = new Set([
      'pending',
      'confirmed',
      'processing',
      'completed'
    ]);

    const PERMITTED_STATUSES = new Set([
      'pending',
      'completed'
    ]);

    if (DISALLOWED_SALE_STATUSES.has(normSaleStatus) || DISALLOWED_SALE_STATUSES.has(normStatus)) {
      const err = new Error(
        `Cannot apply credit to a sale with status '${dbSale.saleStatus || dbSale.status}'. Refunded or cancelled transactions are ineligible for credit.`
      );
      err.statusCode = 400;
      err.code = 'SALE_STATUS_INELIGIBLE';
      throw err;
    }

    // Fail-closed check: require known, supported status values
    if (!PERMITTED_SALE_STATUSES.has(normSaleStatus)) {
      const err = new Error(
        `Sale has unsupported or unknown saleStatus '${dbSale.saleStatus}' and is ineligible for credit.`
      );
      err.statusCode = 400;
      err.code = 'SALE_STATUS_INELIGIBLE';
      throw err;
    }

    if (!PERMITTED_STATUSES.has(normStatus)) {
      const err = new Error(
        `Sale has unsupported or unknown status '${dbSale.status}' and is ineligible for credit.`
      );
      err.statusCode = 400;
      err.code = 'SALE_STATUS_INELIGIBLE';
      throw err;
    }

    if (dbSale.paymentStatus === 'completed') {
      const err = new Error('Sale is already fully settled');
      err.statusCode = 400;
      err.code = 'SALE_ALREADY_SETTLED';
      throw err;
    }

    if (dbSale.total === null || dbSale.total === undefined) {
      const err = new Error('Sale total is required for credit application');
      err.statusCode = 400;
      err.code = 'SALE_TOTAL_REQUIRED';
      throw err;
    }

    if (dbSale.amountPaid === null || dbSale.amountPaid === undefined) {
      const err = new Error('Sale has unknown/NULL payment breakdown and is not eligible for credit application. Legacy sales cannot be converted to credit.');
      err.statusCode = 400;
      err.code = 'INELIGIBLE_HISTORICAL_SALE_NULL_PAYMENT';
      throw err;
    }

    const saleTotalCents = parseMonetaryToCents(dbSale.total, 'Sale total');
    const saleAmountPaidCents = parseMonetaryToCents(dbSale.amountPaid, 'Sale amount paid');
    const outstandingSaleBalanceCents = saleTotalCents - saleAmountPaidCents;

    if (outstandingSaleBalanceCents <= 0) {
      const err = new Error('Sale has no remaining unpaid balance');
      err.statusCode = 400;
      err.code = 'SALE_NO_OUTSTANDING_BALANCE';
      throw err;
    }

    if (creditAmountCents > outstandingSaleBalanceCents) {
      const err = new Error(
        `Credit amount (${toCurrency(creditAmountCents)}) exceeds outstanding sale balance (${toCurrency(outstandingSaleBalanceCents)})`
      );
      err.statusCode = 400;
      err.code = 'CREDIT_EXCEEDS_SALE_BALANCE';
      throw err;
    }

    // Invariant 7: Pessimistically lock CustomerCreditAccount. Missing account throws 404 (NEVER implicitly create)
    const account = await CustomerCreditAccount.findOne({
      where: {
        customerId,
        organizationId
      },
      lock: transaction.LOCK.UPDATE,
      transaction
    });

    if (!account) {
      const err = new Error('Customer has no credit account. An authorized manager must establish and activate a credit account before credit sales can be issued.');
      err.statusCode = 404;
      err.code = 'CREDIT_ACCOUNT_NOT_FOUND';
      throw err;
    }

    // Invariant 8: Account Status checks
    if (account.status === 'suspended') {
      const err = new Error('Customer credit account is suspended. Credit sales cannot be issued.');
      err.statusCode = 400;
      err.code = 'CREDIT_ACCOUNT_SUSPENDED';
      throw err;
    }

    if (account.status === 'closed') {
      const err = new Error('Customer credit account is closed. Credit sales cannot be issued.');
      err.statusCode = 400;
      err.code = 'CREDIT_ACCOUNT_CLOSED';
      throw err;
    }

    if (account.status !== 'active') {
      const err = new Error(`Customer credit account is not active (current status: ${account.status}).`);
      err.statusCode = 400;
      err.code = 'CREDIT_ACCOUNT_NOT_ACTIVE';
      throw err;
    }

    // Invariant 9: Deterministic Idempotency Key & Safe Replay Check inside the lock
    const operationTag = sale.idempotencyKey ? String(sale.idempotencyKey) : 'default';
    const hashDigest = crypto
      .createHash('sha256')
      .update(`credit_sale:${organizationId}:${dbSale.id}:${operationTag}`)
      .digest('hex');
    const ledgerKey = `cs_${hashDigest.slice(0, 50)}`; // Strictly 53 characters, bounded <= 64 chars

    const existingLedger = await CustomerCreditLedgerEntry.findOne({
      where: {
        organizationId,
        saleId: dbSale.id,
        entryType: 'CREDIT_SALE'
      },
      transaction,
      lock: transaction.LOCK.UPDATE
    });

    if (existingLedger) {
      const existingDebitCents = parseMonetaryToCents(existingLedger.debitAmount, 'Existing debit amount');
      if (existingDebitCents !== creditAmountCents || existingLedger.customerId !== customerId) {
        const err = new Error(`Credit sale already processed for sale ${dbSale.id} with conflicting amount or customer`);
        err.statusCode = 409;
        err.code = 'CREDIT_SALE_IDEMPOTENCY_CONFLICT';
        throw err;
      }

      // Safe idempotent replay: do not mutate balance, do not re-insert ledger
      return {
        success: true,
        account: CustomerCreditService.formatAccountDTO(account),
        ledgerEntry: existingLedger,
        creditDueDate: existingLedger.dueDate,
        creditAmount: toCurrency(existingDebitCents),
        previousBalance: parseMonetaryToCents(existingLedger.previousBalance) / 100,
        newBalance: parseMonetaryToCents(existingLedger.runningBalance) / 100,
        idempotent: true
      };
    }

    // Invariant 10: Integer cents credit limit ceiling check
    const creditLimitCents = parseMonetaryToCents(account.creditLimit, 'Credit limit');
    const currentBalanceCents = parseMonetaryToCents(account.currentBalance, 'Current balance');
    const availableCreditCents = Math.max(0, creditLimitCents - currentBalanceCents);

    if (creditAmountCents > availableCreditCents) {
      const err = new Error(
        `Credit limit exceeded. Requested: ${toCurrency(creditAmountCents)}, Available: ${toCurrency(availableCreditCents)} (Limit: ${toCurrency(creditLimitCents)}, Balance: ${toCurrency(currentBalanceCents)}).`
      );
      err.statusCode = 400;
      err.code = 'INSUFFICIENT_CREDIT_LIMIT';
      err.details = {
        requested: toCurrency(creditAmountCents),
        available: toCurrency(availableCreditCents),
        creditLimit: toCurrency(creditLimitCents),
        currentBalance: toCurrency(currentBalanceCents)
      };
      throw err;
    }

    // Invariant 11: Calendar-based due date calculation in Africa/Nairobi
    const todayParts = getCalendarDateParts(new Date(), TIMEZONE_NAIROBI);
    const termDays = Number(account.paymentTermsDays) || 30;
    const maxDueDateStr = addCalendarDays(todayParts.year, todayParts.month, todayParts.day, termDays);

    let calculatedDueDate;
    if (dueDate !== undefined && dueDate !== null) {
      // Algorithmic calendar validation: strictly rejects rollover dates (e.g. 2026-02-31, 2026-13-01)
      // and malformed, empty, or non-string inputs. Only null and undefined may fall back to default terms.
      const dueParts = validateAndParseCalendarDate(dueDate, 'Due date');
      if (dueParts.dateStr < todayParts.dateStr) {
        const err = new Error(`Due date (${dueParts.dateStr}) cannot be in the past`);
        err.statusCode = 400;
        err.code = 'DUE_DATE_IN_PAST';
        throw err;
      }
      if (dueParts.dateStr > maxDueDateStr) {
        const err = new Error(
          `Due date (${dueParts.dateStr}) exceeds maximum payment terms of ${termDays} days (${maxDueDateStr})`
        );
        err.statusCode = 400;
        err.code = 'DUE_DATE_EXCEEDS_PAYMENT_TERMS';
        throw err;
      }
      calculatedDueDate = new Date(Date.UTC(dueParts.year, dueParts.month - 1, dueParts.day, 12, 0, 0));
    } else {
      const maxParts = getCalendarDateParts(new Date(maxDueDateStr + 'T12:00:00Z'), TIMEZONE_NAIROBI);
      calculatedDueDate = new Date(Date.UTC(maxParts.year, maxParts.month - 1, maxParts.day, 12, 0, 0));
    }

    // Invariant 12: Mutate balance in integer cents
    const newBalanceCents = currentBalanceCents + creditAmountCents;
    account.currentBalance = toCurrency(newBalanceCents);
    await account.save({ transaction });

    // Invariant 13: Insert immutable CustomerCreditLedgerEntry (canonical entryType: 'CREDIT_SALE')
    const ledgerEntry = await CustomerCreditLedgerEntry.create({
      creditAccountId: account.id,
      organizationId,
      shopId,
      customerId,
      saleId: dbSale.id,
      entryType: 'CREDIT_SALE',
      debitAmount: toCurrency(creditAmountCents),
      creditAmount: 0.00,
      previousBalance: toCurrency(currentBalanceCents),
      runningBalance: toCurrency(newBalanceCents),
      idempotencyKey: ledgerKey,
      reference: dbSale.invoiceNumber || String(dbSale.id),
      dueDate: calculatedDueDate,
      notes: `Credit sale for invoice ${dbSale.invoiceNumber || dbSale.id}`,
      metadata: {
        saleId: dbSale.id,
        invoiceNumber: dbSale.invoiceNumber || null,
        creditAmount: toCurrency(creditAmountCents),
        previousBalance: toCurrency(currentBalanceCents),
        newBalance: toCurrency(newBalanceCents),
        dueDate: calculatedDueDate.toISOString()
      },
      recordedByUserId: !actor?.isEmployee ? (actor ? actor.id : null) : null,
      recordedByEmployeeId: actor && actor.isEmployee ? actor.id : null
    }, { transaction });

    // Invariant 14: Transactional ActivityLog
    const logData = {
      shopId,
      action: 'CUSTOMER_CREDIT_SALE_ISSUED',
      entity: 'Sale',
      entityId: String(dbSale.id),
      details: `Credit sale of ${toCurrency(creditAmountCents).toFixed(2)} applied to customer ${customerId}. New balance: ${toCurrency(newBalanceCents).toFixed(2)}`
    };
    if (actor && actor.isEmployee) {
      logData.performedByEmployee = actor.id;
      logData.userId = null;
    } else {
      logData.userId = actor ? actor.id : null;
      logData.performedByEmployee = null;
    }
    await ActivityLog.create(logData, { transaction });

    // D2: If the customer held prepaid credit (currentBalanceCents < 0) before this sale,
    // automatically allocate unallocated completed repayments in FIFO order against this invoice
    // so invoice amountDue/amountPaid stay in exact lockstep with the ledger balance.
    let prepaidAppliedCents = 0;
    if (currentBalanceCents < 0) {
      let saleDueCents = parseMonetaryToCents(dbSale.amountDue, 'Sale amount due');
      let salePaidCents = parseMonetaryToCents(dbSale.amountPaid, 'Sale amount paid');
      let remainingPrepaidBudgetCents = Math.min(-currentBalanceCents, saleDueCents);

      if (remainingPrepaidBudgetCents > 0) {
        const prepaidPayments = await CustomerCreditPayment.findAll({
          where: {
            organizationId,
            customerId,
            creditAccountId: account.id,
            status: 'completed',
            unallocatedAmount: { [Op.gt]: 0 }
          },
          order: [['paidAt', 'ASC'], ['id', 'ASC']],
          lock: transaction.LOCK.UPDATE,
          transaction
        });

        for (const pmt of prepaidPayments) {
          if (remainingPrepaidBudgetCents <= 0 || saleDueCents <= 0) break;
          const unallocCents = parseMonetaryToCents(pmt.unallocatedAmount, 'Prepayment unallocated amount');
          const allocCents = parseMonetaryToCents(pmt.allocatedAmount, 'Prepayment allocated amount');
          if (unallocCents <= 0) continue;

          const consumeCents = Math.min(remainingPrepaidBudgetCents, unallocCents, saleDueCents);
          await CustomerCreditPaymentAllocation.create({
            paymentId: pmt.id,
            saleId: dbSale.id,
            creditAccountId: account.id,
            allocatedAmount: toCurrency(consumeCents),
            notes: 'Automatic prepaid credit application at checkout'
          }, { transaction });

          pmt.allocatedAmount = toCurrency(allocCents + consumeCents);
          pmt.unallocatedAmount = toCurrency(unallocCents - consumeCents);
          await pmt.save({ transaction, fields: ['allocatedAmount', 'unallocatedAmount', 'updatedAt'] });

          saleDueCents -= consumeCents;
          salePaidCents += consumeCents;
          remainingPrepaidBudgetCents -= consumeCents;
          prepaidAppliedCents += consumeCents;
        }

        if (prepaidAppliedCents > 0) {
          dbSale.amountPaid = toCurrency(salePaidCents);
          dbSale.amountDue = toCurrency(saleDueCents);
          dbSale.paymentStatus = saleDueCents === 0
            ? 'completed'
            : (salePaidCents > 0 ? 'partially_paid' : 'unpaid');
          await dbSale.save({ transaction, fields: ['amountPaid', 'amountDue', 'paymentStatus', 'updatedAt'] });

          if (sale && typeof sale.set === 'function') {
            sale.set({
              amountPaid: dbSale.amountPaid,
              amountDue: dbSale.amountDue,
              paymentStatus: dbSale.paymentStatus
            }, { raw: true });
            if (typeof sale.changed === 'function') {
              sale.changed('amountPaid', false);
              sale.changed('amountDue', false);
              sale.changed('paymentStatus', false);
            }
          }

          await ActivityLog.create({
            shopId,
            userId: actor && !actor.isEmployee ? actor.id : null,
            performedByEmployee: actor && actor.isEmployee ? actor.id : null,
            action: 'CUSTOMER_CREDIT_PREPAYMENT_APPLIED',
            entity: 'Sale',
            entityId: String(dbSale.id),
            details: `Applied ${toCurrency(prepaidAppliedCents).toFixed(2)} of customer prepaid credit to invoice ${dbSale.invoiceNumber || dbSale.id}. Remaining invoice amountDue: ${toCurrency(saleDueCents).toFixed(2)}.`
          }, { transaction });
        }
      }
    }

    return {
      success: true,
      account: CustomerCreditService.formatAccountDTO(account),
      ledgerEntry,
      creditDueDate: calculatedDueDate,
      creditAmount: toCurrency(creditAmountCents),
      prepaidApplied: toCurrency(prepaidAppliedCents),
      previousBalance: toCurrency(currentBalanceCents),
      newBalance: toCurrency(newBalanceCents),
      idempotent: false
    };
  }

  /**
   * Fails closed with UNALLOCATED_REPAYMENTS_PRESENT when the customer has
   * completed repayments with unallocatedAmount > 0 AND the credit-backed sale
   * being refunded or cancelled still has open receivable balance (amountDue > 0,
   * where a receivable reduction is possible). Settled invoices (amountDue = 0)
   * are not blocked. Must be executed AFTER locking CustomerCreditAccount, using
   * a plain aggregate with NO CustomerCreditPayment row lock.
   */
  static async assertNoBlockingUnallocatedRepayments({
    account,
    organizationId,
    hasOpenSaleAmountDue = false,
    transaction
  }) {
    if (!transaction) {
      const err = new Error('Transaction is required for assertNoBlockingUnallocatedRepayments');
      err.statusCode = 500;
      err.code = 'TRANSACTION_REQUIRED';
      throw err;
    }
    CustomerCreditValidationService.validateAccountOwnership(account, organizationId, account?.customerId);

    // Settled invoices (amountDue === 0) cannot reduce receivables (Part 1 = 0),
    // so unallocated repayments elsewhere on the account must not block their refund/cancellation.
    if (!hasOpenSaleAmountDue) {
      return { unallocatedCents: 0, openInvoiceCount: 0 };
    }

    const aggregate = await CustomerCreditPayment.findOne({
      where: {
        organizationId,
        customerId: account.customerId,
        creditAccountId: account.id,
        status: 'completed',
        unallocatedAmount: { [Op.gt]: 0 }
      },
      attributes: [
        [sequelize.fn('COUNT', sequelize.col('id')), 'paymentCount'],
        [sequelize.fn('COALESCE', sequelize.fn('SUM', sequelize.col('unallocatedAmount')), 0), 'totalUnallocated']
      ],
      raw: true,
      transaction
    });

    const unallocatedCents = parseMonetaryToCents(
      aggregate?.totalUnallocated ?? 0,
      'Unallocated repayments total'
    );
    if (unallocatedCents <= 0) {
      return { unallocatedCents: 0, openInvoiceCount: 0 };
    }

    const openInvoiceCount = await CustomerCreditService.countOutstandingCreditSales({
      customerId: account.customerId,
      organizationId,
      transaction
    });

    const err = new Error(
      'Customer has unallocated credit repayments while open credit invoices exist. An organisation-wide manager or owner must allocate existing repayments to open invoices first before refunding or cancelling a credit sale.'
    );
    err.statusCode = 409;
    err.code = 'UNALLOCATED_REPAYMENTS_PRESENT';
    err.details = {
      unallocatedAmount: toCurrency(unallocatedCents),
      unallocatedPaymentCount: Number(aggregate?.paymentCount || 0),
      openInvoiceCount: Math.max(openInvoiceCount, 1),
      resolution: 'An organisation-wide manager or owner must allocate existing repayments across branches first.'
    };
    throw err;
  }

  /**
   * Verifies exact ledger-to-invoice receivable consistency on a credit-backed sale:
   *   sale.amountDue == CREDIT_SALE debit - sum(REFUND_CREDIT entries) - sum(allocations) - sum(BAD_DEBT_WRITEOFF entries)
   * Fails closed with CREDIT_LEDGER_ENTRY_MISSING if no CREDIT_SALE entry exists,
   * or CREDIT_LEDGER_SALE_DISCREPANCY if any invariant disagrees.
   */
  static async verifySaleCreditLedgerConsistency({
    sale,
    account,
    organizationId,
    transaction
  }) {
    if (!transaction) {
      const err = new Error('Transaction is required for verifySaleCreditLedgerConsistency');
      err.statusCode = 500;
      err.code = 'TRANSACTION_REQUIRED';
      throw err;
    }
    if (!sale || !sale.id) {
      const err = new Error('Valid sale instance is required for credit consistency check');
      err.statusCode = 400;
      err.code = 'INVALID_SALE_INSTANCE';
      throw err;
    }
    CustomerCreditValidationService.validateAccountOwnership(account, organizationId, sale.customerId);

    const ledgerEntries = await CustomerCreditLedgerEntry.findAll({
      where: {
        organizationId,
        saleId: sale.id,
        entryType: { [Op.in]: ['CREDIT_SALE', 'REFUND_CREDIT', 'ADJUSTMENT'] }
      },
      order: [['id', 'ASC']],
      lock: transaction.LOCK.SHARE,
      transaction
    });

    const creditSaleEntries = ledgerEntries.filter((entry) => entry.entryType === 'CREDIT_SALE');
    if (creditSaleEntries.length === 0) {
      const err = new Error(`Credit-backed sale ${sale.id} has no canonical CREDIT_SALE ledger entry; refund or cancellation is refused.`);
      err.statusCode = 409;
      err.code = 'CREDIT_LEDGER_ENTRY_MISSING';
      throw err;
    }
    if (creditSaleEntries.length > 1) {
      const err = new Error(`Credit-backed sale ${sale.id} has ${creditSaleEntries.length} CREDIT_SALE ledger entries; refund or cancellation is refused.`);
      err.statusCode = 409;
      err.code = 'CREDIT_LEDGER_SALE_DISCREPANCY';
      throw err;
    }

    const canonicalEntry = creditSaleEntries[0];
    if (
      Number(canonicalEntry.creditAccountId) !== Number(account.id) ||
      Number(canonicalEntry.customerId) !== Number(sale.customerId)
    ) {
      const err = new Error('Credit ledger entry customer or account attribution disagrees with the sale.');
      err.statusCode = 409;
      err.code = 'CREDIT_LEDGER_SALE_DISCREPANCY';
      throw err;
    }

    if (
      sale.amountDue === null ||
      sale.amountDue === undefined ||
      sale.amountPaid === null ||
      sale.amountPaid === undefined
    ) {
      const err = new Error('Credit-backed sale is missing amountDue or amountPaid values.');
      err.statusCode = 409;
      err.code = 'CREDIT_LEDGER_SALE_DISCREPANCY';
      throw err;
    }

    const creditSaleDebitCents = parseMonetaryToCents(canonicalEntry.debitAmount, 'CREDIT_SALE debitAmount');
    const refundCreditEntries = ledgerEntries.filter((entry) => entry.entryType === 'REFUND_CREDIT');
    for (const rEntry of refundCreditEntries) {
      if (
        Number(rEntry.creditAccountId) !== Number(account.id) ||
        Number(rEntry.customerId) !== Number(sale.customerId)
      ) {
        const err = new Error('Existing REFUND_CREDIT ledger entry attribution disagrees with the sale.');
        err.statusCode = 409;
        err.code = 'CREDIT_LEDGER_SALE_DISCREPANCY';
        throw err;
      }
    }
    const priorRefundCreditCents = refundCreditEntries.reduce(
      (sum, entry) => sum + parseMonetaryToCents(entry.creditAmount, 'REFUND_CREDIT creditAmount'),
      0
    );

    const writeOffEntries = ledgerEntries.filter(
      (entry) => entry.entryType === 'ADJUSTMENT' && entry.metadata?.adjustmentSubtype === 'BAD_DEBT_WRITEOFF'
    );
    for (const wEntry of writeOffEntries) {
      if (
        Number(wEntry.creditAccountId) !== Number(account.id) ||
        Number(wEntry.customerId) !== Number(sale.customerId)
      ) {
        const err = new Error('Existing BAD_DEBT_WRITEOFF ledger entry attribution disagrees with the sale.');
        err.statusCode = 409;
        err.code = 'CREDIT_LEDGER_SALE_DISCREPANCY';
        throw err;
      }
    }
    const priorWriteOffCents = writeOffEntries.reduce(
      (sum, entry) => sum + parseMonetaryToCents(entry.creditAmount, 'BAD_DEBT_WRITEOFF creditAmount'),
      0
    );

    const allocations = await CustomerCreditPaymentAllocation.findAll({
      where: { saleId: sale.id },
      order: [['id', 'ASC']],
      lock: transaction.LOCK.SHARE,
      transaction
    });
    for (const alloc of allocations) {
      if (Number(alloc.creditAccountId) !== Number(account.id)) {
        const err = new Error('Payment allocation account attribution disagrees with the sale credit account.');
        err.statusCode = 409;
        err.code = 'CREDIT_LEDGER_SALE_DISCREPANCY';
        throw err;
      }
    }
    const allocatedCents = allocations.reduce(
      (sum, alloc) => sum + parseMonetaryToCents(alloc.allocatedAmount, 'Allocated amount'),
      0
    );

    const saleAmountDueCents = parseMonetaryToCents(sale.amountDue, 'Sale amountDue');
    const expectedAmountDueCents = creditSaleDebitCents - priorRefundCreditCents - allocatedCents - priorWriteOffCents;

    if (saleAmountDueCents < 0 || saleAmountDueCents !== expectedAmountDueCents) {
      const err = new Error(
        `Credit ledger and sale receivable disagree for sale ${sale.id}: sale.amountDue=${toCurrency(saleAmountDueCents).toFixed(2)}, expected=${toCurrency(expectedAmountDueCents).toFixed(2)}.`
      );
      err.statusCode = 409;
      err.code = 'CREDIT_LEDGER_SALE_DISCREPANCY';
      err.details = {
        saleId: sale.id,
        saleAmountDue: toCurrency(saleAmountDueCents),
        expectedAmountDue: toCurrency(expectedAmountDueCents),
        creditSaleDebit: toCurrency(creditSaleDebitCents),
        priorRefundCredit: toCurrency(priorRefundCreditCents),
        allocatedRepayments: toCurrency(allocatedCents),
        priorWriteOffs: toCurrency(priorWriteOffCents)
      };
      throw err;
    }

    return {
      creditSaleEntry: canonicalEntry,
      refundCreditEntries,
      writeOffEntries,
      allocations,
      creditSaleDebitCents,
      priorRefundCreditCents,
      priorWriteOffCents,
      allocatedCents,
      saleAmountDueCents
    };
  }

  /**
   * Posts an immutable REFUND_CREDIT ledger entry (credit side) and lowers
   * CustomerCreditAccount.currentBalance atomically inside the caller's transaction.
   *
   * Permits debt reduction across all account statuses ('active', 'suspended', 'closed')
   * and for deactivated customers. Derives a deterministic idempotency key from
   * organizationId + saleId + the refund's own idempotency key / refund IDs.
   */
  static async recordCreditRefund({
    account,
    sale,
    creditRefundCents,
    organizationId,
    shopId,
    refundIdempotencyKey = null,
    refundIds = [],
    creditNoteNumber = null,
    reason = null,
    isCancellation = false,
    actor = null,
    transaction
  }) {
    if (!transaction) {
      const err = new Error('Transaction is required for recordCreditRefund');
      err.statusCode = 500;
      err.code = 'TRANSACTION_REQUIRED';
      throw err;
    }
    if (!sale || !sale.id) {
      const err = new Error('Valid sale instance is required for recordCreditRefund');
      err.statusCode = 400;
      err.code = 'INVALID_SALE_INSTANCE';
      throw err;
    }
    if (!Number.isSafeInteger(creditRefundCents) || creditRefundCents <= 0) {
      const err = new Error('Credit refund amount in cents must be a positive integer');
      err.statusCode = 400;
      err.code = 'INVALID_CREDIT_REFUND_AMOUNT';
      throw err;
    }

    const opType = isCancellation ? 'cancel' : 'refund';
    CustomerCreditValidationService.validateAccountOwnership(account, organizationId, sale.customerId);
    CustomerCreditValidationService.validateAccountStatus(account, opType);

    const customer = await Customer.findOne({
      where: { id: sale.customerId, organizationId },
      transaction
    });
    CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
    CustomerCreditValidationService.validateCustomerEligibleForCredit(customer, { operation: opType });

    const shop = await Shop.findOne({
      where: { id: shopId, organizationId },
      attributes: ['id'],
      transaction
    });
    if (!shop || Number(sale.shopId) !== Number(shopId)) {
      const err = new Error('Sale branch does not belong to the authorized organization');
      err.statusCode = 404;
      err.code = 'SALE_NOT_FOUND';
      throw err;
    }

    const normalizedIds = Array.isArray(refundIds)
      ? refundIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b)
      : [];
    const refundDiscriminator = (typeof refundIdempotencyKey === 'string' && refundIdempotencyKey.trim() !== '')
      ? `idem:${refundIdempotencyKey.trim()}`
      : (normalizedIds.length > 0
        ? `rfids:${normalizedIds.join(',')}`
        : (isCancellation ? 'cancel' : null));

    if (!refundDiscriminator) {
      const err = new Error('A deterministic refund idempotency key or refund ID is required for REFUND_CREDIT ledger posting.');
      err.statusCode = 400;
      err.code = 'REFUND_IDEMPOTENCY_REQUIRED';
      throw err;
    }

    const digest = crypto
      .createHash('sha256')
      .update(`credit_refund:${organizationId}:${sale.id}:${refundDiscriminator}`)
      .digest('hex')
      .slice(0, 50);
    const ledgerKey = `cfr_${digest}`;

    const existingLedger = await CustomerCreditLedgerEntry.findOne({
      where: { idempotencyKey: ledgerKey },
      transaction
    });
    if (existingLedger) {
      const existingCreditCents = parseMonetaryToCents(existingLedger.creditAmount, 'Existing REFUND_CREDIT amount');
      if (
        existingLedger.entryType !== 'REFUND_CREDIT' ||
        Number(existingLedger.organizationId) !== Number(organizationId) ||
        Number(existingLedger.saleId) !== Number(sale.id) ||
        Number(existingLedger.customerId) !== Number(sale.customerId) ||
        existingCreditCents !== creditRefundCents
      ) {
        const err = new Error('Conflicting REFUND_CREDIT ledger entry already exists for this idempotency key.');
        err.statusCode = 409;
        err.code = 'CREDIT_REFUND_IDEMPOTENCY_CONFLICT';
        throw err;
      }

      return {
        idempotent: true,
        ledgerEntry: existingLedger,
        creditRefundCents,
        creditRefundAmount: toCurrency(creditRefundCents),
        previousBalance: toCurrency(parseMonetaryToCents(existingLedger.previousBalance, 'Previous balance')),
        newBalance: toCurrency(parseMonetaryToCents(existingLedger.runningBalance, 'Running balance')),
        account
      };
    }

    const previousBalanceCents = parseMonetaryToCents(account.currentBalance, 'Current balance');
    const maxReducibleCents = Math.max(0, previousBalanceCents);
    if (creditRefundCents > maxReducibleCents) {
      const err = new Error(
        `Credit refund portion (${toCurrency(creditRefundCents).toFixed(2)}) exceeds reducible customer credit balance (${toCurrency(maxReducibleCents).toFixed(2)}).`
      );
      err.statusCode = 409;
      err.code = 'CREDIT_REFUND_EXCEEDS_BALANCE';
      throw err;
    }

    const newBalanceCents = previousBalanceCents - creditRefundCents;
    account.currentBalance = toCurrency(newBalanceCents);
    await account.save({ transaction });

    const referenceStr = creditNoteNumber ||
      (isCancellation
        ? `CANCEL-${sale.invoiceNumber || sale.id}`
        : `REFUND-${sale.invoiceNumber || sale.id}`);
    const defaultNote = isCancellation
      ? `Credit receivable reversed for cancelled sale ${sale.invoiceNumber || sale.id}`
      : `Credit receivable reduced by refund ${creditNoteNumber || sale.invoiceNumber || sale.id}`;
    const noteText = reason ? String(reason).trim() : defaultNote;

    const actorIsEmp = Boolean(actor && actor.isEmployee);
    const actorRawId = actor?.id;
    const resolvedUserId = (!actorIsEmp && actorRawId !== null && actorRawId !== undefined && /^\d+$/.test(String(actorRawId)))
      ? parseInt(String(actorRawId), 10)
      : null;
    const resolvedEmpId = (actorIsEmp && actorRawId) ? String(actorRawId) : null;

    const ledgerEntry = await CustomerCreditLedgerEntry.create({
      creditAccountId: account.id,
      organizationId,
      shopId,
      customerId: sale.customerId,
      saleId: sale.id,
      paymentId: null,
      entryType: 'REFUND_CREDIT',
      debitAmount: 0.00,
      creditAmount: toCurrency(creditRefundCents),
      previousBalance: toCurrency(previousBalanceCents),
      runningBalance: toCurrency(newBalanceCents),
      idempotencyKey: ledgerKey,
      reference: String(referenceStr).slice(0, 100),
      dueDate: null,
      notes: noteText,
      metadata: {
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber || null,
        creditNoteNumber: creditNoteNumber || null,
        refundIds: normalizedIds,
        isCancellation: Boolean(isCancellation),
        creditRefundCents,
        creditRefundAmount: toCurrency(creditRefundCents),
        previousBalanceCents,
        previousBalance: toCurrency(previousBalanceCents),
        newBalanceCents,
        newBalance: toCurrency(newBalanceCents)
      },
      recordedByUserId: resolvedUserId,
      recordedByEmployeeId: resolvedEmpId
    }, { transaction });

    await ActivityLog.create({
      shopId,
      action: isCancellation ? 'CUSTOMER_CREDIT_SALE_CANCELLED' : 'CUSTOMER_CREDIT_REFUND_APPLIED',
      entity: 'Sale',
      entityId: String(sale.id),
      details: `${isCancellation ? 'Cancelled credit sale' : 'Applied credit refund'} for sale ${sale.invoiceNumber || sale.id}: receivable reduced by ${toCurrency(creditRefundCents).toFixed(2)} (balance ${toCurrency(previousBalanceCents).toFixed(2)} -> ${toCurrency(newBalanceCents).toFixed(2)})`,
      userId: resolvedUserId,
      performedByEmployee: resolvedEmpId
    }, { transaction });

    return {
      idempotent: false,
      ledgerEntry,
      creditRefundCents,
      creditRefundAmount: toCurrency(creditRefundCents),
      previousBalance: toCurrency(previousBalanceCents),
      newBalance: toCurrency(newBalanceCents),
      account
    };
  }

  /**
   * Manager/Admin-approved bad-debt write-off (Phase A1).
   *
   * Appends one immutable ADJUSTMENT ledger entry per affected invoice in FIFO order
   * (without altering existing payment allocation rows or inflating Sale.amountPaid /
   * cash collected metrics). Fails closed if open debt exists in branches outside
   * `authorizedShopIds`.
   */
  static async writeOffDebt({
    customerId,
    organizationId,
    shopId,
    authorizedShopIds = null,
    amount,
    reason,
    idempotencyKey,
    actor = null
  }) {
    const amountCents = parseMonetaryToCents(amount, 'Write-off amount');
    if (amountCents <= 0 || amountCents > MAX_DECIMAL_10_2_CENTS) {
      const err = new Error('Write-off amount must be greater than zero and cannot exceed 99,999,999.99.');
      err.statusCode = 400;
      err.code = 'INVALID_WRITEOFF_AMOUNT';
      throw err;
    }

    const normalizedReason = typeof reason === 'string' ? reason.trim() : '';
    if (normalizedReason.length < 5 || normalizedReason.length > 500) {
      const err = new Error('A write-off reason of 5 to 500 characters is required.');
      err.statusCode = 400;
      err.code = 'INVALID_WRITEOFF_REASON';
      throw err;
    }

    const rawIdempotencyKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!rawIdempotencyKey || rawIdempotencyKey.length > 64) {
      const err = new Error('A valid Idempotency-Key header of 1 to 64 characters is required.');
      err.statusCode = 400;
      err.code = 'INVALID_IDEMPOTENCY_KEY';
      throw err;
    }

    const scopedShopIds = [...new Set((authorizedShopIds || [])
      .map(Number)
      .filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!scopedShopIds.length) {
      const err = new Error('At least one authorized branch is required to write off bad debt.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }

    const batchKey = 'wo_' + crypto
      .createHash('sha256')
      .update(`credit_writeoff:${organizationId}:${rawIdempotencyKey}`)
      .digest('hex')
      .slice(0, 44);
    const firstLedgerKey = `${batchKey}_0`;
    const requestHash = crypto.createHash('sha256').update(JSON.stringify({
      organizationId: Number(organizationId),
      customerId: Number(customerId),
      amountCents,
      reason: normalizedReason
    })).digest('hex');

    const conflictError = () => {
      const err = new Error('This idempotency key has already been used for a different write-off request.');
      err.statusCode = 409;
      err.code = 'WRITEOFF_IDEMPOTENCY_CONFLICT';
      return err;
    };

    const buildReplay = async (firstEntry, transaction = null) => {
      if (!firstEntry.metadata?.requestHash || firstEntry.metadata.requestHash !== requestHash) {
        throw conflictError();
      }
      const batchEntries = await CustomerCreditLedgerEntry.findAll({
        where: {
          organizationId,
          creditAccountId: firstEntry.creditAccountId,
          entryType: 'ADJUSTMENT',
          idempotencyKey: { [Op.startsWith]: `${batchKey}_` }
        },
        order: [['id', 'ASC']],
        transaction,
        lock: transaction ? transaction.LOCK.UPDATE : undefined
      });
      const account = await CustomerCreditAccount.findOne({
        where: { id: firstEntry.creditAccountId, customerId, organizationId },
        transaction,
        lock: transaction ? transaction.LOCK.UPDATE : undefined
      });
      CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);
      const outstandingSaleCount = await this.countOutstandingCreditSales({
        customerId,
        organizationId,
        transaction
      });
      const prevBal = batchEntries.length
        ? toCurrency(parseMonetaryToCents(batchEntries[0].previousBalance, 'Previous balance'))
        : toCurrency(parseMonetaryToCents(account.currentBalance, 'Current balance'));
      const newBal = batchEntries.length
        ? toCurrency(parseMonetaryToCents(batchEntries[batchEntries.length - 1].runningBalance, 'Running balance'))
        : prevBal;
      const totalWrittenOff = batchEntries.reduce(
        (sum, entry) => sum + parseMonetaryToCents(entry.creditAmount, 'Write-off creditAmount'),
        0
      );
      const affectedInvoices = batchEntries.map((entry) => {
        const remainingAmountDueCents = parseMonetaryToCents(
          entry.metadata?.remainingInvoiceDue ?? 0,
          'Remaining invoice due'
        );
        return {
          saleId: Number(entry.saleId || entry.metadata?.saleId),
          invoiceNumber: entry.metadata?.invoiceNumber || null,
          shopId: Number(entry.shopId),
          writtenOffAmount: toCurrency(parseMonetaryToCents(
            entry.metadata?.writeOffAmount ?? entry.creditAmount,
            'Invoice write-off amount'
          )),
          remainingAmountDue: toCurrency(remainingAmountDueCents),
          paymentStatus: entry.metadata?.paymentStatus || (remainingAmountDueCents === 0 ? 'completed' : 'unpaid')
        };
      });

      return {
        success: true,
        idempotent: true,
        batchKey,
        entries: batchEntries,
        affectedInvoices,
        writtenOffAmount: toCurrency(totalWrittenOff),
        previousBalance: prevBal,
        newBalance: newBal,
        account: this.formatAccountDTO(account, outstandingSaleCount)
      };
    };

    const executeWriteOff = async (transaction) => {
      const existingFirst = await CustomerCreditLedgerEntry.findOne({
        where: { idempotencyKey: firstLedgerKey },
        transaction
      });
      if (existingFirst) {
        return buildReplay(existingFirst, transaction);
      }

      const customer = await Customer.findOne({
        where: { id: customerId, organizationId },
        transaction
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
      CustomerCreditValidationService.validateCustomerEligibleForCredit(customer, 'refund');

      const activeShop = await Shop.findOne({
        where: { id: shopId, organizationId, active: true },
        transaction
      });
      CustomerCreditValidationService.validateShopBelongsToOrganization(activeShop, organizationId);

      // Lock order: CustomerCreditAccount -> Sale (consistent with refunds & repayments)
      const account = await CustomerCreditAccount.findOne({
        where: { customerId, organizationId },
        lock: transaction.LOCK.UPDATE,
        transaction
      });
      CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);
      if (account.status === 'closed') {
        const err = new Error('Customer credit account is closed.');
        err.statusCode = 400;
        err.code = 'ACCOUNT_CLOSED';
        throw err;
      }

      const replayAfterLock = await CustomerCreditLedgerEntry.findOne({
        where: { idempotencyKey: firstLedgerKey },
        transaction,
        lock: transaction.LOCK.UPDATE
      });
      if (replayAfterLock) {
        return buildReplay(replayAfterLock, transaction);
      }

      const previousBalanceCents = parseMonetaryToCents(account.currentBalance, 'Current account balance');
      if (previousBalanceCents <= 0) {
        const err = new Error('Customer has no positive outstanding receivable balance to write off.');
        err.statusCode = 409;
        err.code = 'NO_WRITEOFF_BALANCE';
        throw err;
      }

      const allOrgShops = await Shop.findAll({
        where: { organizationId },
        attributes: ['id'],
        raw: true,
        transaction
      });
      const allOrgShopIds = allOrgShops.map((s) => Number(s.id));
      const openInvoices = allOrgShopIds.length > 0
        ? await Sale.findAll({
          where: buildOutstandingCreditSaleWhere({ customerId, shopIds: allOrgShopIds }),
          order: [['createdAt', 'ASC'], ['id', 'ASC']],
          lock: transaction.LOCK.UPDATE,
          transaction
        })
        : [];

      const authorizedSet = new Set(scopedShopIds);
      const inaccessibleInvoices = openInvoices.filter((inv) => !authorizedSet.has(Number(inv.shopId)));
      if (inaccessibleInvoices.length > 0) {
        const err = new Error(
          'Customer has open credit invoices in branches outside your authorized scope. An organisation-wide admin or owner must process this write-off.'
        );
        err.statusCode = 409;
        err.code = 'WRITEOFF_REQUIRES_ORG_SCOPE';
        err.details = {
          inaccessibleInvoiceCount: inaccessibleInvoices.length
        };
        throw err;
      }

      const openInvoicesDueCents = openInvoices.reduce(
        (sum, inv) => sum + parseMonetaryToCents(inv.amountDue, 'Invoice amountDue'),
        0
      );
      if (openInvoicesDueCents <= 0) {
        const err = new Error('Customer has no open credit invoices eligible for FIFO write-off.');
        err.statusCode = 409;
        err.code = 'NO_WRITEOFF_INVOICES';
        throw err;
      }

      const maxWritableCents = Math.min(previousBalanceCents, openInvoicesDueCents);
      if (amountCents > maxWritableCents) {
        const err = new Error(
          `Write-off amount (${toCurrency(amountCents).toFixed(2)}) exceeds eligible open receivable balance (${toCurrency(maxWritableCents).toFixed(2)}).`
        );
        err.statusCode = 409;
        err.code = 'WRITEOFF_EXCEEDS_ELIGIBLE_DEBT';
        err.details = {
          requestedAmount: toCurrency(amountCents),
          maxWritableAmount: toCurrency(maxWritableCents),
          accountBalance: toCurrency(previousBalanceCents),
          openInvoicesTotal: toCurrency(openInvoicesDueCents)
        };
        throw err;
      }

      const actorIsEmp = Boolean(actor && actor.isEmployee);
      const actorRawId = actor?.id;
      const resolvedUserId = (!actorIsEmp && actorRawId !== null && actorRawId !== undefined && /^\d+$/.test(String(actorRawId)))
        ? parseInt(String(actorRawId), 10)
        : null;
      const resolvedEmpId = (actorIsEmp && actorRawId) ? String(actorRawId) : null;

      let remainingCents = amountCents;
      let runningBalanceCents = previousBalanceCents;
      const createdEntries = [];
      const affectedInvoices = [];

      for (const invoice of openInvoices) {
        if (remainingCents <= 0) break;
        const dueCents = parseMonetaryToCents(invoice.amountDue, 'Invoice amountDue');
        const paidCents = parseMonetaryToCents(invoice.amountPaid, 'Invoice amountPaid');
        if (dueCents <= 0) continue;

        const writeOffForInvoiceCents = Math.min(remainingCents, dueCents);
        const nextDueCents = dueCents - writeOffForInvoiceCents;
        const prevInvoiceMeta = invoice.metadata && typeof invoice.metadata === 'object' ? invoice.metadata : {};
        const prevInvWriteOffCents = parseMonetaryToCents(prevInvoiceMeta.writtenOffAmount || 0, 'Invoice writtenOffAmount');

        invoice.amountDue = toCurrency(nextDueCents);
        invoice.paymentStatus = nextDueCents === 0
          ? 'completed'
          : (paidCents > 0 ? 'partially_paid' : 'unpaid');
        invoice.metadata = {
          ...prevInvoiceMeta,
          writtenOffAmount: toCurrency(prevInvWriteOffCents + writeOffForInvoiceCents),
          lastWriteOffAt: new Date().toISOString(),
          lastWriteOffBatchKey: batchKey
        };
        await invoice.save({
          transaction,
          fields: ['amountDue', 'paymentStatus', 'metadata', 'updatedAt']
        });

        const entryPrevCents = runningBalanceCents;
        const entryNextCents = entryPrevCents - writeOffForInvoiceCents;
        const idx = createdEntries.length;

        const ledgerEntry = await CustomerCreditLedgerEntry.create({
          creditAccountId: account.id,
          organizationId,
          shopId: invoice.shopId,
          customerId,
          saleId: invoice.id,
          paymentId: null,
          entryType: 'ADJUSTMENT',
          debitAmount: 0.00,
          creditAmount: toCurrency(writeOffForInvoiceCents),
          previousBalance: toCurrency(entryPrevCents),
          runningBalance: toCurrency(entryNextCents),
          idempotencyKey: `${batchKey}_${idx}`,
          reference: `WO-${invoice.invoiceNumber || invoice.id}`.slice(0, 100),
          dueDate: null,
          notes: `Bad-debt write-off: ${normalizedReason}`,
          metadata: {
            adjustmentSubtype: 'BAD_DEBT_WRITEOFF',
            writeOffBatchKey: batchKey,
            requestHash,
            reason: normalizedReason,
            saleId: invoice.id,
            invoiceNumber: invoice.invoiceNumber || null,
            writeOffAmount: toCurrency(writeOffForInvoiceCents),
            previousInvoiceDue: toCurrency(dueCents),
            remainingInvoiceDue: toCurrency(nextDueCents),
            paymentStatus: invoice.paymentStatus
          },
          recordedByUserId: resolvedUserId,
          recordedByEmployeeId: resolvedEmpId
        }, { transaction });

        createdEntries.push(ledgerEntry);
        affectedInvoices.push({
          saleId: invoice.id,
          invoiceNumber: invoice.invoiceNumber || null,
          shopId: invoice.shopId,
          writtenOffAmount: toCurrency(writeOffForInvoiceCents),
          remainingAmountDue: toCurrency(nextDueCents),
          paymentStatus: invoice.paymentStatus
        });
        runningBalanceCents = entryNextCents;
        remainingCents -= writeOffForInvoiceCents;
      }

      const finalBalanceCents = runningBalanceCents;
      account.currentBalance = toCurrency(finalBalanceCents);
      await account.save({ transaction });

      await ActivityLog.create({
        shopId,
        action: 'CUSTOMER_CREDIT_WRITEOFF',
        entity: 'CustomerCreditAccount',
        entityId: String(account.id),
        details: `Bad-debt write-off of ${toCurrency(amountCents).toFixed(2)} for customer ${customerId} across ${affectedInvoices.length} invoice(s). Balance moved from ${toCurrency(previousBalanceCents).toFixed(2)} to ${toCurrency(finalBalanceCents).toFixed(2)}. Reason: ${normalizedReason}`,
        userId: resolvedUserId,
        performedByEmployee: resolvedEmpId
      }, { transaction });

      const outstandingSaleCount = await this.countOutstandingCreditSales({
        customerId,
        organizationId,
        transaction
      });

      return {
        success: true,
        idempotent: false,
        batchKey,
        entries: createdEntries,
        affectedInvoices,
        writtenOffAmount: toCurrency(amountCents),
        previousBalance: toCurrency(previousBalanceCents),
        newBalance: toCurrency(finalBalanceCents),
        account: this.formatAccountDTO(account, outstandingSaleCount)
      };
    };

    try {
      return await sequelize.transaction(executeWriteOff);
    } catch (err) {
      const isUniqueCollision = err instanceof UniqueConstraintError ||
        err.name === 'SequelizeUniqueConstraintError';
      if (isUniqueCollision) {
        const winner = await CustomerCreditLedgerEntry.findOne({
          where: { idempotencyKey: firstLedgerKey }
        });
        if (winner) {
          return buildReplay(winner);
        }
      }
      throw err;
    }
  }

  /**
   * Records a cash repayment against the customer's organization-wide credit account.
   *
   * The payment is intentionally left unallocated in this gate. The account balance
   * is reduced at receipt time; later invoice allocation must never reduce it again.
   * All financial writes and the audit log are committed atomically.
   */
  static async recordCashRepayment({
    customerId,
    organizationId,
    shopId,
    authorizedShopIds = null,
    amount,
    idempotencyKey,
    paymentReference = null,
    notes = null,
    actor = null
  }) {
    const amountCents = parseMonetaryToCents(amount, 'Repayment amount');
    if (amountCents <= 0) {
      const err = new Error('Repayment amount must be greater than zero.');
      err.statusCode = 400;
      err.code = 'INVALID_REPAYMENT_AMOUNT';
      throw err;
    }
    if (amountCents > MAX_DECIMAL_10_2_CENTS) {
      const err = new Error('Repayment amount cannot exceed 99,999,999.99.');
      err.statusCode = 400;
      err.code = 'INVALID_REPAYMENT_AMOUNT';
      throw err;
    }

    const rawIdempotencyKey = typeof idempotencyKey === 'string'
      ? idempotencyKey.trim()
      : '';
    if (!rawIdempotencyKey || rawIdempotencyKey.length > 64) {
      const err = new Error('A valid Idempotency-Key header of 1 to 64 characters is required.');
      err.statusCode = 400;
      err.code = 'INVALID_IDEMPOTENCY_KEY';
      throw err;
    }

    const normalizedReference = paymentReference === null || paymentReference === undefined
      ? null
      : (String(paymentReference).trim() || null);
    if (normalizedReference && normalizedReference.length > 100) {
      const err = new Error('Payment reference cannot exceed 100 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_PAYMENT_REFERENCE';
      throw err;
    }

    const normalizedNotes = notes === null || notes === undefined
      ? null
      : String(notes).trim();
    if (normalizedNotes && normalizedNotes.length > 2000) {
      const err = new Error('Repayment notes cannot exceed 2000 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_REPAYMENT_NOTES';
      throw err;
    }

    const paymentIdempotencyKey = 'cr_' + crypto
      .createHash('sha256')
      .update(`cash_repayment_key:${organizationId}:${rawIdempotencyKey}`)
      .digest('hex')
      .slice(0, 50);
    const ledgerIdempotencyKey = 'crl_' + crypto
      .createHash('sha256')
      .update(`cash_repayment_ledger:${paymentIdempotencyKey}`)
      .digest('hex')
      .slice(0, 48);
    const requestHash = crypto.createHash('sha256').update(JSON.stringify({
      organizationId: Number(organizationId),
      customerId: Number(customerId),
      shopId: Number(shopId),
      amountCents,
      paymentMethod: 'cash',
      paymentReference: normalizedReference,
      notes: normalizedNotes
    })).digest('hex');

    const conflictError = () => {
      const err = new Error('This idempotency key has already been used for a different repayment request.');
      err.statusCode = 409;
      err.code = 'REPAYMENT_IDEMPOTENCY_CONFLICT';
      return err;
    };

    const buildReplayResult = async (payment, transaction = null) => {
      const storedHash = payment.metadata && payment.metadata.requestHash;
      if (!storedHash || storedHash !== requestHash) {
        throw conflictError();
      }

      const account = await CustomerCreditAccount.findOne({
        where: { id: payment.creditAccountId, customerId, organizationId },
        transaction,
        // A replay may follow a locking read after waiting on the account row.
        // Force a current read so MySQL REPEATABLE READ cannot return the pre-payment snapshot.
        lock: transaction ? transaction.LOCK.UPDATE : undefined
      });
      CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);

      const ledgerEntry = await CustomerCreditLedgerEntry.findOne({
        where: { paymentId: payment.id, entryType: 'REPAYMENT' },
        transaction,
        // Match the payment's committed state even if this transaction established an older snapshot.
        lock: transaction ? transaction.LOCK.UPDATE : undefined
      });
      if (!ledgerEntry) {
        const err = new Error('The original repayment record is incomplete and cannot be replayed safely.');
        err.statusCode = 409;
        err.code = 'REPAYMENT_REPLAY_INCOMPLETE';
        throw err;
      }

      const outstandingSaleCount = await this.countOutstandingCreditSales({
        customerId,
        organizationId,
        transaction
      });

      return {
        success: true,
        payment,
        ledgerEntry,
        account: this.formatAccountDTO(account, outstandingSaleCount),
        previousBalance: toCurrency(parseMonetaryToCents(ledgerEntry.previousBalance, 'Previous balance')),
        newBalance: toCurrency(parseMonetaryToCents(ledgerEntry.runningBalance, 'Running balance')),
        idempotent: true
      };
    };

    const executeRepayment = async (transaction) => {
      // Fast replay path for a previously committed request.
      const existingPayment = await CustomerCreditPayment.findOne({
        where: { idempotencyKey: paymentIdempotencyKey },
        transaction
      });
      if (existingPayment) {
        return buildReplayResult(existingPayment, transaction);
      }

      const customer = await Customer.findOne({
        where: { id: customerId, organizationId },
        transaction
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
      CustomerCreditValidationService.validateCustomerEligibleForCredit(customer, 'repayment');

      const shop = await Shop.findOne({
        where: { id: shopId, organizationId, active: true },
        transaction
      });
      CustomerCreditValidationService.validateShopBelongsToOrganization(shop, organizationId);

      // Serialize all repayments and credit sales against the shared account row.
      const account = await CustomerCreditAccount.findOne({
        where: { customerId, organizationId },
        lock: transaction.LOCK.UPDATE,
        transaction
      });
      CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);
      // D3: Repayments are permitted across active, suspended, and closed accounts without mutating status.
      CustomerCreditValidationService.validateAccountStatus(account, 'repayment');

      // A concurrent request may have committed while this transaction waited on the account lock.
      const replayAfterLock = await CustomerCreditPayment.findOne({
        where: { idempotencyKey: paymentIdempotencyKey },
        transaction,
        lock: transaction.LOCK.UPDATE
      });
      if (replayAfterLock) {
        return buildReplayResult(replayAfterLock, transaction);
      }

      // D2: Overpayment on repayment is accepted; portion up to outstanding balance clears debt,
      // and any excess is recorded as customer PREPAYMENT (negative currentBalance).
      const previousBalanceCents = parseMonetaryToCents(account.currentBalance, 'Current account balance');
      const debtClearedCents = Math.min(amountCents, Math.max(0, previousBalanceCents));
      const prepaymentCents = amountCents - debtClearedCents;
      const newBalanceCents = previousBalanceCents - amountCents;
      if (Math.abs(newBalanceCents) > MAX_DECIMAL_10_2_CENTS) {
        const err = new Error('Repayment would exceed the maximum supported account balance magnitude of 99,999,999.99.');
        err.statusCode = 400;
        err.code = 'REPAYMENT_EXCEEDS_BALANCE_LIMIT';
        throw err;
      }
      if (Math.abs(newBalanceCents) > MAX_DECIMAL_10_2_CENTS) {
        const err = new Error('Repayment would exceed the maximum supported account balance magnitude of 99,999,999.99.');
        err.statusCode = 400;
        err.code = 'REPAYMENT_EXCEEDS_BALANCE_LIMIT';
        throw err;
      }

      const payment = await CustomerCreditPayment.create({
        organizationId,
        shopId,
        creditAccountId: account.id,
        customerId,
        amount: toCurrency(amountCents),
        paymentMethod: 'cash',
        paymentReference: normalizedReference,
        idempotencyKey: paymentIdempotencyKey,
        paidAt: new Date(),
        status: 'completed',
        allocatedAmount: 0.00,
        unallocatedAmount: toCurrency(amountCents),
        notes: normalizedNotes,
        metadata: {
          source: 'customer_credit_repayment',
          requestHash,
          paymentMethod: 'cash',
          debtClearedAmount: toCurrency(debtClearedCents),
          prepaymentAmount: toCurrency(prepaymentCents),
          hasPrepayment: prepaymentCents > 0,
          previousBalance: toCurrency(previousBalanceCents),
          newBalance: toCurrency(newBalanceCents)
        },
        recordedByUserId: actor && !actor.isEmployee ? actor.id : null,
        recordedByEmployeeId: actor && actor.isEmployee ? actor.id : null
      }, { transaction });

      // Receipt-time balance reduction occurs exactly once, independently of invoice allocation.
      account.currentBalance = toCurrency(newBalanceCents);
      await account.save({ transaction });

      const receiptNumber = `CRP-${payment.id}`;
      const defaultLedgerNote = prepaymentCents > 0
        ? `Cash repayment received (${receiptNumber}) — includes Prepaid credit of ${toCurrency(prepaymentCents).toFixed(2)}`
        : `Cash repayment received (${receiptNumber})`;
      const ledgerEntry = await CustomerCreditLedgerEntry.create({
        creditAccountId: account.id,
        organizationId,
        shopId,
        customerId,
        paymentId: payment.id,
        saleId: null,
        entryType: 'REPAYMENT',
        debitAmount: 0.00,
        creditAmount: toCurrency(amountCents),
        previousBalance: toCurrency(previousBalanceCents),
        runningBalance: toCurrency(newBalanceCents),
        idempotencyKey: ledgerIdempotencyKey,
        reference: normalizedReference || receiptNumber,
        dueDate: null,
        notes: normalizedNotes || defaultLedgerNote,
        metadata: {
          paymentId: payment.id,
          receiptNumber,
          paymentMethod: 'cash',
          amount: toCurrency(amountCents),
          debtClearedAmount: toCurrency(debtClearedCents),
          prepaymentAmount: toCurrency(prepaymentCents),
          hasPrepayment: prepaymentCents > 0,
          previousBalance: toCurrency(previousBalanceCents),
          newBalance: toCurrency(newBalanceCents)
        },
        recordedByUserId: actor && !actor.isEmployee ? actor.id : null,
        recordedByEmployeeId: actor && actor.isEmployee ? actor.id : null
      }, { transaction });

      const logData = {
        shopId,
        action: 'CUSTOMER_CREDIT_REPAYMENT_RECORDED',
        entity: 'CustomerCreditPayment',
        entityId: String(payment.id),
        details: `Cash repayment of ${toCurrency(amountCents).toFixed(2)} recorded for customer ${customerId}. Balance moved from ${toCurrency(previousBalanceCents).toFixed(2)} to ${toCurrency(newBalanceCents).toFixed(2)}` +
          (prepaymentCents > 0 ? ` (Prepaid credit: ${toCurrency(prepaymentCents).toFixed(2)}).` : '.')
      };
      if (actor && actor.isEmployee) {
        logData.performedByEmployee = actor.id;
        logData.userId = null;
      } else {
        logData.userId = actor ? actor.id : null;
        logData.performedByEmployee = null;
      }
      await ActivityLog.create(logData, { transaction });

      // Phase 3 Automatic FIFO Allocation across authorized branches so settled invoices stop ageing immediately
      const effectiveShopIds = Array.isArray(authorizedShopIds) && authorizedShopIds.length > 0
        ? authorizedShopIds
        : [shopId];
      const allocationResult = await this._allocatePaymentFIFOInTransaction({
        account,
        payment,
        customerId,
        organizationId,
        authorizedShopIds: effectiveShopIds,
        actor,
        notes: 'Automatic FIFO allocation on cash repayment',
        transaction
      });

      const outstandingSaleCount = await this.countOutstandingCreditSales({
        customerId,
        organizationId,
        transaction
      });

      return {
        success: true,
        payment,
        ledgerEntry,
        allocation: allocationResult,
        account: this.formatAccountDTO(account, outstandingSaleCount),
        previousBalance: toCurrency(previousBalanceCents),
        newBalance: toCurrency(newBalanceCents),
        idempotent: false
      };
    };

    try {
      return await sequelize.transaction(executeRepayment);
    } catch (err) {
      // Recover only after Sequelize has rolled back the losing transaction.
      const isUniqueCollision = err instanceof UniqueConstraintError ||
        err.name === 'SequelizeUniqueConstraintError';
      if (isUniqueCollision) {
        const winner = await CustomerCreditPayment.findOne({
          where: { idempotencyKey: paymentIdempotencyKey }
        });
        if (winner) {
          return buildReplayResult(winner);
        }
      }
      throw err;
    }
  }

  /**
   * Looks up a confirmed C2B receipt within the caller's authorized branch scope.
   * The returned amount is read-only evidence sourced from the stored callback.
   */
  static async getConfirmedMpesaPayment({
    customerId,
    organizationId,
    transactionId,
    authorizedShopIds
  }) {
    const receipt = typeof transactionId === 'string' ? transactionId.trim().toUpperCase() : '';
    if (!receipt || receipt.length > 64) {
      const err = new Error('A valid M-Pesa receipt number is required.');
      err.statusCode = 400;
      err.code = 'INVALID_MPESA_RECEIPT';
      throw err;
    }
    const shopIds = [...new Set((authorizedShopIds || []).map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!shopIds.length) {
      const err = new Error('No authorized branches are available to look up this payment.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }

    const customer = await Customer.findOne({
      where: { id: customerId, organizationId }
    });
    CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
    const account = await CustomerCreditAccount.findOne({
      where: { customerId, organizationId }
    });
    CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);

    const { MpesaIncomingPayment, SystemSettings } = require('../models');
    const incoming = await MpesaIncomingPayment.findOne({
      where: { transactionId: receipt, shopId: { [Op.in]: shopIds } }
    });
    if (!incoming) {
      const err = new Error('Confirmed M-Pesa payment not found in an authorized branch.');
      err.statusCode = 404;
      err.code = 'MPESA_PAYMENT_NOT_FOUND';
      throw err;
    }
    if (incoming.status !== 'unclaimed' || incoming.claimedBySaleId || incoming.claimedByCreditPaymentId) {
      const err = new Error('This M-Pesa receipt has already been claimed.');
      err.statusCode = 409;
      err.code = 'MPESA_PAYMENT_ALREADY_CLAIMED';
      throw err;
    }

    const shopId = Number(incoming.shopId);
    const shortcode = String(
      incoming.rawPayload?.BusinessShortCode || incoming.rawPayload?.ShortCode || ''
    ).trim();
    if (!shortcode) {
      const err = new Error('This incoming payment lacks verifiable shortcode evidence.');
      err.statusCode = 409;
      err.code = 'MPESA_SHORTCODE_UNVERIFIED';
      throw err;
    }
    const settings = await SystemSettings.findAll({
      where: {
        [Op.or]: [
          { paybillNumber: shortcode },
          { tillNumber: shortcode }
        ]
      },
      attributes: ['shopId'],
      limit: 2
    });
    const mappedShopIds = [...new Set(settings.map(setting => Number(setting.shopId)))];
    if (mappedShopIds.length !== 1 || mappedShopIds[0] !== shopId) {
      const err = new Error('The payment shortcode does not map uniquely to this branch.');
      err.statusCode = 409;
      err.code = 'MPESA_SHORTCODE_MISMATCH';
      throw err;
    }

    const shop = await Shop.findOne({
      where: { id: shopId, organizationId, active: true }
    });
    CustomerCreditValidationService.validateShopBelongsToOrganization(shop, organizationId);

    const amountCents = parseMonetaryToCents(incoming.amount, 'Confirmed M-Pesa amount');
    if (amountCents <= 0) {
      const err = new Error('Confirmed M-Pesa amount is invalid.');
      err.statusCode = 409;
      err.code = 'INVALID_CONFIRMED_MPESA_AMOUNT';
      throw err;
    }

    const mpesaService = require('./mpesaService');
    const rawSenderMsisdn = mpesaService.extractIncomingMsisdn(incoming);
    const msisdnCheck = mpesaService.doesMsisdnMatchPhone(rawSenderMsisdn, customer.phone);

    return {
      transactionId: incoming.transactionId,
      amount: amountCents / 100,
      msisdn: mpesaService.maskMsisdn(rawSenderMsisdn),
      msisdnMatchesCustomer: Boolean(msisdnCheck.matched),
      billRefNumber: incoming.billRefNumber || null,
      transactionTime: incoming.transactionTime || null,
      receivedAt: incoming.createdAt,
      shopId
    };
  }

  /**
   * Claims a Safaricom-confirmed C2B receipt as a customer credit repayment.
   * The amount, receipt and shop are always sourced from the locked incoming-payment row.
   */
  static async recordMpesaRepayment({
    customerId,
    organizationId,
    transactionId,
    authorizedShopIds,
    actor = null,
    notes = null,
    overrideReason = null,
    actorCanOverrideMsisdn = true
  }) {
    const receipt = typeof transactionId === 'string' ? transactionId.trim().toUpperCase() : '';
    if (!receipt || receipt.length > 64) {
      const err = new Error('A valid confirmed M-Pesa receipt number is required.');
      err.statusCode = 400;
      err.code = 'INVALID_MPESA_RECEIPT';
      throw err;
    }
    const shopIds = [...new Set((authorizedShopIds || []).map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!shopIds.length) {
      const err = new Error('No authorized branches are available to claim this payment.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }
    const normalizedNotes = notes == null ? null : String(notes).trim();
    if (normalizedNotes && normalizedNotes.length > 2000) {
      const err = new Error('Repayment notes cannot exceed 2000 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_REPAYMENT_NOTES';
      throw err;
    }

    const normalizedOverrideReason = overrideReason == null ? null : String(overrideReason).trim();
    if (normalizedOverrideReason && normalizedOverrideReason.length > 500) {
      const err = new Error('Manager override reason cannot exceed 500 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_OVERRIDE_REASON';
      throw err;
    }

    const mpesaService = require('./mpesaService');

    // Optional Daraja Transaction Status API pre-claim check (behind MPESA_C2B_VERIFY_TRANSACTION_STATUS=true; off by default)
    if (String(process.env.MPESA_C2B_VERIFY_TRANSACTION_STATUS || '').trim().toLowerCase() === 'true') {
      const { MpesaIncomingPayment: PreIncoming } = require('../models');
      const preRow = await PreIncoming.findOne({
        where: { transactionId: receipt, shopId: { [Op.in]: shopIds } },
        attributes: ['id', 'amount', 'shopId', 'status']
      });
      if (preRow && preRow.status === 'unclaimed') {
        await mpesaService.verifyC2bTransactionBeforeClaim({
          transactionId: receipt,
          expectedAmountCents: parseMonetaryToCents(preRow.amount, 'Confirmed M-Pesa amount'),
          shopId: Number(preRow.shopId)
        });
      }
    }

    const paymentIdempotencyKey = 'mp_' + crypto.createHash('sha256')
      .update(`mpesa_credit_repayment:${receipt}`).digest('hex').slice(0, 50);
    const ledgerIdempotencyKey = 'mpl_' + crypto.createHash('sha256')
      .update(`mpesa_credit_repayment_ledger:${paymentIdempotencyKey}`).digest('hex').slice(0, 48);
    const requestHashFor = (shopId, amountCents) => crypto.createHash('sha256').update(JSON.stringify({
      organizationId: Number(organizationId),
      customerId: Number(customerId),
      shopId: Number(shopId),
      receipt,
      amountCents,
      paymentMethod: 'mpesa'
    })).digest('hex');

    return sequelize.transaction(async (transaction) => {
      const { MpesaIncomingPayment } = require('../models');
      const incoming = await MpesaIncomingPayment.findOne({
        where: { transactionId: receipt },
        transaction,
        lock: transaction.LOCK.UPDATE
      });
      if (!incoming || !incoming.shopId || !shopIds.includes(Number(incoming.shopId))) {
        const err = new Error('Confirmed M-Pesa payment not found in an authorized branch.');
        err.statusCode = 404;
        err.code = 'MPESA_PAYMENT_NOT_FOUND';
        throw err;
      }

      const shopId = Number(incoming.shopId);
      // Re-verify the original callback shortcode at claim time. This prevents
      // pre-hardening records created by the former arbitrary-shop fallback from
      // being treated as trustworthy payment evidence.
      const callbackShortcode = String(
        incoming.rawPayload?.BusinessShortCode || incoming.rawPayload?.ShortCode || ''
      ).trim();
      if (!callbackShortcode) {
        const err = new Error('This incoming payment lacks verifiable shortcode evidence and cannot be claimed.');
        err.statusCode = 409;
        err.code = 'MPESA_SHORTCODE_UNVERIFIED';
        throw err;
      }
      const { SystemSettings } = require('../models');
      const shortcodeSettings = await SystemSettings.findAll({
        where: {
          [Op.or]: [
            { paybillNumber: callbackShortcode },
            { tillNumber: callbackShortcode }
          ]
        },
        attributes: ['shopId'],
        transaction,
        limit: 2
      });
      const shortcodeShopIds = [...new Set(shortcodeSettings.map(setting => Number(setting.shopId)))];
      if (shortcodeShopIds.length !== 1 || shortcodeShopIds[0] !== shopId) {
        const err = new Error('The payment shortcode no longer maps uniquely to this branch.');
        err.statusCode = 409;
        err.code = 'MPESA_SHORTCODE_MISMATCH';
        throw err;
      }

      const shop = await Shop.findOne({
        where: { id: shopId, organizationId, active: true },
        transaction
      });
      CustomerCreditValidationService.validateShopBelongsToOrganization(shop, organizationId);

      const amountCents = parseMonetaryToCents(incoming.amount, 'Confirmed M-Pesa amount');
      if (amountCents <= 0 || amountCents > MAX_DECIMAL_10_2_CENTS) {
        const err = new Error('Confirmed M-Pesa amount is invalid.');
        err.statusCode = 409;
        err.code = 'INVALID_CONFIRMED_MPESA_AMOUNT';
        throw err;
      }
      const requestHash = requestHashFor(shopId, amountCents);

      if (incoming.status === 'claimed') {
        if (incoming.claimedByCreditPaymentId) {
          const existing = await CustomerCreditPayment.findOne({
            where: {
              id: incoming.claimedByCreditPaymentId,
              customerId,
              organizationId,
              paymentMethod: 'mpesa',
              idempotencyKey: paymentIdempotencyKey
            },
            transaction,
            lock: transaction.LOCK.UPDATE
          });
          if (existing && existing.metadata?.requestHash === requestHash &&
              parseMonetaryToCents(existing.amount, 'Existing repayment amount') === amountCents) {
            const account = await CustomerCreditAccount.findOne({
              where: { id: existing.creditAccountId, customerId, organizationId },
              transaction,
              lock: transaction.LOCK.UPDATE
            });
            CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);
            const ledgerEntry = await CustomerCreditLedgerEntry.findOne({
              where: { paymentId: existing.id, entryType: 'REPAYMENT' },
              transaction,
              lock: transaction.LOCK.UPDATE
            });
            if (!ledgerEntry) {
              const err = new Error('The original M-Pesa repayment is incomplete and cannot be replayed safely.');
              err.statusCode = 409;
              err.code = 'REPAYMENT_REPLAY_INCOMPLETE';
              throw err;
            }
            const outstandingSaleCount = await this.countOutstandingCreditSales({
              customerId,
              organizationId,
              transaction
            });
            return {
              success: true,
              payment: existing,
              ledgerEntry,
              account: this.formatAccountDTO(account, outstandingSaleCount),
              previousBalance: Number(ledgerEntry.previousBalance),
              newBalance: Number(ledgerEntry.runningBalance),
              idempotent: true
            };
          }
        }
        const err = new Error('This M-Pesa receipt has already been claimed and cannot be reused.');
        err.statusCode = 409;
        err.code = 'MPESA_PAYMENT_ALREADY_CLAIMED';
        throw err;
      }

      if (incoming.status !== 'unclaimed' || incoming.claimedBySaleId || incoming.claimedByCreditPaymentId) {
        const err = new Error('This M-Pesa receipt is not available for repayment.');
        err.statusCode = 409;
        err.code = 'MPESA_PAYMENT_NOT_CLAIMABLE';
        throw err;
      }

      const customer = await Customer.findOne({
        where: { id: customerId, organizationId },
        transaction
      });
      CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);
      CustomerCreditValidationService.validateCustomerEligibleForCredit(customer, 'repayment');

      // Phase 2 claim hardening: verify incoming MSISDN matches customer phone, or require an explicit manager override reason
      const rawSenderMsisdn = mpesaService.extractIncomingMsisdn(incoming);
      const msisdnMatch = mpesaService.doesMsisdnMatchPhone(rawSenderMsisdn, customer.phone);
      if (!msisdnMatch.matched) {
        if (!normalizedOverrideReason || normalizedOverrideReason.length < 5) {
          const err = new Error(
            'Sender phone number on the M-Pesa receipt does not match this customer record. Provide an explicit manager override reason (at least 5 characters) to claim this payment.'
          );
          err.statusCode = 409;
          err.code = 'MPESA_MSISDN_MISMATCH_OVERRIDE_REQUIRED';
          err.details = {
            msisdnMatched: false,
            senderMsisdnMasked: mpesaService.maskMsisdn(rawSenderMsisdn)
          };
          throw err;
        }
        if (!actorCanOverrideMsisdn) {
          const err = new Error('Manager authorization is required to override an M-Pesa phone number mismatch.');
          err.statusCode = 403;
          err.code = 'MPESA_CLAIM_MANAGER_OVERRIDE_FORBIDDEN';
          throw err;
        }
      }

      const account = await CustomerCreditAccount.findOne({
        where: { customerId, organizationId },
        transaction,
        lock: transaction.LOCK.UPDATE
      });
      CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);
      // D3: Claiming M-Pesa repayments is permitted across active, suspended, and closed accounts without mutating status.
      CustomerCreditValidationService.validateAccountStatus(account, 'repayment');

      // D2: Claim the full M-Pesa receipt; portion up to outstanding balance clears debt,
      // and any excess is recorded as customer PREPAYMENT (negative currentBalance).
      const previousBalanceCents = parseMonetaryToCents(account.currentBalance, 'Current account balance');
      const debtClearedCents = Math.min(amountCents, Math.max(0, previousBalanceCents));
      const prepaymentCents = amountCents - debtClearedCents;
      const newBalanceCents = previousBalanceCents - amountCents;
      if (Math.abs(newBalanceCents) > MAX_DECIMAL_10_2_CENTS) {
        const err = new Error('Repayment would exceed the maximum supported account balance magnitude of 99,999,999.99.');
        err.statusCode = 400;
        err.code = 'REPAYMENT_EXCEEDS_BALANCE_LIMIT';
        throw err;
      }
      const payment = await CustomerCreditPayment.create({
        organizationId,
        shopId,
        creditAccountId: account.id,
        customerId,
        amount: (amountCents / 100).toFixed(2),
        paymentMethod: 'mpesa',
        paymentReference: receipt,
        idempotencyKey: paymentIdempotencyKey,
        paidAt: incoming.transactionTime
          ? (() => {
              const value = incoming.transactionTime;
              if (!/^\d{14}$/.test(value)) return new Date();
              const [year, month, day, hour, minute, second] = [
                Number(value.slice(0, 4)), Number(value.slice(4, 6)),
                Number(value.slice(6, 8)), Number(value.slice(8, 10)),
                Number(value.slice(10, 12)), Number(value.slice(12, 14))
              ];
              const localTimestamp = Date.UTC(year, month - 1, day, hour, minute, second);
              const localDate = new Date(localTimestamp);
              if (
                localDate.getUTCFullYear() !== year ||
                localDate.getUTCMonth() !== month - 1 ||
                localDate.getUTCDate() !== day ||
                localDate.getUTCHours() !== hour ||
                localDate.getUTCMinutes() !== minute ||
                localDate.getUTCSeconds() !== second
              ) return new Date();
              // Safaricom TransTime is Africa/Nairobi local time (UTC+03:00).
              return new Date(localTimestamp - (3 * 60 * 60 * 1000));
            })()
          : new Date(),
        status: 'completed',
        allocatedAmount: 0,
        unallocatedAmount: (amountCents / 100).toFixed(2),
        notes: normalizedNotes,
        metadata: {
          source: 'mpesa_c2b_credit_repayment',
          requestHash,
          paymentMethod: 'mpesa',
          mpesaIncomingPaymentId: incoming.id,
          mpesaReceipt: receipt,
          mpesaTransactionTime: incoming.transactionTime || null,
          msisdnMatched: msisdnMatch.matched,
          msisdnMatchMode: msisdnMatch.mode,
          managerOverrideReason: !msisdnMatch.matched ? normalizedOverrideReason : null,
          debtClearedAmount: debtClearedCents / 100,
          prepaymentAmount: prepaymentCents / 100,
          hasPrepayment: prepaymentCents > 0,
          previousBalance: previousBalanceCents / 100,
          newBalance: newBalanceCents / 100
        },
        recordedByUserId: actor && !actor.isEmployee ? actor.id : null,
        recordedByEmployeeId: actor && actor.isEmployee ? actor.id : null
      }, { transaction });

      account.currentBalance = (newBalanceCents / 100).toFixed(2);
      await account.save({ transaction });

      const defaultMpesaNote = (() => {
        let base = `M-Pesa repayment received (Receipt: ${receipt})`;
        if (prepaymentCents > 0) {
          base += ` — includes Prepaid credit of ${(prepaymentCents / 100).toFixed(2)}`;
        }
        if (!msisdnMatch.matched) {
          base += ` [Manager override: ${normalizedOverrideReason}]`;
        }
        return base;
      })();

      const ledgerEntry = await CustomerCreditLedgerEntry.create({
        creditAccountId: account.id,
        organizationId,
        shopId,
        customerId,
        paymentId: payment.id,
        saleId: null,
        entryType: 'REPAYMENT',
        debitAmount: 0,
        creditAmount: (amountCents / 100).toFixed(2),
        previousBalance: (previousBalanceCents / 100).toFixed(2),
        runningBalance: (newBalanceCents / 100).toFixed(2),
        idempotencyKey: ledgerIdempotencyKey,
        reference: receipt,
        dueDate: null,
        notes: normalizedNotes || defaultMpesaNote,
        metadata: {
          paymentId: payment.id,
          paymentMethod: 'mpesa',
          mpesaReceipt: receipt,
          mpesaIncomingPaymentId: incoming.id,
          msisdnMatched: msisdnMatch.matched,
          msisdnMatchMode: msisdnMatch.mode,
          managerOverrideReason: !msisdnMatch.matched ? normalizedOverrideReason : null,
          amount: amountCents / 100,
          debtClearedAmount: debtClearedCents / 100,
          prepaymentAmount: prepaymentCents / 100,
          hasPrepayment: prepaymentCents > 0,
          previousBalance: previousBalanceCents / 100,
          newBalance: newBalanceCents / 100
        },
        recordedByUserId: actor && !actor.isEmployee ? actor.id : null,
        recordedByEmployeeId: actor && actor.isEmployee ? actor.id : null
      }, { transaction });

      await incoming.update({
        status: 'claimed',
        claimedByCreditPaymentId: payment.id
      }, { transaction });

      const logData = {
        shopId,
        action: 'CUSTOMER_CREDIT_MPESA_REPAYMENT_RECORDED',
        entity: 'CustomerCreditPayment',
        entityId: String(payment.id),
        details: `Confirmed M-Pesa repayment ${receipt} of ${(amountCents / 100).toFixed(2)} recorded for customer ${customerId}. Balance moved from ${(previousBalanceCents / 100).toFixed(2)} to ${(newBalanceCents / 100).toFixed(2)}.` +
          (prepaymentCents > 0 ? ` [Prepaid credit: ${(prepaymentCents / 100).toFixed(2)}]` : '') +
          (!msisdnMatch.matched ? ` [Manager MSISDN override: ${normalizedOverrideReason}]` : '')
      };
      if (actor?.isEmployee) {
        logData.performedByEmployee = actor.id;
        logData.userId = null;
      } else {
        logData.userId = actor ? actor.id : null;
        logData.performedByEmployee = null;
      }
      await ActivityLog.create(logData, { transaction });

      // Phase 3 Automatic FIFO Allocation across authorized branches
      const allocationResult = await this._allocatePaymentFIFOInTransaction({
        account,
        payment,
        customerId,
        organizationId,
        authorizedShopIds: shopIds,
        actor,
        notes: 'Automatic FIFO allocation on M-Pesa repayment',
        transaction
      });

      const outstandingSaleCount = await this.countOutstandingCreditSales({
        customerId,
        organizationId,
        transaction
      });
      return {
        success: true,
        payment,
        ledgerEntry,
        allocation: allocationResult,
        account: this.formatAccountDTO(account, outstandingSaleCount),
        previousBalance: previousBalanceCents / 100,
        newBalance: newBalanceCents / 100,
        idempotent: false
      };
    });
  }

  static async getCustomerCreditPayments({
    customerId,
    organizationId,
    authorizedShopIds,
    page = 1,
    limit = 10
  }) {
    const shopIds = [...new Set((authorizedShopIds || [])
      .map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!shopIds.length) {
      const err = new Error('No authorized branches are available to view repayments.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }
    const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
    const safeLimit = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 10));
    const result = await CustomerCreditPayment.findAndCountAll({
      where: {
        customerId,
        organizationId,
        shopId: { [Op.in]: shopIds }
      },
      attributes: [
        'id', 'amount', 'paymentMethod', 'paymentReference', 'paidAt', 'status',
        'allocatedAmount', 'unallocatedAmount', 'notes', 'shopId', 'createdAt'
      ],
      include: [{
        model: CustomerCreditPaymentAllocation,
        as: 'allocations',
        required: false,
        attributes: ['id', 'saleId', 'allocatedAmount', 'notes', 'createdAt'],
        include: [{
          model: Sale,
          as: 'sale',
          attributes: ['id', 'shopId'],
          where: { shopId: { [Op.in]: shopIds } },
          required: true
        }]
      }],
      distinct: true,
      order: [['paidAt', 'DESC'], ['id', 'DESC']],
      limit: safeLimit,
      offset: (safePage - 1) * safeLimit
    });
    return {
      payments: result.rows,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: result.count,
        totalPages: Math.max(1, Math.ceil(result.count / safeLimit))
      }
    };
  }

  /**
   * Shared transactional FIFO invoice allocator. Assumes caller already holds
   * FOR UPDATE locks on CustomerCreditAccount and CustomerCreditPayment inside `transaction`.
   * Never modifies account.currentBalance.
   */
  static async _allocatePaymentFIFOInTransaction({
    account,
    payment,
    customerId,
    organizationId,
    authorizedShopIds,
    actor = null,
    notes = null,
    transaction
  }) {
    const normalizedShopIds = [...new Set((authorizedShopIds || [])
      .map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
    if (!normalizedShopIds.length) {
      const err = new Error('At least one authorized branch is required to allocate this repayment.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }

    const normalizedNotes = notes == null ? null : String(notes).trim();
    if (normalizedNotes && normalizedNotes.length > 255) {
      const err = new Error('Allocation notes cannot exceed 255 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_ALLOCATION_NOTES';
      throw err;
    }

    const amountCents = parseMonetaryToCents(payment.amount, 'Payment amount');
    const allocatedCents = parseMonetaryToCents(payment.allocatedAmount, 'Allocated amount');
    const unallocatedCents = parseMonetaryToCents(payment.unallocatedAmount, 'Unallocated amount');
    if (amountCents !== allocatedCents + unallocatedCents || allocatedCents < 0 || unallocatedCents < 0) {
      const err = new Error('Repayment allocation counters are inconsistent; allocation has been stopped.');
      err.statusCode = 409;
      err.code = 'CREDIT_PAYMENT_ALLOCATION_INCONSISTENT';
      throw err;
    }

    const priorAllocations = await CustomerCreditPaymentAllocation.findAll({
      where: { paymentId: payment.id },
      transaction,
      order: [['id', 'ASC']]
    });
    const persistedAllocatedCents = priorAllocations.reduce(
      (sum, row) => sum + parseMonetaryToCents(row.allocatedAmount, 'Persisted allocation'),
      0
    );
    if (persistedAllocatedCents !== allocatedCents) {
      const err = new Error('Persisted allocations do not match repayment counters; allocation has been stopped.');
      err.statusCode = 409;
      err.code = 'CREDIT_PAYMENT_ALLOCATION_INCONSISTENT';
      throw err;
    }

    if (unallocatedCents === 0) {
      return {
        idempotent: true,
        payment,
        allocations: priorAllocations,
        allocatedThisRequest: 0,
        allocatedAmount: toCurrency(allocatedCents),
        unallocatedAmount: 0,
        remainingInvoiceCount: await Sale.count({
          where: buildOutstandingCreditSaleWhere({ customerId, shopIds: normalizedShopIds }),
          transaction
        }),
        accountBalance: Number(account.currentBalance)
      };
    }

    const customer = await Customer.findOne({
      where: { id: customerId, organizationId },
      transaction
    });
    CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);

    const shops = await Shop.findAll({
      where: { id: { [Op.in]: normalizedShopIds }, organizationId, active: true },
      attributes: ['id'],
      transaction
    });
    const validShopIds = shops.map(shop => Number(shop.id));
    if (!validShopIds.length) {
      const err = new Error('No active authorized branches are available for allocation.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }

    // Deterministic FIFO: oldest sale first, then primary key.
    const invoices = await Sale.findAll({
      where: buildOutstandingCreditSaleWhere({ customerId, shopIds: validShopIds }),
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE
    });

    let remainingCents = unallocatedCents;
    const createdAllocations = [];
    for (const invoice of invoices) {
      if (remainingCents <= 0) break;
      const dueCents = parseMonetaryToCents(invoice.amountDue, 'Invoice outstanding amount');
      const paidCents = parseMonetaryToCents(invoice.amountPaid, 'Invoice paid amount');
      if (dueCents <= 0) continue;

      const allocationCents = Math.min(remainingCents, dueCents);
      const nextDueCents = dueCents - allocationCents;
      const nextPaidCents = paidCents + allocationCents;

      const allocation = await CustomerCreditPaymentAllocation.create({
        paymentId: payment.id,
        saleId: invoice.id,
        creditAccountId: account.id,
        allocatedAmount: toCurrency(allocationCents),
        notes: normalizedNotes
      }, { transaction });

      invoice.amountPaid = toCurrency(nextPaidCents);
      invoice.amountDue = toCurrency(nextDueCents);
      invoice.paymentStatus = nextDueCents === 0
        ? 'completed'
        : nextPaidCents > 0 ? 'partially_paid' : 'unpaid';
      await invoice.save({ transaction, fields: ['amountPaid', 'amountDue', 'paymentStatus', 'updatedAt'] });

      createdAllocations.push(allocation);
      remainingCents -= allocationCents;
    }

    const appliedCents = unallocatedCents - remainingCents;
    if (appliedCents > 0) {
      payment.allocatedAmount = toCurrency(allocatedCents + appliedCents);
      payment.unallocatedAmount = toCurrency(remainingCents);
      await payment.save({ transaction, fields: ['allocatedAmount', 'unallocatedAmount', 'updatedAt'] });

      const logData = {
        shopId: payment.shopId,
        action: 'CUSTOMER_CREDIT_REPAYMENT_ALLOCATED',
        entity: 'CustomerCreditPayment',
        entityId: String(payment.id),
        details: `FIFO allocation of ${toCurrency(appliedCents).toFixed(2)} applied to ${createdAllocations.length} invoice(s) for customer ${customerId}. Remaining unallocated: ${toCurrency(remainingCents).toFixed(2)}.`
      };
      if (actor && actor.isEmployee) {
        logData.performedByEmployee = actor.id;
        logData.userId = null;
      } else {
        logData.userId = actor ? actor.id : null;
        logData.performedByEmployee = null;
      }
      await ActivityLog.create(logData, { transaction });
    }

    return {
      idempotent: false,
      noEligibleInvoices: appliedCents === 0,
      payment,
      allocations: createdAllocations,
      allocatedThisRequest: toCurrency(appliedCents),
      allocatedAmount: toCurrency(allocatedCents + appliedCents),
      unallocatedAmount: toCurrency(remainingCents),
      remainingInvoiceCount: await Sale.count({
        where: buildOutstandingCreditSaleWhere({ customerId, shopIds: validShopIds }),
        transaction
      }),
      accountBalance: Number(account.currentBalance)
    };
  }

  /**
   * Allocate a completed repayment to authorized outstanding invoices in FIFO order.
   * Receipt-time account balance is deliberately NOT changed here.
   */
  static async allocateRepaymentFIFO({
    customerId,
    organizationId,
    paymentId,
    authorizedShopIds,
    actor = null,
    notes = null
  }) {
    const normalizedShopIds = [...new Set((authorizedShopIds || [])
      .map(Number)
      .filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
    if (!normalizedShopIds.length) {
      const err = new Error('At least one authorized branch is required to allocate this repayment.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }

    const normalizedNotes = notes == null ? null : String(notes).trim();
    if (normalizedNotes && normalizedNotes.length > 255) {
      const err = new Error('Allocation notes cannot exceed 255 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_ALLOCATION_NOTES';
      throw err;
    }

    return sequelize.transaction(async (transaction) => {
      // Shared account lock serializes all allocation operations for this customer.
      const account = await CustomerCreditAccount.findOne({
        where: { customerId, organizationId },
        transaction,
        lock: transaction.LOCK.UPDATE
      });
      CustomerCreditValidationService.validateAccountOwnership(account, organizationId, customerId);

      const payment = await CustomerCreditPayment.findOne({
        where: {
          id: paymentId,
          customerId,
          organizationId,
          creditAccountId: account.id,
          shopId: { [Op.in]: normalizedShopIds }
        },
        transaction,
        lock: transaction.LOCK.UPDATE
      });
      if (!payment) {
        const err = new Error('Repayment not found.');
        err.statusCode = 404;
        err.code = 'CREDIT_PAYMENT_NOT_FOUND';
        throw err;
      }
      if (payment.status !== 'completed') {
        const err = new Error('Only completed repayments can be allocated.');
        err.statusCode = 409;
        err.code = 'CREDIT_PAYMENT_NOT_ALLOCATABLE';
        throw err;
      }

      return this._allocatePaymentFIFOInTransaction({
        account,
        payment,
        customerId,
        organizationId,
        authorizedShopIds: normalizedShopIds,
        actor,
        notes: normalizedNotes,
        transaction
      });
    });
  }

  /**
   * Retrieves paginated credit sales for a customer within the organization.
   * Enforces:
   * 1. Multi-branch organization-wide access.
   * 2. Anti-oracle check on customer identity.
   * 3. Historical NULL rule: strictly excludes legacy sales where amountDue is NULL.
   * 4. Excludes cancelled, fully refunded, and zero/negative outstanding sales.
   * 5. Deterministic sorting and bounded pagination.
   *
   * @param {Object} params
   * @param {number} params.customerId
   * @param {number} params.organizationId
   * @param {number} [params.page=1]
   * @param {number} [params.limit=10]
   * @param {string} [params.status='outstanding'] - 'outstanding' | 'completed' | 'all'
   * @param {string} [params.sortBy='createdAt']
   * @param {string} [params.sortOrder='DESC']
   * @param {Object} [params.transaction]
   * @returns {Promise<Object>} { sales, pagination, summary }
   */
  static async getCustomerCreditSales({
    customerId,
    organizationId,
    authorizedShopIds = null,
    page = 1,
    limit = 10,
    status = 'outstanding',
    sortBy = 'createdAt',
    sortOrder = 'DESC',
    transaction = null
  }) {
    // 1. Verify customer exists and belongs to the authenticated organization
    const customer = await Customer.findOne({
      where: { id: customerId, organizationId },
      transaction
    });
    CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);

    // 2. Resolve authorized shop IDs within the organization
    // Restricts invoice details strictly to branches the user is authorized to access.
    // If authorizedShopIds is explicitly passed (derived from server-side authz context),
    // query the intersection of authorizedShopIds and organizationId.
    let targetShopIds = null;
    if (Array.isArray(authorizedShopIds)) {
      targetShopIds = authorizedShopIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
      if (targetShopIds.length === 0) {
        return {
          sales: [],
          pagination: { total: 0, page: 1, limit, totalPages: 0 },
          summary: { totalOutstanding: 0, totalSalesCount: 0, isOrgWide: false }
        };
      }
    }

    const shopWhere = { organizationId };
    if (targetShopIds !== null) {
      shopWhere.id = { [Op.in]: targetShopIds };
    }

    const scopedShops = await Shop.findAll({
      where: shopWhere,
      attributes: ['id'],
      transaction
    });
    const scopedShopIds = scopedShops.map(s => s.id);
    if (scopedShopIds.length === 0) {
      return {
        sales: [],
        pagination: { total: 0, page: 1, limit, totalPages: 0 },
        summary: { totalOutstanding: 0, totalSalesCount: 0, isOrgWide: false }
      };
    }

    // 3. Single consistent eligibility contract for credit sales
    // Base eligibility criteria applied identically to both table list and summary calculations:
    // - Restricted strictly to the customer & authorized branches
    // - Exclude cancelled or refunded sales (saleStatus)
    // - Exclude cancelled operational status (status)
    // - Exclude failed fulfillment status (fulfillmentStatus != 'failed' or NULL)
    // - Historical NULL rule: amountDue IS NOT NULL and amountPaid IS NOT NULL
    // - Reliable credit sale identification based strictly on checkout contracts:
    //     * paymentMethod = 'credit' or 'split', both with a non-empty creditApprovedBy marker
    //     * Note: creditDueDate alone NEVER establishes proof of credit sale
    const baseCreditWhere = buildCreditSaleBaseWhere({
      customerId: customer.id,
      shopIds: scopedShopIds
    });

    // 4. Status filtering
    let statusCriteria = {};
    if (status === 'completed' || status === 'paid' || status === 'settled') {
      statusCriteria = {
        paymentStatus: 'completed',
        amountDue: { [Op.lte]: 0 }
      };
    } else if (status === 'all') {
      statusCriteria = {};
    } else {
      // Default: 'outstanding' (unpaid or partially_paid with amountDue > 0)
      statusCriteria = {
        paymentStatus: { [Op.in]: ['unpaid', 'partially_paid'] },
        amountDue: { [Op.gt]: 0 }
      };
    }

    const saleWhere = {
      ...baseCreditWhere,
      ...statusCriteria
    };

    // 5. Bounded pagination & deterministic sorting
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const offset = (safePage - 1) * safeLimit;

    const validSortFields = ['createdAt', 'creditDueDate', 'total', 'amountDue', 'id'];
    const orderField = validSortFields.includes(sortBy) ? sortBy : 'createdAt';
    const orderDirection = String(sortOrder).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    const { count: total, rows } = await Sale.findAndCountAll({
      where: saleWhere,
      attributes: [
        'id',
        'invoiceNumber',
        'receiptNumber',
        'createdAt',
        'creditDueDate',
        'total',
        'amountPaid',
        'amountDue',
        'paymentStatus',
        'paymentMethod',
        'shopId',
        'cashierName',
        'metadata'
      ],
      include: [
        {
          model: Shop,
          attributes: ['id', 'name']
        }
      ],
      order: [
        [orderField, orderDirection],
        ['id', 'DESC']
      ],
      limit: safeLimit,
      offset,
      transaction
    });

    // 6. Total outstanding summary for this customer across all open credit sales in authorized scope
    // Applies the exact same base eligibility criteria (including fulfillmentStatus and credit identification)
    const outstandingSumResult = await Sale.findOne({
      where: {
        ...baseCreditWhere,
        paymentStatus: { [Op.in]: ['unpaid', 'partially_paid'] },
        amountDue: { [Op.gt]: 0 }
      },
      attributes: [
        [sequelize.fn('COALESCE', sequelize.fn('SUM', sequelize.col('amountDue')), 0), 'totalOutstanding'],
        [sequelize.fn('COUNT', sequelize.col('id')), 'totalCount']
      ],
      raw: true,
      transaction
    });

    const totalOrgShopsCount = await Shop.count({
      where: { organizationId, active: true },
      transaction
    });
    const isOrgWide = totalOrgShopsCount > 0 && scopedShopIds.length >= totalOrgShopsCount;

    const formattedSales = rows.map(s => ({
      id: s.id,
      invoiceNumber: s.invoiceNumber,
      receiptNumber: s.receiptNumber,
      createdAt: s.createdAt,
      creditDueDate: s.creditDueDate,
      total: parseFloat(s.total || 0),
      amountPaid: parseFloat(s.amountPaid || 0),
      amountDue: parseFloat(s.amountDue || 0),
      writtenOffAmount: parseFloat(s.metadata?.writtenOffAmount || 0),
      paymentStatus: s.paymentStatus,
      paymentMethod: s.paymentMethod,
      cashierName: s.cashierName,
      shop: s.Shop ? { id: s.Shop.id, name: s.Shop.name } : null
    }));

    return {
      sales: formattedSales,
      pagination: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit) || 1
      },
      summary: {
        totalOutstanding: parseFloat(outstandingSumResult?.totalOutstanding || 0),
        totalSalesCount: parseInt(outstandingSumResult?.totalCount || 0, 10),
        isOrgWide
      }
    };
  }

  /**
   * Organization receivables overview and ageing. All monetary arithmetic is
   * performed in integer cents. Due dates come from the immutable CREDIT_SALE
   * ledger entry; missing or duplicate canonical entries are surfaced rather
   * than guessed from mutable Sale fields.
   */
  static async getReceivablesOverview({
    organizationId,
    authorizedShopIds = [],
    asOf = new Date(),
    maxInvoices = 10000
  }) {
    return sequelize.transaction({ isolationLevel: 'REPEATABLE READ' }, async (transaction) => {
      const requestedIds = [...new Set((authorizedShopIds || [])
        .map(Number)
        .filter(id => Number.isSafeInteger(id) && id > 0))];
      if (!requestedIds.length) {
        const err = new Error('No authorized branches are available for receivables reporting.');
        err.statusCode = 403;
        err.code = 'FORBIDDEN_BRANCH_ACCESS';
        throw err;
      }

      const shops = await Shop.findAll({
        where: { organizationId, active: true, id: { [Op.in]: requestedIds } },
        attributes: ['id', 'name'],
        order: [['id', 'ASC']],
        transaction
      });
      const shopIds = shops.map(shop => Number(shop.id));
      if (!shopIds.length) {
        const err = new Error('No active authorized branches are available for receivables reporting.');
        err.statusCode = 403;
        err.code = 'FORBIDDEN_BRANCH_ACCESS';
        throw err;
      }

      const activeShopCount = await Shop.count({
        where: { organizationId, active: true },
        transaction
      });
      const isOrgWide = activeShopCount > 0 && shopIds.length >= activeShopCount;
      const today = getCalendarDateParts(asOf, TIMEZONE_NAIROBI);
      const todayUtc = Date.UTC(today.year, today.month - 1, today.day);
      const invoiceWhere = buildOutstandingCreditSaleWhere({ shopIds });
      const invoiceCount = await Sale.count({ where: invoiceWhere, transaction });
      if (invoiceCount > maxInvoices) {
        const err = new Error(`Receivables report contains ${invoiceCount} open invoices. Narrow the report scope; the safe limit is ${maxInvoices}.`);
        err.statusCode = 413;
        err.code = 'RECEIVABLES_REPORT_TOO_LARGE';
        throw err;
      }

      const invoices = await Sale.findAll({
        where: invoiceWhere,
        attributes: [
          'id', 'customerId', 'shopId', 'invoiceNumber', 'receiptNumber',
          'createdAt', 'creditDueDate', 'amountDue', 'amountPaid', 'paymentStatus',
          'paymentMethod', 'creditApprovedBy', 'total'
        ],
        order: [['createdAt', 'ASC'], ['id', 'ASC']],
        transaction
      });
      const invoiceIds = invoices.map(invoice => invoice.id);
      const ledgerEntries = invoiceIds.length
        ? await CustomerCreditLedgerEntry.findAll({
          where: {
            organizationId,
            shopId: { [Op.in]: shopIds },
            saleId: { [Op.in]: invoiceIds },
            entryType: 'CREDIT_SALE'
          },
          attributes: ['id', 'saleId', 'dueDate'],
          order: [['id', 'ASC']],
          transaction
        })
        : [];

      const ledgerBySale = new Map();
      for (const entry of ledgerEntries) {
        const key = Number(entry.saleId);
        if (!ledgerBySale.has(key)) ledgerBySale.set(key, []);
        ledgerBySale.get(key).push(entry);
      }

      const bucketDefinitions = [
        { key: 'current', label: 'Current', minDays: null, maxDays: 0 },
        { key: 'days1To30', label: '1–30 days', minDays: 1, maxDays: 30 },
        { key: 'days31To60', label: '31–60 days', minDays: 31, maxDays: 60 },
        { key: 'days61To90', label: '61–90 days', minDays: 61, maxDays: 90 },
        { key: 'days90Plus', label: '90+ days', minDays: 91, maxDays: null }
      ];
      const buckets = Object.fromEntries(bucketDefinitions.map(bucket => [
        bucket.key, { key: bucket.key, label: bucket.label, invoiceCount: 0, amount: 0 }
      ]));
      const customerTotals = new Map();
      let outstandingCents = 0;
      let overdueCents = 0;
      let missingDueDateCents = 0;
      let missingCanonicalDueDateCount = 0;
      let duplicateCanonicalEntryCount = 0;
      let dueDateMismatchCount = 0;

      for (const invoice of invoices) {
        const dueCents = parseMonetaryToCents(invoice.amountDue, 'Invoice outstanding amount');
        outstandingCents += dueCents;
        const customerKey = Number(invoice.customerId);
        if (!customerTotals.has(customerKey)) {
          customerTotals.set(customerKey, {
            customerId: customerKey,
            invoiceCount: 0,
            outstandingCents: 0,
            overdueCents: 0,
            oldestDaysOverdue: 0
          });
        }
        const customerTotal = customerTotals.get(customerKey);
        customerTotal.invoiceCount += 1;
        customerTotal.outstandingCents += dueCents;

        const canonicalEntries = ledgerBySale.get(Number(invoice.id)) || [];
        if (canonicalEntries.length !== 1 || !canonicalEntries[0]?.dueDate) {
          if (canonicalEntries.length > 1) duplicateCanonicalEntryCount += 1;
          else missingCanonicalDueDateCount += 1;
          missingDueDateCents += dueCents;
          continue;
        }

        const ledgerDueDate = new Date(canonicalEntries[0].dueDate);
        if (Number.isNaN(ledgerDueDate.getTime())) {
          missingCanonicalDueDateCount += 1;
          missingDueDateCents += dueCents;
          continue;
        }
        const dueParts = getCalendarDateParts(ledgerDueDate, TIMEZONE_NAIROBI);
        const dueUtc = Date.UTC(dueParts.year, dueParts.month - 1, dueParts.day);
        const daysOverdue = Math.floor((todayUtc - dueUtc) / 86400000);
        if (invoice.creditDueDate) {
          const saleDueParts = getCalendarDateParts(new Date(invoice.creditDueDate), TIMEZONE_NAIROBI);
          if (saleDueParts.dateStr !== dueParts.dateStr) dueDateMismatchCount += 1;
        }

        const bucket = daysOverdue <= 0
          ? buckets.current
          : daysOverdue <= 30 ? buckets.days1To30
            : daysOverdue <= 60 ? buckets.days31To60
              : daysOverdue <= 90 ? buckets.days61To90
                : buckets.days90Plus;
        bucket.invoiceCount += 1;
        bucket.amount += dueCents;
        if (daysOverdue > 0) {
          overdueCents += dueCents;
          customerTotal.overdueCents += dueCents;
          customerTotal.oldestDaysOverdue = Math.max(customerTotal.oldestDaysOverdue, daysOverdue);
        }
      }

      const customerIds = [...customerTotals.keys()];
      const customers = customerIds.length
        ? await Customer.findAll({
          where: { organizationId, id: { [Op.in]: customerIds } },
          attributes: ['id', 'name', 'phone'],
          transaction
        })
        : [];
      const customerById = new Map(customers.map(customer => [Number(customer.id), customer]));
      const topCustomers = [...customerTotals.values()]
        .map(item => ({
          customerId: item.customerId,
          name: customerById.get(item.customerId)?.name || 'Customer',
          phone: customerById.get(item.customerId)?.phone || null,
          invoiceCount: item.invoiceCount,
          outstanding: toCurrency(item.outstandingCents),
          overdue: toCurrency(item.overdueCents),
          oldestDaysOverdue: item.oldestDaysOverdue
        }))
        .sort((a, b) => b.overdue - a.overdue || b.outstanding - a.outstanding)
        .slice(0, 10);

      const paymentWhere = {
        organizationId,
        shopId: { [Op.in]: shopIds },
        status: 'completed',
        unallocatedAmount: { [Op.gt]: 0 }
      };
      const unallocatedPayments = await CustomerCreditPayment.findAll({
        where: paymentWhere,
        attributes: ['unallocatedAmount'],
        raw: true,
        transaction
      });
      const unallocatedCents = unallocatedPayments.reduce(
        (sum, payment) => sum + parseMonetaryToCents(payment.unallocatedAmount, 'Unallocated repayment'),
        0
      );

      const writeOffEntries = await CustomerCreditLedgerEntry.findAll({
        where: {
          organizationId,
          shopId: { [Op.in]: shopIds },
          entryType: 'ADJUSTMENT'
        },
        attributes: ['creditAmount', 'metadata'],
        raw: true,
        transaction
      });
      const writtenOffCents = writeOffEntries
        .filter((entry) => entry.metadata && entry.metadata.adjustmentSubtype === 'BAD_DEBT_WRITEOFF')
        .reduce((sum, entry) => sum + parseMonetaryToCents(entry.creditAmount, 'Write-off creditAmount'), 0);

      let accountBalanceCents = null;
      let prepaidCreditCents = null;
      let ledgerBalanceCents = null;
      let accountLedgerVarianceCents = null;
      let reconciliationVarianceCents = null;
      if (isOrgWide) {
        const accounts = await CustomerCreditAccount.findAll({
          where: { organizationId },
          attributes: ['id', 'currentBalance'],
          raw: true,
          transaction
        });
        accountBalanceCents = accounts.reduce(
          (sum, account) => sum + parseMonetaryToCents(account.currentBalance, 'Credit account balance'),
          0
        );
        prepaidCreditCents = accounts.reduce((sum, account) => {
          const bal = parseMonetaryToCents(account.currentBalance, 'Credit account balance');
          return bal < 0 ? sum + Math.abs(bal) : sum;
        }, 0);

        const accountIds = accounts.map(account => account.id);
        const latestLedgerByAccount = new Map();
        if (accountIds.length) {
          const latestEntryIds = await CustomerCreditLedgerEntry.findAll({
            where: { organizationId, creditAccountId: { [Op.in]: accountIds } },
            attributes: [
              'creditAccountId',
              [sequelize.fn('MAX', sequelize.col('id')), 'maxId']
            ],
            group: ['creditAccountId'],
            raw: true,
            transaction
          });
          const maxIds = latestEntryIds
            .map(row => Number(row.maxId))
            .filter(id => Number.isInteger(id) && id > 0);
          if (maxIds.length) {
            const latestRows = await CustomerCreditLedgerEntry.findAll({
              where: { organizationId, id: { [Op.in]: maxIds } },
              attributes: ['id', 'creditAccountId', 'runningBalance'],
              raw: true,
              transaction
            });
            for (const entry of latestRows) {
              latestLedgerByAccount.set(Number(entry.creditAccountId), entry);
            }
          }
        }
        ledgerBalanceCents = accounts.reduce((sum, account) => {
          const latestEntry = latestLedgerByAccount.get(Number(account.id));
          return sum + (latestEntry
            ? parseMonetaryToCents(latestEntry.runningBalance, 'Ledger running balance')
            : 0);
        }, 0);
        accountLedgerVarianceCents = accountBalanceCents - ledgerBalanceCents;

        // This residual intentionally remains visible: refunds and adjustments
        // can create legitimate differences beyond unallocated repayments.
        reconciliationVarianceCents = outstandingCents - accountBalanceCents - unallocatedCents;
      }

      const toMoney = (cents) => toCurrency(cents);
      return {
        asOfDate: today.dateStr,
        timezone: TIMEZONE_NAIROBI,
        scope: {
          type: isOrgWide ? 'organization' : 'branch',
          isOrgWide,
          shops: shops.map(shop => ({ id: shop.id, name: shop.name }))
        },
        summary: {
          openInvoiceCount: invoiceCount,
          outstanding: toMoney(outstandingCents),
          overdue: toMoney(overdueCents),
          current: toMoney(buckets.current.amount),
          overdueInvoiceCount: bucketDefinitions
            .filter(bucket => bucket.key !== 'current')
            .reduce((sum, bucket) => sum + buckets[bucket.key].invoiceCount, 0),
          missingDueDateAmount: toMoney(missingDueDateCents),
          prepaidCredit: isOrgWide ? toMoney(prepaidCreditCents) : null,
          writtenOffTotal: toMoney(writtenOffCents)
        },
        ageing: bucketDefinitions.map(bucket => ({
          ...buckets[bucket.key],
          amount: toMoney(buckets[bucket.key].amount)
        })),
        exceptions: {
          missingCanonicalDueDateCount,
          duplicateCanonicalEntryCount,
          dueDateMismatchCount,
          missingDueDateAmount: toMoney(missingDueDateCents)
        },
        reconciliation: {
          accountBalance: isOrgWide ? toMoney(accountBalanceCents) : null,
          prepaidCredit: isOrgWide ? toMoney(prepaidCreditCents) : null,
          ledgerBalance: isOrgWide ? toMoney(ledgerBalanceCents) : null,
          accountLedgerVariance: isOrgWide ? toMoney(accountLedgerVarianceCents) : null,
          outstandingInvoices: toMoney(outstandingCents),
          unallocatedRepayments: toMoney(unallocatedCents),
          writtenOffTotal: toMoney(writtenOffCents),
          residualVariance: isOrgWide ? toMoney(reconciliationVarianceCents) : null,
          comparisonAvailable: isOrgWide,
          note: isOrgWide
            ? 'Account-to-ledger variance should be zero. Negative customer balances represent Prepaid credit. Written-off debt is tracked separately and never counted as collected. Residual receivables variance may include refunds, adjustments, or other ledger movements; investigate non-zero values.'
            : 'Organization-wide account and ledger balances are hidden for branch-scoped access.'
        },
        topCustomers
      };
    });
  }

  /**
   * Read-only customer credit statement. Organization-wide users receive
   * authoritative account balances; branch-scoped users receive activity only
   * for their authorized shops and never receive a misleading partial balance.
   */
  static async getCustomerCreditStatement({
    customerId,
    organizationId,
    authorizedShopIds = [],
    fromDate = null,
    toDateExclusive = null,
    maxRows = 5000
  }) {
    return sequelize.transaction({ isolationLevel: 'REPEATABLE READ' }, async (transaction) => {
      const customer = await Customer.findOne({
        where: { id: customerId, organizationId },
        attributes: ['id', 'name', 'email', 'phone', 'organizationId'],
        transaction
      });
    CustomerCreditValidationService.validateCustomerBelongsToOrganization(customer, organizationId);

      const account = await CustomerCreditAccount.findOne({
        where: { customerId, organizationId },
        attributes: ['id', 'creditLimit', 'currentBalance', 'status', 'paymentTermsDays'],
        transaction
      });
    if (!account) {
      const err = new Error('Credit account not found');
      err.statusCode = 404;
      err.code = 'CREDIT_ACCOUNT_NOT_FOUND';
      throw err;
    }

    const requestedIds = Array.isArray(authorizedShopIds)
      ? [...new Set(authorizedShopIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
      : [];
    if (requestedIds.length === 0) {
      const err = new Error('No authorized branches are available for this statement.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }

    const shops = await Shop.findAll({
      where: { organizationId, active: true, id: { [Op.in]: requestedIds } },
      attributes: ['id', 'name'],
      order: [['id', 'ASC']],
      transaction
    });
    const shopIds = shops.map(shop => Number(shop.id));
    if (shopIds.length === 0) {
      const err = new Error('No authorized branches are available for this statement.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_BRANCH_ACCESS';
      throw err;
    }

    const activeShopCount = await Shop.count({ where: { organizationId, active: true }, transaction });
    const isOrgWide = activeShopCount > 0 && shopIds.length >= activeShopCount;
    const where = { customerId, organizationId, shopId: { [Op.in]: shopIds } };
    if (fromDate || toDateExclusive) {
      where.createdAt = {};
      if (fromDate) where.createdAt[Op.gte] = fromDate;
      if (toDateExclusive) where.createdAt[Op.lt] = toDateExclusive;
    }

    const total = await CustomerCreditLedgerEntry.count({ where, transaction });
    if (total > maxRows) {
      const err = new Error(`This statement contains ${total} entries. Narrow the date range to ${maxRows} entries or fewer.`);
      err.statusCode = 413;
      err.code = 'STATEMENT_TOO_LARGE';
      throw err;
    }

    let openingBalance = null;
    let closingBalance = null;
    if (isOrgWide) {
      if (fromDate) {
        const priorEntry = await CustomerCreditLedgerEntry.findOne({
          where: {
            customerId,
            organizationId,
            createdAt: { [Op.lt]: fromDate }
          },
          attributes: ['runningBalance'],
          order: [['id', 'DESC']],
          transaction
        });
        openingBalance = Number(priorEntry?.runningBalance || 0);
      } else {
        openingBalance = 0;
      }
    }

    const entries = await CustomerCreditLedgerEntry.findAll({
      where,
      attributes: [
        'id', 'shopId', 'entryType', 'debitAmount', 'creditAmount',
        'previousBalance', 'runningBalance', 'reference', 'dueDate',
        'notes', 'metadata', 'saleId', 'paymentId', 'createdAt'
      ],
      include: [
        { model: Shop, as: 'shop', attributes: ['id', 'name'], required: true },
        { model: Sale, as: 'sale', attributes: ['id', 'invoiceNumber', 'receiptNumber'], required: false },
        { model: CustomerCreditPayment, as: 'payment', attributes: ['id', 'paymentMethod', 'paymentReference', 'paidAt', 'status'], required: false }
      ],
      // Strict primary-key ordering guarantees monotonic runningBalance sequence when timestamps collide
      order: [['id', 'ASC']],
      transaction
    });

    let totalWrittenOffCents = 0;
    const transactions = entries.map(entry => {
      const runningBal = isOrgWide ? Number(entry.runningBalance) : null;
      const subtype = entry.metadata?.adjustmentSubtype || null;
      if (entry.entryType === 'ADJUSTMENT' && subtype === 'BAD_DEBT_WRITEOFF') {
        totalWrittenOffCents += parseMonetaryToCents(entry.creditAmount, 'Write-off amount');
      }
      return {
        id: entry.id,
        date: entry.createdAt,
        type: subtype === 'BAD_DEBT_WRITEOFF' ? 'BAD_DEBT_WRITEOFF' : entry.entryType,
        entryType: entry.entryType,
        adjustmentSubtype: subtype,
        description: entry.notes || ({
          CREDIT_SALE: 'Credit sale',
          REPAYMENT: 'Customer repayment',
          REFUND_CREDIT: 'Credit refund',
          ADJUSTMENT: subtype === 'BAD_DEBT_WRITEOFF' ? 'Bad-debt write-off' : 'Account adjustment'
        }[entry.entryType] || 'Account transaction'),
        reference: entry.reference || entry.sale?.invoiceNumber || entry.payment?.paymentReference || (entry.paymentId ? `CRP-${entry.paymentId}` : null),
        invoiceNumber: entry.sale?.invoiceNumber || null,
        paymentMethod: entry.payment?.paymentMethod || null,
        paymentStatus: entry.payment?.status || null,
        dueDate: entry.dueDate,
        shop: entry.shop ? { id: entry.shop.id, name: entry.shop.name } : null,
        debitAmount: Number(entry.debitAmount),
        creditAmount: Number(entry.creditAmount),
        previousBalance: isOrgWide ? Number(entry.previousBalance) : null,
        runningBalance: runningBal,
        balanceLabel: runningBal !== null ? (runningBal < 0 ? 'Prepaid credit' : 'Outstanding balance') : null
      };
    });

    const totalDebits = transactions.reduce((sum, item) => sum + Math.round(item.debitAmount * 100), 0) / 100;
    const totalCredits = transactions.reduce((sum, item) => sum + Math.round(item.creditAmount * 100), 0) / 100;
    if (isOrgWide) {
      closingBalance = transactions.length
        ? transactions[transactions.length - 1].runningBalance
        : openingBalance;
    }

    const accountBal = isOrgWide ? Number(account.currentBalance) : null;
    return {
      customer: { id: customer.id, name: customer.name, email: customer.email || null, phone: customer.phone || null },
      account: {
        status: account.status,
        creditLimit: Number(account.creditLimit),
        currentBalance: accountBal,
        prepaidBalance: accountBal !== null && accountBal < 0 ? Math.abs(accountBal) : 0,
        balanceLabel: accountBal !== null ? (accountBal < 0 ? 'Prepaid credit' : 'Outstanding balance') : null,
        paymentTermsDays: account.paymentTermsDays
      },
      scope: {
        type: isOrgWide ? 'organization' : 'branch',
        isOrgWide,
        shops: shops.map(shop => ({ id: shop.id, name: shop.name })),
        balanceDisclosure: isOrgWide ? 'organization_balance' : 'branch_activity_only'
      },
      period: { from: fromDate, toExclusive: toDateExclusive },
      summary: {
        transactionCount: transactions.length,
        totalDebits,
        totalCredits,
        totalWrittenOff: toCurrency(totalWrittenOffCents),
        netMovement: Math.round((totalDebits - totalCredits) * 100) / 100,
        openingBalance,
        closingBalance,
        closingPrepaidCredit: closingBalance !== null && closingBalance < 0 ? Math.abs(closingBalance) : 0,
        closingBalanceLabel: closingBalance !== null ? (closingBalance < 0 ? 'Prepaid credit' : 'Closing balance') : null
      },
      transactions
    };
    });
  }
}

module.exports = CustomerCreditService;
