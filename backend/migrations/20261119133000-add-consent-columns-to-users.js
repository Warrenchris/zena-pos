'use strict';

/**
 * Migration: Add mandatory legal consent columns to Users table.
 *
 * Columns added:
 * - acceptedTermsAt (DATETIME null, no default)
 * - termsVersion (VARCHAR(16) null, no default)
 * - acceptedPrivacyAt (DATETIME null, no default)
 * - privacyVersion (VARCHAR(16) null, no default)
 * - consentIp (VARCHAR(45) null, no default)
 * - consentUserAgent (VARCHAR(255) null, no default)
 *
 * Existing rows remain NULL (grandfathered, no automatic backfill).
 */

async function getColumns(queryInterface, tableName) {
  try {
    const tableDesc = await queryInterface.describeTable(tableName);
    return Object.keys(tableDesc);
  } catch (err) {
    return [];
  }
}

module.exports = {
  async up(queryInterface, Sequelize) {
    const userColumns = await getColumns(queryInterface, 'Users');

    if (!userColumns.includes('acceptedTermsAt')) {
      await queryInterface.addColumn('Users', 'acceptedTermsAt', {
        type: Sequelize.DATE,
        allowNull: true
      });
    }

    if (!userColumns.includes('termsVersion')) {
      await queryInterface.addColumn('Users', 'termsVersion', {
        type: Sequelize.STRING(16),
        allowNull: true
      });
    }

    if (!userColumns.includes('acceptedPrivacyAt')) {
      await queryInterface.addColumn('Users', 'acceptedPrivacyAt', {
        type: Sequelize.DATE,
        allowNull: true
      });
    }

    if (!userColumns.includes('privacyVersion')) {
      await queryInterface.addColumn('Users', 'privacyVersion', {
        type: Sequelize.STRING(16),
        allowNull: true
      });
    }

    if (!userColumns.includes('consentIp')) {
      await queryInterface.addColumn('Users', 'consentIp', {
        type: Sequelize.STRING(45),
        allowNull: true
      });
    }

    if (!userColumns.includes('consentUserAgent')) {
      await queryInterface.addColumn('Users', 'consentUserAgent', {
        type: Sequelize.STRING(255),
        allowNull: true
      });
    }
  },

  async down(queryInterface, Sequelize) {
    const userColumns = await getColumns(queryInterface, 'Users');

    if (userColumns.includes('consentUserAgent')) {
      await queryInterface.removeColumn('Users', 'consentUserAgent');
    }

    if (userColumns.includes('consentIp')) {
      await queryInterface.removeColumn('Users', 'consentIp');
    }

    if (userColumns.includes('privacyVersion')) {
      await queryInterface.removeColumn('Users', 'privacyVersion');
    }

    if (userColumns.includes('acceptedPrivacyAt')) {
      await queryInterface.removeColumn('Users', 'acceptedPrivacyAt');
    }

    if (userColumns.includes('termsVersion')) {
      await queryInterface.removeColumn('Users', 'termsVersion');
    }

    if (userColumns.includes('acceptedTermsAt')) {
      await queryInterface.removeColumn('Users', 'acceptedTermsAt');
    }
  }
};
