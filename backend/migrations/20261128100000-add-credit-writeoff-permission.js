'use strict';

/**
 * Migration: Ensure `credit.writeoff` permission exists and backfill ONLY the
 * `admin` role for already-seeded organizations (managers remain opt-in).
 *
 * Idempotent and reversible (down removes only credit.writeoff RolePermissions).
 */

const WRITEOFF_PERMISSION = {
  name: 'credit.writeoff',
  description: 'Write Off Bad Debt on Customer Credit Accounts'
};

module.exports = {
  async up(queryInterface) {
    const now = new Date();

    const [existing] = await queryInterface.sequelize.query(
      'SELECT id FROM `Permissions` WHERE `name` = ? LIMIT 1',
      { replacements: [WRITEOFF_PERMISSION.name] }
    );

    let permissionId;
    if (existing.length === 0) {
      await queryInterface.sequelize.query(
        'INSERT INTO `Permissions` (`name`, `description`, `createdAt`, `updatedAt`) VALUES (?, ?, ?, ?)',
        { replacements: [WRITEOFF_PERMISSION.name, WRITEOFF_PERMISSION.description, now, now] }
      );
      const [created] = await queryInterface.sequelize.query(
        'SELECT id FROM `Permissions` WHERE `name` = ? LIMIT 1',
        { replacements: [WRITEOFF_PERMISSION.name] }
      );
      permissionId = created[0]?.id;
    } else {
      permissionId = existing[0].id;
    }

    if (!permissionId) return;

    // Backfill only organizations that already have RolePermissions rows (orgs with 0 rows use lazy seeder).
    // Only 'admin' gets credit.writeoff by default; 'manager' is opt-in and 'cashier' is excluded.
    const [seededOrgs] = await queryInterface.sequelize.query(
      'SELECT DISTINCT rp.`organizationId` FROM `RolePermissions` rp INNER JOIN `Organizations` o ON rp.`organizationId` = o.`id` WHERE rp.`organizationId` IS NOT NULL'
    );

    for (const org of seededOrgs) {
      const orgId = org.organizationId;
      const [exists] = await queryInterface.sequelize.query(
        'SELECT id FROM `RolePermissions` WHERE `organizationId` = ? AND `role` = ? AND `permissionId` = ? LIMIT 1',
        { replacements: [orgId, 'admin', permissionId] }
      );
      if (exists.length === 0) {
        await queryInterface.sequelize.query(
          'INSERT INTO `RolePermissions` (`organizationId`, `role`, `permissionId`, `createdAt`, `updatedAt`) VALUES (?, ?, ?, ?, ?)',
          { replacements: [orgId, 'admin', permissionId, now, now] }
        );
      }
    }
  },

  async down(queryInterface) {
    const [perms] = await queryInterface.sequelize.query(
      'SELECT id FROM `Permissions` WHERE `name` = ? LIMIT 1',
      { replacements: [WRITEOFF_PERMISSION.name] }
    );
    const permId = perms[0]?.id;
    if (permId) {
      await queryInterface.sequelize.query(
        'DELETE FROM `RolePermissions` WHERE `permissionId` = ?',
        { replacements: [permId] }
      );
    }
  }
};
