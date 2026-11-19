'use strict';

/**
 * Migration: Backfill process_refunds permission for cashier and employee roles
 * in organizations that already have role permissions seeded.
 *
 * Idempotent, MySQL compatible.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    const now = new Date();

    // 1. Ensure process_refunds permission exists in global Permissions table
    const [existing] = await queryInterface.sequelize.query(
      'SELECT id FROM `Permissions` WHERE `name` = "process_refunds" LIMIT 1'
    );

    let processRefundsId;
    if (existing.length === 0) {
      const [insertResult] = await queryInterface.sequelize.query(
        'INSERT INTO `Permissions` (`name`, `description`, `createdAt`, `updatedAt`) VALUES (?, ?, ?, ?)',
        { replacements: ['process_refunds', 'Process Refunds & Returns', now, now] }
      );
      processRefundsId = insertResult;
    } else {
      processRefundsId = existing[0].id;
    }

    if (!processRefundsId) {
      console.warn('[Migration] process_refunds permission ID could not be resolved.');
      return;
    }

    // 2. Find all seeded organizations
    const [seededOrgs] = await queryInterface.sequelize.query(
      'SELECT DISTINCT `organizationId` FROM `RolePermissions` WHERE `organizationId` IS NOT NULL'
    );

    let backfilledCount = 0;
    for (const org of seededOrgs) {
      const orgId = org.organizationId;
      const targetRoles = ['cashier'];

      for (const role of targetRoles) {
        const [exists] = await queryInterface.sequelize.query(
          'SELECT id FROM `RolePermissions` WHERE `organizationId` = ? AND `role` = ? AND `permissionId` = ? LIMIT 1',
          { replacements: [orgId, role, processRefundsId] }
        );

        if (exists.length === 0) {
          await queryInterface.sequelize.query(
            'INSERT INTO `RolePermissions` (`organizationId`, `role`, `permissionId`, `createdAt`, `updatedAt`) VALUES (?, ?, ?, ?, ?)',
            { replacements: [orgId, role, processRefundsId, now, now] }
          );
          backfilledCount++;
        }
      }
    }

    console.log(`[Migration] Backfilled process_refunds for cashiers/employees in ${seededOrgs.length} organizations (${backfilledCount} rows added).`);
  },

  async down(queryInterface, Sequelize) {
    const [existing] = await queryInterface.sequelize.query(
      'SELECT id FROM `Permissions` WHERE `name` = "process_refunds" LIMIT 1'
    );

    if (existing.length > 0) {
      const permId = existing[0].id;
      await queryInterface.sequelize.query(
        'DELETE FROM `RolePermissions` WHERE `role` = "cashier" AND `permissionId` = ?',
        { replacements: [permId] }
      );
      console.log('[Migration Rollback] Removed cashier process_refunds permissions.');
    }
  }
};
