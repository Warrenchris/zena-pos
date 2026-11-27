'use strict';

const { WALK_IN_CUSTOMER_NAME } = require('../constants/customer');

/**
 * CustomerCreditValidationService
 *
 * Enforces business, tenant, and integrity rules for customer credit accounts.
 * Always resolves tenant and shop identities from verified authentication context (req.authz),
 * never trusting client-supplied organization or branch identifiers.
 */
class CustomerCreditValidationService {
  /**
   * Validates that a customer belongs to the authenticated organization.
   * Employs anti-oracle defense: throws a generic 404 error if customer does not exist
   * or belongs to an unauthenticated organization.
   *
   * @param {Object} customer - Customer model instance
   * @param {number} organizationId - Authenticated organization ID
   */
  static validateCustomerBelongsToOrganization(customer, organizationId) {
    if (!customer || customer.organizationId !== organizationId) {
      const error = new Error('Customer not found');
      error.statusCode = 404;
      error.code = 'CUSTOMER_NOT_FOUND';
      throw error;
    }
    return true;
  }

  /**
   * Validates that a customer is eligible to hold a credit account.
   * Rejects walk-in / anonymous customers and deactivated customer profiles,
   * except for debt-reducing refund/cancel operations where deactivated customers
   * are permitted to have their receivable reduced.
   *
   * @param {Object} customer - Customer model instance
   * @param {Object|string} [options] - Operation or options ({ operation })
   */
  static validateCustomerEligibleForCredit(customer, options = null) {
    const operation = typeof options === 'string'
      ? options
      : (options && typeof options === 'object' ? options.operation : null);

    if (!customer || !customer.id) {
      const error = new Error('A valid registered customer is required for credit accounts.');
      error.statusCode = 400;
      error.code = 'CUSTOMER_REQUIRED';
      throw error;
    }

    const customerName = String(customer.name || '').trim();
    if (customerName.toLowerCase() === WALK_IN_CUSTOMER_NAME.toLowerCase()) {
      const error = new Error('Walk-in customers are not eligible for credit accounts. A registered customer profile is required.');
      error.statusCode = 400;
      error.code = 'WALK_IN_CUSTOMER_INELIGIBLE';
      throw error;
    }

    if (operation === 'refund' || operation === 'cancel' || operation === 'repayment') {
      return true;
    }

    if (customer.active === false) {
      const error = new Error('Deactivated customer accounts are not eligible for credit accounts.');
      error.statusCode = 400;
      error.code = 'CUSTOMER_INACTIVE';
      throw error;
    }

    return true;
  }

  /**
   * Validates that the credit limit amount is valid, non-negative, decimal-safe,
   * and bounded within DECIMAL(10,2) (<= 99,999,999.99).
   *
   * @param {number|string} limit - Credit limit value to validate
   */
  static validateCreditLimitAmount(limit) {
    if (limit === undefined || limit === null || (typeof limit === 'string' && limit.trim() === '')) {
      const error = new Error('Credit limit is required.');
      error.statusCode = 400;
      error.code = 'INVALID_CREDIT_LIMIT';
      throw error;
    }

    if (typeof limit !== 'number' && typeof limit !== 'string') {
      const error = new Error('Credit limit must be a positive decimal number or zero (0.00 or higher).');
      error.statusCode = 400;
      error.code = 'INVALID_CREDIT_LIMIT';
      throw error;
    }

    if (typeof limit === 'string') {
      const trimmed = limit.trim();
      if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const error = new Error('Credit limit must be a positive decimal number or zero (0.00 or higher).');
        error.statusCode = 400;
        error.code = 'INVALID_CREDIT_LIMIT';
        throw error;
      }
      if (trimmed.startsWith('-')) {
        const error = new Error('Credit limit must be a positive decimal number or zero (0.00 or higher).');
        error.statusCode = 400;
        error.code = 'INVALID_CREDIT_LIMIT';
        throw error;
      }
      const parts = trimmed.split('.');
      if (parts[1] && parts[1].length > 2) {
        const error = new Error('Credit limit cannot specify more than 2 decimal places.');
        error.statusCode = 400;
        error.code = 'INVALID_CREDIT_LIMIT_PRECISION';
        throw error;
      }
    }

    const parsed = Number(limit);
    if (!Number.isFinite(parsed) || Number.isNaN(parsed) || parsed < 0) {
      const error = new Error('Credit limit must be a positive decimal number or zero (0.00 or higher).');
      error.statusCode = 400;
      error.code = 'INVALID_CREDIT_LIMIT';
      throw error;
    }

    // Limit decimal precision to 2 decimal places
    const rounded = Math.round(parsed * 100) / 100;
    if (Math.abs(parsed - rounded) > 0.0001) {
      const error = new Error('Credit limit cannot specify more than 2 decimal places.');
      error.statusCode = 400;
      error.code = 'INVALID_CREDIT_LIMIT_PRECISION';
      throw error;
    }

