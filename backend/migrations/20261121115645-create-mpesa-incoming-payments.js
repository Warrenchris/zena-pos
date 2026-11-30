/* global console, module, process */
'use strict';

/**
 * Create the C2B incoming-payment table.
 *
 * Existing installations are reconciled only after a complete read-only preflight.
 * Safe widening, default normalization and transactionId nullability hardening are
 * executed as separately verified DDL steps. Unexpected drift aborts before DDL.
 *
 * This migration is intentionally forward-only because the table stores
 * financial receipts. Sequelize may remove this migration's metadata row
 * during an undo, but the physical table and its data are always preserved.
 */

const TABLE_NAME = 'MpesaIncomingPayments';

const EXPECTED_COLUMNS = [
  { name: 'id', dataType: 'int', columnType: 'int', nullable: 'NO', defaultValue: null, primaryKey: true, autoIncrement: true },
  { name: 'transactionId', dataType: 'varchar', columnType: 'varchar(64)', length: 64, nullable: 'NO', defaultValue: null },
  { name: 'amount', dataType: 'decimal', columnType: 'decimal(10,2)', precision: 10, scale: 2, nullable: 'NO', defaultValue: null },
  { name: 'msisdn', dataType: 'varchar', columnType: 'varchar(32)', length: 32, nullable: 'YES', defaultValue: null },
  { name: 'billRefNumber', dataType: 'varchar', columnType: 'varchar(128)', length: 128, nullable: 'YES', defaultValue: '' },
  { name: 'firstName', dataType: 'varchar', columnType: 'varchar(64)', length: 64, nullable: 'YES', defaultValue: null },
  { name: 'lastName', dataType: 'varchar', columnType: 'varchar(64)', length: 64, nullable: 'YES', defaultValue: null },
  { name: 'middleName', dataType: 'varchar', columnType: 'varchar(64)', length: 64, nullable: 'YES', defaultValue: null },
  { name: 'transactionTime', dataType: 'varchar', columnType: 'varchar(32)', length: 32, nullable: 'YES', defaultValue: null },
  { name: 'orgAccountBalance', dataType: 'varchar', columnType: 'varchar(64)', length: 64, nullable: 'YES', defaultValue: null },
  { name: 'status', dataType: 'enum', columnType: "enum('unclaimed','claimed')", nullable: 'NO', defaultValue: 'unclaimed', enumValues: "enum('unclaimed','claimed')" },
  { name: 'shopId', dataType: 'int', columnType: 'int', nullable: 'YES', defaultValue: null },
  { name: 'claimedBySaleId', dataType: 'int', columnType: 'int', nullable: 'YES', defaultValue: null },
  { name: 'rawPayload', dataType: 'json', columnType: 'json', nullable: 'YES', defaultValue: null },
  { name: 'createdAt', dataType: 'datetime', columnType: 'datetime', nullable: 'NO', defaultValue: null },
  { name: 'updatedAt', dataType: 'datetime', columnType: 'datetime', nullable: 'NO', defaultValue: null }
];

const normalizeRule = (rule) => {
  const value = String(rule || '').toUpperCase();
  // MySQL treats RESTRICT and NO ACTION equivalently for InnoDB.
  return value === 'RESTRICT' ? 'NO ACTION' : value;
};

const normalizeTableNames = (rows) => rows.map((row) => {
  if (typeof row === 'string') return row;
  return row.tableName || row.TABLE_NAME || Object.values(row)[0];
});

async function queryRows(queryInterface, sql, replacements = {}) {
  const [rows] = await queryInterface.sequelize.query(sql, { replacements });
  return rows;
}

function safeMetadataToken(value) {
  const token = String(value || '');
  if (!/^[A-Za-z0-9_]+$/.test(token)) {
    throw new Error(`Unsafe MySQL metadata token: ${token}`);
  }
  return token;
}

