const axios = require('axios');
const crypto = require('crypto');
const { SubscriptionInvoice, sequelize } = require('../models');
const billingService = require('./billingService');
const entitlementService = require('./entitlementService');
const billingNotificationService = require('./billingNotificationService');

/**
 * Format phone number to Safaricom standard format (254XXXXXXXXX)
 */
function formatPhoneNumber(phone) {
  if (!phone) return '';
  let cleaned = String(phone).replace(/[\s\-\+]/g, '');
  if (cleaned.startsWith('0')) {
    cleaned = '254' + cleaned.substring(1);
  }
  if (cleaned.startsWith('7') || cleaned.startsWith('1')) {
    if (cleaned.length === 9) {
      cleaned = '254' + cleaned;
    }
  }
  return cleaned;
}

/**
 * Resolves M-Pesa API credentials from environment variables for SaaS subscription billing
 */
function getMpesaBillingConfig() {
  return {
    consumerKey: process.env.MPESA_CONSUMER_KEY,
    consumerSecret: process.env.MPESA_CONSUMER_SECRET,
    shortcode: process.env.MPESA_SHORTCODE || '174379',
    passkey: process.env.MPESA_PASSKEY || 'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919',
    callbackUrl: process.env.MPESA_BILLING_CALLBACK_URL || process.env.MPESA_CALLBACK_URL || 'https://api.zenapos.com/api/billing/mpesa/callback'
  };
}

/**
 * Fetches OAuth bearer token from Safaricom Daraja API
 */
async function getOAuthToken() {
  const config = getMpesaBillingConfig();

  if (!config.consumerKey || !config.consumerSecret) {
    throw new Error('M-Pesa credentials not configured (MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET).');
  }

  const auth = Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString('base64');
  const env = process.env.MPESA_ENV === 'production' ? 'api' : 'sandbox';
  const url = `https://${env}.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials`;

  try {
    const response = await axios.get(url, {
      headers: {
        Authorization: `Basic ${auth}`
      }
    });
    return response.data.access_token;
  } catch (error) {
    console.error('Error generating Daraja OAuth token for billing:', error.response?.data || error.message);
    throw new Error('Failed to authenticate with Safaricom Daraja API.');
  }
}

/**
 * Initiates an M-Pesa STK Push prompt for subscription renewal
 */
async function initiateMpesaRenewal({ phone, invoice, organizationId }) {
  if (!phone) {
    throw new Error('Phone number is required for M-Pesa STK push.');
  }
  if (!invoice) {
    throw new Error('Invoice is required for M-Pesa renewal.');
  }

  const config = getMpesaBillingConfig();
  const accessToken = await getOAuthToken();

  const { shortcode, passkey, callbackUrl } = config;
  const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const password = Buffer.from(shortcode + passkey + timestamp).toString('base64');
  const formattedPhone = formatPhoneNumber(phone);
  const roundedAmount = Math.round(parseFloat(invoice.amount));

  // Generate single-use cryptographically random verification token
  const callbackToken = crypto.randomBytes(32).toString('hex');
  invoice.metadata = {
    ...(invoice.metadata || {}),
    callbackToken
  };

  let targetCallbackUrl = callbackUrl;
  if (targetCallbackUrl.includes('?')) {
    targetCallbackUrl += `&token=${callbackToken}`;
  } else {
    targetCallbackUrl += `?token=${callbackToken}`;
  }

  const env = process.env.MPESA_ENV === 'production' ? 'api' : 'sandbox';
  const url = `https://${env}.safaricom.co.ke/mpesa/stkpush/v1/processrequest`;

  const payload = {
    BusinessShortCode: shortcode,
    Password: password,
    Timestamp: timestamp,
    TransactionType: 'CustomerPayBillOnline',
    Amount: roundedAmount,
    PartyA: formattedPhone,
    PartyB: shortcode,
    PhoneNumber: formattedPhone,
    CallBackURL: targetCallbackUrl,
    AccountReference: invoice.invoiceNumber.substring(0, 12),
    TransactionDesc: `Renewal ${invoice.invoiceNumber}`
  };

  try {
    const response = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    });

    if (response.data && response.data.CheckoutRequestID) {
      const checkoutRequestId = response.data.CheckoutRequestID;
      invoice.paymentChannel = 'mpesa';
      invoice.paymentReference = checkoutRequestId;
      await invoice.save();

      return {
        checkoutRequestId,
        invoiceNumber: invoice.invoiceNumber,
        customerMessage: response.data.CustomerMessage || 'Success. Request accepted for processing'
      };
    } else {
      throw new Error('No CheckoutRequestID returned from Daraja STK Push API.');
    }
  } catch (error) {
    console.error('Daraja STK Push error for subscription renewal:', error.response?.data || error.message);
    throw new Error(error.response?.data?.errorMessage || error.message || 'Failed to initiate M-Pesa STK Push.');
  }
}

