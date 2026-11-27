/* global require, module, process, console, __dirname */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const dotenv = require('dotenv');

const args = new Set(process.argv.slice(2));
const shouldRotatePasswords =
  args.has('--rotate-passwords') ||
  String(process.env.ROTATE_DB_PASSWORDS || '').trim().toLowerCase() === 'true';
const skipEnvWrite =
  args.has('--no-write-env') ||
  String(process.env.PROVISION_NO_WRITE_ENV || '').trim().toLowerCase() === 'true';

const envPath = path.resolve(__dirname, '../.env');
const hasEnvFile = fs.existsSync(envPath);
const rawEnv = hasEnvFile ? fs.readFileSync(envPath, 'utf8') : '';
const fileEnv = hasEnvFile ? dotenv.parse(rawEnv) : {};

const getConfig = (key, fallback = null) => {
  const fromProc = process.env[key];
  if (fromProc !== undefined && String(fromProc).trim() !== '') return String(fromProc).trim();
  const fromFile = fileEnv[key];
  if (fromFile !== undefined && String(fromFile).trim() !== '') return String(fromFile).trim();
  return fallback;
};

const isUsableExistingPassword = (val) => {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (trimmed.length < 12) return false;
  if (/^your_.*_password/i.test(trimmed)) return false;
  return true;
};

const adminUser = getConfig('DB_ADMIN_USER') || getConfig('DB_USER');
const adminPass =
  getConfig('DB_ADMIN_PASS') ||
  (getConfig('DB_USER') === 'root' ? (getConfig('DB_PASS') || getConfig('DB_PASSWORD')) : null);

if (!adminUser || !adminPass) {
  throw new Error('Provide DB_ADMIN_USER and DB_ADMIN_PASS externally for database account provisioning.');
}

const appDatabase = getConfig('DB_NAME');
const testDatabase = getConfig('TEST_DB_NAME', 'zana_pos_test');
if (!appDatabase || !testDatabase) {
  throw new Error('DB_NAME and TEST_DB_NAME must be configured.');
}

// Database server connection host (where MySQL daemon listens)
const serverHost = getConfig('DB_HOST', '127.0.0.1');
// MySQL client host/mask: use localhost/127.0.0.1 locally or a stable internal subnet mask (e.g. 172.28.0.%) in Docker — never pin an ephemeral container IP or use '%'.
const accountHost = getConfig('DB_ACCOUNT_HOST', serverHost);
const port = Number(getConfig('DB_PORT', '3306'));

const runtimeUser =
  getConfig('DB_RUNTIME_USER') ||
  (getConfig('DB_USER') && getConfig('DB_USER') !== 'root' && getConfig('DB_USER') !== adminUser
    ? getConfig('DB_USER')
    : ('zabi_runtime_' + appDatabase.replace(/[^a-zA-Z0-9]/g, '_')).slice(0, 32));
const migrationUser =
  getConfig('DB_MIGRATION_USER') ||
  ('zabi_migration_' + appDatabase.replace(/[^a-zA-Z0-9]/g, '_')).slice(0, 32);
const testUser =
  getConfig('TEST_DB_USER') ||
  ('zabi_test_' + testDatabase.replace(/[^a-zA-Z0-9]/g, '_')).slice(0, 32);

const existingRuntimePass = getConfig('DB_RUNTIME_PASS') || (runtimeUser === getConfig('DB_USER') ? getConfig('DB_PASS') : null);
const existingMigrationPass = getConfig('DB_MIGRATION_PASS');
const existingTestPass = getConfig('TEST_DB_PASS');

const generateSecret = () => crypto.randomBytes(32).toString('base64url');

