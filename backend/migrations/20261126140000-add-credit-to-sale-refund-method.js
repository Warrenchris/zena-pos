'use strict';

/**
 * Migration: Add 'credit' to SaleRefunds.refundMethod ENUM (Phase 1 D1).
 *
 * Guarantees:
 * - Reads current nullability, default value, charset and collation from
 *   information_schema.COLUMNS and preserves nullability and default exactly
 *   (never assumes DEFAULT 'cash').
 * - Adds ONLY 'credit' (no 'split').
 * - down() strictly refuses (throws a clear error) if any SaleRefunds row uses
 *   refundMethod = 'credit', never rewriting historical refund records.
 */

const BASE_VALUES = ['cash', 'card', 'mobile_money', 'store_credit'];
const TARGET_VALUES = ['cash', 'card', 'mobile_money', 'store_credit', 'credit'];

function assertSafeIdentifier(value, label) {
  const str = String(value || '');
  if (!/^[A-Za-z0-9_]+$/.test(str)) {
    throw new Error(`Unsafe MySQL metadata ${label}: '${str}'`);
  }
  return str;
}

async function inspectRefundMethodColumn(queryInterface) {
  const [rows] = await queryInterface.sequelize.query(
    `SELECT
       COLUMN_TYPE AS columnType,
       IS_NULLABLE AS isNullable,
       COLUMN_DEFAULT AS columnDefault,
       CHARACTER_SET_NAME AS characterSetName,
       COLLATION_NAME AS collationName
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'SaleRefunds'
       AND COLUMN_NAME = 'refundMethod'`
  );

  if (!rows || rows.length !== 1) {
    throw new Error('SaleRefunds.refundMethod column was not found in current schema.');
  }

  return rows[0];
}

function buildModifyColumnSql(enumValues, colMeta) {
  const enumSql = enumValues.map((v) => `'${v}'`).join(',');
  const charsetClause = colMeta.characterSetName
    ? ` CHARACTER SET ${assertSafeIdentifier(colMeta.characterSetName, 'character set')}`
    : '';
  const collateClause = colMeta.collationName
    ? ` COLLATE ${assertSafeIdentifier(colMeta.collationName, 'collation')}`
    : '';
  const isNullable = String(colMeta.isNullable || '').toUpperCase() === 'YES';
  const nullabilitySql = isNullable ? 'NULL' : 'NOT NULL';

  let defaultSql = '';
  if (colMeta.columnDefault !== null && colMeta.columnDefault !== undefined) {
    const defVal = String(colMeta.columnDefault);
    if (!enumValues.includes(defVal)) {
      throw new Error(
        `SaleRefunds.refundMethod has default '${defVal}' which is not permitted in target ENUM (${enumValues.join(', ')}).`
      );
    }
    defaultSql = ` DEFAULT '${defVal}'`;
  } else if (isNullable) {
    defaultSql = ' DEFAULT NULL';
  }

  return `ALTER TABLE \`SaleRefunds\` MODIFY COLUMN \`refundMethod\` ENUM(${enumSql})${charsetClause}${collateClause} ${nullabilitySql}${defaultSql};`;
}

module.exports = {
  async up(queryInterface) {
    const beforeMeta = await inspectRefundMethodColumn(queryInterface);
    const expectedType = `enum(${TARGET_VALUES.map((v) => `'${v}'`).join(',')})`;

    if (String(beforeMeta.columnType || '').toLowerCase() === expectedType) {
      return;
    }

    const sql = buildModifyColumnSql(TARGET_VALUES, beforeMeta);
    await queryInterface.sequelize.query(sql);

    const afterMeta = await inspectRefundMethodColumn(queryInterface);
    if (
      String(afterMeta.columnType || '').toLowerCase() !== expectedType ||
      String(afterMeta.isNullable) !== String(beforeMeta.isNullable) ||
      afterMeta.columnDefault !== beforeMeta.columnDefault
    ) {
      throw new Error('Post-migration verification of SaleRefunds.refundMethod failed.');
    }
  },

  async down(queryInterface) {
    const [usageRows] = await queryInterface.sequelize.query(
      "SELECT COUNT(*) AS count FROM `SaleRefunds` WHERE `refundMethod` = 'credit'"
    );
    const creditRowCount = Number(usageRows?.[0]?.count || 0);
    if (creditRowCount > 0) {
      throw new Error(
        `Cannot revert SaleRefunds.refundMethod migration: ${creditRowCount} row(s) currently use refundMethod='credit'. Historical refund records must never be rewritten.`
      );
    }

    const beforeMeta = await inspectRefundMethodColumn(queryInterface);
    const baseType = `enum(${BASE_VALUES.map((v) => `'${v}'`).join(',')})`;

    if (String(beforeMeta.columnType || '').toLowerCase() === baseType) {
      return;
    }

    const sql = buildModifyColumnSql(BASE_VALUES, beforeMeta);
    await queryInterface.sequelize.query(sql);

    const afterMeta = await inspectRefundMethodColumn(queryInterface);
    if (
      String(afterMeta.columnType || '').toLowerCase() !== baseType ||
      String(afterMeta.isNullable) !== String(beforeMeta.isNullable) ||
      afterMeta.columnDefault !== beforeMeta.columnDefault
    ) {
      throw new Error('Post-rollback verification of SaleRefunds.refundMethod failed.');
    }
  }
};
