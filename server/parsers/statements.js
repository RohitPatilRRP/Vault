const { parse: parseCsv } = require('csv-parse/sync');
const XLSX = require('xlsx');
const pdfParse = require('pdf-parse');

const MONTHS_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
};

function parseNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (v == null) return 0;
  const s = String(v).replace(/[₹$,\s]/g, '').replace(/\((.+)\)/, '-$1');
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function parseDate(v) {
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    // Excel serial date
    const dt = new Date(Date.UTC(1899, 11, 30) + v * 86400000);
    return dt.toISOString().slice(0, 10);
  }
  const s = String(v || '').trim();
  if (!s) return new Date().toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmy) {
    const y = dmy[3].length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
    return `${y}-${String(Number(dmy[2])).padStart(2, '0')}-${String(Number(dmy[1])).padStart(2, '0')}`;
  }
  const dMonY = s.match(/^(\d{1,2})[\s\-]([A-Za-z]{3})[A-Za-z]*[\s\-](\d{2,4})$/);
  if (dMonY) {
    const m = MONTHS_MAP[dMonY[2].toLowerCase()];
    if (m != null) {
      const y = dMonY[3].length === 2 ? 2000 + Number(dMonY[3]) : Number(dMonY[3]);
      return `${y}-${String(m + 1).padStart(2, '0')}-${String(Number(dMonY[1])).padStart(2, '0')}`;
    }
  }
  const parsed = new Date(s);
  return !isNaN(parsed) ? parsed.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
}

function dateToFy(isoDate) {
  const [yStr, mStr] = isoDate.split('-');
  const y = Number(yStr);
  const m = Number(mStr); // 1..12
  const start = m >= 4 ? y : y - 1;
  const mi = (m + 8) % 12; // Apr=0..Mar=11
  return { fy: `FY ${String(start).slice(-2)}-${String(start + 1).slice(-2)}`, month_idx: mi };
}

function guessCategory(text) {
  const t = String(text || '').toLowerCase();
  if (/emi|loan|rent|maintenance|electricity|water|broadband|wifi|gas/.test(t)) return 'Household & Housing';
  if (/swiggy|zomato|restaurant|cafe|coffee|grocery|bigbasket|blinkit|zepto|instamart|supermarket|dmart/.test(t)) return 'Food & Groceries';
  if (/uber|ola|fuel|petrol|diesel|flight|indigo|air|irctc|metro|fastag|hotel|travel/.test(t)) return 'Travel & Transport';
  if (/amazon|flipkart|myntra|shopping|apparel|electronics/.test(t)) return 'Shopping';
  if (/netflix|spotify|youtube|prime|apple|google|icloud|subscription/.test(t)) return 'Subscriptions';
  if (/pharmacy|hospital|doctor|medical|clinic|apollo|1mg|health/.test(t)) return 'Medical';
  if (/insurance|lic|premium/.test(t)) return 'Insurance';
  return 'General';
}

function pickField(row, patterns) {
  const keys = Object.keys(row);
  for (const re of patterns) {
    const k = keys.find((x) => re.test(x.trim()));
    if (k && row[k] !== '' && row[k] != null) return row[k];
  }
  return null;
}

function rowsFromTabular(buffer, ext) {
  if (ext === 'csv' || ext === 'txt') {
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
    return parseCsv(text, { columns: true, skip_empty_lines: true, trim: true, relax_column_count: true });
  }
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return [];
  return XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: '' });
}