const quoteId = (value) => '`' + String(value).replace(/`/g, '``') + '`';
const account = (user) => mysql.escape(user) + '@' + mysql.escape(accountHost);

async function userExistsInMysql(connection, user) {
  const [rows] = await connection.query(
    'SELECT 1 FROM mysql.user WHERE user = ? AND host = ? LIMIT 1',
    [user, accountHost]
  );
  return rows.length > 0;
}

/**
 * Ensures the MySQL user exists and revokes existing privileges prior to re-granting.
 * By default, existing accounts DO NOT have their passwords rotated on re-runs unless
 * `--rotate-passwords` / `ROTATE_DB_PASSWORDS=true` is passed (preventing accidental
 * credential invalidation when re-running after new migrations add tables).
 */
async function ensureAccount(connection, user, existingPassword) {
  const target = account(user);
  const alreadyExists = await userExistsInMysql(connection, user);

  let effectivePassword = existingPassword;
  let rotated = false;

  if (!alreadyExists) {
    effectivePassword = isUsableExistingPassword(existingPassword) ? existingPassword : generateSecret();
    rotated = !isUsableExistingPassword(existingPassword);
    await connection.query('CREATE USER IF NOT EXISTS ' + target + ' IDENTIFIED BY ' + mysql.escape(effectivePassword));
  } else if (shouldRotatePasswords) {
    effectivePassword = generateSecret();
    rotated = true;
    await connection.query('ALTER USER ' + target + ' IDENTIFIED BY ' + mysql.escape(effectivePassword));
  }

  await connection.query('REVOKE ALL PRIVILEGES, GRANT OPTION FROM ' + target);
  return { target, effectivePassword, rotated, created: !alreadyExists };
}

async function grantRuntimeTablePrivileges(connection, target) {
  const [tables] = await connection.query(
    'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
    [appDatabase]
  );
  if (!tables.length) throw new Error('No tables found in application database ' + appDatabase + '. Run migrations before provisioning.');
  for (const item of tables) {
    const table = quoteId(appDatabase) + '.' + quoteId(item.TABLE_NAME);
    const privileges = item.TABLE_TYPE === 'VIEW'
      ? 'SELECT'
      : (item.TABLE_NAME === 'CustomerCreditLedgerEntries' ? 'SELECT, INSERT' : 'SELECT, INSERT, UPDATE, DELETE');
    await connection.query('GRANT ' + privileges + ' ON ' + table + ' TO ' + target);
  }
}

function setEnvValue(content, key, value) {
  if (!value) return content;
  const line = new RegExp('^' + key + '=.*$', 'm');
  if (line.test(content)) return content.replace(line, key + '=' + value);
  return content.trimEnd() + '\n' + key + '=' + value + '\n';
}

async function provisionDatabaseAccounts() {
  const connection = await mysql.createConnection({ host: serverHost, port, user: adminUser, password: adminPass });
  try {
    const runtime = await ensureAccount(connection, runtimeUser, existingRuntimePass);
    const migration = await ensureAccount(connection, migrationUser, existingMigrationPass);
    const test = await ensureAccount(connection, testUser, existingTestPass);

    await grantRuntimeTablePrivileges(connection, runtime.target);
    await connection.query('GRANT ALL PRIVILEGES ON ' + quoteId(appDatabase) + '.* TO ' + migration.target);

    const [testSchemaCheck] = await connection.query(
      'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
      [testDatabase]
    );
    if (testSchemaCheck.length > 0) {
      await connection.query('GRANT ALL PRIVILEGES ON ' + quoteId(testDatabase) + '.* TO ' + migration.target);
      await connection.query('GRANT ALL PRIVILEGES ON ' + quoteId(testDatabase) + '.* TO ' + test.target);
    }

    const [runtimeGrants] = await connection.query('SHOW GRANTS FOR ' + runtime.target);
    const ledgerGrants = runtimeGrants
      .map((row) => Object.values(row)[0])
      .filter((grant) => grant.includes('CustomerCreditLedgerEntries'));
    if (ledgerGrants.length !== 1 || !ledgerGrants[0].includes('SELECT, INSERT') || /UPDATE|DELETE|ALL PRIVILEGES/i.test(ledgerGrants[0])) {
      throw new Error('Runtime ledger privileges failed verification.');
    }
    const broadRuntimeGrant = runtimeGrants.some((row) => /ON `[^`]+`\.\*/.test(Object.values(row)[0]));
    if (broadRuntimeGrant) throw new Error('Runtime account unexpectedly has schema-wide privileges.');

    let wroteEnv = false;
    if (hasEnvFile && !skipEnvWrite) {
      let nextEnv = rawEnv;
      nextEnv = setEnvValue(nextEnv, 'DB_USER', runtimeUser);
      if (runtime.effectivePassword) nextEnv = setEnvValue(nextEnv, 'DB_PASS', runtime.effectivePassword);
      nextEnv = setEnvValue(nextEnv, 'DB_MIGRATION_USER', migrationUser);
      if (migration.effectivePassword) nextEnv = setEnvValue(nextEnv, 'DB_MIGRATION_PASS', migration.effectivePassword);
      nextEnv = setEnvValue(nextEnv, 'TEST_DB_USER', testUser);
      if (test.effectivePassword) nextEnv = setEnvValue(nextEnv, 'TEST_DB_PASS', test.effectivePassword);
      nextEnv = nextEnv.replace(/^DB_ADMIN_USER=.*\r?\n?/m, '').replace(/^DB_ADMIN_PASS=.*\r?\n?/m, '');
      fs.writeFileSync(envPath, nextEnv, { encoding: 'utf8', mode: 0o600 });
      wroteEnv = true;
    }

    const summary = {
      provisioned: true,
      passwordsRotated: Boolean(runtime.rotated || migration.rotated || test.rotated),
      rotateFlagRequested: shouldRotatePasswords,
      serverHost,
      accountHost,
      runtimeAccount: runtimeUser + '@' + accountHost,
      runtimeTableGrantCount: runtimeGrants.length,
      runtimeLedgerPrivileges: ledgerGrants,
      migrationAccount: migrationUser + '@' + accountHost,
      migrationScope: testSchemaCheck.length > 0 ? [appDatabase, testDatabase] : [appDatabase],
      testAccount: testUser + '@' + accountHost,
      testScope: testDatabase,
      credentialsSavedToLocalEnv: wroteEnv,
      secretsPrinted: false
    };
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  provisionDatabaseAccounts().catch((error) => {
    console.error('[provisionDatabaseAccounts] Failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { provisionDatabaseAccounts };