    if (rounded > 99999999.99) {
      const error = new Error('Credit limit cannot exceed 99,999,999.99.');
      error.statusCode = 400;
      error.code = 'INVALID_CREDIT_LIMIT';
      throw error;
    }

    return rounded;
  }

  /**
   * Validates that paymentTermsDays is an integer between 1 and 365 inclusive.
   *
   * @param {number|string} paymentTermsDays
   * @returns {number}
   */
  static validatePaymentTermsDays(paymentTermsDays) {
    if (paymentTermsDays === undefined || paymentTermsDays === null || paymentTermsDays === '') {
      const error = new Error('Payment terms must be an integer between 1 and 365 days.');
      error.statusCode = 400;
      error.code = 'INVALID_PAYMENT_TERMS_DAYS';
      throw error;
    }

    if (typeof paymentTermsDays === 'boolean' || typeof paymentTermsDays === 'object') {
      const error = new Error('Payment terms must be an integer between 1 and 365 days.');
      error.statusCode = 400;
      error.code = 'INVALID_PAYMENT_TERMS_DAYS';
      throw error;
    }

    let parsed;
    if (typeof paymentTermsDays === 'string') {
      const trimmed = paymentTermsDays.trim();
      if (!/^-?\d+$/.test(trimmed)) {
        const error = new Error('Payment terms must be an integer between 1 and 365 days.');
        error.statusCode = 400;
        error.code = 'INVALID_PAYMENT_TERMS_DAYS';
        throw error;
      }
      parsed = Number(trimmed);
    } else if (typeof paymentTermsDays === 'number') {
      if (!Number.isSafeInteger(paymentTermsDays)) {
        const error = new Error('Payment terms must be an integer between 1 and 365 days.');
        error.statusCode = 400;
        error.code = 'INVALID_PAYMENT_TERMS_DAYS';
        throw error;
      }
      parsed = paymentTermsDays;
    } else {
      const error = new Error('Payment terms must be an integer between 1 and 365 days.');
      error.statusCode = 400;
      error.code = 'INVALID_PAYMENT_TERMS_DAYS';
      throw error;
    }

    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 365) {
      const error = new Error('Payment terms must be an integer between 1 and 365 days.');
      error.statusCode = 400;
      error.code = 'INVALID_PAYMENT_TERMS_DAYS';
      throw error;
    }

    return parsed;
  }

  /**
   * Validates that a credit account belongs to the authenticated organization and customer.
   *
   * @param {Object} account - CustomerCreditAccount model instance
   * @param {number} organizationId - Authenticated organization ID
   * @param {number} customerId - Target customer ID
   */
  static validateAccountOwnership(account, organizationId, customerId) {
    if (!account) {
      const error = new Error('Credit account not found');
      error.statusCode = 404;
      error.code = 'CREDIT_ACCOUNT_NOT_FOUND';
      throw error;
    }

    if (account.organizationId !== organizationId || account.customerId !== customerId) {
      const error = new Error('Credit account not found');
      error.statusCode = 404;
      error.code = 'CREDIT_ACCOUNT_NOT_FOUND';
      throw error;
    }

    return true;
  }

  /**
   * Validates that an account status permits the requested operation.
   *
   * @param {Object} account - CustomerCreditAccount instance
   * @param {string} operation - Operation type ('view', 'modify_limit', 'credit_sale', 'repayment', 'refund', 'cancel')
   */
  static validateAccountStatus(account, operation = 'view') {
    if (!account) {
      const error = new Error('Credit account not found');
      error.statusCode = 404;
      throw error;
    }

    // Debt-reducing refunds, cancellations, and repayments are permitted for all
    // account statuses ('active', 'suspended', 'closed').
    if (operation === 'refund' || operation === 'cancel' || operation === 'repayment') {
      return true;
    }

    if (account.status === 'closed') {
      const error = new Error('Customer credit account is closed.');
      error.statusCode = 400;
      error.code = 'ACCOUNT_CLOSED';
      throw error;
    }

    if (account.status === 'suspended') {
      if (operation === 'credit_sale') {
        const error = new Error('Customer credit account is suspended. Credit sales are not permitted.');
        error.statusCode = 400;
        error.code = 'ACCOUNT_SUSPENDED';
        throw error;
      }
    }

    return true;
  }

  /**
   * Validates that a shop belongs to the authenticated organization.
   * Note: Branches share the organization-wide customer credit account.
   *
   * @param {Object} shop - Shop instance
   * @param {number} organizationId - Authenticated organization ID
   */
  static validateShopBelongsToOrganization(shop, organizationId) {
    if (!shop || shop.organizationId !== organizationId) {
      const error = new Error('Branch context does not belong to the authenticated organization.');
      error.statusCode = 403;
      error.code = 'SHOP_ORGANIZATION_MISMATCH';
      throw error;
    }
    return true;
  }
}

module.exports = CustomerCreditValidationService;
