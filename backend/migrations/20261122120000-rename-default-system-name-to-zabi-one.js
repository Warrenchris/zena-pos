'use strict';

/* global module, console */

/**
 * Migration: Exact-match update of default systemName in SystemSettings
 * 'Zana POS System' -> 'Zabi One System'
 *
 * Rules:
 * - Table existence guard included (skip with log line if table does not exist).
 * - Scoped strictly to exact match 'Zana POS System'.
 * - Custom merchant store names are never modified.
 * - Idempotent (safe to re-run).
 * - Preserves updatedAt = NOW().
 * - Full logging of affected row counts.
 * - Reversible down() implementation.
 */

module.exports = {
  async up(queryInterface) {
    // 1. Guard: Check if SystemSettings table exists
    const [tables] = await queryInterface.sequelize.query(
      "SHOW TABLES LIKE 'SystemSettings';"
    );
    if (!tables || tables.length === 0) {
      console.log("[Migration] Table 'SystemSettings' does not exist. Skipping migration.");
      return;
    }

    // 2. Count current exact matches
    const [beforeRows] = await queryInterface.sequelize.query(
      "SELECT COUNT(*) AS cnt FROM `SystemSettings` WHERE `systemName` = 'Zana POS System';"
    );
    const countBefore = beforeRows[0]?.cnt || 0;
    console.log(`[Migration] Found ${countBefore} SystemSettings rows with exact 'Zana POS System'.`);

    if (countBefore === 0) {
      console.log("[Migration] No matching rows to update. Skipping.");
      return;
    }

    // 3. Perform exact-match update
    const [result, metadata] = await queryInterface.sequelize.query(
      "UPDATE `SystemSettings` SET `systemName` = 'Zabi One System', `updatedAt` = NOW() WHERE `systemName` = 'Zana POS System';"
    );

    const affected = (metadata && typeof metadata.affectedRows === 'number')
      ? metadata.affectedRows
      : (result && typeof result.affectedRows === 'number')
        ? result.affectedRows
        : countBefore;

    console.log(`[Migration] Successfully updated ${affected} rows to 'Zabi One System'.`);
  },

  async down(queryInterface) {
    // 1. Guard: Check if SystemSettings table exists
    const [tables] = await queryInterface.sequelize.query(
      "SHOW TABLES LIKE 'SystemSettings';"
    );
    if (!tables || tables.length === 0) {
      console.log("[Migration Revert] Table 'SystemSettings' does not exist. Skipping revert.");
      return;
    }

    // 2. Count current exact matches
    const [beforeRows] = await queryInterface.sequelize.query(
      "SELECT COUNT(*) AS cnt FROM `SystemSettings` WHERE `systemName` = 'Zabi One System';"
    );
    const countBefore = beforeRows[0]?.cnt || 0;
    console.log(`[Migration Revert] Found ${countBefore} SystemSettings rows with exact 'Zabi One System'.`);

    if (countBefore === 0) {
      console.log("[Migration Revert] No matching rows to revert. Skipping.");
      return;
    }

    // 3. Revert exact-match 'Zabi One System' back to 'Zana POS System'
    const [result, metadata] = await queryInterface.sequelize.query(
      "UPDATE `SystemSettings` SET `systemName` = 'Zana POS System', `updatedAt` = NOW() WHERE `systemName` = 'Zabi One System';"
    );

    const affected = (metadata && typeof metadata.affectedRows === 'number')
      ? metadata.affectedRows
      : (result && typeof result.affectedRows === 'number')
        ? result.affectedRows
        : countBefore;

    console.log(`[Migration Revert] Successfully reverted ${affected} rows to 'Zana POS System'.`);
  }
};
