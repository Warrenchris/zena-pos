import axios from 'axios';
import Sentry from '../instrument';
import { logger, loggerInterceptor } from '../utils/logger';
import { coerceMoney, coerceMoneyFields } from '../utils/money';

// Safely read Vite / Node env var without throwing in browser (where
// `process` is undefined) or in Jest (where `import.meta` is not parsed by Babel).
const envUrl =
  (typeof process !== 'undefined' && process.env && process.env.VITE_API_URL) ||
  (() => {
    try {
      return (new Function('return import.meta.env?.VITE_API_URL'))();
    } catch {
      return null;
    }
  })();

// Detect if running inside a native mobile app shell (Capacitor on Android/iOS)
const isNative = typeof window !== 'undefined' && Boolean(
  window.Capacitor &&
  typeof window.Capacitor.isNativePlatform === 'function' &&
  window.Capacitor.isNativePlatform()
);

// In native mobile apps (Android/iOS), localhost points to the physical phone itself,
// which has no backend server. Default to the production Render backend when running natively
// unless an explicit remote URL is supplied.
const PRODUCTION_API_URL = 'https://zena-pos.onrender.com';
const defaultUrl = isNative ? PRODUCTION_API_URL : 'http://localhost:3000';
const rawUrl = (!envUrl || (isNative && envUrl.includes('localhost'))) ? defaultUrl : envUrl;
const baseURL = rawUrl.replace(/\/api\/?$/, '').replace(/\/+$/, '');

logger.info('🚀 API Service initialized with baseURL:', baseURL);

const api = axios.create({
  baseURL,
  headers: {
    'Content-Type': 'application/json',
  },
  // Only treat 2xx as success to surface 401/403/4xx to .catch
  validateStatus: function (status) {
    return status >= 200 && status < 300;
  }
});

// Add logging interceptors
api.interceptors.request.use(loggerInterceptor.request);
api.interceptors.response.use(loggerInterceptor.response, loggerInterceptor.error);

// ponytail: Coerce API DECIMAL strings (e.g. "50.00") to Numbers at the API boundary
api.interceptors.response.use((response) => {
  if (response && response.data) {
    response.data = coerceMoneyFields(response.data);
  }
  return response;
});

// ponytail: global GET cache and request de-duplication to prevent duplicate concurrent queries
const getCache = new Map();
const originalGet = api.get;

api.get = function (url, config = {}) {
  // Bypass cache for returns endpoints so fresh data is always fetched
  if (config?.skipCache || (typeof url === 'string' && url.startsWith('/api/sales/returns'))) {
    return originalGet.call(this, url, config);
  }

  // De-duplicate and cache GET requests for 3 seconds
  const cacheKey = JSON.stringify({ url, params: config?.params });
  
  if (getCache.has(cacheKey)) {
    logger.info(`🎯 Returning cached/deduplicated promise for GET: ${url}`);
    return getCache.get(cacheKey);
  }
  
  const promise = originalGet.call(this, url, config);
  getCache.set(cacheKey, promise);
  
  // Clean up cache entry after 3 seconds
  setTimeout(() => {
    getCache.delete(cacheKey);
  }, 3000);
  
  // If the promise fails, delete immediately so subsequent attempts aren't blocked
  promise.catch(() => {
    getCache.delete(cacheKey);
  });
  
  return promise;
};

// ponytail: helper to debounce promise-based functions (e.g. forecast endpoint)
function debouncePromise(fn, delay) {
  let timeoutId = null;
  let resolvers = [];
  let rejecters = [];
  let lastArgs = null;

  return function (...args) {
    lastArgs = args;
    
    if (timeoutId) {
      clearTimeout(timeoutId);
    }

    const promise = new Promise((resolve, reject) => {
      resolvers.push(resolve);
      rejecters.push(reject);
    });

    timeoutId = setTimeout(async () => {
      timeoutId = null;
      const currentResolvers = resolvers;
      const currentRejecters = rejecters;
      resolvers = [];
      rejecters = [];

      try {
        const result = await fn(...lastArgs);
        currentResolvers.forEach(resolve => resolve(result));
      } catch (error) {
        currentRejecters.forEach(reject => reject(error));
      }
    }, delay);

    return promise;
  };
}

