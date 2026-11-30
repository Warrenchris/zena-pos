const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { getFrontendUrlProblems } = require('./frontendUrl');

const REQUIRED_ENV_VARS = [
  'JWT_PRIVATE_KEY',
  'JWT_PUBLIC_KEY',
  'DB_NAME',
  'DB_USER',
  'DB_PASS',
];

const CRITICAL_MODULES = [
  'express',
  'express-rate-limit',
  'cors',
  'helmet',
  'sequelize',
  'mysql2',
  'jsonwebtoken',
  'axios',
  'node-cache',
];

function validateStartup() {
  const root = path.join(__dirname, '../..');
  const diagnostics = {
    nodeVersion: process.version,
    environment: process.env.NODE_ENV || 'development',
    dbHost: process.env.DB_HOST || '127.0.0.1',
    dbName: process.env.DB_NAME || '(not set)',
    checks: [],
  };

  logger.info('[startup] Running pre-flight validation...', {
    node: diagnostics.nodeVersion,
    env: diagnostics.environment,
  });

  // Server runtime must never run in test mode (which bypasses schedulers, rate limits, and audit logs)
  if (process.env.NODE_ENV === 'test') {
    diagnostics.checks.push({ name: 'environment', ok: false, error: 'NODE_ENV cannot be set to "test" for running servers' });
    logger.error('[startup] NODE_ENV cannot be set to "test" when starting the server.');
    throw new Error('NODE_ENV cannot be set to "test" when starting the server.');
  }

  const missingEnv = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
  if (missingEnv.length > 0) {
    diagnostics.checks.push({ name: 'environment', ok: false, missing: missingEnv });
    logger.error('[startup] Missing required environment variables:', missingEnv.join(', '));
    throw new Error('Missing required environment variables: ' + missingEnv.join(', '));
  }
  diagnostics.checks.push({ name: 'environment', ok: true });

  // Emailed links (verification, password reset) are built from FRONTEND_URL.
  // In production a missing/localhost value would ship dead links, so fail fast.
  const frontendUrlProblems = getFrontendUrlProblems();
  if (frontendUrlProblems.length > 0) {
    diagnostics.checks.push({ name: 'frontendUrl', ok: false, problems: frontendUrlProblems });
    logger.error('[startup] Invalid FRONTEND_URL:', frontendUrlProblems.join('; '));
    throw new Error('Invalid FRONTEND_URL: ' + frontendUrlProblems.join('; '));
  }
  diagnostics.checks.push({ name: 'frontendUrl', ok: true });

  if (process.env.NODE_ENV === 'production') {
    const missingFlutterwaveEnv = [
      'FLW_SECRET_KEY',
      'FLW_SECRET_HASH',
      'FLW_BILLING_REDIRECT_URL'
    ].filter((key) => !process.env[key]);

    if (missingFlutterwaveEnv.length > 0) {
      diagnostics.checks.push({ name: 'flutterwave', ok: false, missing: missingFlutterwaveEnv });
      logger.error('[startup] Missing required Flutterwave environment variables:', missingFlutterwaveEnv.join(', '));
      throw new Error('Missing required Flutterwave environment variables: ' + missingFlutterwaveEnv.join(', '));
    }

    let redirectUrl;
    try {
      redirectUrl = new URL(process.env.FLW_BILLING_REDIRECT_URL);
    } catch {
      redirectUrl = null;
    }
    if (!redirectUrl ||
      redirectUrl.protocol !== 'https:' ||
      redirectUrl.hostname === 'localhost' ||
      redirectUrl.hostname === '127.0.0.1' ||
      redirectUrl.hostname === '::1') {
      const problems = ['FLW_BILLING_REDIRECT_URL must be a valid https URL'];
      diagnostics.checks.push({ name: 'flutterwave', ok: false, problems });
      logger.error('[startup] Invalid Flutterwave configuration:', problems.join('; '));
      throw new Error('Invalid Flutterwave configuration: ' + problems.join('; '));
    }
    diagnostics.checks.push({ name: 'flutterwave', ok: true });
  }

  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error('package.json not found at ' + pkgPath);
  }
  diagnostics.checks.push({ name: 'package.json', ok: true });

  const missingModules = [];
  for (const mod of CRITICAL_MODULES) {
    try {
      require.resolve(mod, { paths: [root] });
    } catch {
      missingModules.push(mod);
    }
  }

  if (missingModules.length > 0) {
    diagnostics.checks.push({ name: 'modules', ok: false, missing: missingModules });
    logger.error('[startup] Missing Node modules:', missingModules.join(', '));
    logger.error('[startup] If running in Docker, run: docker compose exec backend npm install');
    logger.error('[startup] Or reset volumes: ./scripts/reset-dev.sh');
    throw new Error('Missing required modules: ' + missingModules.join(', '));
  }
  diagnostics.checks.push({ name: 'modules', ok: true, count: CRITICAL_MODULES.length });

  // B6: Non-fatal email configuration check (A2: inline check — no emailService import,
  // which would run transporter.verify() and interfere with the test harness).
  // Never throws; always pushes ok: true so existing health/pass-fail logic is unaffected.
  const smtpBasicConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_PORT);
  if (process.env.NODE_ENV === 'production') {
    if (!smtpBasicConfigured) {
      logger.error(
        '[startup] SMTP is not configured in production — verification, password-reset, and billing ' +
        'emails will NOT be sent. Set SMTP_HOST and SMTP_PORT to enable email delivery.'
      );
      diagnostics.checks.push({ name: 'email', ok: true, configured: false, warn: 'SMTP_HOST and SMTP_PORT are missing' });
    } else {
      const missingSmtpCreds = ['SMTP_FROM', 'SMTP_USER', 'SMTP_PASS'].filter((k) => !process.env[k]);
      if (missingSmtpCreds.length > 0) {
        logger.warn(
          '[startup] SMTP host/port set but credentials incomplete — email delivery may fail. Missing: ' +
          missingSmtpCreds.join(', ')
        );
        diagnostics.checks.push({ name: 'email', ok: true, configured: true, warn: 'missing: ' + missingSmtpCreds.join(', ') });
      } else {
        diagnostics.checks.push({ name: 'email', ok: true, configured: true });
      }
    }
  } else {
    diagnostics.checks.push({ name: 'email', ok: true, configured: smtpBasicConfigured });
  }

  logger.info('[startup] Pre-flight validation passed.', diagnostics);
  return diagnostics;
}