function normalizeRows(rawRows, targetKind) {
  if (targetKind === 'investment_lots') {
    return rawRows
      .map((r) => {
        const tx_date = parseDate(pickField(r, [/^date/i, /trade.*date/i, /tx.*date/i]));
        const instrument = String(pickField(r, [/instrument/i, /company/i, /fund/i, /scheme/i, /symbol/i, /name/i]) || '').trim();
        const sideRaw = String(pickField(r, [/side/i, /type/i, /action/i, /tx.*type/i]) || 'Buy');
        const side = /sell|redeem/i.test(sideRaw) ? 'Sell' : /interest/i.test(sideRaw) ? 'Interest' : /deposit/i.test(sideRaw) ? 'Deposit' : 'Buy';
        const qty = parseNum(pickField(r, [/qty/i, /quantity/i, /units/i]));
        const price = parseNum(pickField(r, [/price/i, /nav/i, /rate/i]));
        const rawAmt = parseNum(pickField(r, [/amount/i, /value/i, /total/i]));
        const amount = rawAmt ? (side === 'Buy' || side === 'Deposit' ? -Math.abs(rawAmt) : Math.abs(rawAmt)) : -(qty * price);
        return { tx_date, instrument, side, qty, price, amount, notes: String(pickField(r, [/note/i, /remark/i]) || '') };
      })
      .filter((x) => x.instrument && (x.qty || x.amount));
  }

  if (targetKind === 'payouts') {
    return rawRows
      .map((r) => {
        const pay_date = parseDate(pickField(r, [/date/i]));
        const { fy } = dateToFy(pay_date);
        const instrument = String(pickField(r, [/instrument/i, /stock/i, /reit/i, /sgb/i, /company/i, /particular/i]) || '').trim();
        const kindRaw = String(pickField(r, [/kind/i, /type/i]) || instrument);
        const kind = /sgb/i.test(kindRaw) ? 'SGB' : /reit/i.test(kindRaw) ? 'REIT' : /interest/i.test(kindRaw) ? 'Interest' : 'Dividend';
        const gross_amount = Math.abs(parseNum(pickField(r, [/gross/i, /amount/i, /total/i])));
        const tds = Math.abs(parseNum(pickField(r, [/tds/i, /tax/i])));
        const net_amount = Math.abs(parseNum(pickField(r, [/net/i]))) || Math.max(0, gross_amount - tds);
        const taxable_amount = Math.abs(parseNum(pickField(r, [/taxable/i]))) || gross_amount;
        return { pay_date, fy, kind, instrument, gross_amount, taxable_amount, tds, net_amount };
      })
      .filter((x) => x.instrument && x.gross_amount > 0);
  }

  if (targetKind === 'subscriptions') {
    return rawRows
      .map((r) => {
        const billing_date = parseDate(pickField(r, [/billing/i, /date/i]));
        const entity = String(pickField(r, [/entity/i, /service/i, /merchant/i, /name/i, /payee/i]) || '').trim();
        const plan_type = String(pickField(r, [/plan/i]) || 'Standard').trim();
        const frequency = String(pickField(r, [/freq/i]) || 'Monthly').trim();
        const enrollment = String(pickField(r, [/enroll/i, /type/i]) || 'Subscription').trim();
        const total_amount = Math.abs(parseNum(pickField(r, [/total/i, /amount/i])));
        const tax_amount = Math.abs(parseNum(pickField(r, [/tax/i, /gst/i])));
        const base_amount = Math.abs(parseNum(pickField(r, [/base/i]))) || Math.max(0, total_amount - tax_amount);
        const status = String(pickField(r, [/status/i]) || 'Ongoing').trim();
        return { billing_date, entity, enrollment, plan_type, frequency, base_amount, tax_amount, total_amount, status };
      })
      .filter((x) => x.entity && x.total_amount > 0);
  }

  if (targetKind === 'payslips') {
    return rawRows
      .map((r) => {
        const pay_date = parseDate(pickField(r, [/date/i, /month/i]));
        const { fy, month_idx } = dateToFy(pay_date);
        const employer = String(pickField(r, [/employer/i, /company/i]) || 'Primary Employer').trim();
        const gross = Math.abs(parseNum(pickField(r, [/gross/i, /total.*earn/i, /earnings/i])));
        const deductions = Math.abs(parseNum(pickField(r, [/deduction/i, /total.*ded/i])));
        const tds = Math.abs(parseNum(pickField(r, [/tds/i, /income.*tax/i, /tax/i])));
        const pf_employee = Math.abs(parseNum(pickField(r, [/pf/i, /provident/i, /epf/i])));
        return { pay_date, fy, month_idx, employer, gross, deductions, tds, pf_employee };
      })
      .filter((x) => x.gross > 0);
  }

  // Default: expenses (bank / credit card statement)
  return rawRows
    .map((r) => {
      const tx_date = parseDate(pickField(r, [/^date/i, /tx.*date/i, /txn.*date/i, /value.*date/i, /posted/i]));
      const { fy, month_idx } = dateToFy(tx_date);
      const item = String(pickField(r, [/narration/i, /description/i, /particular/i, /merchant/i, /item/i, /remark/i, /details/i]) || '').trim();
      const debit = Math.abs(parseNum(pickField(r, [/debit/i, /withdrawal/i, /dr/i, /spent/i])));
      const amtCol = parseNum(pickField(r, [/amount/i, /value/i]));
      const amount = debit > 0 ? debit : amtCol < 0 ? Math.abs(amtCol) : amtCol;
      const catRaw = pickField(r, [/category/i, /group/i]);
      const category = catRaw ? String(catRaw).trim() : guessCategory(item);
      const is_fixed = /emi|rent|sip|insurance|broadband|wifi/i.test(item);
      return { tx_date, fy, month_idx, category, item, amount, is_fixed };
    })
    .filter((x) => x.item && x.amount > 0);
}