const originalPost = api.post;
const debouncedForecast = debouncePromise((url, data, config) => {
  return originalPost.call(api, url, data, config);
}, 500);

api.post = function (url, data, config = {}) {
  // ponytail: debounce forecast requests to prevent rate limiting
  if (url && (url.includes('/forecasting/forecast') || url.includes('/forecasting/rf-forecast'))) {
    return debouncedForecast(url, data, config);
  }
  return originalPost.call(this, url, data, config);
};

// ponytail: retry-with-backoff for 429 Too Many Requests response status
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const config = error.config;
    if (error.response?.status === 429 && config && (config._retryCount ?? 0) < 3) {
      config._retryCount = (config._retryCount ?? 0) + 1;
      const delay = Math.pow(2, config._retryCount) * 1000;
      logger.warn(`⚠️ Received 429. Retrying request to ${config.url} in ${delay}ms... (Attempt ${config._retryCount}/3)`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return api(config);
    }
    return Promise.reject(error);
  }
);

// Throttled, non-looping 403 permission refresh hook
export const PERMISSION_REFRESH_COOLDOWN_MS = 15000;
let permissionRefreshHandler = null;
let permissionRefreshInFlight = false;
let lastPermissionRefreshAt = 0;

export function registerPermissionRefreshHandler(handler) {
  permissionRefreshHandler = typeof handler === 'function' ? handler : null;
}

export function resetPermissionRefreshThrottle() {
  permissionRefreshInFlight = false;
  lastPermissionRefreshAt = 0;
}

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;
    const url = typeof error.config?.url === 'string' ? error.config.url : '';
    const data = error.response?.data;
    const isPermissionDenial =
      status === 403 &&
      (data?.code === 'PERMISSION_DENIED' ||
        /permission/i.test(String(data?.error || data?.message || '')));

    if (
      isPermissionDenial &&
      permissionRefreshHandler &&
      !url.includes('/api/permissions/me') &&
      !error.config?._skipPermissionRefresh &&
      !permissionRefreshInFlight &&
      Date.now() - lastPermissionRefreshAt >= PERMISSION_REFRESH_COOLDOWN_MS
    ) {
      permissionRefreshInFlight = true;
      lastPermissionRefreshAt = Date.now();
      Promise.resolve(permissionRefreshHandler())
        .catch(() => {})
        .finally(() => {
          permissionRefreshInFlight = false;
        });
    }

    return Promise.reject(error);
  }
);

// Add diagnostic breadcrumbs for unexpected 5xx / network failures (ignore expected 4xx)
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;
    if (!status || status >= 500) {
      try {
        Sentry.addBreadcrumb({
          category: 'api',
          message: `${error.config?.method?.toUpperCase() || 'GET'} ${error.config?.url || 'unknown'} failed (${status || 'network error'})`,
          level: 'warning',
          data: {
            status: status || 0,
            requestId: error.response?.headers?.['x-request-id'] || error.response?.data?.requestId,
          }
        });
      } catch (sentryErr) {
        // Non-blocking
      }
    }
    return Promise.reject(error);
  }
);

// Add request interceptor to include auth token
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Track the number of 401 errors to prevent infinite loops
let unauthorized401Count = 0;
const MAX_401_COUNT = 3; // Maximum number of 401s before forcing logout

/**
 * Safely decode a JWT payload client-side without external dependencies.
 * Returns null on malformed tokens. Never exposes private secrets or signatures.
 */
function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
      base64 += '=';
    }
    if (typeof atob === 'function') {
      const jsonPayload = decodeURIComponent(
        atob(base64)
          .split('')
          .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
          .join('')
      );
      return JSON.parse(jsonPayload);
    } else if (typeof Buffer !== 'undefined') {
      return JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Explicit terminal auth endpoints where retrying/tolerance makes no sense (initial login / registration
 * failures). A 401 on these endpoints immediately surfaces without retry tolerance.
 * Mid-session authenticated endpoints (/api/auth/switch-shop, /api/auth/profile, etc.) are excluded
 * and receive standard 3-strikes tolerance.
 */
const TERMINAL_AUTH_PATHS = new Set([
  '/api/auth/login',
  '/auth/login',
  '/api/auth/register',
  '/auth/register',
]);

function isTerminalAuthEndpoint(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const path = url.startsWith('http') ? new URL(url).pathname : url.split('?')[0];
    const normalized = path.startsWith('/') ? path : `/${path}`;
    return TERMINAL_AUTH_PATHS.has(normalized.replace(/\/+$/, ''));
  } catch {
    return false;
  }
}

