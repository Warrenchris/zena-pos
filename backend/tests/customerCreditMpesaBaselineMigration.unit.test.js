'use strict';

const migration = require('../migrations/20261121115645-create-mpesa-incoming-payments');
const {
  buildReconciliationActions,
  executeControlledReconciliation,
  normalizeRule,
  createFreshTable
} = migration.__testables;

describe('MpesaIncomingPayments baseline migration contract', () => {
  const previousMaintenance = process.env.MPESA_INCOMING_MIGRATION_MAINTENANCE;

  afterEach(() => {
    if (previousMaintenance === undefined) delete process.env.MPESA_INCOMING_MIGRATION_MAINTENANCE;
    else process.env.MPESA_INCOMING_MIGRATION_MAINTENANCE = previousMaintenance;
  });

  it('normalizes RESTRICT to its InnoDB-equivalent NO ACTION rule', () => {
    expect(normalizeRule('RESTRICT')).toBe('NO ACTION');
    expect(normalizeRule('CASCADE')).toBe('CASCADE');
  });

  it('synthesizes deterministic default, widening and transactionId hardening actions', () => {
    const columns = [
      { columnName: 'billRefNumber', columnDefault: null },
      { columnName: 'firstName', characterLength: 50, characterSetName: 'utf8mb4', collationName: 'utf8mb4_0900_ai_ci' },
      { columnName: 'lastName', characterLength: 50, characterSetName: 'utf8mb4', collationName: 'utf8mb4_0900_ai_ci' },
      { columnName: 'middleName', characterLength: 50, characterSetName: 'utf8mb4', collationName: 'utf8mb4_0900_ai_ci' },
      { columnName: 'transactionTime', characterLength: 20, characterSetName: 'utf8mb4', collationName: 'utf8mb4_0900_ai_ci' },
      { columnName: 'orgAccountBalance', characterLength: 30, characterSetName: 'utf8mb4', collationName: 'utf8mb4_0900_ai_ci' },
      { columnName: 'transactionId', characterLength: 64, isNullable: 'YES', characterSetName: 'utf8mb4', collationName: 'utf8mb4_0900_ai_ci' }
    ];

    const actions = buildReconciliationActions(columns);
    expect(actions.map(action => action.description)).toEqual([
      "Normalize billRefNumber default to ''",
      'Widen firstName to VARCHAR(64)',
      'Widen lastName to VARCHAR(64)',
      'Widen middleName to VARCHAR(64)',
      'Widen transactionTime to VARCHAR(32)',
      'Widen orgAccountBalance to VARCHAR(64)',
      'Set transactionId to VARCHAR(64) NOT NULL without narrowing'
    ]);
    expect(actions[0].sql).toContain("SET DEFAULT ''");
    expect(actions[1].sql).toContain('VARCHAR(64)');
    expect(actions[6].sql).toContain('VARCHAR(64)');
    expect(actions[6].sql).toContain('NOT NULL');
  });

  it('blocks existing-table DDL unless maintenance mode is explicitly asserted', async () => {
    delete process.env.MPESA_INCOMING_MIGRATION_MAINTENANCE;
    const query = jest.fn();
    await expect(executeControlledReconciliation({ sequelize: { query } }, [
      { description: 'test DDL', sql: 'ALTER TABLE test', verify: async () => {} }
    ])).rejects.toThrow('Zero DDL was executed');
    expect(query).not.toHaveBeenCalled();
  });

  it('executes and verifies reconciliation actions in order', async () => {
    process.env.MPESA_INCOMING_MIGRATION_MAINTENANCE = 'true';
    const events = [];
    const queryInterface = {
      sequelize: {
        query: jest.fn(async sql => {
          events.push('ddl:' + sql);
          return [[], {}];
        })
      }
    };
    const actions = [
      { description: 'first', sql: 'ALTER ONE', verify: async () => events.push('verify:first') },
      { description: 'second', sql: 'ALTER TWO', verify: async () => events.push('verify:second') }
    ];

    await executeControlledReconciliation(queryInterface, actions);
    expect(events).toEqual(['ddl:ALTER ONE', 'verify:first', 'ddl:ALTER TWO', 'verify:second']);
  });

  it('halts after the first failed DDL without attempting later actions', async () => {
    process.env.MPESA_INCOMING_MIGRATION_MAINTENANCE = 'true';
    const query = jest.fn(async sql => {
      if (sql === 'ALTER ONE') throw new Error('simulated DDL failure');
      return [[], {}];
    });
    const queryInterface = { sequelize: { query } };

    await expect(executeControlledReconciliation(queryInterface, [
      { description: 'first', sql: 'ALTER ONE', verify: async () => {} },
      { description: 'second', sql: 'ALTER TWO', verify: async () => {} }
    ])).rejects.toThrow('simulated DDL failure');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('keeps the financial table intact on rollback', async () => {
    const query = jest.fn();
    await migration.down({ sequelize: { query } });
    expect(query).not.toHaveBeenCalled();
  });

  it('creates a fresh baseline table in one statement with named indexes and both foreign keys', async () => {
    const query = jest.fn(async () => [[], {}]);
    await createFreshTable({ sequelize: { query } });
    expect(query).toHaveBeenCalledTimes(1);
    const sql = query.mock.calls[0][0];
    expect(sql).toContain('uq_mpesa_incoming_transaction_id');
    expect(sql).toContain('idx_mpesa_incoming_shop_status_created');
    expect(sql).toContain('idx_mpesa_incoming_claimed_sale');
    expect(sql).toContain('REFERENCES Shops(id)');
    expect(sql).toContain('REFERENCES Sales(id)');
  });
});