/**
 * Queries Safaricom Daraja STK Push Query API to verify status independently of webhook
 */
async function queryMpesaStkPushStatus({ checkoutRequestId }) {
  if (!checkoutRequestId) {
    throw new Error('CheckoutRequestID is required to query STK Push status.');
  }

  const config = getMpesaBillingConfig();
  const accessToken = await getOAuthToken();

  const { shortcode, passkey } = config;
  const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const password = Buffer.from(shortcode + passkey + timestamp).toString('base64');

  const env = process.env.MPESA_ENV === 'production' ? 'api' : 'sandbox';
  const url = `https://${env}.safaricom.co.ke/mpesa/stkpushquery/v1/query`;

  const payload = {
    BusinessShortCode: shortcode,
    Password: password,
    Timestamp: timestamp,
    CheckoutRequestID: checkoutRequestId
  };

  try {
    const response = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    });
    return response.data;
  } catch (error) {
    console.error('Daraja STK Push Query error:', error.response?.data || error.message);
    throw new Error(error.response?.data?.errorMessage || error.message || 'Failed to query M-Pesa STK Push status.');
  }
}

/**
 * Initiates Flutterwave card payment session for subscription renewal
 */
async function initiateCardRenewal({ invoice, userEmail, userName, redirectUrl }) {
  if (!invoice) {
    throw new Error('Invoice is required for Card renewal.');
  }

  const txRef = invoice.invoiceNumber;

  const secretKey = process.env.FLW_SECRET_KEY;
  if (process.env.NODE_ENV === 'test') {
    invoice.paymentChannel = 'card';
    invoice.paymentReference = txRef;
    await invoice.save();

    return {
      paymentReference: txRef,
      redirectUrl: 'https://checkout.flutterwave.com/mock-pay/' + txRef
    };
  }
  if (!secretKey) {
    const err = new Error('FLW_SECRET_KEY is not configured.');
    err.statusCode = 503;
    err.code = 'FLUTTERWAVE_NOT_CONFIGURED';
    throw err;
  }

  const configuredRedirectUrl =
    redirectUrl ||
    process.env.FLW_BILLING_REDIRECT_URL ||
    (process.env.NODE_ENV === 'development' ? 'http://localhost:5173/billing/complete' : null);

  if (!configuredRedirectUrl) {
    const err = new Error('FLW_BILLING_REDIRECT_URL is not configured.');
    err.statusCode = 503;
    err.code = 'FLUTTERWAVE_NOT_CONFIGURED';
    throw err;
  }

  if (process.env.NODE_ENV === 'production') {
    let redirectUrlObject;
    try {
      redirectUrlObject = new URL(configuredRedirectUrl);
    } catch {
      redirectUrlObject = null;
    }
    if (!redirectUrlObject || redirectUrlObject.protocol !== 'https:' ||
      redirectUrlObject.hostname === 'localhost' ||
      redirectUrlObject.hostname === '127.0.0.1' ||
      redirectUrlObject.hostname === '::1') {
      const err = new Error('FLW_BILLING_REDIRECT_URL must be a public HTTPS URL.');
      err.statusCode = 503;
      err.code = 'FLUTTERWAVE_NOT_CONFIGURED';
      throw err;
    }
  }

  const url = 'https://api.flutterwave.com/v3/payments';
  const payload = {
    tx_ref: txRef,
    amount: parseFloat(invoice.amount),
    currency: invoice.currency || 'KES',
    redirect_url: configuredRedirectUrl,
    customer: {
      email: userEmail || 'merchant@zenapos.com',
      name: userName || 'Organization Owner'
    },
    customizations: {
      title: 'Zabi One Subscription Renewal',
      description: `Payment for Invoice ${invoice.invoiceNumber}`
    }
  };

  try {
    const response = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json'
      }
    });

    if (response.data && response.data.status === 'success') {
      invoice.paymentChannel = 'card';
      invoice.paymentReference = txRef;
      await invoice.save();

      return {
        paymentReference: txRef,
        redirectUrl: response.data.data.link
      };
    } else {
      throw new Error(response.data?.message || 'Failed to initiate card renewal on Flutterwave.');
    }
  } catch (error) {
    console.error('Flutterwave initiation error for subscription renewal:', error.response?.data || error.message);
    throw new Error(error.response?.data?.message || error.message || 'Failed to contact card payment gateway.');
  }
}

