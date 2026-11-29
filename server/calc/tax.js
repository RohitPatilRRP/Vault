const sum = (arr) => arr.reduce((s, x) => s + (Number(x) || 0), 0);

function slabTax(inc, reg) {
  const slabs =
    reg === 'old'
      ? [[250000, 0], [500000, 0.05], [1000000, 0.2], [Infinity, 0.3]]
      : [[400000, 0], [800000, 0.05], [1200000, 0.1], [1600000, 0.15], [2000000, 0.2], [2400000, 0.25], [Infinity, 0.3]];
  let t = 0;
  let lo = 0;
  for (const [hi, r] of slabs) {
    if (inc > lo) t += (Math.min(inc, hi) - lo) * r;
    lo = hi;
  }
  return t;
}

function marginalRate(slabInc, reg) {
  if (reg === 'old') {
    return slabInc > 1000000 ? 0.3 : slabInc > 500000 ? 0.2 : slabInc > 250000 ? 0.05 : 0;
  }
  return slabInc > 2400000 ? 0.3 : slabInc > 2000000 ? 0.25 : slabInc > 1600000 ? 0.2 : slabInc > 1200000 ? 0.15 : slabInc > 800000 ? 0.1 : slabInc > 400000 ? 0.05 : 0;
}

function computeTaxForFy({ profile, payslips, payouts, now }) {
  const Y = Number(profile.fy_start || 2026);
  const regime = profile.regime === 'old' ? 'old' : 'new';
  const current = Boolean(profile.is_current);

  const grossArr = new Array(12).fill(0);
  const tdsArr = new Array(12).fill(0);
  const pfArr = new Array(12).fill(0);
  let lastIdx = -1;
  for (const p of payslips) {
    const i = Number(p.month_idx);
    if (i >= 0 && i < 12) {
      grossArr[i] += Number(p.gross || 0);
      tdsArr[i] += Number(p.tds || 0);
      pfArr[i] += Number(p.pf_employee || 0);
      if (p.gross > 0 && i > lastIdx) lastIdx = i;
    }
  }

  const ahead = current && lastIdx >= 0 ? 11 - lastIdx : 0;
  const runGross = lastIdx >= 0 ? grossArr[lastIdx] : 0;
  const runTds = lastIdx >= 0 ? tdsArr[lastIdx] : 0;
  const runPf = lastIdx >= 0 ? pfArr[lastIdx] : 0;

  const grossToDate = sum(grossArr);
  const tdsToDate = sum(tdsArr);
  const grossFY = grossToDate + ahead * runGross;
  const tdsFY = tdsToDate + ahead * runTds;
  const pfFY = sum(pfArr) + ahead * runPf;

  const oi = profile.other_income || {};
  const sgbPay = sum(payouts.filter((p) => p.kind === 'SGB').map((p) => p.taxable_amount || p.gross_amount));
  const divPay = sum(payouts.filter((p) => p.kind === 'Dividend').map((p) => p.taxable_amount || p.gross_amount));
  const reitPay = sum(payouts.filter((p) => p.kind === 'REIT').map((p) => p.taxable_amount));
  const reitTds = sum(payouts.filter((p) => p.kind === 'REIT').map((p) => p.tds));

  const inc = {
    bonus: Number(oi.bonus || 0),
    sav: Number(oi.sav || 0),
    fd: Number(oi.fd || 0),
    sgb: Math.max(Number(oi.sgb || 0), sgbPay),
    div: Math.max(Number(oi.div || 0), divPay),
    reit: Math.max(Number(oi.reit || 0), reitPay),
    stcg: Number(oi.stcg || 0),
    ltcg: Number(oi.ltcg || 0)
  };

  const dOldRaw = profile.deductions_old || {};
  const dOld = {
    hra: Number(dOldRaw.hra || 0),
    hlInt: Number(dOldRaw.hlInt || 0),
    c80: Number(dOldRaw.c80 || 0) + pfFY,
    medSelf: Number(dOldRaw.medSelf || 0),
    medPar: Number(dOldRaw.medPar || 0),
    nps1b: Number(dOldRaw.nps1b || 0)
  };

  const bothRaw = profile.deductions_both || {};
  const both = {
    nps2: Number(bothRaw.nps2 || 0),
    leave: Number(bothRaw.leave || 0)
  };

  const paidRaw = profile.paid || {};
  const adv = Array.isArray(paidRaw.adv) ? paidRaw.adv.map((x) => Number(x || 0)) : [0, 0, 0, 0];
  while (adv.length < 4) adv.push(0);
  const tdsOther = Math.max(Number(paidRaw.tdsOther || 0), reitTds);
  const sat = Number(paidRaw.sat || 0);

  const grossInc = grossFY + sum(Object.values(inc));

  const calc = (reg) => {
    const std = reg === 'old' ? 50000 : 75000;
    const dd =
      reg === 'old'
        ? std +
          dOld.hra +
          Math.min(dOld.hlInt, 200000) +
          Math.min(dOld.c80, 150000) +
          Math.min(dOld.medSelf, 25000) +
          Math.min(dOld.medPar, 50000) +
          Math.min(inc.sav, 10000) +
          Math.min(dOld.nps1b, 50000) +
          both.nps2 +
          both.leave
        : std + both.nps2 + both.leave;
    const slabInc = Math.max(0, grossInc - dd - inc.stcg - inc.ltcg);
    const slab = slabTax(slabInc, reg);
    const rebate =
      reg === 'old'
        ? slabInc <= 500000 ? Math.min(12500, slab) : 0
        : slabInc <= 1200000 ? Math.min(60000, slab) : 0;
    const special = inc.stcg * 0.2 + Math.max(0, inc.ltcg - 125000) * 0.125;
    const total = slabInc + inc.stcg + inc.ltcg;
    const sr = total > 5e7 ? (reg === 'old' ? 0.37 : 0.25) : total > 2e7 ? 0.25 : total > 1e7 ? 0.15 : total > 5e6 ? 0.1 : 0;
    const base = slab - rebate;
    const sur = base * sr + special * Math.min(sr, 0.15);
    const cess = (base + special + sur) * 0.04;
    const marg = marginalRate(slabInc, reg) * (1 + sr) * 1.04;
    return { tax: Math.round(base + special + sur + cess), std, dd, slabInc, slab, rebate, special, sr, sur, cess, marg };
  };

  const old = calc('old');
  const neu = calc('new');
  const sel = regime === 'old' ? old : neu;

  const advPaid = sum(adv);
  const paidSoFar = tdsToDate + tdsOther + advPaid + sat;
  const netDue = Math.max(0, sel.tax - tdsFY - tdsOther);
  const applies = netDue >= 10000;

  const SCHED = [
    { q: 'Q1', due: new Date(Date.UTC(Y, 5, 15)), pct: 0.15, safe: 0.12, months: 3 },
    { q: 'Q2', due: new Date(Date.UTC(Y, 8, 15)), pct: 0.45, safe: 0.36, months: 3 },
    { q: 'Q3', due: new Date(Date.UTC(Y, 11, 15)), pct: 0.75, safe: 0.75, months: 3 },
    { q: 'Q4', due: new Date(Date.UTC(Y + 1, 2, 15)), pct: 1, safe: 1, months: 1 }
  ];
  let cum = 0;
  const sched = SCHED.map((s, i) => {
    cum += adv[i];
    const req = netDue * s.pct;
    const gap = Math.max(0, req - cum);
    return {
      q: s.q,
      due: s.due.toISOString().slice(0, 10),
      pct: s.pct,
      req: Math.round(req),
      paidCum: Math.round(cum),
      gap: Math.round(gap),
      past: s.due < now,
      int: applies && cum < netDue * s.safe ? Math.round(gap * 0.01 * s.months) : 0
    };
  });

  const filingDate = new Date(Date.UTC(Y + 1, 6, 31));
  const s424Months = Math.max(0, (filingDate.getUTCFullYear() - (Y + 1)) * 12 + filingDate.getUTCMonth() - 3 + 1);
  const s424 = applies && advPaid < 0.9 * netDue ? Math.round(Math.max(0, netDue - advPaid) * 0.01 * s424Months) : 0;

  const working = [
    { k: 'h', l: 'Income', v: null },
    { k: 'i', l: 'Salary (projected)', v: Math.round(grossFY) },
    { k: 'i', l: 'Other income', v: Math.round(grossInc - grossFY) },
    { k: 's', l: 'Gross total income', v: Math.round(grossInc) },
    { k: 'h', l: 'Deductions', v: null },
    { k: 'i', l: 'Standard deduction', v: -sel.std },
    { k: 'i', l: 'Other deductions', v: -Math.round(sel.dd - sel.std) },
    { k: 's', l: 'Taxable slab income', v: Math.round(sel.slabInc) },
    { k: 'h', l: 'Tax', v: null },
    { k: 'i', l: 'Slab tax', v: Math.round(sel.slab) },
    { k: 'i', l: 'Rebate u/s 87A', v: -Math.round(sel.rebate) },
    { k: 'i', l: 'Capital gains tax', v: Math.round(sel.special) },
    { k: 'i', l: 'Surcharge & 4% cess', v: Math.round(sel.sur + sel.cess) },
    { k: 't', l: 'Total tax liability', v: sel.tax },
    { k: 'r', l: 'Effective rate', v: grossInc > 0 ? sel.tax / grossInc : 0 }
  ];

  return {
    fy: profile.fy,
    current,
    regime,
    liab: sel.tax,
    grossInc: Math.round(grossInc),
    paid: Math.round(paidSoFar),
    tds: Math.round(tdsToDate + tdsOther),
    adv: Math.round(advPaid),
    balance: Math.round(sel.tax - paidSoFar),
    oldTax: old.tax,
    newTax: neu.tax,
    netDue: Math.round(netDue),
    applies,
    tdsAhead: Math.round(tdsFY - tdsToDate),
    afterTds: Math.round(sel.tax - tdsFY - tdsOther - advPaid - sat),
    sched,
    s424,
    s424Months,
    filing: filingDate.toISOString().slice(0, 10),
    marginal: sel.marg,
    sr: sel.sr,
    ltcgUsed: inc.ltcg,
    sheet: 'PostgreSQL',
    working
  };
}

module.exports = { computeTaxForFy, slabTax };