function parseFederalBankPdf(lines, fullText) {
  const periodMatch = fullText.match(/Statement of Account for the period\s+(\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})\s+to\s+(\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i);
  const issueMatch = fullText.match(/Date of Issue\s*:?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i);
  const availBalMatch = fullText.match(/Effective Available Balance\s*:?\s*([\d,]+\.\d{2})/i);
  const openMatch = fullText.match(/Opening Balance\s*:?\s*([\d,]+\.\d{2})\s*(Cr|Dr)?/i);

  const meta = {
    bank: 'Federal Bank',
    periodFrom: periodMatch ? parseDate(periodMatch[1]) : null,
    periodTo: periodMatch ? parseDate(periodMatch[2]) : null,
    dateOfIssue: issueMatch ? parseDate(issueMatch[1]) : null,
    effectiveBalance: availBalMatch ? parseNum(availBalMatch[1]) : null,
    openingBalance: openMatch ? parseNum(openMatch[1]) : null
  };

  let prevBalance = meta.openingBalance;
  const dateTok = '(?:\\d{1,2}[\\/\\-](?:\\d{1,2}|[A-Za-z]{3})[\\/\\-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2})';
  const dateStartRe = new RegExp(`^(${dateTok})(?:\\s*(${dateTok}))?(?:\\s*(.*))?$`);
  const skipRe = /^(Page \\d+ of \\d+|Date\\s*Value Date|Statement of Account|Effective Available|Opening Balance|Closing Balance|GRAND TOTAL|Total\\s)/i;

  // Group multi-line rows starting with a transaction date
  const blocks = [];
  let cur = null;
  for (const raw of lines) {
    if (skipRe.test(raw)) continue;
    const m = raw.match(dateStartRe);
    if (m) {
      // If this line is just the Value Date for the current row (before any particulars), attach it instead of starting a new row
      if (cur && !cur.d2 && !cur.parts.length && !m[2] && !m[3]) {
        cur.d2 = m[1];
        continue;
      }
      if (cur) blocks.push(cur);
      cur = { d1: m[1], d2: m[2] || null, parts: m[3] ? [m[3]] : [] };
    } else if (cur) {
      cur.parts.push(raw);
    }
  }
  if (cur) blocks.push(cur);

  const rows = [];
  for (const b of blocks) {
    const joined = b.parts.join(' ').replace(/\s+/g, ' ').trim();
    if (!joined || /opening balance/i.test(joined)) continue;

    // Match trailing: [amount] [balance] [Cr|Dr]
    // Note: pdf-parse often glues Tran ID digits to txAmt and txAmt to balance (e.g. "S1393126125.002439.83Cr").
    let txAmt = 0;
    let bal = null;
    let drcr = '';
    let body = joined;

    const endMatch = joined.match(/^(.*?)([\d,]+\.\d{2})\s*(Cr|Dr)?\s*$/i);
    if (endMatch) {
      let prefix = endMatch[1];
      let tailStr = endMatch[2];
      drcr = (endMatch[3] || '').toUpperCase();

      // If tailStr contains two glued decimals (e.g. "25.002439.83"), split at the first ".XX"
      const glued = tailStr.match(/^([\d,]+\.\d{2})([\d,]+\.\d{2})$/);
      if (glued) {
        prefix += glued[1];
        tailStr = glued[2];
      }

      // If prevBalance is known, find the exact balance suffix in tailStr or use tailStr
      bal = parseNum(tailStr);
      if (prevBalance != null) {
        // Check if prefix ends with expected |bal - prevBalance|
        const expected = Math.abs((drcr === 'DR' ? -bal : bal) - prevBalance);
        const expNoComma = expected.toFixed(2);
        const expComma = expected.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const expUs = expected.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const suf = [expNoComma, expComma, expUs].find((s) => prefix.trimEnd().endsWith(s));
        if (suf) {
          txAmt = expected;
          const idx = prefix.lastIndexOf(suf);
          body = prefix.slice(0, idx).trim();
        } else {
          // Fallback: take a separated decimal before balance, or compute from balance delta
          const sepAmt = prefix.match(/^(.*?\s)([\d,]+\.\d{2})\s*$/);
          if (sepAmt) {
            body = sepAmt[1].trim();
            txAmt = parseNum(sepAmt[2]);
          } else {
            body = prefix.trim();
            txAmt = expected;
          }
        }
      } else {
        const sepAmt = prefix.match(/^(.*?\s)([\d,]+\.\d{2})\s*$/);
        if (sepAmt) {
          body = sepAmt[1].trim();
          txAmt = parseNum(sepAmt[2]);
        } else {
          body = prefix.trim();
        }
      }
    }

    if (!txAmt || txAmt <= 0) {
      if (bal != null) prevBalance = drcr === 'DR' ? -bal : bal;
      continue;
    }

    let direction = 'Withdrawal';
    if (prevBalance != null && bal != null) {
      const signedPrev = prevBalance;
      const signedBal = drcr === 'DR' ? -bal : bal;
      if (signedBal > signedPrev + 0.01) direction = 'Deposit';
      else if (signedBal < signedPrev - 0.01) direction = 'Withdrawal';
      prevBalance = signedBal;
    } else if (bal != null) {
      prevBalance = drcr === 'DR' ? -bal : bal;
    }

    // Extract optional HH:MM(:SS) timestamp inside particulars
    const timeMatch = body.match(/\b(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)\b/i);
    const tx_date = parseDate(b.d1);
    const tx_timestamp = timeMatch ? `${tx_date} ${timeMatch[1]}` : tx_date;
    const { fy, month_idx } = dateToFy(tx_date);

    // Clean trailing Tran Type / Tran ID tokens (e.g. "UPI S12345678")
    const item = body.replace(/\s+(?:UPI|NEFT|IMPS|RTGS|TFR|CLG|CASH|ATM|POS|INT|CHQ)\s+[A-Z0-9\-\/]+$/i, '').trim() || body;

    if (direction === 'Withdrawal') {
      rows.push({
        tx_date,
        tx_timestamp,
        fy,
        month_idx,
        category: guessCategory(item),
        item,
        amount: txAmt,
        is_fixed: /emi|rent|sip|insurance|broadband|wifi/i.test(item),
        balance_after: bal
      });
    }
  }

  meta.closingBalance = prevBalance != null ? prevBalance : meta.effectiveBalance;
  return { meta, rows };
}

