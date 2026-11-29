const { query, pgSchema } = require('./pool');

async function truncateAll() {
  await query(`SET search_path TO "${pgSchema}", public`);
  await query(`
    TRUNCATE settings, holdings, investment_lots, net_worth_snapshots, market_quotes,
      expenses, payslips, tax_profiles, payouts, loans, loan_events, epf_passbook,
      reward_programmes, reward_lots, insurance_policies, subscriptions,
      locker_meta, locker_visits, statement_uploads RESTART IDENTITY CASCADE
  `);
  console.log(`Truncated all tables in schema "${pgSchema}".`);
}

if (require.main === module) {
  truncateAll()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Truncate failed:', err);
      process.exit(1);
    });
}

module.exports = { truncateAll };
