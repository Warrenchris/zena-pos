const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const logger = require('./utils/logger');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

// Ensure JWT keys are loaded from environment variables
if (!process.env.JWT_PRIVATE_KEY || !process.env.JWT_PUBLIC_KEY) {
  throw new Error('FATAL ERROR: JWT_PRIVATE_KEY and JWT_PUBLIC_KEY environment variables must be defined.');
}

// Check AI Service URL configuration
const aiServiceUrl = process.env.AI_SERVICE_BASE_URL || process.env.AI_SERVICE_URL;
if (!aiServiceUrl) {
  logger.warn('[app] Neither AI_SERVICE_BASE_URL nor AI_SERVICE_URL is defined. Downstream AI features will use fallbacks.');
} else {
  try {
    new URL(aiServiceUrl);
  } catch (err) {
    logger.warn(`[app] Configured AI service URL "${aiServiceUrl}" is invalid: ${err.message}`);
  }
}

// Create logs directory if it doesn't exist
const fs = require('fs');
const logsDir = path.join(__dirname, '../logs');
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir);
}

const { testConnection } = require('./config/database');
const authRoutes = require('./routes/auth');
const productRoutes = require('./routes/products');
const categoryRoutes = require('./routes/categories');
const saleRoutes = require('./routes/sales');
const splitSaleRoutes = require('./routes/splitSales');
const customerRoutes = require('./routes/customers');
const expenseRoutes = require('./routes/expenses');
const userRoutes = require('./routes/users');
const shopRoutes = require('./routes/shop');
const employeeRoutes = require('./routes/employees');
const insightsRoutes = require('./routes/insights');
const reportsRoutes = require('./routes/reports');
const activityRoutes = require('./routes/activity');
const dashboardRoutes = require('./routes/dashboard');
const analyticsRoutes = require('./routes/analytics');
const brandRoutes = require('./routes/brandRoutes');
const unitRoutes = require('./routes/unitRoutes');
const aiProxyRoutes = require('./routes/aiProxy');
const systemHealthRoutes = require('./routes/systemHealth');
const settingsRoutes = require('./routes/settings');
const invoiceRoutes = require('./routes/invoiceRoutes');
const mpesaRoutes = require('./routes/mpesaRoutes');
const c2bRoutes = require('./routes/c2bRoutes');
const cardRoutes = require('./routes/cardRoutes');
const heldCartRoutes = require('./routes/heldCartRoutes');
const couponRoutes = require('./routes/coupons');
const discountRoutes = require('./routes/discounts');
const purchaseRoutes = require('./routes/purchases');
const purchaseOrderRoutes = require('./routes/purchaseOrders');
const supplierRoutes = require('./routes/suppliers');
const permissionRoutes = require('./routes/permissions');
const billingRoutes = require('./routes/billingRoutes');
const transferRoutes = require('./routes/transfers');
const organizationRoutes = require('./routes/organizationRoutes');
const platformRoutes = require('./routes/platform');
const publicRoutes = require('./routes/publicRoutes');

const app = express();

/**
 * Parses TRUST_PROXY_HOPS environment variable.
 * Must be an integer between 0 and 5. Defaults to 1.
 * Logs a warning on invalid values.
 *
 * @param {string|undefined} val
 * @param {boolean} [logWarning=true]
 * @returns {number}
 */
function parseTrustProxyHops(val, logWarning = true) {
  if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
    return 1;
  }
  const str = typeof val === 'string' ? val.trim() : String(val);
  const parsed = Number(str);
  if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5 && str === String(parsed)) {
    return parsed;
  }
  if (logWarning) {
    logger.warn(`[app] Invalid TRUST_PROXY_HOPS="${val}". Expected integer between 0 and 5. Falling back to default 1.`);
  }
  return 1;
}

const trustProxyHops = parseTrustProxyHops(process.env.TRUST_PROXY_HOPS, true);
app.set('trust proxy', trustProxyHops);
logger.info(`[app] Configured 'trust proxy' hops: ${trustProxyHops}`);
app.parseTrustProxyHops = parseTrustProxyHops;

// Middleware
const requestContext = require('./middleware/requestContext');
const { createDistributedRateLimiter } = require('./utils/distributedRateLimiter');
const getClientIp = require('./utils/getClientIp');
app.use(requestContext);

