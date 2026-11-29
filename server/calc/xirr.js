const MS_PER_DAY = 86400000;

function toDate(v) {
  if (v instanceof Date) return v;
  return new Date(String(v).slice(0, 10) + 'T00:00:00Z');
}

function dayKey(d) {
  const dt = toDate(d);
  return dt.toISOString().slice(0, 10);
}

/**
 * Newton-Raphson XIRR calculation for cashflows [{ date, amount }].
 * Negative = outflow (buy/deposit), Positive = inflow (sell/current value).
 */
function calcXirr(flows, guess = 0.1) {
  if (!flows || flows.length < 2) return NaN;
  const hasPos = flows.some((f) => f.amount > 0);
  const hasNeg = flows.some((f) => f.amount < 0);
  if (!hasPos || !hasNeg) return NaN;

  const t0 = toDate(flows[0].date).getTime();
  const yrs = flows.map((f) => (toDate(f.date).getTime() - t0) / (365.25 * MS_PER_DAY));
  let r = guess;

  for (let i = 0; i < 60; i++) {
    let f = 0;
    let df = 0;
    for (let j = 0; j < flows.length; j++) {
      const y = yrs[j];
      const base = 1 + r;
      if (base <= 0) return NaN;
      const term = Math.pow(base, -y);
      f += flows[j].amount * term;
      df -= y * flows[j].amount * Math.pow(base, -y - 1);
    }
    if (Math.abs(f) < 1e-6) return r;
    if (Math.abs(df) < 1e-10) break;
    const next = r - f / df;
    if (Math.abs(next - r) < 1e-7) return next;
    r = Math.max(-0.99, Math.min(10, next));
  }
  return NaN;
}

function taxRuleForHolding(h, marginal, sr) {
  const tx = String(h.taxation || '').trim();
  const mult = (1 + Math.min(sr || 0, 0.15)) * 1.04;
  if (/^\d/.test(tx) || /equity/i.test(tx)) {
    return {
      kind: 'equity',
      ltDays: 365,
      st: 0.2 * mult,
      lt: 0.125 * mult,
      exempt: true,
      note: 'Listed equity rules: long term after 12 months. Short term at 20%, long term at 12.5% above the ₹1,25,000 a year exempt, plus surcharge and cess.'
    };
  }
  if (/tax\s*free/i.test(tx)) {
    return { kind: 'free', note: 'Marked tax free.' };
  }
  if (/commodit|equit|gold|silver/i.test(h.cls || '')) {
    return {
      kind: 'slab-lt',
      ltDays: 730,
      st: marginal,
      lt: 0.125 * mult,
      note: `Long term after 24 months at 12.5% plus surcharge and cess. Short term at your slab rate, ${(marginal * 100).toFixed(2)}%.`
    };
  }
  return {
    kind: 'slab',
    st: marginal,
    note: `All gains at your slab rate, ${(marginal * 100).toFixed(2)}%, however long it is held.`
  };
}

