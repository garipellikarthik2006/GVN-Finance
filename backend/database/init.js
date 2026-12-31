const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const { ensureSingleAdmin } = require('./setupAdmin');
const { ensureSecuritySchema } = require('./migrateSecurity');
const { dbConfig } = require('../config/database');

async function initDatabase() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const rawSql = fs.readFileSync(schemaPath, 'utf8');
  const safeDbName = /^[a-zA-Z0-9_]+$/.test(dbConfig.database || '')
    ? dbConfig.database
    : 'loanvault_db';
  const schemaSql = rawSql.replace(/\bloanvault_db\b/g, safeDbName);

  console.log(
    `Initializing MySQL at ${dbConfig.host}:${dbConfig.port}/${safeDbName} (SSL: ${dbConfig.ssl ? 'on' : 'off'})...`
  );

  const connection = await mysql.createConnection({
    host: dbConfig.host,
    port: dbConfig.port,
    user: dbConfig.user,
    password: dbConfig.password,
    multipleStatements: true,
    ...(dbConfig.ssl ? { ssl: dbConfig.ssl } : {}),
    ...(dbConfig.allowPublicKeyRetrieval ? { allowPublicKeyRetrieval: true } : {}),
  });

  try {
    await connection.query(schemaSql);
    console.log('LoanVault MySQL database and tables initialized successfully.');
  } finally {
    await connection.end();
  }

  await ensureSecuritySchema();
  await ensureSingleAdmin();
}

if (require.main === module) {
  initDatabase()
    .then(() => {
      console.log('Database initialization complete.');
      process.exit(0);
    })
    .catch((err) => {
      const detail =
        err?.message ||
        (Array.isArray(err?.errors) && err.errors.map((e) => e.message || e.code).join('; ')) ||
        String(err);
      console.error('Database initialization failed:', err?.code || 'ERR', detail);
      process.exit(1);
    });
}

module.exports = { initDatabase };
