/* global require, process, console, __dirname */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const dotenv = require('dotenv');

const envPath = path.resolve(__dirname, '../.env');
const rawEnv = fs.readFileSync(envPath, 'utf8');
const env = dotenv.parse(rawEnv);
const adminUser = process.env.DB_ADMIN_USER || env.DB_ADMIN_USER || env.DB_USER;
const adminPass = process.env.DB_ADMIN_PASS || env.DB_ADMIN_PASS || (env.DB_USER === 'root' ? env.DB_PASS : null);
if (!adminUser || !adminPass) {
  throw new Error('Provide DB_ADMIN_USER and DB_ADMIN_PASS externally for one-time provisioning.');
}
const testDatabase = env.TEST_DB_NAME || 'zana_pos_test';
if (!env.DB_NAME || !testDatabase) throw new Error('DB_NAME and TEST_DB_NAME must be configured.');

// Database server connection host (where MySQL daemon listens)
const serverHost = process.env.DB_HOST || env.DB_HOST || '127.0.0.1';
// Pin MySQL accounts to the observed application source address; production must set this to its app host.
const accountHost = process.env.DB_ACCOUNT_HOST || env.DB_ACCOUNT_HOST || serverHost;
const port = Number(env.DB_PORT || 3306);
const runtimeUser = env.DB_RUNTIME_USER || ('zabi_runtime_' + env.DB_NAME.replace(/[^a-zA-Z0-9]/g, '_')).slice(0, 32);
const migrationUser = env.DB_MIGRATION_USER || ('zabi_migration_' + env.DB_NAME.replace(/[^a-zA-Z0-9]/g, '_')).slice(0, 32);
const testUser = env.TEST_DB_USER || ('zabi_test_' + testDatabase.replace(/[^a-zA-Z0-9]/g, '_')).slice(0, 32);
const runtimePass = crypto.randomBytes(32).toString('base64url');
const migrationPass = crypto.randomBytes(32).toString('base64url');
const testPass = crypto.randomBytes(32).toString('base64url');
const quoteId = (value) => '`' + String(value).replace(/`/g, '``') + '`';
const account = (user) => mysql.escape(user) + '@' + mysql.escape(accountHost);

async function ensureAccount(connection, user, password) {
  const target = account(user);
  await connection.query('CREATE USER IF NOT EXISTS ' + target + ' IDENTIFIED BY ' + mysql.escape(password));
  await connection.query('ALTER USER ' + target + ' IDENTIFIED BY ' + mysql.escape(password));
  await connection.query('REVOKE ALL PRIVILEGES, GRANT OPTION FROM ' + target);
  return target;
}

async function grantRuntimeTablePrivileges(connection, target) {
  const [tables] = await connection.query(
    'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
    [env.DB_NAME]
  );
  if (!tables.length) throw new Error('No tables found in application database ' + env.DB_NAME);
  for (const item of tables) {
    const table = quoteId(env.DB_NAME) + '.' + quoteId(item.TABLE_NAME);
    const privileges = item.TABLE_TYPE === 'VIEW'
      ? 'SELECT'
      : (item.TABLE_NAME === 'CustomerCreditLedgerEntries' ? 'SELECT, INSERT' : 'SELECT, INSERT, UPDATE, DELETE');
    await connection.query('GRANT ' + privileges + ' ON ' + table + ' TO ' + target);
  }
}

function setEnvValue(content, key, value) {
  const line = new RegExp('^' + key + '=.*$', 'm');
  if (line.test(content)) return content.replace(line, key + '=' + value);
  return content.trimEnd() + '\n' + key + '=' + value + '\n';
}

(async () => {
  const connection = await mysql.createConnection({ host: serverHost, port, user: adminUser, password: adminPass });
  try {
    const runtime = await ensureAccount(connection, runtimeUser, runtimePass);
    const migration = await ensureAccount(connection, migrationUser, migrationPass);
    const test = await ensureAccount(connection, testUser, testPass);

    await grantRuntimeTablePrivileges(connection, runtime);
    await connection.query('GRANT ALL PRIVILEGES ON ' + quoteId(env.DB_NAME) + '.* TO ' + migration);
    await connection.query('GRANT ALL PRIVILEGES ON ' + quoteId(testDatabase) + '.* TO ' + migration);
    await connection.query('GRANT ALL PRIVILEGES ON ' + quoteId(testDatabase) + '.* TO ' + test);

    const [runtimeGrants] = await connection.query('SHOW GRANTS FOR ' + runtime);
    const ledgerGrants = runtimeGrants.map((row) => Object.values(row)[0]).filter((grant) => grant.includes('CustomerCreditLedgerEntries'));
    if (ledgerGrants.length !== 1 || !ledgerGrants[0].includes('SELECT, INSERT') || /UPDATE|DELETE|ALL PRIVILEGES/i.test(ledgerGrants[0])) {
      throw new Error('Runtime ledger privileges failed verification.');
    }
    const broadRuntimeGrant = runtimeGrants.some((row) => /ON `[^`]+`\.\*/.test(Object.values(row)[0]));
    if (broadRuntimeGrant) throw new Error('Runtime account unexpectedly has schema-wide privileges.');

    let nextEnv = rawEnv;
    nextEnv = setEnvValue(nextEnv, 'DB_USER', runtimeUser);
    nextEnv = setEnvValue(nextEnv, 'DB_PASS', runtimePass);
    nextEnv = setEnvValue(nextEnv, 'DB_MIGRATION_USER', migrationUser);
    nextEnv = setEnvValue(nextEnv, 'DB_MIGRATION_PASS', migrationPass);
    nextEnv = setEnvValue(nextEnv, 'TEST_DB_USER', testUser);
    nextEnv = setEnvValue(nextEnv, 'TEST_DB_PASS', testPass);
    nextEnv = nextEnv.replace(/^DB_ADMIN_USER=.*\r?\n?/m, '').replace(/^DB_ADMIN_PASS=.*\r?\n?/m, '');
    fs.writeFileSync(envPath, nextEnv, { encoding: 'utf8', mode: 0o600 });

    console.log(JSON.stringify({
      provisioned: true,
      serverHost,
      accountHost,
      runtimeAccount: runtimeUser + '@' + accountHost,
      runtimeTableGrantCount: runtimeGrants.length,
      runtimeLedgerPrivileges: ledgerGrants,
      migrationAccount: migrationUser + '@' + accountHost,
      migrationScope: [env.DB_NAME, testDatabase],
      testAccount: testUser + '@' + accountHost,
      testScope: testDatabase,
      credentialsSavedToLocalEnv: true,
      secretsPrinted: false
    }, null, 2));
  } finally {
    await connection.end();
  }
})().catch((error) => {
  console.error('[provisionDatabaseAccounts] Failed:', error.message);
  process.exitCode = 1;
});
