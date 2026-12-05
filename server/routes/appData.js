const express = require('express');
const { buildAppData } = require('../calc/engine');
const { query } = require('../db/pool');

const router = express.Router();

router.get('/app-data', async (req, res) => {
  try {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : null;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : null;
    const data = await buildAppData({ from, to });
    res.json(data);
  } catch (err) {
    console.error('Error building app data:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/snapshot', async (req, res) => {
  try {
    const data = await buildAppData();
    const today = data.today;
    await query(
      `INSERT INTO net_worth_snapshots(snap_date, nw, assets, liab, markets)
       VALUES($1, $2, $3, $4, $5)
       ON CONFLICT (snap_date) DO UPDATE SET nw = EXCLUDED.nw, assets = EXCLUDED.assets, liab = EXCLUDED.liab, markets = EXCLUDED.markets`,
      [today, data.home.nw, data.home.assets, data.home.liab, JSON.stringify(data.home.markets)]
    );
    res.json({ ok: true, snap_date: today, nw: data.home.nw });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
