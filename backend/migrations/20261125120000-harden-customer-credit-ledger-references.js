/* global module */
'use strict';

/**
 * Harden customer credit ledger references.
 *
 * Financial and tenant references must never be nulled or rewritten by parent
 * row deletion/key updates. Actor IDs are retained as immutable historical
 * identifiers without a live FK, so staff/user deletion cannot rewrite audit
 * history.
 */
const TABLE = 'CustomerCreditLedgerEntries';

const REFERENCES = [
  { column: 'organizationId', table: 'Organizations', key: 'id', onDelete: 'RESTRICT', onUpdate: 'RESTRICT' },
  { column: 'shopId', table: 'Shops', key: 'id', onDelete: 'RESTRICT', onUpdate: 'RESTRICT' },
  { column: 'creditAccountId', table: 'CustomerCreditAccounts', key: 'id', onDelete: 'RESTRICT', onUpdate: 'RESTRICT' },
  { column: 'customerId', table: 'Customers', key: 'id', onDelete: 'RESTRICT', onUpdate: 'RESTRICT' },
  { column: 'saleId', table: 'Sales', key: 'id', onDelete: 'RESTRICT', onUpdate: 'RESTRICT' },
  { column: 'paymentId', table: 'CustomerCreditPayments', key: 'id', onDelete: 'RESTRICT', onUpdate: 'RESTRICT' }
];

const ACTOR_REFERENCES = [
  { column: 'recordedByUserId', table: 'Users', key: 'id' },
  { column: 'recordedByEmployeeId', table: 'Employees', key: 'id' }
];

const quoteIdentifier = (value) => String.fromCharCode(96) + String(value).replaceAll(String.fromCharCode(96), String.fromCharCode(96, 96)) + String.fromCharCode(96);

async function getForeignKeys(queryInterface) {
  const [rows] = await queryInterface.sequelize.query(
    `SELECT CONSTRAINT_NAME AS constraintName, COLUMN_NAME AS columnName
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE CONSTRAINT_SCHEMA = DATABASE()
        AND TABLE_NAME = :tableName
        AND REFERENCED_TABLE_NAME IS NOT NULL`,
    { replacements: { tableName: TABLE } }
  );
  return rows;
}

async function dropLedgerForeignKeys(queryInterface) {
  const constraints = await getForeignKeys(queryInterface);
  for (const constraint of constraints) {
    await queryInterface.sequelize.query(
      `ALTER TABLE ${quoteIdentifier(TABLE)} DROP FOREIGN KEY ${quoteIdentifier(constraint.constraintName)}`
    );
  }
}

async function addForeignKey(queryInterface, reference, suffix, actions) {
  const name = `fk_credit_ledger_${reference.column}_${suffix}`;
  await queryInterface.sequelize.query(
    `ALTER TABLE ${quoteIdentifier(TABLE)}
       ADD CONSTRAINT ${quoteIdentifier(name)}
       FOREIGN KEY (${quoteIdentifier(reference.column)})
       REFERENCES ${quoteIdentifier(reference.table)} (${quoteIdentifier(reference.key)})
       ON UPDATE ${actions.onUpdate}
       ON DELETE ${actions.onDelete}`
  );
}

async function assertNoOrphanActorReferences(queryInterface) {
  for (const reference of ACTOR_REFERENCES) {
    const [rows] = await queryInterface.sequelize.query(
      `SELECT COUNT(*) AS orphanCount
         FROM ${quoteIdentifier(TABLE)} ledger
         LEFT JOIN ${quoteIdentifier(reference.table)} actor
           ON actor.${quoteIdentifier(reference.key)} = ledger.${quoteIdentifier(reference.column)}
        WHERE ledger.${quoteIdentifier(reference.column)} IS NOT NULL
          AND actor.${quoteIdentifier(reference.key)} IS NULL`
    );
    if (Number(rows[0]?.orphanCount || 0) > 0) {
      throw new Error(
        `Cannot restore ${reference.column} foreign key: ${rows[0].orphanCount} historical actor reference(s) no longer exist.`
      );
    }
  }
}

module.exports = {
  up: async (queryInterface) => {
    await dropLedgerForeignKeys(queryInterface);

    for (const reference of REFERENCES) {
      await addForeignKey(queryInterface, reference, 'immutable', {
        onDelete: 'RESTRICT',
        onUpdate: 'RESTRICT'
      });
    }
    // Actor columns deliberately remain plain nullable identifiers. A user or
    // employee deletion must not change an already-recorded ledger entry.
  },

  down: async (queryInterface) => {
    await assertNoOrphanActorReferences(queryInterface);
    await dropLedgerForeignKeys(queryInterface);

    for (const reference of REFERENCES) {
      const isSaleOrPayment = ['saleId', 'paymentId'].includes(reference.column);
      await addForeignKey(queryInterface, reference, 'legacy', {
        onDelete: isSaleOrPayment ? 'SET NULL' : 'RESTRICT',
        onUpdate: 'CASCADE'
      });
    }

    for (const reference of ACTOR_REFERENCES) {
      await addForeignKey(queryInterface, reference, 'legacy', {
        onDelete: 'SET NULL',
        onUpdate: 'CASCADE'
      });
    }
  }
};
