const fs = require('fs');
const path = require('path');
const { withTx, query } = require('./pool');
const { initDb } = require('./init');

function fyToStartYear(fy) {
  const m = String(fy).match(/(\d{2,4})/);
  if (!m) return 2026;
  const n = Number(m[1]);
  return n < 100 ? 2000 + n : n;
}

function monthIdxToDate(fyStart, mi) {
  const y = mi < 9 ? fyStart : fyStart + 1;
  const m = ((mi + 3) % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}-15`;
}

async function seedFromDemo({ force = false } = {}) {
  await initDb();
  const existing = await query('SELECT COUNT(*)::int AS c FROM holdings');
  if (existing.rows[0].c > 0 && !force) {
    console.log('Database already has data; skipping seed (pass --force to reset).');
    return;
  }

  const demoPath = path.join(__dirname, '../../docs/data.json');
  const d = JSON.parse(fs.readFileSync(demoPath, 'utf8'));

  await withTx(async (client) => {
    if (force) {
      await client.query(`
        TRUNCATE settings, holdings, investment_lots, net_worth_snapshots, market_quotes,
          expenses, payslips, tax_profiles, payouts, loans, loan_events, epf_passbook,
          reward_programmes, reward_lots, insurance_policies, subscriptions,
          locker_meta, locker_visits, statement_uploads RESTART IDENTITY CASCADE
      `);
    }

    // 1. Settings
    const targetCard = d.home?.target || {};
    const settingsRows = [
      ['fd_rate', { value: d.invest?.fd ?? 0.0625 }],
      ['target_nw', { value: targetCard.target ?? 25000000, date: targetCard.targetDate || '2028-03-31' }],
      ['emi_guard', { account: 'Example Bank', vehicle: 'Savings', min: 50000, emiDay: 5, daysBefore: 4 }],
      ['close_label', { value: d.closeLabel || 'Midnight' }]
    ];
    for (const [k, v] of settingsRows) {
      await client.query(
        'INSERT INTO settings(key, value) VALUES($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        [k, JSON.stringify(v)]
      );
    }

    // 2. Holdings + Lots
    const holdingIdByKey = {};
    for (const key of Object.keys(d.holdings || {})) {
      const h = d.holdings[key];
      const ledger = h.ledger || {};
      const units = ledger.units != null ? ledger.units : null;
      const price = ledger.price != null ? ledger.price : null;
      const res = await client.query(
        `INSERT INTO holdings(holding_key, name, grp, cls, custodian, vehicle, purpose, liquidity, taxation,
           current_price, units, val, prev_val, manual_xirr, excluded)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [
          key,
          h.name,
          h.g || 'Asset',
          h.cls || 'Other',
          h.cust || '',
          h.veh || '',
          h.fn || '',
          h.liq || '',
          h.exitTax?.basis || '',
          price,
          units,
          h.val || 0,
          h.prev != null ? h.prev : null,
          Number.isFinite(h.xirr) ? h.xirr : null,
          key.endsWith('|x')
        ]
      );
      const hid = res.rows[0].id;
      holdingIdByKey[key] = hid;

      if (ledger.kind === 'units' && Array.isArray(ledger.lines)) {
        for (const l of ledger.lines) {
          const side = l.side === 'Sell' || l.side === 'Charge' ? 'Sell' : 'Buy';
          const amt = side === 'Buy' ? -(l.cost || 0) : (l.cost || 0);
          await client.query(
            `INSERT INTO investment_lots(holding_id, tx_date, side, qty, price, amount, notes, source)
             VALUES($1,$2,$3,$4,$5,$6,$7,'seed')`,
            [hid, l.k, side, side === 'Sell' ? -Math.abs(l.qty || 0) : (l.qty || 0), l.unitCost || 0, amt, l.what || '']
          );
        }
      } else if (ledger.kind === 'cash' && Array.isArray(ledger.lines)) {
        for (const l of ledger.lines) {
          const side = l.side === 'Interest' ? 'Interest' : l.side === 'Withdrawal' ? 'Withdrawal' : 'Deposit';
          await client.query(
            `INSERT INTO investment_lots(holding_id, tx_date, side, qty, price, amount, source)
             VALUES($1,$2,$3,NULL,$4,$5,'seed')`,
            [hid, l.k, side, side === 'Interest' ? (l.amt || 0) : null, side === 'Deposit' ? -(l.amt || 0) : (l.amt || 0)]
          );
        }
      }
    }

    // 3. Net worth snapshots
    for (const s of d.home?.series || []) {
      await client.query(
        `INSERT INTO net_worth_snapshots(snap_date, nw, assets, liab)
         VALUES($1,$2,$3,$4) ON CONFLICT (snap_date) DO NOTHING`,
        [s.k, s.nw || 0, s.assets || d.home?.assets || 0, s.liab || d.home?.liab || 0]
      );
    }

    // 4. Markets
    for (const m of d.home?.markets || []) {
      const kind = m.kind === 'idx' || m.kind === 'fx' || m.kind === 'inr' ? m.kind : 'macro';
      await client.query(
        `INSERT INTO market_quotes(label, kind, val, day_pct, as_of)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT (label) DO UPDATE SET val = EXCLUDED.val, day_pct = EXCLUDED.day_pct`,
        [m.label, kind, m.val || 0, m.dayPct != null ? m.dayPct : null, m.asOf || '']
      );
    }

    // 5. Expenses (from spend.cats[].items + spend.cats[].trend)
    const spendFy = d.spend?.fy || 'FY 26-27';
    const spendFyStart = fyToStartYear(spendFy);
    const miNow = d.spend?.mi ?? 7;
    for (const c of d.spend?.cats || []) {
      for (const it of c.items || []) {
        // Insert current month item
        if (it.v) {
          await client.query(
            `INSERT INTO expenses(tx_date, fy, month_idx, category, item, amount, is_fixed, source)
             VALUES($1,$2,$3,$4,$5,$6,$7,'seed')`,
            [monthIdxToDate(spendFyStart, miNow), spendFy, miNow, c.k, it.n, it.v, Boolean(it.fixed)]
          );
        }
        // Distribute earlier months' usual spend so YTD and averages match
        const earlierTotal = Math.max(0, (c.ytd || 0) - (c.act || 0));
        if (miNow > 0 && earlierTotal > 0 && it === c.items[0]) {
          // Distribute category's earlier months based on trend
          const trend = (c.trend || []).slice(0, miNow);
          const trendSum = trend.reduce((s, t) => s + (t.v || 0), 0);
          for (let i = 0; i < miNow; i++) {
            const amt = trendSum > 0 && trend[i] ? trend[i].v : Math.round(earlierTotal / miNow);
            if (amt > 0) {
              await client.query(
                `INSERT INTO expenses(tx_date, fy, month_idx, category, item, amount, is_fixed, source)
                 VALUES($1,$2,$3,$4,$5,$6,$7,'seed')`,
                [monthIdxToDate(spendFyStart, i), spendFy, i, c.k, `${c.k} (seeded)`, amt, Boolean(it.fixed)]
              );
            }
          }
        }
      }
    }

    // 6. Payslips & Tax profiles
    for (const p of d.payslips || []) {
      const fyStart = p.y || fyToStartYear(p.fy);
      for (let i = 0; i < (p.months || []).length; i++) {
        const m = p.months[i];
        if (!m || (!m.gross && !m.ded_ && !m.tds)) continue;
        const dedTotal = typeof m.ded_ === 'number' ? m.ded_ : (typeof m.ded === 'number' ? m.ded : 0);
        const dedLines = Array.isArray(m.ded) ? m.ded : [];
        const earnLines = Array.isArray(m.earn) ? m.earn : [];
        const pfLine = dedLines.find((x) => /pf|provident/i.test(String(x[0])));
        const pfAmt = typeof m.pf === 'number' ? m.pf : (pfLine ? Number(pfLine[1] || 0) : 0);
        const lines = earnLines.map((x) => ({ sec: 'e', item: x[0], v: x[1] }))
          .concat(dedLines.map((x) => ({ sec: 'd', item: x[0], v: x[1] })));
        await client.query(
          `INSERT INTO payslips(fy, month_idx, pay_date, employer, gross, deductions, tds, pf_employee, lines, source)
           VALUES($1,$2,$3,'Primary Employer',$4,$5,$6,$7,$8,'seed')
           ON CONFLICT (fy, month_idx, employer) DO NOTHING`,
          [p.fy, i, monthIdxToDate(fyStart, i), m.gross || 0, dedTotal, m.tds || 0, pfAmt, JSON.stringify(lines)]
        );
      }
    }

    for (const t of d.tax || []) {
      await client.query(
        `INSERT INTO tax_profiles(fy, fy_start, regime, is_current, other_income, deductions_old, deductions_both, paid)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (fy) DO NOTHING`,
        [
          t.fy,
          fyToStartYear(t.fy),
          t.regime || 'new',
          Boolean(t.current),
          JSON.stringify({ bonus: 0, sav: 18500, fd: 42000, sgb: 0, div: 0, reit: 0, stcg: 0, ltcg: 0 }),
          JSON.stringify({ hra: 180000, hlInt: 200000, c80: 150000, medSelf: 25000, medPar: 35000, nps1b: 50000 }),
          JSON.stringify({ nps2: 0, leave: 0 }),
          JSON.stringify({ tdsOther: 0, adv: [0, 0, 0, 0], sat: 0 })
        ]
      );
    }

    // 7. Payouts from income.sources
    const incFy = d.income?.fy || 'FY 26-27';
    const incFyStart = d.income?.fyStart || fyToStartYear(incFy);
    for (const src of d.income?.sources || []) {
      if (src.kind === 'payout' || /sgb|reit|dividend/i.test(src.n)) {
        const kind = /sgb/i.test(src.n) ? 'SGB' : /reit/i.test(src.n) ? 'REIT' : 'Dividend';
        for (let i = 0; i < (src.m || []).length; i++) {
          const val = src.m[i];
          if (val > 0) {
            await client.query(
              `INSERT INTO payouts(pay_date, fy, kind, instrument, gross_amount, taxable_amount, tds, net_amount, source)
               VALUES($1,$2,$3,$4,$5,$5,0,$5,'seed')`,
              [monthIdxToDate(incFyStart, i), incFy, kind, src.n, val]
            );
          }
        }
      }
    }

    // 8. Loan + events
    if (d.loan) {
      const L = d.loan;
      const lr = await client.query(
        `INSERT INTO loans(name, bank, provider, sanctioned, disbursed, tenure_months, first_emi_date, rate, emi, emi_day, debit_from)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [L.name || 'Home loan', L.bank || '', L.provider || '', L.sanctioned || 0, L.disbursed || 0, L.tenure || 240, L.firstEmi || null, L.rate || 0.085, L.emi || 0, L.emiDay || 5, L.debitFrom || '']
      );
      const loanId = lr.rows[0].id;
      for (const ev of L.events || []) {
        const kind = /prepay/i.test(ev.type) ? 'Prepayment' : /rate/i.test(ev.type) ? 'Rate change' : 'EMI';
        await client.query(
          `INSERT INTO loan_events(loan_id, event_date, kind, amount, principal, interest, rate, balance_after, source)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,'seed')`,
          [loanId, ev.k, kind, (ev.principal || 0) + (ev.interest || 0), ev.principal || 0, ev.interest || 0, ev.rate || null, ev.bal || null]
        );
      }
    }

    // 9. EPF passbook
    for (const l of d.epf?.passbook?.lines || []) {
      await client.query(
        `INSERT INTO epf_passbook(fy, tx_date, month_label, kind, employer, ee_share, er_share, wages, pension, source)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'seed')`,
        [l.fy, l.k, l.m || '', l.kind || 'Contribution', l.emp || 'Primary Employer', l.ee || 0, l.er || 0, l.wages || 0, l.pen || 0]
      );
    }

    // 10. Rewards
    for (const pg of d.spend?.rewards?.programmes || []) {
      const pr = await client.query(
        `INSERT INTO reward_programmes(name, pts_balance, paise_per_pt, expiry_years)
         VALUES($1,$2,$3,3) RETURNING id`,
        [pg.n, pg.pts || 0, Math.round((pg.rate || 0.25) * 100)]
      );
      const pid = pr.rows[0].id;
      for (const l of pg.lines || []) {
        await client.query(
          `INSERT INTO reward_lots(programme_id, tx_date, pts, expiry_date, source)
           VALUES($1,$2,$3,$4,'seed')`,
          [pid, l.k, l.pts || 0, l.exp || null]
        );
      }
    }

    // 11. Insurance policies
    for (const pol of d.check?.policies || []) {
      for (const l of pol.lines || []) {
        await client.query(
          `INSERT INTO insurance_policies(person, category, insurer, policy_type, cover_amount, premium_amount, premium_date, start_date, end_date, status, source)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'seed')`,
          [pol.person, /term|life/i.test(pol.type) ? 'Life' : 'Health', pol.provider, pol.type, l.cover || pol.cover || 0, l.amt || 0, l.k, l.start || null, l.end || null, l.paid ? 'Paid' : 'Upcoming']
        );
      }
    }

    // 12. Subscriptions
    for (const sub of d.subs?.items || []) {
      for (const l of sub.lines || []) {
        await client.query(
          `INSERT INTO subscriptions(entity, enrollment, plan_type, frequency, billing_date, start_date, expiry_date, base_amount, tax_amount, total_amount, status, source)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'seed')`,
          [sub.name, l.type || sub.type || 'Subscription', l.plan || sub.plan || '', l.freq || sub.freq || 'Monthly', l.k, l.start || null, l.end || null, l.base || l.amt || 0, l.tax || 0, l.amt || 0, l.status || sub.status || 'Ongoing']
        );
      }
    }

    // 13. Locker
    for (const m of d.check?.locker?.meta || []) {
      await client.query(
        'INSERT INTO locker_meta(label, val) VALUES($1,$2) ON CONFLICT (label) DO NOTHING',
        [m[0], String(m[1] ?? '')]
      );
    }
    for (const v of d.check?.locker?.visits || []) {
      await client.query(
        `INSERT INTO locker_visits(visit_date, visited_by, added, removed, after_items, txn_note)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [v.d, v.by || '', JSON.stringify(v.added || []), JSON.stringify(v.removed || []), JSON.stringify(v.after || []), v.txn || '']
      );
    }
  });

  console.log('Seeded Vault PostgreSQL database with demo data.');
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  seedFromDemo({ force })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exit(1);
    });
}

module.exports = { seedFromDemo };