/**
 * Mid-session auth endpoints where diagnostic logging is captured on 401 failure.
 */
const DIAGNOSTIC_AUTH_PATHS = new Set([
  '/api/auth/switch-shop',
  '/auth/switch-shop',
  '/api/auth/profile',
  '/auth/profile',
]);

function isDiagnosticAuthEndpoint(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const path = url.startsWith('http') ? new URL(url).pathname : url.split('?')[0];
    const normalized = path.startsWith('/') ? path : `/${path}`;
    return DIAGNOSTIC_AUTH_PATHS.has(normalized.replace(/\/+$/, ''));
  } catch {
    return false;
  }
}

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
}, (error) => {
  return Promise.reject(error);
});

api.interceptors.response.use(
  (response) => {
    // Reset 401 counter on successful response
    unauthorized401Count = 0;
    return response;
  },
  async (error) => {
    if (error.response?.status === 401) {
      // Login/register 401 = wrong credentials, not an expired session.
      // Let the caller (authSlice -> Login.jsx) render the error. No token wipe, no redirect, no reload.
      if (isTerminalAuthEndpoint(error.config?.url)) {
        return Promise.reject(error);
      }
      unauthorized401Count++;
      
      // ITEM 2: Diagnostic logging on mid-session failure paths (switch-shop, profile)
      if (isDiagnosticAuthEndpoint(error.config?.url)) {
        const authHeader =
          error.config?.headers?.Authorization ||
          (typeof error.config?.headers?.get === 'function' && error.config.headers.get('Authorization'));
        const requestToken = typeof authHeader === 'string' ? authHeader.replace(/^Bearer\s+/i, '') : null;
        const currentStoredToken =
          typeof window !== 'undefined' && window.localStorage ? localStorage.getItem('token') : null;

        const requestPayload = decodeJwtPayload(requestToken);
        const storedPayload = decodeJwtPayload(currentStoredToken);
        const matchesStored = Boolean(
          requestToken && currentStoredToken && requestToken === currentStoredToken
        );

        const diagnostic = {
          status: error.response.status,
          statusText: error.response.statusText,
          responseBody: error.response.data,
          url: error.config?.url,
          requestTokenJti: requestPayload?.jti || null,
          storedTokenJti: storedPayload?.jti || null,
          tokenRelation: matchesStored ? 'matches_current_storage' : 'differs_from_current_storage',
          requestTokenExp: requestPayload?.exp ? new Date(requestPayload.exp * 1000).toISOString() : null,
          requestTokenIat: requestPayload?.iat ? new Date(requestPayload.iat * 1000).toISOString() : null,
          requestTokenShopId: requestPayload?.shopId ?? null,
        };

        console.error('🚨 [Auth Diagnostic] 401 Unauthorized encountered on mid-session auth endpoint:', diagnostic);
        logger.error('🚨 [Auth Diagnostic] 401 Unauthorized encountered on mid-session auth endpoint:', diagnostic);
      }

      // Mid-session authenticated endpoints (switch-shop, profile, etc.) get the standard 3-strikes tolerance.
      const hasAuthHeader = Boolean(
        error.config?.headers?.Authorization ||
        (typeof error.config?.headers?.get === 'function' && error.config.headers.get('Authorization'))
      );

      if (unauthorized401Count >= MAX_401_COUNT) {
        localStorage.removeItem('token');
        if (hasAuthHeader) {
          localStorage.setItem('sessionExpiredMessage', 'Your session expired — please log in again.');
        }
        window.location.href = '/login';
      }
    }

    if (error.response?.status === 403) {
      if (error.response.data?.platformHold || error.response.data?.code === 'PLATFORM_HOLD') {
        const errorMsg = error.response.data?.error || error.response.data?.message || 'Your account has been placed on hold by the platform.';
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('platform-hold', {
            detail: { code: error.response.data?.code, message: errorMsg, ...error.response.data }
          }));
        }
      }
      const code = error.response.data?.code;

      if (code === 'SHOP_INACTIVE') {
        const errorMsg = error.response.data?.error || error.response.data?.message || 'This shop branch has been deactivated.';
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('shop-inactive', {
            detail: { code, message: errorMsg }
          }));
        }
      }

      if (code === 'EMAIL_NOT_VERIFIED') {
        const errorMsg = error.response.data?.error || 'Email verification is required for this sensitive action.';
        if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
          window.showToast({
            type: 'warning',
            title: 'Email Verification Required',
            message: `${errorMsg} Please use the "Resend Verification Email" action in the banner above.`,
            duration: 8000
          });
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('email-verification-required', {
            detail: { code, message: errorMsg }
          }));
        }
      } else if (code === 'EMAIL_VERIFICATION_REQUIRED') {
        const errorMsg = error.response.data?.error || 'Your 7-day grace period has expired. Please verify your email address to continue using Zabi One.';
        if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
          window.showToast({
            type: 'error',
            title: 'Access Restricted: Email Unverified',
            message: `${errorMsg} Check your inbox or request a new verification link.`,
            duration: 10000
          });
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('email-verification-required', {
            detail: { code, message: errorMsg, hardGate: true }
          }));
        }
      }
    }

    return Promise.reject(error);
  }
);

