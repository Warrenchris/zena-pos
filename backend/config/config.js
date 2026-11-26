require('dotenv').config();

module.exports = {
  development: {
    username: process.env.DB_MIGRATION_USER || process.env.DB_USER || 'root',
    password: process.env.DB_MIGRATION_PASS ?? process.env.DB_PASS ?? '',
    database: process.env.DB_NAME || 'zana_pos',
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT || 3306,
    dialect: 'mysql',
    logging: false
  },
  test: {
    username: process.env.DB_MIGRATION_USER || process.env.DB_USER || 'root',
    password: process.env.DB_MIGRATION_PASS ?? process.env.DB_PASS ?? '',
    database: process.env.TEST_DB_NAME || 'zana_pos_test',
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT || 3306,
    dialect: 'mysql',
    logging: false
  },
  production: {
    // Production migrations must use a separate schema-owner credential.
    username: process.env.DB_MIGRATION_USER,
    password: process.env.DB_MIGRATION_PASS,
    database: process.env.DB_NAME,
    host: process.env.DB_HOST,
    port: process.env.DB_PORT || 3306,
    dialect: 'mysql',
    logging: false
  }
};