'use strict';

const request = require('supertest');
const app = require('../src/app');
const {
  sequelize,
  Organization,
  Subscription,
  Plan,
  User,
  Shop,
  OrganizationMembership
} = require('../src/models');
const { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } = require('../src/constants/legal');

describe('Registration Mandatory Consent Rules (POST /api/auth/register)', () => {
  let growthPlan;

  beforeAll(async () => {
    await sequelize.authenticate();
    growthPlan = await Plan.findOne({ where: { code: 'growth' } });
    if (!growthPlan) {
      growthPlan = await Plan.create({
        name: 'Growth Plan',
        code: 'growth',
        priceMonthly: 5000,
        priceYearly: 50000,
        currency: 'KES',
        maxShops: 3,
        maxUsers: 10,
        features: JSON.stringify({ org_insights: true })
      });
    }
  });

  const validPayload = (overrides = {}) => {
    const ts = Date.now() + Math.floor(Math.random() * 10000);
    return {
      name: 'Consent Test Merchant',
      email: `consent_test_${ts}@example.com`,
      password: 'Password123!',
      agreeTerms: true,
      agreePrivacy: true,
      shop: {
        name: `Consent Shop ${ts}`
      },
      ...overrides
    };
  };

  test('1. Fails with 400 when agreeTerms is missing', async () => {
    const payload = validPayload();
    delete payload.agreeTerms;

    const res = await request(app)
      .post('/api/auth/register')
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.errors).toBeDefined();
    const termsErr = res.body.errors.find(e => e.path === 'agreeTerms');
    expect(termsErr).toBeDefined();
    expect(termsErr.msg).toBe('You must accept the Terms of Service to register.');
  });

  test('2. Fails with 400 when agreePrivacy is missing', async () => {
    const payload = validPayload();
    delete payload.agreePrivacy;

    const res = await request(app)
      .post('/api/auth/register')
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.errors).toBeDefined();
    const privErr = res.body.errors.find(e => e.path === 'agreePrivacy');
    expect(privErr).toBeDefined();
    expect(privErr.msg).toBe('You must acknowledge the Privacy Policy to register.');
  });

  test('3. Fails with 400 when agreeTerms is boolean false', async () => {
    const payload = validPayload({ agreeTerms: false });

    const res = await request(app)
      .post('/api/auth/register')
      .send(payload);

    expect(res.status).toBe(400);
    const termsErr = res.body.errors.find(e => e.path === 'agreeTerms');
    expect(termsErr).toBeDefined();
  });

  test('4. Fails with 400 when agreePrivacy is boolean false', async () => {
    const payload = validPayload({ agreePrivacy: false });

    const res = await request(app)
      .post('/api/auth/register')
      .send(payload);

    expect(res.status).toBe(400);
    const privErr = res.body.errors.find(e => e.path === 'agreePrivacy');
    expect(privErr).toBeDefined();
  });

  test('5. Fails with 400 when agreeTerms is string "true"', async () => {
    const payload = validPayload({ agreeTerms: 'true' });

    const res = await request(app)
      .post('/api/auth/register')
      .send(payload);

    expect(res.status).toBe(400);
    const termsErr = res.body.errors.find(e => e.path === 'agreeTerms');
    expect(termsErr).toBeDefined();
  });

  test('6. Fails with 400 when agreePrivacy is string "true"', async () => {
    const payload = validPayload({ agreePrivacy: 'true' });

    const res = await request(app)
      .post('/api/auth/register')
      .send(payload);

    expect(res.status).toBe(400);
    const privErr = res.body.errors.find(e => e.path === 'agreePrivacy');
    expect(privErr).toBeDefined();
  });

  test('7. Fails with 400 when consent values are numeric 1 or string "on"', async () => {
    const payload1 = validPayload({ agreeTerms: 1 });
    const res1 = await request(app).post('/api/auth/register').send(payload1);
    expect(res1.status).toBe(400);

    const payload2 = validPayload({ agreePrivacy: 'on' });
    const res2 = await request(app).post('/api/auth/register').send(payload2);
    expect(res2.status).toBe(400);
  });

  test('8. Full success path: records consent timestamp, versions, IP, user-agent, without leaking IP/UA in response', async () => {
    const payload = validPayload();
    const testUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TestBrowser/1.0';

    const res = await request(app)
      .post('/api/auth/register')
      .set('User-Agent', testUserAgent)
      .set('X-Forwarded-For', '197.232.88.10')
      .send(payload);

    expect(res.status).toBe(201);
    expect(res.body.token).toBeDefined();
    expect(res.body.user).toBeDefined();

    // Verify response body DOES NOT leak consentIp or consentUserAgent
    expect(res.body.user.consentIp).toBeUndefined();
    expect(res.body.user.consentUserAgent).toBeUndefined();
    expect(res.body.consentIp).toBeUndefined();
    expect(res.body.consentUserAgent).toBeUndefined();

    // Verify DB persistence
    const userRow = await User.findOne({ where: { email: payload.email } });
    expect(userRow).not.toBeNull();
    expect(userRow.acceptedTermsAt).toBeInstanceOf(Date);
    expect(userRow.acceptedPrivacyAt).toBeInstanceOf(Date);
    expect(userRow.termsVersion).toBe(CURRENT_TERMS_VERSION);
    expect(userRow.privacyVersion).toBe(CURRENT_PRIVACY_VERSION);
    expect(userRow.consentIp).toBe('197.232.88.10');
    expect(userRow.consentUserAgent).toBe(testUserAgent);

    // Teardown
    const orgId = res.body.user?.shop?.organizationId || res.body.user?.organizationId;
    const shopId = res.body.user?.shop?.id;
    const userId = res.body.user?.id;

    if (orgId) {
      await Subscription.destroy({ where: { organizationId: orgId } });
      await OrganizationMembership.destroy({ where: { organizationId: orgId } });
    }
    if (userId) {
      await User.destroy({ where: { id: userId } });
    }
    if (shopId) {
      await Shop.destroy({ where: { id: shopId } });
    }
    if (orgId) {
      await Organization.destroy({ where: { id: orgId } });
    }
  });
});