/**
 * Verifies a Flutterwave transaction directly with the gateway.
 */
async function verifyCardTransaction(transactionId) {
  if (transactionId === undefined || transactionId === null || String(transactionId).trim() === '') {
    throw new Error('Flutterwave transaction ID is required.');
  }

  const secretKey = process.env.FLW_SECRET_KEY;
  if (!secretKey) {
    throw new Error('FLW_SECRET_KEY is not configured.');
  }

  const response = await axios.get(
    `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(String(transactionId))}/verify`,
    {
      headers: {
        Authorization: `Bearer ${secretKey}`
      },
      timeout: 10000
    }
  );

  if (response.data?.status !== 'success' || !response.data?.data) {
    throw new Error(response.data?.message || 'Flutterwave transaction verification failed.');
  }

  return response.data.data;
}

/**
 * Verifies a Flutterwave transaction by tx_ref.
 */
async function verifyCardTransactionByReference(txRef) {
  if (!txRef) {
    throw new Error('Flutterwave tx_ref is required.');
  }

  const secretKey = process.env.FLW_SECRET_KEY;
  if (!secretKey) {
    throw new Error('FLW_SECRET_KEY is not configured.');
  }

  const response = await axios.get(
    `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(String(txRef))}`,
    {
      headers: {
        Authorization: `Bearer ${secretKey}`
      },
      timeout: 10000
    }
  );

  if (response.data?.status !== 'success' || !response.data?.data) {
    throw new Error(response.data?.message || 'Flutterwave transaction verification failed.');
  }

  return response.data.data;
}

/**
 * Settles a verified Flutterwave card transaction atomically.
 */