// Force HTTPS in production. Render (and most PaaS) terminate TLS at the edge and
// forward over HTTP internally, so we rely on X-Forwarded-Proto rather than req.secure.
// No-op in development so local HTTP workflows are unaffected.
if (process.env.NODE_ENV === 'production') {
  app.use((req, res, next) => {
    if (req.headers['x-forwarded-proto'] && req.headers['x-forwarded-proto'] !== 'https') {
      return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
    }
    next();
  });
}

// Import request logger middleware
const requestLogger = require('./middleware/requestLogger');

app.use(helmet());
const configuredOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : [process.env.FRONTEND_URL || 'http://localhost:5173'];

// Always permit native Capacitor mobile app origins: Android (https://localhost) and iOS (capacitor://localhost)
const allowedOrigins = Array.from(new Set([
  ...configuredOrigins,
  'https://localhost',
  'capacitor://localhost',
]));

app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'Idempotency-Key', 'Cache-Control'],
  exposedHeaders: ['X-Request-Id', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset'],
  maxAge: 86400,
}));

const generalLimiter = createDistributedRateLimiter({
  namespace: 'general',
  windowMs: 15 * 60 * 1000,
  max: 500,
  skip: (req) => process.env.NODE_ENV === 'test' ||
    /^\/api\/(?:mpesa\/c2b|c2b|payments\/c2b)\/(?:validation|confirmation)(?:\/|$)/.test(req.path || ''),
  keyGenerator: (req) => getClientIp(req)
});
app.use(generalLimiter);

// HTTP request logs with correlation ID and secret-scrubbed URL
morgan.token('req-id', (req) => req.requestId || req.id || '-');
morgan.token('safe-url', (req) => requestLogger.sanitizeRequestUrl(req.originalUrl || req.url));
app.use(morgan('[:req-id] :method :safe-url :status :res[content-length] - :response-time ms', {
  stream: {
    write: (message) => logger.info(message.trim()),
  },
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(requestLogger);

// Serve static uploads
const uploadsDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
app.use('/uploads', express.static(uploadsDir, {
  setHeaders: (res) => {
    // Uploads (e.g. the receipt logo) are loaded via <img> tags from other origins - the web
    // app's own domain when hosted separately from the API, and the Android app running from
    // https://localhost - so this route needs helmet's default same-origin resource policy
    // relaxed. Everything else on the site keeps helmet's defaults untouched.
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  },
}));
// Root healthcheck route for load balancers / Render
app.get('/', (req, res) => {
  res.status(200).json({ status: 'OK', message: 'Zana Backend API is running' });
});

// App-level 7-day email verification hard gate
const { emailVerification7DayGate } = require('./middleware/requireVerifiedEmail');
app.use(emailVerification7DayGate);

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/products', productRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/sales/split', splitSaleRoutes);
app.use('/api/sales', saleRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/users', userRoutes);
app.use('/api/shop', shopRoutes);
app.use('/api/shops', shopRoutes);
app.use('/api/organizations', organizationRoutes);
app.use('/api/employees', employeeRoutes);
app.use('/api/insights', insightsRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/activity', activityRoutes);
app.use('/api/brands', brandRoutes);
app.use('/api/units', unitRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/ai', aiProxyRoutes);
app.use('/api/system/health', systemHealthRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/invoices', invoiceRoutes);
app.use('/api/mpesa', mpesaRoutes);
app.use('/api/mpesa/c2b', c2bRoutes);
app.use('/api/c2b', c2bRoutes);
app.use('/api/payments/c2b', c2bRoutes);
app.use('/api/card', cardRoutes);
app.use('/api/held-carts', heldCartRoutes);
app.use('/api/coupons', couponRoutes);
app.use('/api/discounts', discountRoutes);
app.use('/api/purchases', purchaseRoutes);
app.use('/api/purchase-orders', purchaseOrderRoutes);
app.use('/api/suppliers', supplierRoutes);
app.use('/api/permissions', permissionRoutes);
app.use('/api/billing', billingRoutes);
app.use('/api/transfers', transferRoutes);
app.use('/api/platform', platformRoutes);
app.use('/api/public', publicRoutes);
app.use('/public', publicRoutes);

const errorHandler = require('./middleware/errorHandler');
app.use(errorHandler);

module.exports = app;