function buildReconciliationActions(columns) {
  const byName = new Map(columns.map((column) => [column.columnName, column]));
  const actions = [];

  const billRef = byName.get('billRefNumber');
  if (billRef && billRef.columnDefault === null) {
    actions.push({
      description: "Normalize billRefNumber default to ''",
      sql: "ALTER TABLE `MpesaIncomingPayments` ALTER COLUMN `billRefNumber` SET DEFAULT '';",
      verify: async (queryInterface) => {
        const [rows] = await queryInterface.sequelize.query(
          "SELECT COLUMN_DEFAULT AS value FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'MpesaIncomingPayments' AND COLUMN_NAME = 'billRefNumber'"
        );
        if (!rows.length || rows[0].value !== '') throw new Error('billRefNumber default verification failed.');
      }
    });
  }

  const widening = [
    ['firstName', 64],
    ['lastName', 64],
    ['middleName', 64],
    ['transactionTime', 32],
    ['orgAccountBalance', 64]
  ];
  for (const [name, width] of widening) {
    const column = byName.get(name);
    if (!column || Number(column.characterLength) >= width) continue;
    const charset = safeMetadataToken(column.characterSetName);
    const collation = safeMetadataToken(column.collationName);
    actions.push({
      description: `Widen ${name} to VARCHAR(${width})`,
      sql: `ALTER TABLE \`MpesaIncomingPayments\` MODIFY COLUMN \`${name}\` VARCHAR(${width}) CHARACTER SET ${charset} COLLATE ${collation} NULL DEFAULT NULL;`,
      verify: async (queryInterface) => {
        const [rows] = await queryInterface.sequelize.query(
          "SELECT CHARACTER_MAXIMUM_LENGTH AS value FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'MpesaIncomingPayments' AND COLUMN_NAME = :name",
          { replacements: { name } }
        );
        if (!rows.length || Number(rows[0].value) !== width) throw new Error(`${name} width verification failed.`);
      }
    });
  }

  const transactionId = byName.get('transactionId');
  if (transactionId && (Number(transactionId.characterLength) < 64 ||
      String(transactionId.isNullable).toUpperCase() !== 'NO')) {
    const charset = safeMetadataToken(transactionId.characterSetName);
    const collation = safeMetadataToken(transactionId.collationName);
    const targetWidth = Math.max(Number(transactionId.characterLength), 64);
    actions.push({
      description: `Set transactionId to VARCHAR(${targetWidth}) NOT NULL without narrowing`,
      sql: `ALTER TABLE \`MpesaIncomingPayments\` MODIFY COLUMN \`transactionId\` VARCHAR(${targetWidth}) CHARACTER SET ${charset} COLLATE ${collation} NOT NULL;`,
      before: async (queryInterface) => {
        const [nullRows] = await queryInterface.sequelize.query("SELECT COUNT(*) AS count FROM `MpesaIncomingPayments` WHERE transactionId IS NULL");
        const [duplicateRows] = await queryInterface.sequelize.query("SELECT COUNT(*) AS count FROM (SELECT transactionId FROM `MpesaIncomingPayments` GROUP BY transactionId HAVING COUNT(*) > 1) duplicates");
        const [oversizedRows] = await queryInterface.sequelize.query("SELECT COUNT(*) AS count FROM `MpesaIncomingPayments` WHERE CHAR_LENGTH(transactionId) > 64");
        if (Number(nullRows[0]?.count || 0) || Number(duplicateRows[0]?.count || 0) || Number(oversizedRows[0]?.count || 0)) {
          throw new Error('transactionId data invariants changed after preflight; no nullability DDL attempted.');
        }
      },
      verify: async (queryInterface) => {
        const [rows] = await queryInterface.sequelize.query(
          "SELECT CHARACTER_MAXIMUM_LENGTH AS width, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'MpesaIncomingPayments' AND COLUMN_NAME = 'transactionId'"
        );
        if (!rows.length || Number(rows[0].width) !== targetWidth || rows[0].nullable !== 'NO') {
          throw new Error('transactionId width/nullability verification failed.');
        }
      }
    });
  }

  return actions;
}

