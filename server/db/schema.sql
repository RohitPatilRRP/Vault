-- Vault PostgreSQL Schema

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS holdings (
  id SERIAL PRIMARY KEY,
  holding_key TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  grp TEXT NOT NULL CHECK (grp IN ('Asset', 'Liability')),
  cls TEXT NOT NULL DEFAULT 'Other',
  custodian TEXT NOT NULL DEFAULT '',
  vehicle TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  liquidity TEXT NOT NULL DEFAULT '',
  taxation TEXT NOT NULL DEFAULT '',
  current_price NUMERIC(18, 4),
  units NUMERIC(18, 6),
  val NUMERIC(18, 2) NOT NULL DEFAULT 0,
  prev_val NUMERIC(18, 2),
  manual_xirr NUMERIC(10, 6),
  excluded BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS investment_lots (
  id SERIAL PRIMARY KEY,
  holding_id INTEGER NOT NULL REFERENCES holdings(id) ON DELETE CASCADE,
  tx_date DATE NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('Buy', 'Sell', 'Deposit', 'Interest', 'Withdrawal')),
  qty NUMERIC(18, 6),
  price NUMERIC(18, 4),
  amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS net_worth_snapshots (
  snap_date DATE PRIMARY KEY,
  nw NUMERIC(18, 2) NOT NULL,
  assets NUMERIC(18, 2) NOT NULL,
  liab NUMERIC(18, 2) NOT NULL,
  markets JSONB NOT NULL DEFAULT '[]'::jsonb,
  holdings_snap JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS market_quotes (
  id SERIAL PRIMARY KEY,
  label TEXT UNIQUE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('idx', 'fx', 'inr', 'macro')),
  val NUMERIC(18, 4) NOT NULL,
  day_pct NUMERIC(10, 6),
  as_of TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS expenses (
  id SERIAL PRIMARY KEY,
  tx_date DATE NOT NULL,
  fy TEXT NOT NULL,
  month_idx INTEGER NOT NULL CHECK (month_idx BETWEEN 0 AND 11),
  category TEXT NOT NULL,
  item TEXT NOT NULL,
  amount NUMERIC(18, 2) NOT NULL,
  is_fixed BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payslips (
  id SERIAL PRIMARY KEY,
  fy TEXT NOT NULL,
  month_idx INTEGER NOT NULL CHECK (month_idx BETWEEN 0 AND 11),
  pay_date DATE,
  employer TEXT NOT NULL DEFAULT 'Primary Employer',
  gross NUMERIC(18, 2) NOT NULL DEFAULT 0,
  deductions NUMERIC(18, 2) NOT NULL DEFAULT 0,
  tds NUMERIC(18, 2) NOT NULL DEFAULT 0,
  pf_employee NUMERIC(18, 2) NOT NULL DEFAULT 0,
  pf_employer NUMERIC(18, 2) NOT NULL DEFAULT 0,
  is_one_off BOOLEAN NOT NULL DEFAULT FALSE,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (fy, month_idx, employer)
);

CREATE TABLE IF NOT EXISTS tax_profiles (
  fy TEXT PRIMARY KEY,
  fy_start INTEGER NOT NULL,
  regime TEXT NOT NULL DEFAULT 'new' CHECK (regime IN ('old', 'new')),
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  other_income JSONB NOT NULL DEFAULT '{}'::jsonb,
  deductions_old JSONB NOT NULL DEFAULT '{}'::jsonb,
  deductions_both JSONB NOT NULL DEFAULT '{}'::jsonb,
  paid JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payouts (
  id SERIAL PRIMARY KEY,
  pay_date DATE NOT NULL,
  fy TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('SGB', 'REIT', 'Dividend', 'Interest')),
  instrument TEXT NOT NULL,
  gross_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  taxable_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  tds NUMERIC(18, 2) NOT NULL DEFAULT 0,
  net_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS loans (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL DEFAULT 'Home Loan',
  bank TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  sanctioned NUMERIC(18, 2) NOT NULL DEFAULT 0,
  disbursed NUMERIC(18, 2) NOT NULL DEFAULT 0,
  tenure_months INTEGER NOT NULL DEFAULT 240,
  first_emi_date DATE,
  rate NUMERIC(10, 6) NOT NULL DEFAULT 0.085,
  emi NUMERIC(18, 2) NOT NULL DEFAULT 0,
  emi_day INTEGER NOT NULL DEFAULT 5,
  debit_from TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS loan_events (
  id SERIAL PRIMARY KEY,
  loan_id INTEGER NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
  event_date DATE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('EMI', 'Prepayment', 'Rate change', 'Disbursement')),
  amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  principal NUMERIC(18, 2) NOT NULL DEFAULT 0,
  interest NUMERIC(18, 2) NOT NULL DEFAULT 0,
  rate NUMERIC(10, 6),
  balance_after NUMERIC(18, 2),
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS epf_passbook (
  id SERIAL PRIMARY KEY,
  fy TEXT NOT NULL,
  tx_date DATE NOT NULL,
  month_label TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('Contribution', 'Interest', 'Withdrawal')),
  employer TEXT NOT NULL DEFAULT '',
  ee_share NUMERIC(18, 2) NOT NULL DEFAULT 0,
  er_share NUMERIC(18, 2) NOT NULL DEFAULT 0,
  wages NUMERIC(18, 2) NOT NULL DEFAULT 0,
  pension NUMERIC(18, 2) NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reward_programmes (
  id SERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  holding_key TEXT,
  pts_balance NUMERIC(18, 2) NOT NULL DEFAULT 0,
  paise_per_pt NUMERIC(10, 4) NOT NULL DEFAULT 25,
  expiry_years INTEGER NOT NULL DEFAULT 3
);

CREATE TABLE IF NOT EXISTS reward_lots (
  id SERIAL PRIMARY KEY,
  programme_id INTEGER NOT NULL REFERENCES reward_programmes(id) ON DELETE CASCADE,
  tx_date DATE NOT NULL,
  pts NUMERIC(18, 2) NOT NULL,
  expiry_date DATE,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS insurance_policies (
  id SERIAL PRIMARY KEY,
  person TEXT NOT NULL,
  category TEXT NOT NULL,
  insurer TEXT NOT NULL,
  policy_type TEXT NOT NULL DEFAULT '',
  cover_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  premium_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  premium_date DATE,
  start_date DATE,
  end_date DATE,
  status TEXT NOT NULL DEFAULT 'Active',
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id SERIAL PRIMARY KEY,
  entity TEXT NOT NULL,
  enrollment TEXT NOT NULL DEFAULT 'Subscription',
  plan_type TEXT NOT NULL DEFAULT 'Monthly',
  frequency TEXT NOT NULL DEFAULT 'Monthly',
  billing_date DATE NOT NULL,
  start_date DATE,
  expiry_date DATE,
  base_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  tax_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Active',
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS locker_meta (
  id SERIAL PRIMARY KEY,
  label TEXT UNIQUE NOT NULL,
  val TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS locker_visits (
  id SERIAL PRIMARY KEY,
  visit_date DATE NOT NULL,
  visited_by TEXT NOT NULL,
  added JSONB NOT NULL DEFAULT '[]'::jsonb,
  removed JSONB NOT NULL DEFAULT '[]'::jsonb,
  after_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  txn_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS statement_uploads (
  id SERIAL PRIMARY KEY,
  filename TEXT NOT NULL,
  file_type TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  row_count INTEGER NOT NULL DEFAULT 0,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
