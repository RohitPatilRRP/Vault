const { Pool } = require('pg');
require('dotenv').config();

const connectionString =
  process.env.DATABASE_URL || 'postgres://vault:vault_password@localhost:5432/vault';
const pgSchema = (process.env.PGSCHEMA || 'public').replace(/[^a-zA-Z0-9_]/g, '');

const pool = new Pool({
  connectionString,
  options: `-c search_path=${pgSchema},public`
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err.message);
});

async function query(text, params) {
  return pool.query(text, params);
}

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, withTx, pgSchema };
