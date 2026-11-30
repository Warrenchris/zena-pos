'use strict';

module.exports = {
  up: async (queryInterface, Sequelize) => {
    // Unmatched or ambiguous shortcodes are retained for investigation with no shop assignment.
    // Alter nullability in place. Re-declaring the existing FK via changeColumn
    // causes MySQL to recreate it before the column is nullable.
    await queryInterface.sequelize.query(
      'ALTER TABLE `MpesaIncomingPayments` MODIFY `shopId` INT NULL;'
    );

    await queryInterface.addColumn('MpesaIncomingPayments', 'claimedByCreditPaymentId', {
      type: Sequelize.INTEGER,
      allowNull: true,
      references: { model: 'CustomerCreditPayments', key: 'id' },
      onUpdate: 'CASCADE',
      onDelete: 'RESTRICT'
    });

    await queryInterface.addIndex('MpesaIncomingPayments', ['claimedByCreditPaymentId'], {
      unique: true,
      name: 'uq_mpesa_incoming_credit_payment'
    });
  },

  down: async (queryInterface) => {
    // MySQL requires the FK to be removed before its supporting unique index.
    await queryInterface.removeConstraint(
      'MpesaIncomingPayments',
      'MpesaIncomingPayments_claimedByCreditPaymentId_foreign_idx'
    );
    await queryInterface.removeIndex('MpesaIncomingPayments', 'uq_mpesa_incoming_credit_payment');
    await queryInterface.removeColumn('MpesaIncomingPayments', 'claimedByCreditPaymentId');
    // Preserve nullable shopId because unknown callbacks may have been quarantined since migration.
  }
};
