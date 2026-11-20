'use strict';

const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');

const UPDATES_DIR = path.join(__dirname, '../../uploads/updates');
const MANIFEST_PATH = path.join(UPDATES_DIR, 'manifest.json');

/**
 * Ensures the updates directory exists.
 */
function ensureUpdatesDir() {
  if (!fs.existsSync(UPDATES_DIR)) {
    fs.mkdirSync(UPDATES_DIR, { recursive: true });
  }
}

/**
 * Resolves a relative or absolute bundle URL to a fully-qualified URL.
 */
function resolveBundleUrl(req, bundleUrl) {
  if (!bundleUrl || typeof bundleUrl !== 'string') return null;
  if (bundleUrl.startsWith('http://') || bundleUrl.startsWith('https://')) {
    return bundleUrl;
  }
  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.get('host');
  const baseUrl = process.env.PUBLIC_API_URL || process.env.API_URL || `${protocol}://${host}`;
  try {
    return new URL(bundleUrl, baseUrl).toString();
  } catch {
    return bundleUrl;
  }
}

/**
 * GET /api/public/app-updates/latest
 * Public, rate-limited endpoint for mobile apps to check for OTA live updates.
 */
async function getLatestUpdate(req, res) {
  try {
    if (!fs.existsSync(MANIFEST_PATH)) {
      return res.status(200).json({
        available: false,
        version: null,
        bundleUrl: null,
        releaseNotes: null,
      });
    }

    const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
    const manifest = JSON.parse(raw);

    if (!manifest.version || !manifest.bundleUrl) {
      return res.status(200).json({
        available: false,
        version: null,
        bundleUrl: null,
        releaseNotes: null,
      });
    }

    const bundleUrl = resolveBundleUrl(req, manifest.bundleUrl);

    return res.status(200).json({
      available: true,
      version: manifest.version,
      bundleUrl,
      checksum: manifest.checksum || null,
      releaseNotes: manifest.releaseNotes || '',
      mandatory: Boolean(manifest.mandatory),
      updatedAt: manifest.updatedAt || null,
    });
  } catch (error) {
    logger.error('[appUpdateController] Error reading manifest:', error);
    return res.status(200).json({
      available: false,
      version: null,
      bundleUrl: null,
      error: 'Failed to read update manifest',
    });
  }
}

/**
 * GET /api/platform/app-updates/manifest
 * Super-admin endpoint to inspect the current update manifest.
 */
async function getAdminManifest(req, res) {
  try {
    if (!fs.existsSync(MANIFEST_PATH)) {
      return res.status(200).json({ manifest: null });
    }
    const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
    return res.status(200).json({ manifest: JSON.parse(raw) });
  } catch (error) {
    logger.error('[appUpdateController] Error reading admin manifest:', error);
    return res.status(500).json({ error: 'Failed to read update manifest' });
  }
}

/**
 * POST /api/platform/app-updates/manifest
 * Super-admin endpoint to publish or update the OTA manifest.
 */
async function publishAdminManifest(req, res) {
  try {
    const { version, bundleUrl, checksum, releaseNotes, mandatory } = req.body || {};

    if (!version || typeof version !== 'string' || !version.trim()) {
      return res.status(400).json({ error: 'version is required and must be a non-empty string' });
    }
    if (!bundleUrl || typeof bundleUrl !== 'string' || !bundleUrl.trim()) {
      return res.status(400).json({ error: 'bundleUrl is required and must be a non-empty string' });
    }

    ensureUpdatesDir();

    const manifest = {
      version: version.trim(),
      bundleUrl: bundleUrl.trim(),
      checksum: typeof checksum === 'string' && checksum.trim() ? checksum.trim() : null,
      releaseNotes: typeof releaseNotes === 'string' ? releaseNotes.trim() : '',
      mandatory: Boolean(mandatory),
      updatedAt: new Date().toISOString(),
    };

    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');
    logger.info(`[appUpdateController] OTA manifest published for version ${manifest.version}`);

    return res.status(200).json({
      success: true,
      manifest,
    });
  } catch (error) {
    logger.error('[appUpdateController] Error publishing admin manifest:', error);
    return res.status(500).json({ error: 'Failed to publish update manifest' });
  }
}

module.exports = {
  getLatestUpdate,
  getAdminManifest,
  publishAdminManifest,
  MANIFEST_PATH,
  UPDATES_DIR,
};