// Profile request debouncing
let profileRequestPromise = null;
let profileRequestTimeout = null;
const PROFILE_CACHE_TIME = 2000; // 2 seconds

// Auth API
export const authAPI = {
  login: (credentials) =>
    api.post('/api/auth/login', credentials),
  register: (userData) =>
    api.post('/api/auth/register', userData),
  verifyEmail: (token) =>
    api.post('/api/auth/verify-email', { token }),
  resendVerification: () =>
    api.post('/api/auth/resend-verification'),
  getProfile: () => {
    // Return cached promise if it exists
    if (profileRequestPromise) {
      return profileRequestPromise;
    }

    // Clear any existing timeout
    if (profileRequestTimeout) {
      clearTimeout(profileRequestTimeout);
    }

    // Create new request promise
    profileRequestPromise = api.get('/api/auth/profile');

    // Set timeout to clear the cached promise
    profileRequestTimeout = setTimeout(() => {
      profileRequestPromise = null;
      profileRequestTimeout = null;
    }, PROFILE_CACHE_TIME);

    return profileRequestPromise;
  },
  forgotPassword: (email) => api.post('/api/auth/forgot-password', { email }),
  resetPassword: (payload) => api.post('/api/auth/reset-password', payload),
  changePassword: (payload) => api.post('/api/auth/change-password', payload),
  switchShop: (shopId) => api.post('/api/auth/switch-shop', { shopId }),
};

// Brands API
export const brandsAPI = {
  getAll: () => api.get('/api/brands'),
  getById: (id) => api.get(`/api/brands/${id}`),
  create: (brandData) => api.post('/api/brands', brandData),
  update: (id, brandData) => api.put(`/api/brands/${id}`, brandData),
  delete: (id) => api.delete(`/api/brands/${id}`),
};

// Units API
export const unitsAPI = {
  getAll: () => api.get('/api/units'),
  getById: (id) => api.get(`/api/units/${id}`),
  create: (unitData) => api.post('/api/units', unitData),
  update: (id, unitData) => api.put(`/api/units/${id}`, unitData),
  delete: (id) => api.delete(`/api/units/${id}`),
};

// Products API
export const productsAPI = {
  getAll: (params) =>
    api.get('/api/products', { params }),
  getById: (id) => api.get(`/api/products/${id}`),
  create: (productData) => api.post('/api/products', productData),
  update: (id, productData) => api.put(`/api/products/${id}`, productData),
  delete: (id) => api.delete(`/api/products/${id}`),
  updateStock: (id, quantity) => api.patch(`/api/products/${id}/stock`, { quantity }),
  addToBranch: (id) => api.patch(`/api/products/${id}/stock`, { quantity: 0 }),
  deactivateOrgWide: (id) => api.post(`/api/products/${id}/deactivate`, { confirm: true }),
};

