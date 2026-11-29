const express = require('express');
const multer = require('multer');
const { parseStatementFile } = require('../parsers/statements');
const { withTx, query } = require('../db/pool');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

router.post('/preview', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const targetKind = req.body.targetKind || 'expenses';
    const parsed = await parseStatementFile({
      buffer: req.file.buffer,
      originalname: req.file.originalname,
      targetKind
    });
    console.log(`[upload/preview] ${req.file.originalname} (${parsed.fileType}): ${parsed.rows.length} rows`, parsed.meta || '');
    res.json({
      ok: true,
      filename: req.file.originalname,
      fileType: parsed.fileType,
      targetKind: parsed.targetKind,
      meta: parsed.meta || null,
      totalRows: parsed.rows.length,
      rows: parsed.rows
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/commit', async (req, res) => {
  try {
    const { filename = 'upload', fileType = 'csv', targetKind = 'expenses', meta = null, updateBalance = true, rows = [] } = req.body;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'No rows to import' });

    const inserted = await withTx(async (client) => {
      let count = 0;

      if (targetKind === 'expenses') {
        for (const r of rows) {
          await client.query(
            `INSERT INTO expenses(tx_date, fy, month_idx, category, item, amount, is_fixed, source)
             VALUES($1,$2,$3,$4,$5,$6,$7,'upload')`,
            [r.tx_date, r.fy, r.month_idx, r.category || 'General', r.item, Number(r.amount), Boolean(r.is_fixed)]
          );
          count++;
        }
      } else if (targetKind === 'investment_lots') {
        for (const r of rows) {
          const key = `${r.instrument}|Uploaded|Investment|1`;
          const hRes = await client.query(
            `INSERT INTO holdings(holding_key, name, grp, cls, custodian, vehicle, val)
             VALUES($1,$2,'Asset','Equity','Uploaded','Investment',0)
             ON CONFLICT (holding_key) DO UPDATE SET updated_at = NOW() RETURNING id`,
            [key, r.instrument]
          );
          const hid = hRes.rows[0].id;
          await client.query(
            `INSERT INTO investment_lots(holding_id, tx_date, side, qty, price, amount, notes, source)
             VALUES($1,$2,$3,$4,$5,$6,$7,'upload')`,
            [hid, r.tx_date, r.side || 'Buy', r.qty || null, r.price || null, Number(r.amount || 0), r.notes || '']
          );
          const sumRes = await client.query('SELECT COALESCE(SUM(qty),0)::numeric AS u FROM investment_lots WHERE holding_id = $1', [hid]);
          await client.query('UPDATE holdings SET units = $1 WHERE id = $2', [Number(sumRes.rows[0].u), hid]);
          count++;
        }
      } else if (targetKind === 'payslips') {
        for (const r of rows) {
          await client.query(
            `INSERT INTO payslips(fy, month_idx, pay_date, employer, gross, deductions, tds, pf_employee, source)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,'upload')
             ON CONFLICT (fy, month_idx, employer) DO UPDATE SET
               pay_date = EXCLUDED.pay_date, gross = EXCLUDED.gross, deductions = EXCLUDED.deductions,
               tds = EXCLUDED.tds, pf_employee = EXCLUDED.pf_employee`,
            [r.fy, r.month_idx, r.pay_date, r.employer || 'Primary Employer', Number(r.gross || 0), Number(r.deductions || 0), Number(r.tds || 0), Number(r.pf_employee || 0)]
          );
          count++;
        }
      } else if (targetKind === 'payouts') {
        for (const r of rows) {
          await client.query(
            `INSERT INTO payouts(pay_date, fy, kind, instrument, gross_amount, taxable_amount, tds, net_amount, source)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,'upload')`,
            [r.pay_date, r.fy, r.kind || 'Dividend', r.instrument, Number(r.gross_amount || 0), Number(r.taxable_amount || r.gross_amount || 0), Number(r.tds || 0), Number(r.net_amount || r.gross_amount || 0)]
          );
          count++;
        }
      } else if (targetKind === 'subscriptions') {
        for (const r of rows) {
          await client.query(
            `INSERT INTO subscriptions(entity, enrollment, plan_type, frequency, billing_date, base_amount, tax_amount, total_amount, status, source)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'upload')`,
            [r.entity, r.enrollment || 'Subscription', r.plan_type || 'Standard', r.frequency || 'Monthly', r.billing_date, Number(r.base_amount || 0), Number(r.tax_amount || 0), Number(r.total_amount || 0), r.status || 'Ongoing']
          );
          count++;
        }
      }

      if (updateBalance && meta && meta.bank && meta.effectiveBalance != null) {
        const key = `${meta.bank} Savings|${meta.bank}|Savings account|1`;
        await client.query(
          `INSERT INTO holdings(holding_key, name, grp, cls, custodian, vehicle, purpose, liquidity, val, prev_val)
           VALUES($1,$2,'Asset','Cash',$3,'Savings account','Safety','Tier 1',$4,$4)
           ON CONFLICT (holding_key) DO UPDATE SET prev_val = holdings.val, val = EXCLUDED.val, updated_at = NOW()`,
          [key, `${meta.bank} Savings`, meta.bank, Number(meta.effectiveBalance)]
        );
      }

      await client.query(
        `INSERT INTO statement_uploads(filename, file_type, target_kind, row_count, summary)
         VALUES($1,$2,$3,$4,$5)`,
        [filename, fileType, targetKind, count, JSON.stringify({ imported: count, meta })]
      );
      return count;
    });

    res.json({ ok: true, imported: inserted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/history', async (req, res) => {
  try {
    const r = await query('SELECT id, filename, file_type, target_kind, row_count, uploaded_at FROM statement_uploads ORDER BY uploaded_at DESC LIMIT 30');
    res.json({ ok: true, uploads: r.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