async function executeControlledReconciliation(queryInterface, actions) {
  if (!actions.length) {
    console.info('[MpesaIncomingPayments reconciliation] No DDL required.');
    return;
  }
  if (String(process.env.MPESA_INCOMING_MIGRATION_MAINTENANCE || '').trim().toLowerCase() !== 'true') {
    throw new Error(
      '[MpesaIncomingPayments reconciliation blocked] Existing-table DDL is required. Quiesce all application writes ' +
      'to MpesaIncomingPayments, account for possible metadata locks/table rebuilds, and set ' +
      'MPESA_INCOMING_MIGRATION_MAINTENANCE=true. Zero DDL was executed.'
    );
  }

  const completed = [];
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    try {
      console.info(`[MpesaIncomingPayments reconciliation ${index + 1}/${actions.length}] ${action.description}`);
      if (action.before) await action.before(queryInterface);
      await queryInterface.sequelize.query(action.sql);
      await action.verify(queryInterface);
      completed.push(action.description);
    } catch (error) {
      const remaining = actions.slice(index).map((item) => item.description);
      throw new Error(
        `[MpesaIncomingPayments reconciliation halted]\nFailed: ${action.description}\nError: ${error.message}\n` +
        `Completed: ${completed.join('; ') || 'none'}\nRemaining: ${remaining.join('; ')}\n` +
        'No automatic rollback attempted; completed DDL is retained for safe re-preflight and resumption.'
      );
    }
  }
}

async function inspectParentTable(queryInterface, tableName, issues) {
  const rows = await queryRows(queryInterface, `
    SELECT t.ENGINE, c.DATA_TYPE, c.COLUMN_TYPE, c.COLUMN_KEY, c.IS_NULLABLE
    FROM information_schema.TABLES t
    LEFT JOIN information_schema.COLUMNS c
      ON c.TABLE_SCHEMA = t.TABLE_SCHEMA
     AND c.TABLE_NAME = t.TABLE_NAME
     AND c.COLUMN_NAME = 'id'
    WHERE t.TABLE_SCHEMA = DATABASE()
      AND t.TABLE_NAME = :tableName
  `, { tableName });

  if (!rows.length) {
    issues.push(`Required parent table ${tableName} does not exist.`);
    return false;
  }
  if (String(rows[0].ENGINE || '').toUpperCase() !== 'INNODB') {
    issues.push(`Parent table ${tableName} must use InnoDB; found ${rows[0].ENGINE || 'unknown'}.`);
  }
  if (String(rows[0].DATA_TYPE || '').toLowerCase() !== 'int' || rows[0].COLUMN_KEY !== 'PRI' || String(rows[0].IS_NULLABLE).toUpperCase() !== 'NO' || String(rows[0].COLUMN_TYPE || '').toLowerCase().includes('unsigned')) {
    issues.push(`Parent table ${tableName}.id must be a non-null signed INT primary key compatible with the Sequelize INTEGER model.`);
  }
  return rows[0];
}

async function validateFreshInstall(queryInterface) {
  const issues = [];
  await inspectParentTable(queryInterface, 'Shops', issues);
  await inspectParentTable(queryInterface, 'Sales', issues);
  if (issues.length) {
    throw new Error(`[MpesaIncomingPayments preflight failed]\n- ${issues.join('\n- ')}`);
  }
}

