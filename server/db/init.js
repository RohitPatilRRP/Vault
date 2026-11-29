const fs = require('fs');
const path = require('path');
const { pool } = require('./pool');

async function initDb() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log('PostgreSQL schema initialized.');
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
