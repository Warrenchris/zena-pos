/**
 * Jest setupFilesAfterFramework — runs inside each Jest worker before any test.
 *
 * Generates a throwaway RSA-2048 key pair and injects it into process.env so
 * that every test file that calls jwt.sign({ algorithm: 'RS256' }) gets a real,
 * valid key.  This avoids the "secretOrPrivateKey must be an asymmetric key"
 * error that occurs when JWT_PRIVATE_KEY is empty or a placeholder in CI.
 *
 * The generated key is ephemeral — it is NOT persisted and has no relation to
 * production keys.
 */

process.env.NODE_ENV = 'test';
process.env.REDIS_DB = process.env.TEST_REDIS_DB || '1';

const crypto = require('crypto');

// Only use an existing key if it can be parsed as a valid asymmetric key.
let hasRealKey = false;
try {
  const existingKey = (process.env.JWT_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (existingKey.includes('-----BEGIN')) {
    crypto.createPrivateKey(existingKey);
    hasRealKey = true;
  }
} catch {
  hasRealKey = false;
}

if (!hasRealKey) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  process.env.JWT_PRIVATE_KEY = privateKey;
  process.env.JWT_PUBLIC_KEY  = publicKey;
}