async function parsePdfStatement(buffer, targetKind) {
  const data = await pdfParse(buffer);
  const fullText = String(data.text || '');
  const lines = fullText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (targetKind === 'payslips') {
    const findAmt = (re) => {
      for (const l of lines) {
        if (re.test(l)) {
          const m = l.match(/([\d,]+\.\d{2}|[\d,]{4,})\s*$/);
          if (m) return parseNum(m[1]);
        }
      }
      return 0;
    };
    const pay_date = parseDate((lines.find((l) => /\d{1,2}[\/\-][A-Za-z0-9]{2,3}[\/\-]\d{2,4}/.test(l)) || '').match(/\d{1,2}[\/\-][A-Za-z0-9]{2,3}[\/\-]\d{2,4}/)?.[0]);
    const { fy, month_idx } = dateToFy(pay_date);
    const gross = findAmt(/gross\s*(earnings|salary|pay)?/i);
    const deductions = findAmt(/total\s*deduction/i);
    const tds = findAmt(/income\s*tax|tds/i);
    const pf_employee = findAmt(/\b(epf|pf|provident\s*fund)\b/i);
    return { meta: null, rows: [{ pay_date, fy, month_idx, employer: 'Primary Employer', gross, deductions, tds, pf_employee }] };
  }

  // Detect Federal Bank PDF format
  if (/federal\s*bank|FDRLINBB|Statement of Account for the period/i.test(fullText)) {
    return parseFederalBankPdf(lines, fullText);
  }

  // Generic bank / card PDF statement: match lines starting with a date and ending with an amount
  const rows = [];
  const rowRe = /^(\d{1,2}[\/\-](?:\d{1,2}|[A-Za-z]{3})[\/\-]\d{2,4})\s+(.+?)\s+([\d,]+\.\d{2}|\d{3,})(?:\s+(?:Dr|Cr|DR|CR))?(?:\s+[\d,]+\.\d{2})?$/;
  for (const l of lines) {
    const m = l.match(rowRe);
    if (!m) continue;
    const tx_date = parseDate(m[1]);
    const { fy, month_idx } = dateToFy(tx_date);
    const item = m[2].replace(/\s+/g, ' ').trim();
    const amount = parseNum(m[3]);
    if (item && amount > 0) {
      rows.push({ tx_date, tx_timestamp: tx_date, fy, month_idx, category: guessCategory(item), item, amount, is_fixed: /emi|rent/i.test(item) });
    }
  }
  return { meta: null, rows };
}

async function parseStatementFile({ buffer, originalname, targetKind }) {
  const ext = String(originalname || '').split('.').pop().toLowerCase();
  if (ext === 'pdf') {
    const parsed = await parsePdfStatement(buffer, targetKind);
    return { fileType: 'pdf', targetKind, meta: parsed.meta, rows: parsed.rows };
  }
  if (['csv', 'txt', 'xlsx', 'xls'].includes(ext)) {
    const raw = rowsFromTabular(buffer, ext);
    const rows = normalizeRows(raw, targetKind);
    return { fileType: ext, targetKind, meta: null, rows };
  }
  throw new Error(`Unsupported file type ".${ext}". Please upload CSV, XLSX, XLS, or PDF.`);
}

module.exports = { parseStatementFile, dateToFy, parseDate, parseNum };
