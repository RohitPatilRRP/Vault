const express = require('express');
const { query, withTx } = require('../db/pool');
const { dateToFy } = require('../parsers/statements');

const router = express.Router();

// Holdings
router.post('/holdings', async (req, res) => {
  try {
    const { name, grp = 'Asset', cls = 'Other', custodian = '', vehicle = '', purpose = '', liquidity = '', taxation = '', current_price, units, val = 0, manual_xirr } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const key = `${name}|${custodian || 'Manual'}|${vehicle || cls}|1`;
    const computedVal = units != null && current_price != null && Number(units) > 0 && Number(current_price) > 0
      ? Number(units) * Number(current_price)
      : Number(val || 0);
    const r = await query(
      `INSERT INTO holdings(holding_key, name, grp, cls, custodian, vehicle, purpose, liquidity, taxation, current_price, units, val, prev_val, manual_xirr)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13)
       ON CONFLICT (holding_key) DO UPDATE SET
         prev_val = holdings.val,
         val = EXCLUDED.val,
         current_price = COALESCE(EXCLUDED.current_price, holdings.current_price),
         units = COALESCE(EXCLUDED.units, holdings.units),
         cls = EXCLUDED.cls, purpose = EXCLUDED.purpose, liquidity = EXCLUDED.liquidity, taxation = EXCLUDED.taxation,
         manual_xirr = COALESCE(EXCLUDED.manual_xirr, holdings.manual_xirr),
         updated_at = NOW()
       RETURNING *`,
      [key, name, grp, cls, custodian, vehicle, purpose, liquidity, taxation, current_price || null, units || null, computedVal, manual_xirr != null && manual_xirr !== '' ? Number(manual_xirr) : null]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/holdings/:id', async (req, res) => {
  try {
    await query('DELETE FROM holdings WHERE id = $1', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Investment Lots
router.post('/lots', async (req, res) => {
  try {
    const { holding_id, tx_date, side = 'Buy', qty, price, amount, notes = '' } = req.body;
    if (!holding_id || !tx_date) return res.status(400).json({ error: 'holding_id and tx_date are required' });
    const qNum = qty != null && qty !== '' ? Number(qty) : null;
    const pNum = price != null && price !== '' ? Number(price) : null;
    const rawAmt = amount != null && amount !== '' ? Number(amount) : (qNum && pNum ? qNum * pNum : 0);
    const signedAmt = /buy|deposit/i.test(side) ? -Math.abs(rawAmt) : Math.abs(rawAmt);
    const signedQty = qNum != null ? (/sell|withdraw/i.test(side) ? -Math.abs(qNum) : Math.abs(qNum)) : null;

    await withTx(async (client) => {
      await client.query(
        `INSERT INTO investment_lots(holding_id, tx_date, side, qty, price, amount, notes, source)
         VALUES($1,$2,$3,$4,$5,$6,$7,'manual')`,
        [Number(holding_id), tx_date, side, signedQty, pNum, signedAmt, notes]
      );
      if (signedQty != null) {
        const sumRes = await client.query('SELECT COALESCE(SUM(qty),0)::numeric AS u FROM investment_lots WHERE holding_id = $1', [Number(holding_id)]);
        const newUnits = Number(sumRes.rows[0].u);
        await client.query(
          `UPDATE holdings SET units = $1, prev_val = val, val = CASE WHEN current_price IS NOT NULL THEN $1 * current_price ELSE val END, updated_at = NOW() WHERE id = $2`,
          [newUnits, Number(holding_id)]
        );
      }
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Expenses
router.post('/expenses', async (req, res) => {
  try {
    const { tx_date, category = 'General', item, amount, is_fixed = false, notes = '' } = req.body;
    if (!tx_date || !item || amount == null) return res.status(400).json({ error: 'tx_date, item, and amount are required' });
    const { fy, month_idx } = dateToFy(tx_date);
    const r = await query(
      `INSERT INTO expenses(tx_date, fy, month_idx, category, item, amount, is_fixed, notes, source)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'manual') RETURNING *`,
      [tx_date, fy, month_idx, category, item, Number(amount), Boolean(is_fixed), notes]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/expenses/:id', async (req, res) => {
  try {
    const { category, item, amount } = req.body;
    const r = await query(
      `UPDATE expenses SET
         category = COALESCE($1, category),
         item = COALESCE($2, item),
         amount = COALESCE($3, amount)
       WHERE id = $4 RETURNING *`,
      [category || null, item || null, amount != null ? Number(amount) : null, Number(req.params.id)]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/expenses/:id', async (req, res) => {
  try {
    await query('DELETE FROM expenses WHERE id = $1', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Payslips
router.post('/payslips', async (req, res) => {
  try {
    const { pay_date, employer = 'Primary Employer', gross = 0, deductions = 0, tds = 0, pf_employee = 0, pf_employer = 0 } = req.body;
    if (!pay_date) return res.status(400).json({ error: 'pay_date is required' });
    const { fy, month_idx } = dateToFy(pay_date);
    const r = await query(
      `INSERT INTO payslips(fy, month_idx, pay_date, employer, gross, deductions, tds, pf_employee, pf_employer, source)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual')
       ON CONFLICT (fy, month_idx, employer) DO UPDATE SET
         pay_date = EXCLUDED.pay_date, gross = EXCLUDED.gross, deductions = EXCLUDED.deductions,
         tds = EXCLUDED.tds, pf_employee = EXCLUDED.pf_employee, pf_employer = EXCLUDED.pf_employer
       RETURNING *`,
      [fy, month_idx, pay_date, employer, Number(gross), Number(deductions), Number(tds), Number(pf_employee), Number(pf_employer)]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Tax Profile
router.post('/tax-profile', async (req, res) => {
  try {
    const { fy, regime = 'new', other_income = {}, deductions_old = {}, deductions_both = {}, paid = {} } = req.body;
    if (!fy) return res.status(400).json({ error: 'fy is required' });
    const m = String(fy).match(/(\d{2,4})/);
    const fy_start = m ? (Number(m[1]) < 100 ? 2000 + Number(m[1]) : Number(m[1])) : 2026;
    const r = await query(
      `INSERT INTO tax_profiles(fy, fy_start, regime, is_current, other_income, deductions_old, deductions_both, paid, updated_at)
       VALUES($1,$2,$3,TRUE,$4,$5,$6,$7,NOW())
       ON CONFLICT (fy) DO UPDATE SET
         regime = EXCLUDED.regime, other_income = EXCLUDED.other_income,
         deductions_old = EXCLUDED.deductions_old, deductions_both = EXCLUDED.deductions_both,
         paid = EXCLUDED.paid, updated_at = NOW()
       RETURNING *`,
      [fy, fy_start, regime, JSON.stringify(other_income), JSON.stringify(deductions_old), JSON.stringify(deductions_both), JSON.stringify(paid)]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Payouts
router.post('/payouts', async (req, res) => {
  try {
    const { pay_date, kind = 'Dividend', instrument, gross_amount = 0, tds = 0, taxable_amount, net_amount, notes = '' } = req.body;
    if (!pay_date || !instrument) return res.status(400).json({ error: 'pay_date and instrument are required' });
    const { fy } = dateToFy(pay_date);
    const g = Number(gross_amount);
    const t = Number(tds || 0);
    const net = net_amount != null && net_amount !== '' ? Number(net_amount) : Math.max(0, g - t);
    const taxAmt = taxable_amount != null && taxable_amount !== '' ? Number(taxable_amount) : g;
    const r = await query(
      `INSERT INTO payouts(pay_date, fy, kind, instrument, gross_amount, taxable_amount, tds, net_amount, notes, source)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual') RETURNING *`,
      [pay_date, fy, kind, instrument, g, taxAmt, t, net, notes]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Loan events
router.post('/loan-events', async (req, res) => {
  try {
    const { loan_id = 1, event_date, kind = 'EMI', amount = 0, principal = 0, interest = 0, rate, balance_after, notes = '' } = req.body;
    if (!event_date) return res.status(400).json({ error: 'event_date is required' });
    const r = await query(
      `INSERT INTO loan_events(loan_id, event_date, kind, amount, principal, interest, rate, balance_after, notes, source)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual') RETURNING *`,
      [Number(loan_id), event_date, kind, Number(amount), Number(principal), Number(interest), rate != null && rate !== '' ? Number(rate) : null, balance_after != null && balance_after !== '' ? Number(balance_after) : null, notes]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rewards
router.post('/rewards', async (req, res) => {
  try {
    const { programme_name, tx_date, pts, expiry_date, paise_per_pt = 25, notes = '' } = req.body;
    if (!programme_name || !tx_date || pts == null) return res.status(400).json({ error: 'programme_name, tx_date, and pts are required' });
    await withTx(async (client) => {
      const pr = await client.query(
        `INSERT INTO reward_programmes(name, paise_per_pt) VALUES($1,$2)
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id, pts_balance`,
        [programme_name, Number(paise_per_pt)]
      );
      const pid = pr.rows[0].id;
      await client.query(
        `INSERT INTO reward_lots(programme_id, tx_date, pts, expiry_date, notes, source) VALUES($1,$2,$3,$4,$5,'manual')`,
        [pid, tx_date, Number(pts), expiry_date || null, notes]
      );
      await client.query('UPDATE reward_programmes SET pts_balance = GREATEST(0, pts_balance + $1) WHERE id = $2', [Number(pts), pid]);
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Insurance
router.post('/insurance', async (req, res) => {
  try {
    const { person, category = 'Health', insurer, policy_type = 'Health', cover_amount = 0, premium_amount = 0, premium_date, start_date, end_date, status = 'Paid' } = req.body;
    if (!person || !insurer) return res.status(400).json({ error: 'person and insurer are required' });
    const r = await query(
      `INSERT INTO insurance_policies(person, category, insurer, policy_type, cover_amount, premium_amount, premium_date, start_date, end_date, status, source)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'manual') RETURNING *`,
      [person, category, insurer, policy_type, Number(cover_amount), Number(premium_amount), premium_date || null, start_date || null, end_date || null, status]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Subscriptions
router.post('/subscriptions', async (req, res) => {
  try {
    const { entity, enrollment = 'Subscription', plan_type = 'Standard', frequency = 'Monthly', billing_date, start_date, expiry_date, base_amount = 0, tax_amount = 0, total_amount = 0, status = 'Ongoing' } = req.body;
    if (!entity || !billing_date) return res.status(400).json({ error: 'entity and billing_date are required' });
    const tot = Number(total_amount || 0) || (Number(base_amount || 0) + Number(tax_amount || 0));
    const r = await query(
      `INSERT INTO subscriptions(entity, enrollment, plan_type, frequency, billing_date, start_date, expiry_date, base_amount, tax_amount, total_amount, status, source)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'manual') RETURNING *`,
      [entity, enrollment, plan_type, frequency, billing_date, start_date || null, expiry_date || null, Number(base_amount || tot), Number(tax_amount || 0), tot, status]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Locker visit
router.post('/locker', async (req, res) => {
  try {
    const { visit_date, visited_by, added = [], removed = [], after_items = [], txn_note = '' } = req.body;
    if (!visit_date || !visited_by) return res.status(400).json({ error: 'visit_date and visited_by are required' });
    const r = await query(
      `INSERT INTO locker_visits(visit_date, visited_by, added, removed, after_items, txn_note)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [visit_date, visited_by, JSON.stringify(added), JSON.stringify(removed), JSON.stringify(after_items), txn_note]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Markets
router.post('/markets', async (req, res) => {
  try {
    const { label, kind = 'idx', val, day_pct = 0, as_of = '' } = req.body;
    if (!label || val == null) return res.status(400).json({ error: 'label and val are required' });
    const r = await query(
      `INSERT INTO market_quotes(label, kind, val, day_pct, as_of, updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (label) DO UPDATE SET val = EXCLUDED.val, day_pct = EXCLUDED.day_pct, as_of = EXCLUDED.as_of, updated_at = NOW()
       RETURNING *`,
      [label, kind, Number(val), day_pct != null ? Number(day_pct) : null, as_of]
    );
    res.json({ ok: true, row: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Settings
router.post('/settings', async (req, res) => {
  try {
    const { fd_rate, target_nw, target_date } = req.body;
    if (fd_rate != null) {
      await query(
        `INSERT INTO settings(key, value) VALUES('fd_rate', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify({ value: Number(fd_rate) })]
      );
    }
    if (target_nw != null) {
      await query(
        `INSERT INTO settings(key, value) VALUES('target_nw', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify({ value: Number(target_nw), date: target_date || null })]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
