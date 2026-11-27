'use strict';

const request = require('supertest');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const sequelize = require('../src/config/database');
const {
  Organization,
  OrganizationMembership,
  Shop,
  ShopAccess,
  User,
  Employee,
  Customer,
  Plan,
  Subscription,
  SystemSettings,
  CustomerCreditAccount,
  CustomerCreditPayment,
  CustomerCreditLedgerEntry,
  MpesaIncomingPayment,
  ActivityLog
} = require('../src/models');
const mpesaService = require('../src/services/mpesaService');
const { ensureOrgRolePermissionsSeeded } = require('../src/services/rolePermissionSeeder');
const { invalidateOrgEntitlements } = require('../src/services/entitlementService');
const { verifyRuntimeLedgerImmutabilityGrants } = require('../src/utils/startupValidation');
const logger = require('../src/utils/logger');

function tokenFor(payload) {
  const privateKey = process.env.JWT_PRIVATE_KEY
    ? process.env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n')
    : (fs.existsSync(path.join(__dirname, '../jwt_private_key.pem'))
      ? fs.readFileSync(path.join(__dirname, '../jwt_private_key.pem'), 'utf8')
      : '');
  const jti = payload.jti || crypto.randomUUID();
  const iat = payload.iat || Math.floor(Date.now() / 1000);
  return 'Bearer ' + jwt.sign({ jti, iat, ...payload }, privateKey, {
    algorithm: 'RS256',
    expiresIn: '2h'
  });
}