async function validateExistingInstall(queryInterface) {
  const issues = [];
  const warnings = [];

  const tableRows = await queryRows(queryInterface, `
    SELECT ENGINE, TABLE_COLLATION
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName
  `, { tableName: TABLE_NAME });

  if (!tableRows.length) {
    throw new Error(`[MpesaIncomingPayments preflight failed] Table ${TABLE_NAME} disappeared during inspection.`);
  }
  if (String(tableRows[0].ENGINE || '').toUpperCase() !== 'INNODB') {
    issues.push(`Table must use InnoDB; found ${tableRows[0].ENGINE || 'unknown'}.`);
  }

  const shops = await inspectParentTable(queryInterface, 'Shops', issues);
  const sales = await inspectParentTable(queryInterface, 'Sales', issues);

  const columns = await queryRows(queryInterface, `
    SELECT
      COLUMN_NAME AS columnName,
      DATA_TYPE AS dataType,
      COLUMN_TYPE AS columnType,
      IS_NULLABLE AS isNullable,
      COLUMN_DEFAULT AS columnDefault,
      EXTRA AS extra,
      COLUMN_KEY AS columnKey,
      CHARACTER_MAXIMUM_LENGTH AS characterLength,
      NUMERIC_PRECISION AS numericPrecision,
      NUMERIC_SCALE AS numericScale,
      CHARACTER_SET_NAME AS characterSetName,
      COLLATION_NAME AS collationName
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName
    ORDER BY ORDINAL_POSITION
  `, { tableName: TABLE_NAME });

  const byName = new Map(columns.map((column) => [column.columnName, column]));

  for (const expected of EXPECTED_COLUMNS) {
    const actual = byName.get(expected.name);
    if (!actual) {
      issues.push(`Missing required column ${expected.name}; the migration will not invent or backfill missing financial fields.`);
      continue;
    }

    if (String(actual.dataType).toLowerCase() !== expected.dataType) {
      issues.push(`${expected.name}: expected type ${expected.dataType}, found ${actual.columnType}.`);
      continue;
    }
    if (expected.length !== undefined && Number(actual.characterLength) < expected.length) {
      if (expected.name === 'transactionId' || ['firstName', 'lastName', 'middleName', 'transactionTime', 'orgAccountBalance'].includes(expected.name)) {
        if (actual.characterSetName !== 'utf8mb4' || !actual.collationName) {
          issues.push(`${expected.name}: cannot safely widen without a verified utf8mb4 character set and collation.`);
        }
      } else {
        issues.push(`${expected.name}: expected VARCHAR(${expected.length}) or wider, found ${actual.columnType}.`);
      }
    } else if (expected.length !== undefined && Number(actual.characterLength) > expected.length) {
      warnings.push(`${expected.name} is wider than the model target (${actual.columnType}); it will not be narrowed.`);
    }
    if (expected.precision !== undefined &&
        (Number(actual.numericPrecision) !== expected.precision || Number(actual.numericScale) !== expected.scale)) {
      issues.push(`${expected.name}: expected DECIMAL(${expected.precision},${expected.scale}), found ${actual.columnType}.`);
    }
    if (expected.enumValues && String(actual.columnType).toLowerCase() !== expected.enumValues) {
      issues.push(`${expected.name}: expected ${expected.enumValues}, found ${actual.columnType}.`);
    }
    if (String(actual.isNullable).toUpperCase() !== expected.nullable &&
        !(expected.name === 'transactionId' && String(actual.isNullable).toUpperCase() === 'YES')) {
      issues.push(`${expected.name}: expected nullable=${expected.nullable}, found nullable=${actual.isNullable}.`);
    }
    if (Object.prototype.hasOwnProperty.call(expected, 'defaultValue')) {
      const actualDefault = actual.columnDefault === null ? null : String(actual.columnDefault);
      const expectedDefault = expected.defaultValue === null ? null : String(expected.defaultValue);
      const allowedBillRefDrift = expected.name === 'billRefNumber' && actualDefault === null;
      if (actualDefault !== expectedDefault && !allowedBillRefDrift) {
        issues.push(`${expected.name}: expected default ${JSON.stringify(expected.defaultValue)}, found ${JSON.stringify(actual.columnDefault)}.`);
      }
    }
    if (expected.primaryKey && actual.columnKey !== 'PRI') {
      issues.push(`${expected.name}: expected PRIMARY KEY, found COLUMN_KEY=${actual.columnKey || 'none'}.`);
    }
    if (expected.autoIncrement && !String(actual.extra || '').toLowerCase().includes('auto_increment')) {
      issues.push(`${expected.name}: expected AUTO_INCREMENT, found EXTRA=${actual.extra || 'none'}.`);
    }
    if (['varchar', 'enum'].includes(expected.dataType) && actual.characterSetName !== 'utf8mb4') {
      issues.push(`${expected.name}: expected utf8mb4 character set, found ${actual.characterSetName || 'none'}.`);
    }
    if (['varchar', 'enum'].includes(expected.dataType) && !actual.collationName) {
      issues.push(`${expected.name}: expected a defined utf8mb4 collation.`);
    }
  }

  const expectedTextColumns = EXPECTED_COLUMNS
    .filter((column) => ['varchar', 'enum'].includes(column.dataType))
    .map((column) => byName.get(column.name))
    .filter(Boolean);
  const collations = [...new Set(expectedTextColumns.map((column) => column.collationName))];
  if (collations.length > 1) {
    issues.push(`Text columns use inconsistent collations: ${collations.join(', ')}.`);
  }
  if (collations.length === 1 && tableRows[0].TABLE_COLLATION !== collations[0]) {
    issues.push(`Table collation ${tableRows[0].TABLE_COLLATION || 'unknown'} differs from text-column collation ${collations[0]}.`);
  }

  const countRows = await queryRows(queryInterface,
    `SELECT COUNT(*) AS rowCount FROM \`${TABLE_NAME}\``);
  const rowCount = Number(countRows[0]?.rowCount || 0);

  const indexes = await queryRows(queryInterface, `
    SELECT
      INDEX_NAME AS indexName,
      NON_UNIQUE AS nonUnique,
      SEQ_IN_INDEX AS sequence,
      COLUMN_NAME AS columnName,
      SUB_PART AS subPart,
      INDEX_TYPE AS indexType,
      EXPRESSION AS expression
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName
    ORDER BY INDEX_NAME, SEQ_IN_INDEX
  `, { tableName: TABLE_NAME });

  const indexMap = new Map();
  for (const index of indexes) {
    if (!indexMap.has(index.indexName)) {
      indexMap.set(index.indexName, {
        unique: Number(index.nonUnique) === 0,
        columns: [],
        indexType: String(index.indexType || '').toUpperCase(),
        hasPrefix: false,
        hasExpression: false
      });
    }
    const definition = indexMap.get(index.indexName);
    definition.columns.push(index.columnName);
    definition.hasPrefix = definition.hasPrefix || (index.subPart !== null && index.subPart !== undefined);
    definition.hasExpression = definition.hasExpression || Boolean(index.expression);
  }
  const indexDefinitions = [...indexMap.entries()].map(([name, value]) => ({ name, ...value }));

  const uniqueTransactionIndexes = indexDefinitions.filter((index) =>
    index.unique && index.indexType === 'BTREE' && index.columns.length === 1 && index.columns[0] === 'transactionId' && !index.hasPrefix && !index.hasExpression
  );
  if (!uniqueTransactionIndexes.length) {
    issues.push('Missing a single-column UNIQUE index on transactionId.');
  } else if (uniqueTransactionIndexes.length > 1) {
    warnings.push(`Redundant equivalent UNIQUE transactionId indexes detected: ${uniqueTransactionIndexes.map((index) => index.name).join(', ')}. They are preserved and will not be modified.`);
  }

  const hasCompositeLookupIndex = indexDefinitions.some((index) =>
    !index.unique && index.indexType === 'BTREE' &&
    index.columns.length === 3 &&
    index.columns[0] === 'shopId' &&
    index.columns[1] === 'status' &&
    index.columns[2] === 'createdAt' && !index.hasPrefix && !index.hasExpression
  );
  if (!hasCompositeLookupIndex) {
    issues.push('Missing non-unique composite index (shopId, status, createdAt).');
  }

  const hasSaleLookupIndex = indexDefinitions.some((index) =>
    index.indexType === 'BTREE' && index.columns[0] === 'claimedBySaleId' && !index.hasPrefix && !index.hasExpression
  );
  if (!hasSaleLookupIndex) {
    issues.push('Missing an index beginning with claimedBySaleId to support the declared Sales reference.');
  }

  if (shops && byName.has('shopId') && String(byName.get('shopId').columnType).toLowerCase() !== String(shops.COLUMN_TYPE).toLowerCase()) {
    issues.push(`shopId type ${byName.get('shopId').columnType} does not match Shops.id ${shops.COLUMN_TYPE}.`);
  }
  if (sales && byName.has('claimedBySaleId') && String(byName.get('claimedBySaleId').columnType).toLowerCase() !== String(sales.COLUMN_TYPE).toLowerCase()) {
    issues.push(`claimedBySaleId type ${byName.get('claimedBySaleId').columnType} does not match Sales.id ${sales.COLUMN_TYPE}.`);
  }

  const foreignKeys = await queryRows(queryInterface, `
    SELECT
      k.CONSTRAINT_NAME AS constraintName,
      k.COLUMN_NAME AS columnName,
      k.REFERENCED_TABLE_NAME AS referencedTable,
      k.REFERENCED_COLUMN_NAME AS referencedColumn,
      r.UPDATE_RULE AS updateRule,
      r.DELETE_RULE AS deleteRule
    FROM information_schema.KEY_COLUMN_USAGE k
    JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
     AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
     AND r.TABLE_NAME = k.TABLE_NAME
    WHERE k.TABLE_SCHEMA = DATABASE()
      AND k.TABLE_NAME = :tableName
      AND k.REFERENCED_TABLE_NAME IS NOT NULL
  `, { tableName: TABLE_NAME });

  const expectedForeignKeys = [
    { column: 'shopId', table: 'Shops', update: 'CASCADE', delete: 'NO ACTION' },
    { column: 'claimedBySaleId', table: 'Sales', update: 'NO ACTION', delete: 'NO ACTION' }
  ];
  for (const expected of expectedForeignKeys) {
    const matches = foreignKeys.filter((fk) => fk.columnName === expected.column);
    if (!matches.length) {
      issues.push(`Missing foreign key ${expected.column} -> ${expected.table}.id.`);
      continue;
    }
    const exact = matches.filter((fk) =>
      fk.referencedTable === expected.table &&
      fk.referencedColumn === 'id' &&
      normalizeRule(fk.updateRule) === expected.update &&
      normalizeRule(fk.deleteRule) === expected.delete
    );
    if (matches.length !== 1 || exact.length !== 1) {
      issues.push(`${expected.column}: expected exactly one foreign key with target ${expected.table}.id and actions ${expected.update}/${expected.delete}.`);
    }
  }

  if (byName.has('transactionId') && byName.has('shopId') && byName.has('claimedBySaleId') && shops && sales) {
    const [nullRows, duplicateRows, oversizedRows] = await Promise.all([
      queryRows(queryInterface, `SELECT COUNT(*) AS count FROM \`${TABLE_NAME}\` WHERE transactionId IS NULL`),
      queryRows(queryInterface, `SELECT COUNT(*) AS count FROM (SELECT transactionId FROM \`${TABLE_NAME}\` GROUP BY transactionId HAVING COUNT(*) > 1) duplicates`),
      queryRows(queryInterface, `SELECT COUNT(*) AS count FROM \`${TABLE_NAME}\` WHERE CHAR_LENGTH(transactionId) > 64`)
    ]);
    if (Number(nullRows[0]?.count || 0)) issues.push(`Found ${nullRows[0].count} row(s) with NULL transactionId.`);
    if (Number(duplicateRows[0]?.count || 0)) issues.push(`Found ${duplicateRows[0].count} duplicate transactionId value(s).`);
    if (Number(oversizedRows[0]?.count || 0)) issues.push(`Found ${oversizedRows[0].count} transactionId value(s) longer than 64 characters.`);
  }

  if (byName.has('shopId') && shops) {
    const orphanRows = await queryRows(queryInterface, `
      SELECT COUNT(*) AS count
      FROM \`${TABLE_NAME}\` mip
      LEFT JOIN Shops s ON s.id = mip.shopId
      WHERE mip.shopId IS NOT NULL AND s.id IS NULL
    `);
    if (Number(orphanRows[0]?.count || 0)) issues.push(`Found ${orphanRows[0].count} orphaned shopId reference(s).`);
  }

  if (byName.has('claimedBySaleId') && sales) {
    const orphanRows = await queryRows(queryInterface, `
      SELECT COUNT(*) AS count
      FROM \`${TABLE_NAME}\` mip
      LEFT JOIN Sales s ON s.id = mip.claimedBySaleId
      WHERE mip.claimedBySaleId IS NOT NULL AND s.id IS NULL
    `);
    if (Number(orphanRows[0]?.count || 0)) issues.push(`Found ${orphanRows[0].count} orphaned claimedBySaleId reference(s).`);
  }

  if (rowCount > 0) {
    for (const required of EXPECTED_COLUMNS.filter((column) => column.nullable === 'NO')) {
      if (!byName.has(required.name)) {
        issues.push(`Populated table is missing required column ${required.name}; no automatic backfill is permitted.`);
      }
    }
  }

  for (const warning of warnings) {
    console.warn(`[MpesaIncomingPayments preflight warning] ${warning}`);
  }

  if (issues.length) {
    throw new Error(
      `[MpesaIncomingPayments preflight failed; no DDL was executed]\n- ${issues.join('\n- ')}`
    );
  }

  const actions = buildReconciliationActions(columns);
  console.info(`[MpesaIncomingPayments preflight] Existing schema validated (${rowCount} rows); ${actions.length} safe reconciliation operation(s) planned.`);
  return { rowCount, actions, columns };
}

