const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const { ensureSingleAdmin } = require('./setupAdmin');
const { dbConfig } = require('../config/database');

async function initDatabase() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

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

  await ensureSingleAdmin();
}

if (require.main === module) {
  initDatabase()
    .then(() => {
      console.log('Database initialization complete.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Database initialization failed:', err.message);
      process.exit(1);
    });
}

module.exports = { initDatabase };