// Categories API
export const categoriesAPI = {
  getAll: () => api.get('/api/categories'),
  getById: (id) => api.get(`/api/categories/${id}`),
  create: (categoryData) =>
    api.post('/api/categories', categoryData),
  update: (id, categoryData) =>
    api.put(`/api/categories/${id}`, categoryData),
  delete: (id) => api.delete(`/api/categories/${id}`),
};

// Customers API
export const customersAPI = {
  getAll: (params) =>
    api.get('/api/customers', { params }),
  getById: (id) => api.get(`/api/customers/${id}`),
  create: (customerData) => api.post('/api/customers', customerData),
  update: (id, customerData) => api.put(`/api/customers/${id}`, customerData),
  delete: (id) => api.delete(`/api/customers/${id}`),
  adjustLoyaltyPoints: (id, points, reason) =>
    api.put(`/api/customers/${id}/loyalty-points`, { points, reason }),
  getStatistics: (params) =>
    api.get('/api/customers/statistics', { params }),
  getCreditAccount: (id, config) =>
    api.get(`/api/customers/${id}/credit-account`, config),
  initializeCreditAccount: (id, payload = {}) =>
    api.post(`/api/customers/${id}/credit-account`, payload),
  updateCreditTerms: (id, payload) =>
    api.patch(`/api/customers/${id}/credit-account/terms`, payload),
  getCreditSales: (id, params, config) =>
    api.get(`/api/customers/${id}/credit-account/sales`, { params, ...config }),
  getCreditStatement: (id, params, config) =>
    api.get(`/api/customers/${id}/credit-account/statement`, { params, ...config }),
  getReceivablesOverview: (params, config) =>
    api.get('/api/customers/credit/overview', { params, ...config }),
  getReceivablesAgeing: (params, config) =>
    api.get('/api/customers/credit/ageing', { params, ...config }),
  recordCreditRepayment: (id, payload, idempotencyKey) =>
    api.post(`/api/customers/${id}/credit-account/repayments`, payload, {
      headers: { 'Idempotency-Key': idempotencyKey }
    }),
  lookupMpesaCreditRepayment: (id, transactionId, config) =>
    api.get(`/api/customers/${id}/credit-account/repayments/mpesa/${encodeURIComponent(transactionId)}`, config),
  claimMpesaCreditRepayment: (id, transactionId, payload = {}) =>
    api.post(`/api/customers/${id}/credit-account/repayments/mpesa/${encodeURIComponent(transactionId)}/claim`, payload),
  getCreditRepayments: (id, params, config) =>
    api.get(`/api/customers/${id}/credit-account/repayments`, { params, ...config }),
  allocateCreditRepayment: (id, paymentId, payload = {}) =>
    api.post(`/api/customers/${id}/credit-account/repayments/${paymentId}/allocate`, payload),
  writeOffCreditAccount: (id, payload = {}, config = {}) =>
    api.post(`/api/customers/${id}/credit-account/write-off`, payload, config),
};

// Sales API
export const salesAPI = {
  getAll: (params) =>
    api.get('/api/sales', { params }),
  getById: (id) => api.get(`/api/sales/${id}`),
  create: (saleData, idempotencyKey) => {
    const key = idempotencyKey || saleData?.idempotencyKey;
    return api.post('/api/sales', saleData, {
      headers: key ? { 'Idempotency-Key': key } : {}
    });
  },
  getStatistics: (params) =>
    api.get('/api/sales/statistics', { params }),
  // Admin endpoints
  getAllForAdmin: (params) =>
    api.get('/api/sales/admin/all', { params }),
  // Cashier endpoints
  getMySales: (params) =>
    api.get('/api/sales/my-sales', { params }),
  // Refund & Returns endpoints
  getEligibleReturnSales: (params) =>
    api.get('/api/sales/returns/eligible-sales', { params }),
  getSaleForReturn: (id) =>
    api.get(`/api/sales/returns/sale/${id}`),
  processRefund: (saleId, refundData, config) => {
    if (!saleId) {
      return Promise.reject(new Error('saleId is required to process a refund'));
    }
    return api.post(`/api/sales/${saleId}/refund`, refundData, config);
  },
  getRefunds: (saleId) =>
    api.get(`/api/sales/${saleId}/refunds`),
  getAllReturns: (params) =>
    api.get('/api/sales/returns/all', { params }),
  getReturnsSummary: () =>
    api.get('/api/sales/returns/summary'),
  getCreditNote: (saleId) =>
    api.get(`/api/sales/${saleId}/credit-note`),
};

