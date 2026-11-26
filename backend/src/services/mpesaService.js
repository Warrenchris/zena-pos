const axios = require('axios');
const crypto = require('crypto');

/**
 * Format phone number to Safaricom standard (2547XXXXXXXX or 2541XXXXXXXX)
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
 * Masks an MSISDN or Daraja hashed MSISDN so only the last 4 characters are visible.
 */
function maskMsisdn(msisdn) {
  if (msisdn === null || msisdn === undefined) return null;
  const raw = String(msisdn).trim();
  if (!raw) return null;
  if (/^\[HASHED:[a-f0-9]{4,16}\]$/i.test(raw)) {
    return raw;
  }
  if (/^[a-f0-9]{64}$/i.test(raw)) {
    return `[HASHED:${raw.slice(-4)}]`;
  }
  const digits = raw.replace(/\s+/g, '');
  if (digits.length <= 4) {
    return '****';
  }
  const last4 = digits.slice(-4);
  const maskedPrefix = '*'.repeat(Math.min(8, digits.length - 4));
  return `${maskedPrefix}${last4}`;
}

/**
 * Resolves the canonical sender MSISDN (including full 64-char Daraja C2B v2 SHA-256
 * digest stored in rawPayload.MSISDN when MpesaIncomingPayments.msisdn is VARCHAR(32)).
 */
function extractIncomingMsisdn(incoming) {
  if (!incoming) return '';
  const payloadMsisdn = incoming.rawPayload && typeof incoming.rawPayload === 'object'
    ? (incoming.rawPayload.MSISDN || incoming.rawPayload.msisdn || '')
    : '';
  if (payloadMsisdn && String(payloadMsisdn).trim()) {
    return String(payloadMsisdn).trim();
  }
  return incoming.msisdn ? String(incoming.msisdn).trim() : '';
}

/**
 * Constant-time SHA-256 digest equality check.
 */
function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Verifies whether an incoming Safaricom C2B MSISDN (plaintext 2547XXXXXXXX or
 * Daraja C2B v2 64-char SHA-256 hex digest) matches a customer's phone number.
 */
function doesMsisdnMatchPhone(incomingMsisdn, customerPhone) {
  const rawIncoming = typeof incomingMsisdn === 'string' ? incomingMsisdn.trim() : '';
  const normalizedCustomer = formatPhoneNumber(customerPhone);
  if (!rawIncoming || !normalizedCustomer || !/^\d{9,15}$/.test(normalizedCustomer)) {
    return { matched: false, mode: 'missing_or_unparseable' };
  }

  if (/^[a-f0-9]{64}$/i.test(rawIncoming)) {
    const expectedHash = crypto.createHash('sha256').update(normalizedCustomer, 'utf8').digest('hex');
    const isHashMatch = timingSafeStringEqual(rawIncoming.toLowerCase(), expectedHash.toLowerCase());
    return { matched: isHashMatch, mode: isHashMatch ? 'sha256_msisdn' : 'mismatch' };
  }

  const normalizedIncoming = formatPhoneNumber(rawIncoming);
  if (!normalizedIncoming || normalizedIncoming.includes('*')) {
    return { matched: false, mode: 'masked_or_unverifiable' };
  }

  const isExact = timingSafeStringEqual(normalizedIncoming, normalizedCustomer);
  return { matched: isExact, mode: isExact ? 'normalized_msisdn' : 'mismatch' };
}

const { SystemSettings } = require('../models');
const { decrypt } = require('../utils/encryption');

/**
 * Retrieve M-Pesa credentials from DB SystemSettings (decrypted), falling back to process.env
 */
async function getMpesaConfig(shopId) {
  let dbSettings = null;
  if (shopId) {
    dbSettings = await SystemSettings.findOne({ where: { shopId } }).catch(() => null);
  }

  const dbConsumerKey = dbSettings?.consumerKey ? decrypt(dbSettings.consumerKey) : null;
  const dbConsumerSecret = dbSettings?.consumerSecret ? decrypt(dbSettings.consumerSecret) : null;
  const dbPasskey = dbSettings?.passkey ? decrypt(dbSettings.passkey) : null;

  // If both paybillNumber and tillNumber are set, paybill wins intentionally
  let shortcode = null;
  let transactionType = 'CustomerPayBillOnline';
  if (dbSettings?.paybillNumber) {
    shortcode = dbSettings.paybillNumber;
    transactionType = 'CustomerPayBillOnline';
  } else if (dbSettings?.tillNumber) {
    shortcode = dbSettings.tillNumber;
    transactionType = 'CustomerBuyGoodsOnline';
  } else {
    shortcode = process.env.MPESA_SHORTCODE || null;
    transactionType = 'CustomerPayBillOnline';
  }

  return {
    consumerKey: dbConsumerKey || process.env.MPESA_CONSUMER_KEY,
    consumerSecret: dbConsumerSecret || process.env.MPESA_CONSUMER_SECRET,
    shortcode,
    transactionType,
    passkey: dbPasskey || process.env.MPESA_PASSKEY,
    callbackUrl: process.env.MPESA_CALLBACK_URL
  };
}

