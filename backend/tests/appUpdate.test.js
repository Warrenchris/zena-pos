'use strict';

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const app = require('../src/app');
const jwt = require('jsonwebtoken');
const { User, Organization, Shop } = require('../src/models');
const { MANIFEST_PATH } = require('../src/controllers/appUpdateController');
const { clearVerifiedCache } = require('../src/middleware/requirePlatformSuperAdmin');

function generateToken(payload) {
  const privateKey = process.env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n');
  return jwt.sign(payload, privateKey, { algorithm: 'RS256', expiresIn: '1h' });
}

describe('OTA App Update Endpoints Suite', () => {
  let superAdminUser;
  let superAdminToken;
  let regularUser;
  let regularUserToken;
  let testOrg;
  let testShop;
  let originalManifestContent = null;

  beforeAll(async () => {
    // Preserve original manifest if it existed
    if (fs.existsSync(MANIFEST_PATH)) {
      originalManifestContent = fs.readFileSync(MANIFEST_PATH, 'utf8');
      fs.unlinkSync(MANIFEST_PATH);
    }

    const orgTimestamp = Date.now();
    testOrg = await Organization.create({
      name: `OTA Test Org ${orgTimestamp}`,
      slug: `ota-test-org-${orgTimestamp}`,
      status: 'active',
    });

    testShop = await Shop.create({
      name: 'OTA Test Shop',
      organizationId: testOrg.id,
      status: 'active',
    });

    // Create verified super-admin user
    superAdminUser = await User.create({
      name: 'Super Admin Test',
      email: `sa-update-test-${Date.now()}@zanapos.com`,
      password: 'password123',
      role: 'super_admin',
      isSuperAdmin: true,
      emailVerifiedAt: new Date(),
    });

    superAdminToken = generateToken({
      id: superAdminUser.id,
      email: superAdminUser.email,
      role: 'super_admin',
      isSuperAdmin: true,
    });

    // Create regular user with valid shopId
    regularUser = await User.create({
      name: 'Regular Cashier',
      email: `cashier-update-test-${Date.now()}@zanapos.com`,
      password: 'password123',
      role: 'cashier',
      shopId: testShop.id,
      isSuperAdmin: false,
      emailVerifiedAt: new Date(),
    });

    regularUserToken = generateToken({
      id: regularUser.id,
      email: regularUser.email,
      role: 'cashier',
      shopId: testShop.id,
      organizationId: testOrg.id,
      isSuperAdmin: false,
    });
  });

  afterAll(async () => {
    if (superAdminUser) await superAdminUser.destroy().catch(() => {});
    if (regularUser) await regularUser.destroy().catch(() => {});
    if (testShop) await testShop.destroy().catch(() => {});
    if (testOrg) await testOrg.destroy().catch(() => {});

    // Restore original manifest or clean up
    if (originalManifestContent !== null) {
      fs.writeFileSync(MANIFEST_PATH, originalManifestContent, 'utf8');
    } else if (fs.existsSync(MANIFEST_PATH)) {
      fs.unlinkSync(MANIFEST_PATH);
    }
  });

  beforeEach(() => {
    clearVerifiedCache();
  });

  test('1. GET /api/public/app-updates/latest returns available: false when no manifest exists', async () => {
    if (fs.existsSync(MANIFEST_PATH)) {
      fs.unlinkSync(MANIFEST_PATH);
    }

    const res = await request(app).get('/api/public/app-updates/latest');
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
    expect(res.body.version).toBeNull();
    expect(res.body.bundleUrl).toBeNull();
  });

  test('2. POST /api/platform/app-updates/manifest rejected without authentication', async () => {
    const res = await request(app)
      .post('/api/platform/app-updates/manifest')
      .send({
        version: '1.0.1',
        bundleUrl: '/uploads/updates/bundle-1.0.1.zip',
      });

    expect(res.status).toBe(401);
  });

  test('3. POST /api/platform/app-updates/manifest rejected for non-superadmin user', async () => {
    const res = await request(app)
      .post('/api/platform/app-updates/manifest')
      .set('Authorization', `Bearer ${regularUserToken}`)
      .send({
        version: '1.0.1',
        bundleUrl: '/uploads/updates/bundle-1.0.1.zip',
      });

    expect(res.status).toBe(403);
  });

  test('4. POST /api/platform/app-updates/manifest validates missing version or bundleUrl', async () => {
    const res1 = await request(app)
      .post('/api/platform/app-updates/manifest')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        version: '',
        bundleUrl: '/uploads/updates/bundle-1.0.1.zip',
      });

    expect(res1.status).toBe(400);
    expect(res1.body.error).toMatch(/version is required/i);

    const res2 = await request(app)
      .post('/api/platform/app-updates/manifest')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        version: '1.0.1',
        bundleUrl: '',
      });

    expect(res2.status).toBe(400);
    expect(res2.body.error).toMatch(/bundleUrl is required/i);
  });

  test('5. POST /api/platform/app-updates/manifest successfully publishes manifest', async () => {
    const res = await request(app)
      .post('/api/platform/app-updates/manifest')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        version: '1.0.2',
        bundleUrl: '/uploads/updates/bundle-1.0.2.zip',
        releaseNotes: 'Fixed cashier invoice crash and added mark as paid UI',
        mandatory: false,
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.manifest.version).toBe('1.0.2');
    expect(res.body.manifest.bundleUrl).toBe('/uploads/updates/bundle-1.0.2.zip');
    expect(res.body.manifest.releaseNotes).toBe('Fixed cashier invoice crash and added mark as paid UI');
    expect(res.body.manifest.mandatory).toBe(false);
    expect(res.body.manifest.updatedAt).toBeDefined();

    expect(fs.existsSync(MANIFEST_PATH)).toBe(true);
  });

  test('6. GET /api/platform/app-updates/manifest returns current manifest for superadmin', async () => {
    const res = await request(app)
      .get('/api/platform/app-updates/manifest')
      .set('Authorization', `Bearer ${superAdminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.manifest).toBeDefined();
    expect(res.body.manifest.version).toBe('1.0.2');
  });

  test('7. GET /api/public/app-updates/latest returns available: true with resolved URL', async () => {
    const res = await request(app).get('/api/public/app-updates/latest');

    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.version).toBe('1.0.2');
    expect(res.body.bundleUrl).toMatch(/^http:\/\/|https:\/\//);
    expect(res.body.bundleUrl).toMatch(/\/uploads\/updates\/bundle-1.0.2\.zip$/);
    expect(res.body.releaseNotes).toBe('Fixed cashier invoice crash and added mark as paid UI');
    expect(res.body.mandatory).toBe(false);
  });
});