async function createFreshTable(queryInterface) {
  await queryInterface.sequelize.query(`
    CREATE TABLE \`${TABLE_NAME}\` (
      id INT NOT NULL AUTO_INCREMENT,
      transactionId VARCHAR(64) NOT NULL,
      amount DECIMAL(10,2) NOT NULL,
      msisdn VARCHAR(32) NULL,
      billRefNumber VARCHAR(128) NULL DEFAULT '',
      firstName VARCHAR(64) NULL,
      lastName VARCHAR(64) NULL,
      middleName VARCHAR(64) NULL,
      transactionTime VARCHAR(32) NULL,
      orgAccountBalance VARCHAR(64) NULL,
      status ENUM('unclaimed','claimed') NOT NULL DEFAULT 'unclaimed',
      shopId INT NULL,
      claimedBySaleId INT NULL,
      rawPayload JSON NULL,
      createdAt DATETIME NOT NULL,
      updatedAt DATETIME NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_mpesa_incoming_transaction_id (transactionId),
      KEY idx_mpesa_incoming_shop_status_created (shopId, status, createdAt),
      KEY idx_mpesa_incoming_claimed_sale (claimedBySaleId),
      CONSTRAINT fk_mpesa_incoming_shop
        FOREIGN KEY (shopId) REFERENCES Shops(id)
        ON UPDATE CASCADE ON DELETE NO ACTION,
      CONSTRAINT fk_mpesa_incoming_sale
        FOREIGN KEY (claimedBySaleId) REFERENCES Sales(id)
        ON UPDATE NO ACTION ON DELETE NO ACTION
    ) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4
  `);
}