/**
 * Call Safaricom Daraja OAuth endpoint to get a bearer token
 */
async function getOAuthToken(shopId) {
  const config = await getMpesaConfig(shopId);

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
    console.error('Error generating M-Pesa token:', error.response?.data || error.message);
    throw new Error('Failed to authenticate with Safaricom Daraja API.');
  }
}

/**
 * Initiate Daraja STK Push request
 */
async function initiateStkPush({ phone, amount, orderId, shopId, callbackToken }) {
  const config = await getMpesaConfig(shopId);
  const accessToken = await getOAuthToken(shopId);
  
  const { shortcode, passkey, callbackUrl, transactionType } = config;

  if (!shortcode || !passkey || !callbackUrl) {
    throw new Error('M-Pesa configuration missing (MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_CALLBACK_URL).');
  }

  const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const password = Buffer.from(shortcode + passkey + timestamp).toString('base64');
  const formattedPhone = formatPhoneNumber(phone);
  const roundedAmount = Math.round(parseFloat(amount));

  let targetCallbackUrl = callbackUrl;
  if (callbackToken) {
    targetCallbackUrl += targetCallbackUrl.includes('?') ? `&token=${callbackToken}` : `?token=${callbackToken}`;
  }

  const env = process.env.MPESA_ENV === 'production' ? 'api' : 'sandbox';
  const url = `https://${env}.safaricom.co.ke/mpesa/stkpush/v1/processrequest`;

  const payload = {
    BusinessShortCode: shortcode,
    Password: password,
    Timestamp: timestamp,
    TransactionType: transactionType || 'CustomerPayBillOnline',
    Amount: roundedAmount,
    PartyA: formattedPhone,
    PartyB: shortcode,
    PhoneNumber: formattedPhone,
    CallBackURL: targetCallbackUrl,
    AccountReference: String(orderId).substring(0, 12),
    TransactionDesc: `Order ${orderId}`
  };

  try {
    const response = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    });
    
    if (response.data && response.data.CheckoutRequestID) {
      return response.data.CheckoutRequestID;
    } else {
      throw new Error('No CheckoutRequestID returned from Daraja STK Push API.');
    }
  } catch (error) {
    console.error('STK Push Error:', error.response?.data || error.message);
    throw new Error(error.response?.data?.errorMessage || 'Failed to initiate M-Pesa STK Push.');
  }
}

/**
 * Verify Safaricom callback payload structure and extract details
 */
function verifyCallback(payload) {
  if (!payload || !payload.Body || !payload.Body.stkCallback) {
    throw new Error('Invalid Safaricom callback payload');
  }

  const stkCallback = payload.Body.stkCallback;
  const checkoutRequestId = stkCallback.CheckoutRequestID;
  const resultCode = stkCallback.ResultCode;
  const resultDesc = stkCallback.ResultDesc;

  let amount = 0;
  let mpesaReceiptNumber = '';

  if (resultCode === 0 && stkCallback.CallbackMetadata && stkCallback.CallbackMetadata.Item) {
    const items = stkCallback.CallbackMetadata.Item;
    const amountItem = items.find(item => item.Name === 'Amount');
    const receiptItem = items.find(item => item.Name === 'MpesaReceiptNumber');

    if (amountItem) amount = amountItem.Value;
    if (receiptItem) mpesaReceiptNumber = receiptItem.Value;
  }

  return {
    checkoutRequestId,
    resultCode,
    resultDesc,
    amount,
    mpesaReceiptNumber
  };
}

/**
 * Queries Safaricom Daraja STK Push Query API to verify status independently of callback
 */
