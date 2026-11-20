'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Resolve archiver from backend/node_modules
let archiver;
try {
  archiver = require('../backend/node_modules/archiver');
} catch {
  try {
    archiver = require('archiver');
  } catch (err) {
    console.error('Error: "archiver" is required. Run "npm --prefix backend install" first.');
    process.exit(1);
  }
}

const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'frontend', 'dist');
const UPDATES_DIR = path.join(ROOT_DIR, 'backend', 'uploads', 'updates');
const MANIFEST_PATH = path.join(UPDATES_DIR, 'manifest.json');

// Check frontend/dist
if (!fs.existsSync(DIST_DIR) || !fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  console.error('Error: frontend/dist not found or missing index.html.');
  console.error('Please build frontend first: npm --prefix frontend run build');
  process.exit(1);
}

// Determine version: CLI arg > package.json > timestamp fallback
const customVersion = process.argv[2];
let version = customVersion;
if (!version) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'frontend', 'package.json'), 'utf8'));
    version = pkg.version && pkg.version !== '0.0.0' ? pkg.version : `1.0.${Date.now()}`;
  } catch {
    version = `1.0.${Date.now()}`;
  }
}

const releaseNotes = process.argv[3] || 'Live OTA update bundle';

// Ensure backend/uploads/updates exists
if (!fs.existsSync(UPDATES_DIR)) {
  fs.mkdirSync(UPDATES_DIR, { recursive: true });
}

const zipFileName = `bundle-${version}.zip`;
const zipFilePath = path.join(UPDATES_DIR, zipFileName);
const output = fs.createWriteStream(zipFilePath);
const archive = archiver('zip', { zlib: { level: 9 } });

output.on('close', () => {
  const sizeBytes = archive.pointer();
  const fileBuffer = fs.readFileSync(zipFilePath);
  const checksum = crypto.createHash('sha256').update(fileBuffer).digest('hex');

  console.log(`\n========================================`);
  console.log(`OTA Bundle Built Successfully!`);
  console.log(`========================================`);
  console.log(`Version:       ${version}`);
  console.log(`File:          ${zipFilePath}`);
  console.log(`Size:          ${(sizeBytes / (1024 * 1024)).toFixed(2)} MB (${sizeBytes} bytes)`);
  console.log(`SHA-256:       ${checksum}`);

  // Write manifest.json
  const manifest = {
    version,
    bundleUrl: `/uploads/updates/${zipFileName}`,
    checksum,
    releaseNotes,
    mandatory: false,
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`Manifest:      ${MANIFEST_PATH}`);
  console.log(`\nTo publish:`);
  console.log(`1. Commit and push backend/uploads/updates/ (or deploy to your server)`);
  console.log(`2. Any connected Android app running Zana POS will download and stage this update!\n`);
});

archive.on('error', (err) => {
  console.error('Failed to create OTA zip archive:', err);
  process.exit(1);
});

archive.pipe(output);
// Append all files and directories from frontend/dist to root of archive
archive.directory(DIST_DIR, false);
archive.finalize();