module.exports = {
  up: async (queryInterface) => {
    const tables = normalizeTableNames(await queryInterface.showAllTables());
    const exists = tables.some((name) => String(name).toLowerCase() === TABLE_NAME.toLowerCase());

    if (!exists) {
      await validateFreshInstall(queryInterface);
      // One CREATE TABLE statement creates the table, both indexes and both FKs.
      // This avoids a partially-created table if a later addIndex call fails.
      await createFreshTable(queryInterface);
      const freshPlan = await validateExistingInstall(queryInterface);
      if (freshPlan.actions.length) {
        throw new Error(`[MpesaIncomingPayments migration] Fresh schema verification found ${freshPlan.actions.length} unresolved reconciliation operation(s).`);
      }
      console.info('[MpesaIncomingPayments migration] Fresh table created and verified.');
      return;
    }

    // Stage A completes all schema and data checks before any DDL is attempted.
    const plan = await validateExistingInstall(queryInterface);
    // Stage B executes only prevalidated operations, one at a time, with post-step verification.
    await executeControlledReconciliation(queryInterface, plan.actions);
    // Re-run the complete read-only preflight to prove the final schema is compliant.
    const finalPlan = await validateExistingInstall(queryInterface);
    if (finalPlan.actions.length) {
      throw new Error(`[MpesaIncomingPayments migration] Reconciliation incomplete; ${finalPlan.actions.length} operation(s) remain.`);
    }
  },

  down: async () => {
    console.warn(
      '[MpesaIncomingPayments migration rollback: forward-only] ' +
      'The financial table, its schema and all receipt records are preserved. ' +
      'Sequelize may remove this migration entry from SequelizeMeta; a later up() ' +
      'will validate the retained physical schema before re-registering it.'
    );
  }
};

Object.defineProperty(module.exports, '__testables', {
  enumerable: false,
  value: {
    normalizeRule,
    buildReconciliationActions,
    executeControlledReconciliation,
    validateExistingInstall,
    createFreshTable
  }
});
