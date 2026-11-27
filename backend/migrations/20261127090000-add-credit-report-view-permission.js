'use strict';

/**
 * Migration: Add credit.report.view permission and backfill admin/manager role mappings.
 * Preserves least-privilege separation by NOT granting portfolio receivables reports
 * to cashier or employee roles.
 *
 * Idempotent and reversible.
 */

module.exports = {
  async up(queryInterface) {
    const now = new Date();
    const permissionName = 'credit.report.view';
    const description = 'View Portfolio-Wide Customer Receivables Overview and Ageing Reports';

    const [existing] = await queryInterface.sequelize.query(
      'SELECT id FROM `Permissions` WHERE `name` = ? LIMIT 1',
      { replacements: [permissionName] }
    );

    let permissionId;
    if (existing.length === 0) {
      await queryInterface.sequelize.query(
        'INSERT INTO `Permissions` (`name`, `description`, `createdAt`, `updatedAt`) VALUES (?, ?, ?, ?)',
        { replacements: [permissionName, description, now, now] }
      );
      const [inserted] = await queryInterface.sequelize.query(
        'SELECT id FROM `Permissions` WHERE `name` = ? LIMIT 1',
        { replacements: [permissionName] }
      );
      permissionId = inserted[0].id;
    } else {
      permissionId = existing[0].id;
    }

    const [seededOrgs] = await queryInterface.sequelize.query(
      'SELECT DISTINCT rp.`organizationId` FROM `RolePermissions` rp INNER JOIN `Organizations` o ON rp.`organizationId` = o.`id` WHERE rp.`organizationId` IS NOT NULL'
    );

    for (const org of seededOrgs) {
      const orgId = org.organizationId;
      for (const role of ['admin', 'manager']) {
        const [exists] = await queryInterface.sequelize.query(
          'SELECT id FROM `RolePermissions` WHERE `organizationId` = ? AND `role` = ? AND `permissionId` = ? LIMIT 1',
          { replacements: [orgId, role, permissionId] }
        );
        if (exists.length === 0) {
          await queryInterface.sequelize.query(
            'INSERT INTO `RolePermissions` (`organizationId`, `role`, `permissionId`, `createdAt`, `updatedAt`) VALUES (?, ?, ?, ?, ?)',
            { replacements: [orgId, role, permissionId, now, now] }
          );
        }
      }
    }
  },

  async down(queryInterface) {
    const [perms] = await queryInterface.sequelize.query(
      'SELECT id FROM `Permissions` WHERE `name` = ? LIMIT 1',
      { replacements: ['credit.report.view'] }
    );

    if (perms.length > 0) {
      const permissionId = perms[0].id;
      await queryInterface.sequelize.query(
        'DELETE FROM `RolePermissions` WHERE `permissionId` = ?',
        { replacements: [permissionId] }
      );
      await queryInterface.sequelize.query(
        'DELETE FROM `Permissions` WHERE `id` = ?',
        { replacements: [permissionId] }
      );
    }
  }
};