/**
 * Verifies at server startup (production only) that the runtime MySQL user CANNOT
 * UPDATE or DELETE rows in CustomerCreditLedgerEntries (and does not hold global
 * or schema-wide write/admin privileges that supersede table-level grants).
 *
 * Controlled by CREDIT_LEDGER_GRANT_CHECK_MODE:
 * - 'warn' (default in this release): logs every violation at error level and continues.
 * - 'enforce': fails fast (throws) on the first violation.
 */
async function verifyRuntimeLedgerImmutabilityGrants(sequelizeInstance) {
  if (process.env.NODE_ENV !== 'production') {
    return { checked: false, environment: process.env.NODE_ENV || 'development' };
  }
  if (!sequelizeInstance || typeof sequelizeInstance.query !== 'function') {
    throw new Error('[startup] Database instance is required to verify CustomerCreditLedgerEntries grants.');
  }

  const rawMode = String(process.env.CREDIT_LEDGER_GRANT_CHECK_MODE || 'warn').trim().toLowerCase();
  const mode = rawMode === 'enforce' ? 'enforce' : 'warn';
  if (rawMode && rawMode !== 'warn' && rawMode !== 'enforce') {
    logger.warn(`[startup] Unrecognized CREDIT_LEDGER_GRANT_CHECK_MODE="${rawMode}"; defaulting to "warn".`);
  }

  const [rows] = await sequelizeInstance.query('SHOW GRANTS FOR CURRENT_USER()');
  const grantLines = (rows || []).map((r) => String(Object.values(r)[0] || '').trim()).filter(Boolean);

  let hasLedgerSelectInsert = false;
  const violations = [];

  for (const line of grantLines) {
    const upper = line.toUpperCase();

    // 1. Global (*.*) write or super privileges are forbidden for the runtime service account
    if (/ON\s+\*\.\*/i.test(line)) {
      if (/\b(ALL\s+PRIVILEGES|UPDATE|DELETE|DROP|ALTER|SUPER|SYSTEM_VARIABLES_ADMIN)\b/i.test(upper)) {
        violations.push(
          '[startup] SECURITY VIOLATION: Runtime DB user holds global (*.*) write/admin privileges (' +
          'CustomerCreditLedgerEntries would be mutable). Use the least-privilege runtime DB user (DB_USER), never DBA/migration credentials.'
        );
      }
      continue;
    }

    // 2. Schema-wide (`db`.*) write privileges allow mutating CustomerCreditLedgerEntries
    if (/ON\s+`?[^`.\s]+`?\.\*/i.test(line)) {
      if (/\b(ALL\s+PRIVILEGES|UPDATE|DELETE|DROP|ALTER)\b/i.test(upper)) {
        violations.push(
          '[startup] SECURITY VIOLATION: Runtime DB user holds schema-wide write privileges (' +
          'CustomerCreditLedgerEntries can be UPDATED/DELETED). Run `npm run db:provision-accounts` and configure least-privilege DB_USER.'
        );
      }
      continue;
    }

    // 3. Table-level grant on CustomerCreditLedgerEntries
    if (/CustomerCreditLedgerEntries/i.test(line)) {
      if (/\b(ALL\s+PRIVILEGES|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i.test(upper)) {
        violations.push(
          '[startup] SECURITY VIOLATION: Runtime DB user can UPDATE or DELETE CustomerCreditLedgerEntries. ' +
          'Revoke UPDATE/DELETE so only SELECT, INSERT remain on CustomerCreditLedgerEntries.'
        );
      }
      if (/\bSELECT\b/i.test(upper) && /\bINSERT\b/i.test(upper)) {
        hasLedgerSelectInsert = true;
      }
    }
  }

  if (!hasLedgerSelectInsert) {
    violations.push(
      '[startup] Runtime DB user is missing explicit SELECT, INSERT privileges on CustomerCreditLedgerEntries. ' +
      'Run `npm run db:provision-accounts` after `db:migrate`.'
    );
  }

  if (violations.length > 0) {
    if (mode === 'enforce') {
      throw new Error(violations[0]);
    }
    for (const violation of violations) {
      logger.error(`${violation} (CREDIT_LEDGER_GRANT_CHECK_MODE=warn; continuing startup)`);
    }
    return { checked: true, ok: false, mode: 'warn', violations };
  }

  logger.info('[startup] Verified runtime DB user immutability grants on CustomerCreditLedgerEntries (SELECT, INSERT only).');
  return { checked: true, ok: true, mode };
}

module.exports = {
  validateStartup,
  verifyRuntimeLedgerImmutabilityGrants,
  REQUIRED_ENV_VARS,
  CRITICAL_MODULES
};