async function queryStkPushStatus({ checkoutRequestId, shopId }) {
  if (!checkoutRequestId) {
    throw new Error('CheckoutRequestID is required.');
  }

  const config = await getMpesaConfig(shopId);
  const accessToken = await getOAuthToken(shopId);

  const { shortcode, passkey } = config;
  if (!shortcode || !passkey) {
    throw new Error('M-Pesa credentials not configured for STK query.');
  }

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
 * Optional pre-claim verification via Safaricom Daraja Transaction Status API
 * (enabled only when MPESA_C2B_VERIFY_TRANSACTION_STATUS=true; off by default).
 */
async function queryTransactionStatus({ transactionId, shopId }) {
  if (!transactionId) {
    throw new Error('TransactionID is required for Daraja Transaction Status query.');
  }
  const config = await getMpesaConfig(shopId);
  const accessToken = await getOAuthToken(shopId);
  const initiator = process.env.MPESA_INITIATOR_NAME;
  const securityCredential = process.env.MPESA_SECURITY_CREDENTIAL;
  const resultUrl = process.env.MPESA_TRANSACTION_STATUS_RESULT_URL;
  const timeoutUrl = process.env.MPESA_TRANSACTION_STATUS_TIMEOUT_URL || resultUrl;

  if (!config.shortcode || !initiator || !securityCredential || !resultUrl) {
    const err = new Error(
      'Daraja Transaction Status configuration incomplete (MPESA_INITIATOR_NAME, MPESA_SECURITY_CREDENTIAL, MPESA_TRANSACTION_STATUS_RESULT_URL).'
    );
    err.statusCode = 502;
    err.code = 'MPESA_TRANSACTION_STATUS_MISCONFIGURED';
    throw err;
  }

  const env = process.env.MPESA_ENV === 'production' ? 'api' : 'sandbox';
  const url = `https://${env}.safaricom.co.ke/mpesa/transactionstatus/v1/query`;
  const payload = {
    Initiator: initiator,
    SecurityCredential: securityCredential,
    CommandID: 'TransactionStatusQuery',
    TransactionID: String(transactionId).trim().toUpperCase(),
    PartyA: config.shortcode,
    IdentifierType: '4',
    ResultURL: resultUrl,
    QueueTimeOutURL: timeoutUrl,
    Remarks: 'Zana POS C2B Pre-Claim Verification',
    Occasion: 'C2BClaimVerify'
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
    const err = new Error(
      error.response?.data?.errorMessage || error.message || 'Daraja Transaction Status verification failed.'
    );
    err.statusCode = 502;
    err.code = 'MPESA_TRANSACTION_STATUS_UNVERIFIED';
    throw err;
  }
}

async function verifyC2bTransactionBeforeClaim({ transactionId, expectedAmountCents, shopId }) {
  if (String(process.env.MPESA_C2B_VERIFY_TRANSACTION_STATUS || '').trim().toLowerCase() !== 'true') {
    return { verified: false, skipped: true };
  }

  const statusData = await module.exports.queryTransactionStatus({ transactionId, shopId });
  const responseCode = String(statusData?.ResponseCode ?? '');
  if (responseCode !== '0') {
    const err = new Error('Safaricom Transaction Status API rejected pre-claim verification.');
    err.statusCode = 502;
    err.code = 'MPESA_TRANSACTION_STATUS_UNVERIFIED';
    throw err;
  }

  if (statusData?.confirmedAmount !== undefined && expectedAmountCents !== undefined) {
    const confirmedCents = Math.round(Number(statusData.confirmedAmount) * 100);
    if (!Number.isSafeInteger(confirmedCents) || confirmedCents !== expectedAmountCents) {
      const err = new Error('Safaricom Transaction Status amount disagrees with stored C2B confirmation.');
      err.statusCode = 409;
      err.code = 'MPESA_TRANSACTION_STATUS_AMOUNT_MISMATCH';
      throw err;
    }
  }

  return {
    verified: true,
    skipped: false,
    conversationId: statusData?.ConversationID || null,
    originatorConversationId: statusData?.OriginatorConversationID || null
  };
}

module.exports = {
  initiateStkPush,
  verifyCallback,
  formatPhoneNumber,
  maskMsisdn,
  extractIncomingMsisdn,
  timingSafeStringEqual,
  doesMsisdnMatchPhone,
  getOAuthToken,
  queryStkPushStatus,
  queryTransactionStatus,
  verifyC2bTransactionBeforeClaim,
  getMpesaConfig
};