// Coupons API
export const couponsAPI = {
  getAll: (params) => api.get('/api/coupons', { params }),
  getById: (id) => api.get(`/api/coupons/${id}`),
  create: (data) => api.post('/api/coupons', data),
  update: (id, data) => api.put(`/api/coupons/${id}`, data),
  delete: (id) => api.delete(`/api/coupons/${id}`),
  validate: (code, cartAmount) => api.post('/api/coupons/validate', { code, cartAmount }),
};

// Discounts API
export const discountsAPI = {
  getAll: (params) => api.get('/api/discounts', { params }),
  getById: (id) => api.get(`/api/discounts/${id}`),
  create: (data) => api.post('/api/discounts', data),
  update: (id, data) => api.put(`/api/discounts/${id}`, data),
  delete: (id) => api.delete(`/api/discounts/${id}`),
};

// Expenses API
export const expensesAPI = {
  getAll: (params) =>
    api.get('/api/expenses', { params }),
  getById: (id) => api.get(`/api/expenses/${id}`),
  create: (expenseData) => api.post('/api/expenses', expenseData),
  update: (id, expenseData) => api.put(`/api/expenses/${id}`, expenseData),
  delete: (id) => api.delete(`/api/expenses/${id}`),
  getStatistics: (params) => api.get('/api/expenses/statistics', { params }),
};

// Settings API
export const settingsAPI = {
  getAll: () => api.get('/api/settings'),
  update: (data) => api.put('/api/settings', data),
  uploadLogo: (formData) => api.post('/api/settings/logo', formData, { headers: { 'Content-Type': 'multipart/form-data' } }),
  reset: () => api.post('/api/settings/reset'),
  getCurrency: () => api.get('/api/settings/currency'),
  getTheme: () => api.get('/api/settings/theme'),
  getNotifications: () => api.get('/api/settings/notifications'),
  getBackupStatus: () => api.get('/api/settings/backup-status'),
};

export const permissionsAPI = {
  getMyPermissions: () => api.get('/api/permissions/me', { skipCache: true, _skipPermissionRefresh: true }),
  getMatrix: () => api.get('/api/permissions/matrix'),
  updateMatrix: (updates) => api.put('/api/permissions/matrix', { updates }),
};

// Users (admin only)
export const usersAPI = {
  getAll: () => api.get('/api/users'),
  create: (payload) => api.post('/api/users', payload),
  updateRole: (id, payload) => api.put(`/api/users/${id}/role`, payload),
};

// Shop/company (admin only)
export const shopAPI = {
  getMine: () => api.get('/api/shop/me'),
  updateMine: (payload) => api.put('/api/shop/me', payload),
  getAccessible: () => api.get('/api/shop/accessible'),
  create: (payload) => api.post('/api/shop', payload),
};

// Employees (admin only)
export const employeesAPI = {
  getAll: (params) => api.get('/api/employees', { params }),
  getApprovers: () => api.get('/api/employees/approvers'),
  getById: (id) => api.get(`/api/employees/${id}`),
  create: (payload) => api.post('/api/employees', payload),
  update: (id, payload) => api.put(`/api/employees/${id}`, payload),
  delete: (id) => api.delete(`/api/employees/${id}`),
};

// Reports (admin/manager)
export const reportsAPI = {
  salesSummary: (params) => api.get('/api/reports/sales-summary', { params }),
  profitAndLoss: (params) => api.get('/api/reports/profit-loss', { params }),
  taxEstimate: (params) => api.get('/api/reports/tax-estimate', { params }),
  employeeSales: (params) => api.get('/api/reports/employee-sales', { params }),
};

// Activity (admin/manager)
export const activityAPI = {
  getAll: (params) => api.get('/api/activity', { params }),
};

export const appUpdateAPI = {
  getLatest: () => api.get('/public/app-updates/latest').catch(() => api.get('/api/public/app-updates/latest')),
  getAdminManifest: () => api.get('/api/platform/app-updates/manifest'),
  publishAdminManifest: (payload) => api.post('/api/platform/app-updates/manifest', payload),
};

export { coerceMoney, coerceMoneyFields };
export default api;