async function settleVerifiedCardRenewal({
  invoiceId = null,
  organizationId = null,
  paymentReference,
  verifiedTransaction,
  source = 'webhook'
}) {
  if (!paymentReference || !verifiedTransaction) {
    return { status: 'error', httpStatus: 400, message: 'Missing verified card transaction.' };
  }

  const transaction = await sequelize.transaction();
  try {
    const invoiceWhere = { paymentReference };
    if (invoiceId) invoiceWhere.id = invoiceId;
    if (organizationId) invoiceWhere.organizationId = organizationId;

    const invoice = await SubscriptionInvoice.findOne({
      where: invoiceWhere,
      lock: transaction.LOCK.UPDATE,
      transaction
    });

    if (!invoice) {
      await transaction.rollback();
      return { status: 'not_found', httpStatus: 404, message: 'Subscription invoice not found.' };
    }

    if (invoice.status === 'paid') {
      await billingService.logBillingActivity({
        organizationId: invoice.organizationId,
        action: 'SUBSCRIPTION_WEBHOOK_IDEMPOTENT_NOOP',
        invoiceId: invoice.id,
        details: `Duplicate Flutterwave ${source} received for already confirmed invoice ${invoice.invoiceNumber}. No changes made.`
      }, transaction);
      await transaction.commit();
      return { status: 'paid', httpStatus: 200, invoice };
    }

    if (invoice.paymentChannel !== 'card') {
      await transaction.rollback();
      return { status: 'invalid_channel', httpStatus: 400, invoice };
    }

    const verifiedFields = {
      id: verifiedTransaction.id,
      tx_ref: verifiedTransaction.tx_ref,
      status: verifiedTransaction.status,
      amount: verifiedTransaction.amount,
      currency: verifiedTransaction.currency,
      payment_type: verifiedTransaction.payment_type,
      flw_ref: verifiedTransaction.flw_ref,
      processor_response: verifiedTransaction.processor_response
    };

    const txRef = typeof verifiedTransaction.tx_ref === 'string'
      ? verifiedTransaction.tx_ref
      : null;
    const isSuccessful = verifiedTransaction.status === 'successful';
    const isTxRefValid = Boolean(txRef) && txRef === invoice.paymentReference;
    const isAmountValid =
      verifiedTransaction.amount !== undefined &&
      verifiedTransaction.amount !== null &&
      Number(verifiedTransaction.amount) >= Number(invoice.amount);
    const isCurrencyValid =
      typeof verifiedTransaction.currency === 'string' &&
      verifiedTransaction.currency.trim() !== '' &&
      verifiedTransaction.currency.toUpperCase() === invoice.currency.toUpperCase();

    if (!isSuccessful || !isTxRefValid || !isAmountValid || !isCurrencyValid) {
      invoice.status = 'failed';
      invoice.metadata = {
        ...(invoice.metadata || {}),
        gateway: verifiedFields,
        error: 'Validation failed',
        isSuccessful,
        isTxRefValid,
        isAmountValid,
        isCurrencyValid
      };
      await invoice.save({ transaction });

      await billingService.logBillingActivity({
        organizationId: invoice.organizationId,
        action: 'SUBSCRIPTION_PAYMENT_REJECTED',
        invoiceId: invoice.id,
        details: `Card ${source} rejected: status=${verifiedFields.status || 'missing'}, amount=${verifiedFields.amount} (expected >= ${invoice.amount}), currency=${verifiedFields.currency || 'missing'}`
      }, transaction);

      await transaction.commit();

      try {
        await billingNotificationService.notifyPaymentFailed({
          organizationId: invoice.organizationId,
          invoice,
          reason: !isSuccessful
            ? `Card transaction was unsuccessful (status: ${verifiedFields.status || 'missing'})`
            : 'Payment amount, currency or transaction reference mismatch'
        });
      } catch (notifErr) {
        console.error('Failed to dispatch payment failed notification:', notifErr);
      }

      return { status: 'failed', httpStatus: 400, invoice };
    }

    await billingService.processConfirmedRenewal({
      invoice,
      paymentMethod: 'card',
      receiptOrTxRef: txRef,
      gatewayReference: String(verifiedFields.id || ''),
      rawMetadata: { gateway: verifiedFields },
      transaction
    });

    await transaction.commit();
    await entitlementService.invalidateOrgEntitlements(invoice.organizationId);
    return { status: 'paid', httpStatus: 200, invoice };
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}

module.exports = {
  formatPhoneNumber,
  getMpesaBillingConfig,
  getOAuthToken,
  initiateMpesaRenewal,
  initiateCardRenewal,
  verifyCardTransaction,
  verifyCardTransactionByReference,
  settleVerifiedCardRenewal,
  queryMpesaStkPushStatus
};