function computeHoldingLots(h, lots, fdRate, marginal, sr, exemptLeft, now) {
  if (!lots || !lots.length) return {};
  const sorted = lots
    .slice()
    .map((l) => ({
      d: toDate(l.tx_date),
      side: String(l.side || 'Buy').toLowerCase(),
      qty: l.qty != null ? Number(l.qty) : NaN,
      price: l.price != null ? Number(l.price) : NaN,
      amt: Number(l.amount || 0),
      what: l.notes || ''
    }))
    .sort((a, b) => a.d - b.d);

  const yrs = (d) => (now - d) / (365.25 * MS_PER_DAY);
  const days = (d) => Math.floor((now - d) / MS_PER_DAY);
  const cash = sorted.filter((l) => !isNaN(l.amt) && l.side !== 'interest');
  const invested = cash.reduce((s, l) => s - l.amt, 0);

  const byYear = {};
  let cum = 0;
  for (const l of cash) {
    cum += -l.amt;
    byYear[l.d.getUTCFullYear()] = cum;
  }

  const afterFd = fdRate * (1 - marginal);
  const fdValue = cash.reduce((s, l) => s + (-l.amt * Math.pow(1 + fdRate, Math.max(0, yrs(l.d)))), 0);
  const fdAfterTax = cash.reduce((s, l) => s + (-l.amt * Math.pow(1 + afterFd, Math.max(0, yrs(l.d)))), 0);

  const rule = taxRuleForHolding(h, marginal, sr);
  const unitBased = sorted.some((l) => l.side === 'buy' && !isNaN(l.qty) && l.qty > 0);
  const val = Number(h.val || 0);

  // Compute XIRR if not manually overridden
  let xirr = h.manual_xirr != null ? Number(h.manual_xirr) : NaN;
  if (!Number.isFinite(xirr) && cash.length && val > 0) {
    const flows = cash.map((l) => ({ date: l.d, amount: l.amt }));
    flows.push({ date: now, amount: val });
    xirr = calcXirr(flows);
  }

  if (!unitBased) {
    const lines = sorted.map((l) => ({
      k: dayKey(l.d),
      side: l.side === 'interest' ? 'Interest' : l.side === 'deposit' ? 'Deposit' : l.side.charAt(0).toUpperCase() + l.side.slice(1),
      amt: l.side === 'interest' ? (isNaN(l.price) ? Math.abs(l.amt) : l.price) : Math.abs(l.amt),
      days: days(l.d)
    }));
    const interest = lines.filter((x) => x.side === 'Interest').reduce((s, x) => s + (x.amt || 0), 0);
    const gross = val - invested;
    const tax = rule.kind === 'free' ? 0 : Math.max(0, gross) * (rule.st || 0);
    return {
      xirr,
      lotsSummary: { n: sorted.filter((l) => /buy|deposit/.test(l.side)).length, first: dayKey(sorted[0].d), invested },
      investedByYear: Object.keys(byYear).map((y) => ({ y: Number(y), v: byYear[y] })),
      fdCompare: { rate: fdRate, marginal, fdValue, fdAfterTax, invested },
      ledger: { kind: 'cash', lines: lines.reverse(), interest, deposits: invested, rule: rule.kind, ruleNote: rule.note },
      exitTax: { st: 0, lt: 0, gross, tax, net: gross - tax, lines: [], basis: h.taxation || '', note: rule.note }
    };
  }

  const buys = sorted
    .filter((l) => l.side === 'buy' && l.qty > 0)
    .map((l) => ({
      d: l.d,
      qty: l.qty,
      qty0: l.qty,
      cost: !isNaN(l.amt) && l.amt ? Math.abs(l.amt) : l.qty * (l.price || 0)
    }));

  for (const s of sorted.filter((l) => l.side === 'sell' || (l.side === 'buy' && l.qty < 0))) {
    let q = Math.abs(s.qty || 0);
    for (const b of buys) {
      if (b.d > s.d || q <= 0) continue;
      const t = Math.min(b.qty, q);
      b.qty -= t;
      q -= t;
    }
  }

  const units = buys.reduce((s, b) => s + Math.max(0, b.qty), 0);
  const price = units && val ? val / units : (h.current_price != null ? Number(h.current_price) : null);

  const L = buys.map((b) => {
    const left = Math.max(0, b.qty);
    const costLeft = b.qty0 ? (b.cost * left) / b.qty0 : 0;
    const value = price != null ? left * price : null;
    const dd = days(b.d);
    const term = rule.kind === 'free' ? 'Tax free' : rule.kind === 'slab' ? 'Slab' : dd > rule.ltDays ? 'LT' : 'ST';
    return {
      k: dayKey(b.d),
      side: 'Buy',
      qty: b.qty0,
      unitCost: b.qty0 ? b.cost / b.qty0 : 0,
      cost: b.cost,
      left,
      price,
      value,
      gain: value != null && left > 1e-9 ? value - costLeft : null,
      days: dd,
      term,
      tax: 0
    };
  });

  const sumG = (t) => L.filter((x) => x.term === t && x.gain != null).reduce((s, x) => s + x.gain, 0);
  const st = sumG('ST') + sumG('Slab');
  const lt = sumG('LT');
  let stTax = 0;
  let ltTax = 0;
  let taxLines = [];

  if (rule.kind === 'equity') {
    stTax = Math.max(0, st) * rule.st;
    ltTax = Math.max(0, lt - exemptLeft) * rule.lt;
    taxLines = [
      ['Short term · 20% plus surcharge and cess', st, stTax],
      [`Long term · 12.5% after ₹${Math.round(exemptLeft).toLocaleString('en-IN')} exempt, plus surcharge and cess`, lt, ltTax]
    ];
  } else if (rule.kind === 'slab-lt') {
    stTax = Math.max(0, st) * rule.st;
    ltTax = Math.max(0, lt) * rule.lt;
    taxLines = [
      [`Short term · slab rate ${(rule.st * 100).toFixed(2)}%`, st, stTax],
      ['Long term · 12.5% plus surcharge and cess', lt, ltTax]
    ];
  } else if (rule.kind === 'slab') {
    stTax = Math.max(0, st) * rule.st;
    taxLines = [[`Gain at slab rate ${(rule.st * 100).toFixed(2)}%`, st, stTax]];
  }

  const share = (terms, total) => {
    const pos = L.filter((x) => terms.includes(x.term) && x.gain > 0);
    const g = pos.reduce((s, x) => s + x.gain, 0);
    pos.forEach((x) => { x.tax = g ? (total * x.gain) / g : 0; });
  };
  share(['ST', 'Slab'], stTax);
  share(['LT'], ltTax);

  const S = sorted
    .filter((l) => l.side === 'sell' || (l.side === 'buy' && l.qty < 0))
    .map((l) => ({
      k: dayKey(l.d),
      side: /billing|charge/i.test(l.what) ? 'Charge' : 'Sell',
      qty: Math.abs(l.qty || 0),
      unitCost: l.price || 0,
      cost: !isNaN(l.amt) ? Math.abs(l.amt) : null,
      days: days(l.d),
      what: l.what
    }));

  const gross = st + lt;
  const tax = Math.max(0, stTax + ltTax);
  return {
    xirr,
    lotsSummary: { n: sorted.filter((l) => /buy|deposit/.test(l.side)).length, first: dayKey(sorted[0].d), invested },
    investedByYear: Object.keys(byYear).map((y) => ({ y: Number(y), v: byYear[y] })),
    fdCompare: { rate: fdRate, marginal, fdValue, fdAfterTax, invested },
    ledger: {
      kind: 'units',
      unit: /physical gold|physical silver/i.test(h.vehicle || '') ? 'g' : 'units',
      price,
      units,
      lines: L.concat(S).sort((a, b) => (a.k < b.k ? 1 : -1)),
      rule: rule.kind,
      ruleNote: rule.note,
      ltDays: rule.ltDays || null
    },
    exitTax: {
      st,
      lt,
      gross,
      tax,
      net: gross - tax,
      lines: taxLines.filter((x) => x[1] || x[2]),
      basis: h.taxation || '',
      note: rule.note
    }
  };
}

module.exports = { calcXirr, computeHoldingLots, dayKey, toDate };
