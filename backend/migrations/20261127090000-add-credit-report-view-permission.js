'use strict';

/**
 * Migration: Ensure all 6 customer credit permissions exist and backfill default
 * credit role mappings for already-seeded organizations without re-granting any
 * previously revoked non-credit permissions.
 *
 * Role mappings per DEFAULT_PERMISSIONS / rolePermissionSeeder:
 * - admin:   credit.view, credit.report.view, credit.limit.manage, credit.sale,
 *            credit.repayment.collect, credit.payment.allocate
 * - manager: credit.view, credit.report.view, credit.limit.manage, credit.sale,
 *            credit.repayment.collect, credit.payment.allocate
 * - cashier: credit.view
 *
 * Idempotent and reversible (down removes only credit.* RolePermissions mappings).
 */

const CREDIT_PERMISSIONS = [
  { name: 'credit.view', description: 'View Customer Credit Accounts & Receivables' },
  { name: 'credit.report.view', description: 'View Portfolio-Wide Customer Receivables Overview and Ageing Reports' },
  { name: 'credit.limit.manage', description: 'Manage Customer Credit Limits & Status' },
  { name: 'credit.sale', description: 'Authorize & Issue Customer Credit Sales' },
  { name: 'credit.repayment.collect', description: 'Collect Cash and Verified M-Pesa Repayments Against Customer Credit Accounts' },
  { name: 'credit.payment.allocate', description: 'Allocate Customer Credit Repayments to Outstanding Invoices' }
];

const MANAGER_CREDIT_PERMS = [
  'credit.view',
  'credit.report.view',
  'credit.limit.manage',
  'credit.sale',
  'credit.repayment.collect',
  'credit.payment.allocate'
];

const CASHIER_CREDIT_PERMS = ['credit.view'];

module.exports = {
  async up(queryInterface) {
    const now = new Date();

    // 1. Ensure all 6 credit.* permissions exist globally
    for (const p of CREDIT_PERMISSIONS) {
      const [existing] = await queryInterface.sequelize.query(
        'SELECT id FROM `Permissions` WHERE `name` = ? LIMIT 1',
        { replacements: [p.name] }
      );
      if (existing.length === 0) {
        await queryInterface.sequelize.query(
          'INSERT INTO `Permissions` (`name`, `description`, `createdAt`, `updatedAt`) VALUES (?, ?, ?, ?)',
          { replacements: [p.name, p.description, now, now] }
        );
      }
    }

    // 2. Fetch permission IDs for all 6 credit.* permissions
    const permNames = CREDIT_PERMISSIONS.map((p) => p.name);
    const [perms] = await queryInterface.sequelize.query(
      `SELECT id, name FROM \`Permissions\` WHERE \`name\` IN (${permNames.map(() => '?').join(',')})`,
      { replacements: permNames }
    );
    const permMap = {};
    for (const row of perms) {
      permMap[row.name] = row.id;
    }

    // 3. Backfill only organizations that already have RolePermissions rows (orgs with 0 rows use lazy seeder)
    const [seededOrgs] = await queryInterface.sequelize.query(
      'SELECT DISTINCT rp.`organizationId` FROM `RolePermissions` rp INNER JOIN `Organizations` o ON rp.`organizationId` = o.`id` WHERE rp.`organizationId` IS NOT NULL'
    );

    for (const org of seededOrgs) {
      const orgId = org.organizationId;
      const targets = [
        ...permNames.map((name) => ({ role: 'admin', permId: permMap[name] })),
        ...MANAGER_CREDIT_PERMS.map((name) => ({ role: 'manager', permId: permMap[name] })),
        ...CASHIER_CREDIT_PERMS.map((name) => ({ role: 'cashier', permId: permMap[name] }))
      ];

      for (const t of targets) {
        if (!t.permId) continue;
        const [exists] = await queryInterface.sequelize.query(
          'SELECT id FROM `RolePermissions` WHERE `organizationId` = ? AND `role` = ? AND `permissionId` = ? LIMIT 1',
          { replacements: [orgId, t.role, t.permId] }
        );
        if (exists.length === 0) {
          await queryInterface.sequelize.query(
            'INSERT INTO `RolePermissions` (`organizationId`, `role`, `permissionId`, `createdAt`, `updatedAt`) VALUES (?, ?, ?, ?, ?)',
            { replacements: [orgId, t.role, t.permId, now, now] }
          );
        }
      }
    }
  },

  async down(queryInterface) {
    const permNames = CREDIT_PERMISSIONS.map((p) => p.name);
    const [perms] = await queryInterface.sequelize.query(
      `SELECT id FROM \`Permissions\` WHERE \`name\` IN (${permNames.map(() => '?').join(',')})`,
      { replacements: permNames }
    );
    const permIds = perms.map((p) => p.id);

    if (permIds.length > 0) {
      await queryInterface.sequelize.query(
        `DELETE FROM \`RolePermissions\` WHERE \`permissionId\` IN (${permIds.map(() => '?').join(',')})`,
        { replacements: permIds }
      );
    }
  }
};