describe('Phase 2: C2B Webhook Auth, Claim Hardening & Startup Grant Verification', () => {
  const savedEnv = {};
  const ENV_KEYS = [
    'NODE_ENV',
    'MPESA_C2B_WEBHOOK_SECRET',
    'MPESA_C2B_IP_ALLOWLIST',
    'MPESA_C2B_RATE_LIMIT_PER_MIN',
    'MPESA_C2B_ALLOW_LEGACY_UNAUTHENTICATED_PATHS',
    'MPESA_C2B_LEGACY_DEPRECATION_DATE',
    'MPESA_C2B_VERIFY_TRANSACTION_STATUS',
    'CREDIT_LEDGER_GRANT_CHECK_MODE'
  ];

  let org, shop, owner, cashier, customer, account, shortcode;

  const ownerToken = () => tokenFor({
    id: owner.id,
    role: 'admin',
    isEmployee: false,
    shopId: shop.id,
    organizationId: org.id,
    authzVersion: 1
  });

  const cashierToken = () => tokenFor({
    id: cashier.id,
    role: 'cashier',
    isEmployee: true,
    shopId: shop.id,
    organizationId: org.id,
    authzVersion: 1
  });

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    await sequelize.authenticate();

    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    const [plan] = await Plan.findOrCreate({
      where: { code: 'enterprise_p2_sec' },
      defaults: {
        name: 'Enterprise P2 Security',
        code: 'enterprise_p2_sec',
        maxUsers: 1000,
        maxShops: 100,
        features: { all: true, customers: true, credit: true }
      }
    });

    org = await Organization.create({
      name: `P2 Org ${ts}`,
      slug: `p2-org-${ts}`,
      status: 'active',
      currency: 'KES'
    });
    await Subscription.create({
      organizationId: org.id,
      planId: plan.id,
      status: 'active',
      billingCycle: 'monthly',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date('2099-12-31 23:59:59'),
      features: { all: true, customers: true, credit: true }
    });
    invalidateOrgEntitlements(org.id);

    shop = await Shop.create({
      name: `P2 Shop ${ts}`,
      organizationId: org.id,
      status: 'active',
      active: true,
      currency: 'KES'
    });

    shortcode = `P2${String(Date.now()).slice(-7)}`;
    await SystemSettings.create({
      shopId: shop.id,
      paybillNumber: shortcode
    });

    owner = await User.create({
      name: `P2 Owner ${ts}`,
      email: `p2.owner.${ts}@example.com`,
      password: 'Password123!',
      role: 'admin',
      shopId: shop.id,
      active: true,
      authzVersion: 1
    });
    await OrganizationMembership.create({
      organizationId: org.id,
      userId: owner.id,
      orgRole: 'owner',
      status: 'active'
    });

    cashier = await Employee.create({
      firstName: 'Cashier',
      lastName: `P2 ${ts}`,
      email: `p2.cashier.${ts}@example.com`,
      password: 'Password123!',
      salary: 25000,
      position: 'cashier',
      shopId: shop.id,
      organizationId: org.id,
      status: 'active',
      authzVersion: 1
    });
    const memCashier = await OrganizationMembership.create({
      organizationId: org.id,
      employeeId: cashier.id,
      orgRole: 'member',
      status: 'active'
    });
    await ShopAccess.create({
      membershipId: memCashier.id,
      shopId: shop.id,
      role: 'cashier'
    });

    await ensureOrgRolePermissionsSeeded(org.id);
    // Grant cashier credit.repayment.collect ONLY (NOT credit.limit.manage or manage_sales) so we can test non-manager override denial
    const { Permission, RolePermission } = require('../src/models');
    const collectPerm = await Permission.findOne({ where: { name: 'credit.repayment.collect' } });
    if (collectPerm) {
      await RolePermission.findOrCreate({
        where: { organizationId: org.id, role: 'cashier', permissionId: collectPerm.id }
      });
    }

    customer = await Customer.create({
      name: `P2 Cust ${ts}`,
      email: `p2.cust.${ts}@example.com`,
      phone: '+254712345678',
      organizationId: org.id,
      shopId: shop.id,
      active: true
    });
    account = await CustomerCreditAccount.create({
      organizationId: org.id,
      customerId: customer.id,
      originatingShopId: shop.id,
      creditLimit: '10000.00',
      currentBalance: '5000.00',
      status: 'active',
      paymentTermsDays: 30
    });
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    jest.restoreAllMocks();
  });

  describe('1. C2B Webhook Path Secret, IP Allowlist, Rate Limit, Zero-PII Logs & Legacy Migration Flag', () => {
    const validSecret = 'a'.repeat(64);

    it('rejects unauthenticated or wrong-secret callbacks across /api/mpesa/c2b, /api/c2b, and /api/payments/c2b, and accepts valid path secret without logging PII or secret', async () => {
      process.env.MPESA_C2B_WEBHOOK_SECRET = validSecret;
      process.env.MPESA_C2B_ALLOW_LEGACY_UNAUTHENTICATED_PATHS = 'false';

      const infoSpy = jest.spyOn(logger, 'info');
      const warnSpy = jest.spyOn(logger, 'warn');

      for (const prefix of ['/api/mpesa/c2b', '/api/c2b', '/api/payments/c2b']) {
        const noSecretRes = await request(app)
          .post(`${prefix}/confirmation`)
          .send({ TransID: `FORGED_${Date.now()}`, TransAmount: '100.00', BusinessShortCode: shortcode });
        expect(noSecretRes.status).toBe(401);

        const wrongSecretRes = await request(app)
          .post(`${prefix}/confirmation/${'b'.repeat(64)}`)
          .send({ TransID: `FORGED2_${Date.now()}`, TransAmount: '100.00', BusinessShortCode: shortcode });
        expect(wrongSecretRes.status).toBe(401);
      }

      const validReceipt = `P2_AUTH_${Date.now()}`;
      const okRes = await request(app)
        .post(`/api/mpesa/c2b/confirmation/${validSecret}`)
        .send({
          TransID: validReceipt,
          TransAmount: '250.00',
          BusinessShortCode: shortcode,
          MSISDN: '254799887766',
          FirstName: 'SecretPIIFirst',
          LastName: 'SecretPIILast',
          BillRefNumber: 'PII-BILL-REF'
        });
      expect(okRes.status).toBe(200);
      expect(okRes.body.ResultCode).toBe('0');

      const stored = await MpesaIncomingPayment.findOne({ where: { transactionId: validReceipt } });
      expect(stored).not.toBeNull();

      // Verify zero PII & zero secret leaked into logger.info / logger.warn calls
      const allLoggedText = [...infoSpy.mock.calls, ...warnSpy.mock.calls]
        .map((args) => JSON.stringify(args))
        .join('\n');
      expect(allLoggedText).not.toContain(validSecret);
      expect(allLoggedText).not.toContain('254799887766');
      expect(allLoggedText).not.toContain('SecretPIIFirst');
      expect(allLoggedText).not.toContain('SecretPIILast');
      expect(allLoggedText).not.toContain('PII-BILL-REF');
    });

    it('supports zero-downtime legacy path window with valid future deprecation date and auto-closes once expired', async () => {
      process.env.MPESA_C2B_WEBHOOK_SECRET = validSecret;
      process.env.MPESA_C2B_ALLOW_LEGACY_UNAUTHENTICATED_PATHS = 'true';
      process.env.MPESA_C2B_LEGACY_DEPRECATION_DATE = '2099-12-31';

      const okLegacy = await request(app)
        .post('/api/c2b/validation')
        .send({ TransID: 'LEG_OK', TransAmount: '100.00', BusinessShortCode: shortcode });
      expect(okLegacy.status).toBe(200);
      expect(okLegacy.body.ResultCode).toBe('0');

      // Expired sunset date -> automatically fails closed with 401!
      process.env.MPESA_C2B_LEGACY_DEPRECATION_DATE = '2020-01-01';
      const expiredLegacy = await request(app)
        .post('/api/c2b/validation')
        .send({ TransID: 'LEG_EXP', TransAmount: '100.00', BusinessShortCode: shortcode });
      expect(expiredLegacy.status).toBe(401);
    });

    it('enforces configurable IP/CIDR allowlist and rate limit on C2B webhook endpoints', async () => {
      process.env.MPESA_C2B_WEBHOOK_SECRET = validSecret;
      process.env.MPESA_C2B_IP_ALLOWLIST = '196.201.214.0/24,10.99.88.77';

      // Supertest local socket IP (127.0.0.1 / ::1) is NOT in 196.201.214.0/24 -> 403 Forbidden
      const blockedIp = await request(app)
        .post(`/api/mpesa/c2b/validation/${validSecret}`)
        .send({ TransID: 'IP_BLK', TransAmount: '100.00', BusinessShortCode: shortcode });
      expect(blockedIp.status).toBe(403);

      // Allow 127.0.0.0/8 and ::1, and set strict rate limit of 2 req/min
      process.env.MPESA_C2B_IP_ALLOWLIST = '127.0.0.0/8,::1';
      process.env.MPESA_C2B_RATE_LIMIT_PER_MIN = '2';

      const r1 = await request(app).get(`/api/mpesa/c2b/validation/${validSecret}`);
      const r2 = await request(app).get(`/api/mpesa/c2b/validation/${validSecret}`);
      const r3 = await request(app).get(`/api/mpesa/c2b/validation/${validSecret}`);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
    });
  });

  describe('2. Claim Hardening: MSISDN / Hashed-MSISDN Match, Manager Override & Transaction Status Flag', () => {
    it('accepts exact phone match and Daraja C2B v2 SHA-256 hashed MSISDN without override, rejects mismatch without override or by cashier, and audits manager override', async () => {
      // Case A: Daraja C2B v2 64-char SHA-256 hashed MSISDN delivered via live webhook route (+254712345678 -> 254712345678)
      const webhookSecret = 'c'.repeat(64);
      process.env.MPESA_C2B_WEBHOOK_SECRET = webhookSecret;
      const sha256Msisdn = crypto.createHash('sha256').update('254712345678', 'utf8').digest('hex');
      const hashedReceipt = `P2HASH${Date.now()}`;
      const c2bRes = await request(app)
        .post(`/api/mpesa/c2b/confirmation/${webhookSecret}`)
        .send({
          TransID: hashedReceipt,
          TransAmount: '300.00',
          BusinessShortCode: shortcode,
          MSISDN: sha256Msisdn
        });
      expect(c2bRes.status).toBe(200);
      expect(c2bRes.body.ResultCode).toBe('0');

      const lookupHashed = await request(app)
        .get(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${hashedReceipt}`)
        .set('Authorization', cashierToken());
      expect(lookupHashed.status).toBe(200);
      expect(lookupHashed.body.payment.msisdnMatchesCustomer).toBe(true);
      expect(lookupHashed.body.payment.msisdn).toMatch(/^\[HASHED:/);

      const claimHashed = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${hashedReceipt}/claim`)
        .set('Authorization', cashierToken())
        .send({});
      expect(claimHashed.status).toBe(201);

      // Case B: Mismatched MSISDN (paid from spouse/company number)
      const mismatchReceipt = `P2MIS${Date.now()}`;
      await MpesaIncomingPayment.create({
        transactionId: mismatchReceipt,
        amount: '400.00',
        msisdn: '254799112233',
        shopId: shop.id,
        status: 'unclaimed',
        rawPayload: { BusinessShortCode: shortcode }
      });

      const lookupMismatch = await request(app)
        .get(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${mismatchReceipt}`)
        .set('Authorization', ownerToken());
      expect(lookupMismatch.status).toBe(200);
      expect(lookupMismatch.body.payment.msisdnMatchesCustomer).toBe(false);
      expect(lookupMismatch.body.payment.msisdn).toBe('********2233');

      // Without overrideReason -> 409 MPESA_MSISDN_MISMATCH_OVERRIDE_REQUIRED
      const noOverride = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${mismatchReceipt}/claim`)
        .set('Authorization', ownerToken())
        .send({});
      expect(noOverride.status).toBe(409);
      expect(noOverride.body.code).toBe('MPESA_MSISDN_MISMATCH_OVERRIDE_REQUIRED');

      // Cashier trying to pass overrideReason without manager privileges -> 403 MPESA_CLAIM_MANAGER_OVERRIDE_FORBIDDEN
      const cashierOverride = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${mismatchReceipt}/claim`)
        .set('Authorization', cashierToken())
        .send({ overrideReason: 'Customer paid from spouse phone' });
      expect(cashierOverride.status).toBe(403);
      expect(cashierOverride.body.code).toBe('MPESA_CLAIM_MANAGER_OVERRIDE_FORBIDDEN');

      // Manager/Owner with explicit overrideReason -> 201 and stored in payment, ledger, and ActivityLog!
      const ownerOverride = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${mismatchReceipt}/claim`)
        .set('Authorization', ownerToken())
        .send({ overrideReason: 'Verified spouse M-Pesa SMS in branch' });
      expect(ownerOverride.status).toBe(201);

      const cp = await CustomerCreditPayment.findByPk(ownerOverride.body.receipt.paymentId);
      expect(cp.metadata).toMatchObject({
        msisdnMatched: false,
        managerOverrideReason: 'Verified spouse M-Pesa SMS in branch'
      });

      const led = await CustomerCreditLedgerEntry.findOne({ where: { paymentId: cp.id } });
      expect(led.metadata).toMatchObject({
        msisdnMatched: false,
        managerOverrideReason: 'Verified spouse M-Pesa SMS in branch'
      });

      const log = await ActivityLog.findOne({
        where: { entity: 'CustomerCreditPayment', entityId: String(cp.id) }
      });
      expect(log.details).toContain('Verified spouse M-Pesa SMS in branch');
    });

    it('enforces pre-claim Transaction Status API verification when MPESA_C2B_VERIFY_TRANSACTION_STATUS=true', async () => {
      process.env.MPESA_C2B_VERIFY_TRANSACTION_STATUS = 'true';
      const tsReceipt = `P2TS${Date.now()}`;
      await MpesaIncomingPayment.create({
        transactionId: tsReceipt,
        amount: '200.00',
        msisdn: '254712345678',
        shopId: shop.id,
        status: 'unclaimed',
        rawPayload: { BusinessShortCode: shortcode }
      });

      const spy = jest.spyOn(mpesaService, 'queryTransactionStatus')
        .mockRejectedValueOnce(Object.assign(new Error('Daraja unreachable'), { statusCode: 502, code: 'MPESA_TRANSACTION_STATUS_UNVERIFIED' }))
        .mockResolvedValueOnce({ ResponseCode: '0', ConversationID: 'AG_2026_1' });

      const failedVerify = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${tsReceipt}/claim`)
        .set('Authorization', ownerToken())
        .send({});
      expect(failedVerify.status).toBe(502);

      const passedVerify = await request(app)
        .post(`/api/customers/${customer.id}/credit-account/repayments/mpesa/${tsReceipt}/claim`)
        .set('Authorization', ownerToken())
        .send({});
      expect(passedVerify.status).toBe(201);
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  describe('3. Production Startup Grant Verification on CustomerCreditLedgerEntries', () => {
    it('defaults to warn mode in production, logs each grant violation at error level, and continues startup', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.CREDIT_LEDGER_GRANT_CHECK_MODE;

      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      try {
        // Default zana_app Docker MySQL image grant: ALL PRIVILEGES on schema.* AND missing explicit ledger SELECT, INSERT
        const mockDefaultDockerSeq = {
          query: async () => [[{ g: 'GRANT ALL PRIVILEGES ON `zana_pos`.* TO `zana_app`@`127.0.0.1`' }]]
        };
        const res = await verifyRuntimeLedgerImmutabilityGrants(mockDefaultDockerSeq);
        expect(res.checked).toBe(true);
        expect(res.ok).toBe(false);
        expect(res.mode).toBe('warn');
        expect(res.violations).toHaveLength(2);
        expect(errorSpy).toHaveBeenCalledTimes(2);
        expect(errorSpy.mock.calls[0][0]).toMatch(/schema-wide write privileges/);
        expect(errorSpy.mock.calls[1][0]).toMatch(/missing explicit SELECT, INSERT privileges/);

        // Explicit warn mode with mutable table grant logs violation and continues
        errorSpy.mockClear();
        process.env.CREDIT_LEDGER_GRANT_CHECK_MODE = 'warn';
        const mockMutableLedgerSeq = {
          query: async () => [[
            { g: 'GRANT USAGE ON *.* TO `zabi_runtime`@`127.0.0.1`' },
            { g: 'GRANT SELECT, INSERT, UPDATE ON `zana_pos`.`CustomerCreditLedgerEntries` TO `zabi_runtime`@`127.0.0.1`' }
          ]]
        };
        const res2 = await verifyRuntimeLedgerImmutabilityGrants(mockMutableLedgerSeq);
        expect(res2.checked).toBe(true);
        expect(res2.ok).toBe(false);
        expect(res2.mode).toBe('warn');
        expect(res2.violations).toHaveLength(1);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0][0]).toMatch(/can UPDATE or DELETE CustomerCreditLedgerEntries/);

        // Valid least-privilege grants pass cleanly in warn mode too
        const mockLeastPrivSeq = {
          query: async () => [[
            { g: 'GRANT USAGE ON *.* TO `zabi_runtime`@`127.0.0.1`' },
            { g: 'GRANT SELECT, INSERT ON `zana_pos`.`CustomerCreditLedgerEntries` TO `zabi_runtime`@`127.0.0.1`' }
          ]]
        };
        await expect(verifyRuntimeLedgerImmutabilityGrants(mockLeastPrivSeq)).resolves.toEqual({
          checked: true,
          ok: true,
          mode: 'warn'
        });
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('fails fast in enforce mode if runtime DB user has global, schema-wide, or ledger UPDATE/DELETE grants, and passes with SELECT, INSERT only', async () => {
      process.env.NODE_ENV = 'production';
      process.env.CREDIT_LEDGER_GRANT_CHECK_MODE = 'enforce';

      const mockGlobalSeq = {
        query: async () => [[{ g: 'GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost`' }]]
      };
      await expect(verifyRuntimeLedgerImmutabilityGrants(mockGlobalSeq)).rejects.toThrow(/global \(\*\.\*\) write\/admin privileges/);

      const mockSchemaSeq = {
        query: async () => [[{ g: 'GRANT ALL PRIVILEGES ON `zana_pos`.* TO `zana_app`@`127.0.0.1`' }]]
      };
      await expect(verifyRuntimeLedgerImmutabilityGrants(mockSchemaSeq)).rejects.toThrow(/schema-wide write privileges/);

      const mockMutableLedgerSeq = {
        query: async () => [[
          { g: 'GRANT USAGE ON *.* TO `zabi_runtime`@`127.0.0.1`' },
          { g: 'GRANT SELECT, INSERT, UPDATE ON `zana_pos`.`CustomerCreditLedgerEntries` TO `zabi_runtime`@`127.0.0.1`' }
        ]]
      };
      await expect(verifyRuntimeLedgerImmutabilityGrants(mockMutableLedgerSeq)).rejects.toThrow(/can UPDATE or DELETE CustomerCreditLedgerEntries/);

      const mockMissingLedgerSeq = {
        query: async () => [[
          { g: 'GRANT USAGE ON *.* TO `zabi_runtime`@`127.0.0.1`' },
          { g: 'GRANT SELECT, INSERT, UPDATE, DELETE ON `zana_pos`.`Sales` TO `zabi_runtime`@`127.0.0.1`' }
        ]]
      };
      await expect(verifyRuntimeLedgerImmutabilityGrants(mockMissingLedgerSeq)).rejects.toThrow(/missing explicit SELECT, INSERT privileges/);

      const mockLeastPrivSeq = {
        query: async () => [[
          { g: 'GRANT USAGE ON *.* TO `zabi_runtime`@`127.0.0.1`' },
          { g: 'GRANT SELECT, INSERT, UPDATE, DELETE ON `zana_pos`.`Sales` TO `zabi_runtime`@`127.0.0.1`' },
          { g: 'GRANT SELECT, INSERT ON `zana_pos`.`CustomerCreditLedgerEntries` TO `zabi_runtime`@`127.0.0.1`' }
        ]]
      };
      await expect(verifyRuntimeLedgerImmutabilityGrants(mockLeastPrivSeq)).resolves.toEqual({
        checked: true,
        ok: true,
        mode: 'enforce'
      });
    });
  });
});
