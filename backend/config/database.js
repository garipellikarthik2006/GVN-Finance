const mysql = require('mysql2/promise');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const dbHost = process.env.DB_HOST || 'localhost';
const isLocalDb = ['localhost', '127.0.0.1', '::1'].includes(dbHost);
const isTiDbCloud = dbHost.includes('tidbcloud.com');
const useSsl =
  String(process.env.DB_SSL || '').toLowerCase() === 'true' ||
  (isTiDbCloud && String(process.env.DB_SSL || '').toLowerCase() !== 'false');
const allowPublicKeyRetrieval = process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL !== undefined
  ? String(process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL).toLowerCase() === 'true'
  : isLocalDb;

const dbConfig = {
  host: dbHost,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'loanvault_db',
  waitForConnections: true,
  connectionLimit: 15,
  queueLimit: 0,
  connectTimeout: 15000,
  decimalNumbers: false, // Keep DECIMAL values exact / parse safely with roundMoney
  timezone: '+05:30',
  dateStrings: ['DATE'],
  ...(useSsl
    ? {
        ssl: {
          minVersion: 'TLSv1.2',
          rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
        },
      }
    : {}),
  ...(allowPublicKeyRetrieval ? { allowPublicKeyRetrieval: true } : {}),
};

const pool = mysql.createPool(dbConfig);

/**
 * Execute a parameterized query using the connection pool.
 */
async function query(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

/**
 * Run a callback inside a MySQL ACID transaction.
 */
async function withTransaction(callback) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await callback(connection);
    await connection.commit();
    return result;
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error('Transaction rollback error:', rollbackError);
    }
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Verify MySQL connectivity.
 */
async function testConnection() {
  const connection = await pool.getConnection();
  try {
    await connection.ping();
    return true;
  } finally {
    connection.release();
  }
}

module.exports = {
  pool,
  query,
  withTransaction,
  testConnection,
  dbConfig,
};
