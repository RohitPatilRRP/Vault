const fs = require('fs');
const path = require('path');
const { pool, pgSchema } = require('./pool');

async function initDb() {
  if (pgSchema && pgSchema !== 'public') {
    await pool.query(`CREATE SCHEMA IF NOT EXISTS "${pgSchema}"`);
    await pool.query(`SET search_path TO "${pgSchema}", public`);
  }
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log(`PostgreSQL schema "${pgSchema}" initialized.`);
}

if (require.main === module) {
  initDb()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Failed to initialize DB:', err);
      process.exit(1);
    });
}

module.exports = { initDb };
