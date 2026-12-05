const { query } = require('../db/pool');
const { computeHoldingLots, dayKey } = require('./xirr');
const { computeTaxForFy } = require('./tax');

const FY_MONTHS = ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar'];
const sum = (arr) => arr.reduce((s, x) => s + (Number(x) || 0), 0);

function currentFyInfo(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth(); // 0=Jan..11=Dec
  const start = m >= 3 ? y : y - 1;
  const mi = (m + 9) % 12; // Apr=0..Mar=11
  const fy = `FY ${String(start).slice(-2)}-${String(start + 1).slice(-2)}`;
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return { start, fy, mi, day: now.getUTCDate(), dim: daysInMonth };
}

function groupBySum(items, keyFn, valFn) {
  const map = {};
  for (const it of items) {
    const k = keyFn(it) || 'Other';
    map[k] = (map[k] || 0) + (Number(valFn(it)) || 0);
  }
  return Object.keys(map)
    .map((k) => ({ k, v: map[k] }))
    .sort((a, b) => b.v - a.v);
}

async function buildAppData({ from = null, to = null } = {}) {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const fyInfo = currentFyInfo(now);

  const [
    settingsRes,
    holdingsRes,
    lotsRes,
    snapsRes,
    marketsRes,
    expensesRes,
    payslipsRes,
    taxRes,
    payoutsRes,
    loansRes,
    loanEventsRes,
    epfRes,
    rewardProgsRes,
    rewardLotsRes,
    insRes,
    subsRes,
    lockerMetaRes,
    lockerVisitsRes
  ] = await Promise.all([
    query('SELECT key, value FROM settings'),
    query('SELECT * FROM holdings ORDER BY id'),
    query('SELECT * FROM investment_lots ORDER BY tx_date, id'),
    query('SELECT * FROM net_worth_snapshots ORDER BY snap_date'),
    query('SELECT * FROM market_quotes ORDER BY id'),
    query('SELECT * FROM expenses ORDER BY tx_date, id'),
    query('SELECT * FROM payslips ORDER BY fy DESC, month_idx'),
    query('SELECT * FROM tax_profiles ORDER BY fy_start DESC'),
    query('SELECT * FROM payouts ORDER BY pay_date, id'),
    query('SELECT * FROM loans ORDER BY id LIMIT 1'),
    query('SELECT * FROM loan_events ORDER BY event_date, id'),
    query('SELECT * FROM epf_passbook ORDER BY tx_date, id'),
    query('SELECT * FROM reward_programmes ORDER BY id'),
    query('SELECT * FROM reward_lots ORDER BY tx_date, id'),
    query('SELECT * FROM insurance_policies ORDER BY person, insurer, premium_date, id'),
    query('SELECT * FROM subscriptions ORDER BY entity, billing_date, id'),
    query('SELECT * FROM locker_meta ORDER BY id'),
    query('SELECT * FROM locker_visits ORDER BY visit_date DESC, id DESC')
  ]);

  const settings = {};
  for (const r of settingsRes.rows) settings[r.key] = r.value;
  const fdRate = Number(settings.fd_rate?.value ?? 0.0625);
  const targetCfg = settings.target_nw || { value: 25000000, date: '2028-03-31' };
  const emiGuard = settings.emi_guard || { account: 'Example Bank', vehicle: 'Savings', min: 50000, emiDay: 5, daysBefore: 4 };
  const closeLabel = settings.close_label?.value || 'Midnight';

  // --- Tax & Payslips ---
  const taxProfiles = taxRes.rows.length
    ? taxRes.rows
    : [{ fy: fyInfo.fy, fy_start: fyInfo.start, regime: 'new', is_current: true, other_income: {}, deductions_old: {}, deductions_both: {}, paid: {} }];

  const taxList = taxProfiles.map((prof) => {
    const fySlips = payslipsRes.rows.filter((p) => p.fy === prof.fy);
    const fyPayouts = payoutsRes.rows.filter((p) => p.fy === prof.fy);
    return computeTaxForFy({ profile: prof, payslips: fySlips, payouts: fyPayouts, now });
  });
  const curTax = taxList.find((t) => t.current) || taxList[0];
  const marginal = curTax ? curTax.marginal : 0.312;
  const sr = curTax ? curTax.sr : 0;
  let exemptLeft = Math.max(0, 125000 - (curTax?.ltcgUsed || 0));

  const payslipGroups = {};
  for (const p of payslipsRes.rows) {
    if (!payslipGroups[p.fy]) {
      const m = String(p.fy).match(/(\d{2,4})/);
      const y = m ? (Number(m[1]) < 100 ? 2000 + Number(m[1]) : Number(m[1])) : fyInfo.start;
      payslipGroups[p.fy] = { fy: p.fy, y, sheet: 'PostgreSQL', months: Array.from({ length: 12 }, () => ({ gross: 0, ded: 0, tds: 0, pf: 0, lines: [] })) };
    }
    const i = Number(p.month_idx);
    if (i >= 0 && i < 12) {
      const slot = payslipGroups[p.fy].months[i];
      slot.gross += Number(p.gross || 0);
      slot.ded += Number(p.deductions || 0);
      slot.tds += Number(p.tds || 0);
      slot.pf += Number(p.pf_employee || 0);
      if (Array.isArray(p.lines) && p.lines.length) slot.lines = slot.lines.concat(p.lines);
      else slot.lines.push({ sec: 'e', item: p.employer || 'Salary', v: Number(p.gross || 0) });
    }
  }
  const payslips = Object.values(payslipGroups).sort((a, b) => b.y - a.y);

  // --- Holdings & Lots ---
  const lotsByHolding = {};
  for (const l of lotsRes.rows) {
    (lotsByHolding[l.holding_id] = lotsByHolding[l.holding_id] || []).push(l);
  }

  const holdingsMap = {};
  const allHoldings = [];
  for (const row of holdingsRes.rows) {
    const val = row.units != null && row.current_price != null && Number(row.units) > 0 && Number(row.current_price) > 0
      ? Number(row.units) * Number(row.current_price)
      : Number(row.val || 0);
    const lots = lotsByHolding[row.id] || [];
    const lotCalc = computeHoldingLots({ ...row, val }, lots, fdRate, marginal, sr, exemptLeft, now);
    if (lotCalc.exitTax && lotCalc.exitTax.lt > 0 && lotCalc.ledger?.rule === 'equity') {
      exemptLeft = Math.max(0, exemptLeft - lotCalc.exitTax.lt);
    }
    const item = {
      id: row.id,
      key: row.holding_key,
      name: row.name,
      g: row.grp,
      cls: row.cls,
      cust: row.custodian,
      veh: row.vehicle,
      fn: row.purpose,
      liq: row.liquidity,
      val,
      prev: row.prev_val != null ? Number(row.prev_val) : null,
      xirr: Number.isFinite(lotCalc.xirr) ? lotCalc.xirr : (row.manual_xirr != null ? Number(row.manual_xirr) : null),
      excluded: row.excluded,
      lots: lotCalc.lotsSummary || null,
      investedByYear: lotCalc.investedByYear || null,
      fdCompare: lotCalc.fdCompare || null,
      ledger: lotCalc.ledger || null,
      exitTax: lotCalc.exitTax || null
    };
    holdingsMap[row.holding_key] = item;
    if (!row.excluded) allHoldings.push(item);
  }

  const assetsList = allHoldings.filter((h) => h.g === 'Asset');
  const liabList = allHoldings.filter((h) => h.g === 'Liability');
  const totalAssets = sum(assetsList.map((h) => h.val));
  const totalLiab = sum(liabList.map((h) => h.val));
  const nw = totalAssets - totalLiab;

  // --- Net worth series & deltas ---
  const series = snapsRes.rows.map((s) => ({
    k: dayKey(s.snap_date),
    nw: Number(s.nw),
    assets: Number(s.assets),
    liab: Number(s.liab)
  }));
  const lastSnap = series.length ? series[series.length - 1] : null;
  const prevNw = lastSnap ? lastSnap.nw : sum(allHoldings.map((h) => (h.g === 'Asset' ? 1 : -1) * (h.prev != null ? h.prev : h.val)));
  const findCloseDaysAgo = (days) => {
    const target = now.getTime() - days * 86400000;
    let best = null;
    for (const s of series) {
      const dt = new Date(s.k + 'T00:00:00Z').getTime();
      if (!best || Math.abs(dt - target) < Math.abs(new Date(best.k + 'T00:00:00Z').getTime() - target)) best = s;
    }
    return best;
  };
  const d7 = findCloseDaysAgo(7);
  const d30 = findCloseDaysAgo(30);
  const deltas = [
    { l: 'Since yesterday', d: nw - prevNw, base: prevNw },
    ...(d7 ? [{ l: '7 days', d: nw - d7.nw, base: d7.nw }] : []),
    ...(d30 ? [{ l: '30 days', d: nw - d30.nw, base: d30.nw }] : [])
  ];

  const movers = allHoldings
    .filter((h) => h.prev != null && h.prev !== h.val)
    .map((h) => {
      const d = (h.g === 'Asset' ? 1 : -1) * (h.val - h.prev);
      return { key: h.key, name: h.name, cust: h.cust, val: h.val, d, p: h.prev ? d / h.prev : 0 };
    })
    .sort((a, b) => Math.abs(b.d) - Math.abs(a.d))
    .slice(0, 5);

  // --- Markets ---
  const markets = marketsRes.rows.map((m) => ({
    id: m.id,
    label: m.label,
    kind: m.kind,
    val: Number(m.val),
    dayPct: m.day_pct != null ? Number(m.day_pct) : null,
    asOf: m.as_of || ''
  }));

  // --- Income ---
  const curFy = curTax?.fy || fyInfo.fy;
  const curSlips = payslipGroups[curFy]?.months || Array.from({ length: 12 }, () => ({ gross: 0, ded: 0, tds: 0, pf: 0 }));
  const salaryM = curSlips.map((m) => m.gross);
  const lastPayIdx = salaryM.map((v) => v > 0).lastIndexOf(true);
  const curPayouts = payoutsRes.rows.filter((p) => p.fy === curFy);
  const payoutM = (kind) => {
    const arr = new Array(12).fill(0);
    for (const p of curPayouts.filter((x) => x.kind === kind)) {
      const dt = new Date(p.pay_date);
      const mi = (dt.getUTCMonth() + 9) % 12;
      arr[mi] += Number(p.net_amount || p.gross_amount || 0);
    }
    return arr;
  };
  const sgbM = payoutM('SGB');
  const reitM = payoutM('REIT');
  const divM = payoutM('Dividend');
  const monthTotInc = FY_MONTHS.map((_, i) => salaryM[i] + sgbM[i] + reitM[i] + divM[i]);
  const incToDate = sum(monthTotInc.slice(0, Math.max(0, lastPayIdx + 1)));
  const aheadM = lastPayIdx >= 0 ? 11 - lastPayIdx : 0;
  const fyEstInc = incToDate + aheadM * (lastPayIdx >= 0 ? salaryM[lastPayIdx] : 0);

  const sources = [
    { n: 'Salary', kind: 'salary', monthly: true, m: salaryM, fy: sum(salaryM) + aheadM * (lastPayIdx >= 0 ? salaryM[lastPayIdx] : 0) },
    { n: 'SGB interest', kind: 'payout', monthly: true, m: sgbM, fy: sum(sgbM) },
    { n: 'REIT distributions', kind: 'payout', monthly: true, m: reitM, fy: sum(reitM) },
    { n: 'Dividends', kind: 'payout', monthly: true, m: divM, fy: sum(divM) }
  ].filter((s) => s.fy > 0 || s.kind === 'salary');

  // --- Spend ---
  const hasRange = Boolean(from || to);
  const inRange = (d) => {
    const k = dayKey(d);
    if (from && k < from) return false;
    if (to && k > to) return false;
    return true;
  };
  const fyExpenses = hasRange
    ? expensesRes.rows.filter((e) => inRange(e.tx_date))
    : expensesRes.rows.filter((e) => e.fy === curFy);
  const spendTxs = fyExpenses
    .slice()
    .sort((a, b) => (dayKey(a.tx_date) < dayKey(b.tx_date) ? 1 : -1) || b.id - a.id)
    .slice(0, 200)
    .map((e) => ({
      id: e.id,
      k: dayKey(e.tx_date),
      cat: e.category,
      item: e.item,
      v: Number(e.amount || 0),
      fixed: Boolean(e.is_fixed)
    }));
  const rangeTotal = sum(fyExpenses.map((e) => e.amount));
  const spendMonthTot = new Array(12).fill(0);
  const catMap = {};
  for (const e of fyExpenses) {
    const mi = Number(e.month_idx);
    const amt = Number(e.amount || 0);
    if (mi >= 0 && mi < 12) spendMonthTot[mi] += amt;
    if (!catMap[e.category]) catMap[e.category] = { k: e.category, m: new Array(12).fill(0), items: {} };
    catMap[e.category].m[mi] += amt;
    if (!catMap[e.category].items[e.item]) catMap[e.category].items[e.item] = { n: e.item, m: new Array(12).fill(0), fixed: e.is_fixed };
    catMap[e.category].items[e.item].m[mi] += amt;
  }
  const activeMi = fyInfo.mi;
  const usedMonths = spendMonthTot.slice(0, activeMi + 1).filter((v) => v > 0).length || 1;
  const spendYtd = sum(spendMonthTot.slice(0, activeMi + 1));
  const monthAvg = spendYtd / usedMonths;
  const thisMonthSpend = spendMonthTot[activeMi] || 0;
  const pace = monthAvg > 0 ? thisMonthSpend / monthAvg : 1;

  const cats = Object.values(catMap)
    .map((c) => {
      const act = c.m[activeMi] || 0;
      const ytd = sum(c.m.slice(0, activeMi + 1));
      const year = sum(c.m);
      const earlier = c.m.slice(0, activeMi).filter((v) => v > 0);
      const usual = earlier.length ? sum(earlier) / earlier.length : act;
      const items = Object.values(c.items)
        .map((it) => ({
          n: it.n,
          v: it.m[activeMi] || 0,
          year: sum(it.m),
          usual: activeMi > 0 ? sum(it.m.slice(0, activeMi)) / Math.max(1, activeMi) : it.m[0] || 0,
          fixed: it.fixed
        }))
        .sort((a, b) => b.v - a.v);
      return {
        k: c.k,
        act,
        year,
        ytd,
        usual,
        trend: FY_MONTHS.slice(0, activeMi + 1).map((m, i) => ({ m, v: c.m[i] })),
        items
      };
    })
    .sort((a, b) => b.ytd - a.ytd);

  // --- Rewards ---
  const rewardProgrammes = rewardProgsRes.rows.map((pg) => {
    const rLots = rewardLotsRes.rows.filter((l) => l.programme_id === pg.id);
    const earned = sum(rLots.filter((l) => Number(l.pts) > 0).map((l) => l.pts));
    const redeemed = sum(rLots.filter((l) => Number(l.pts) < 0).map((l) => Math.abs(l.pts)));
    const bal = Number(pg.pts_balance || Math.max(0, earned - redeemed));
    const rate = Number(pg.paise_per_pt || 25) / 100;
    let rem = bal;
    const lines = rLots
      .slice()
      .sort((a, b) => (a.tx_date < b.tx_date ? 1 : -1))
      .map((l) => {
        const pts = Number(l.pts);
        const left = pts > 0 ? Math.min(pts, rem) : 0;
        if (pts > 0) rem = Math.max(0, rem - left);
        return {
          k: dayKey(l.tx_date),
          pts,
          left,
          exp: l.expiry_date ? dayKey(l.expiry_date) : null,
          status: pts > 0 && left === 0 ? 'Used' : 'Active'
        };
      });
    const nextLot = lines.filter((l) => l.left > 0 && l.exp).sort((a, b) => (a.exp > b.exp ? 1 : -1))[0];
    return {
      id: pg.id,
      n: pg.name,
      pts: bal,
      rate,
      val: bal * rate,
      earned,
      used: Math.max(0, earned - bal),
      nextExp: nextLot?.exp || null,
      nextPts: nextLot?.left || 0,
      lines
    };
  });

  // --- Loan ---
  let loanData = null;
  if (loansRes.rows.length) {
    const L = loansRes.rows[0];
    const evs = loanEventsRes.rows.filter((e) => e.loan_id === L.id);
    const lastEv = evs[evs.length - 1];
    const outstanding = lastEv?.balance_after != null ? Number(lastEv.balance_after) : Number(L.disbursed || 0);
    const prepaid = sum(evs.filter((e) => e.kind === 'Prepayment').map((e) => e.principal || e.amount));
    const interestPaid = sum(evs.map((e) => e.interest || 0));
    const rate = Number(L.rate || 0.085);
    const emi = Number(L.emi || 0);
    let bal = outstanding;
    let monthsLeft = 0;
    let interestLeft = 0;
    const rM = rate / 12;
    while (bal > 1 && emi > bal * rM && monthsLeft < 480) {
      const intM = bal * rM;
      interestLeft += intM;
      bal -= emi - intM;
      monthsLeft++;
    }
    loanData = {
      id: L.id,
      name: L.name,
      bank: L.bank,
      provider: L.provider,
      sanctioned: Number(L.sanctioned),
      disbursed: Number(L.disbursed),
      tenure: L.tenure_months,
      firstEmi: L.first_emi_date ? dayKey(L.first_emi_date) : null,
      rate,
      emi,
      emiDay: L.emi_day,
      debitFrom: L.debit_from,
      outstanding,
      prepaid,
      interestPaid,
      monthsLeft,
      interestLeft: Math.round(interestLeft),
      events: evs.map((e) => ({
        k: dayKey(e.event_date),
        type: e.kind.toLowerCase(),
        principal: Number(e.principal || 0),
        interest: Number(e.interest || 0),
        bal: e.balance_after != null ? Number(e.balance_after) : null
      }))
    };
  }

  // --- EMI Alert ---
  let emiAlert = null;
  if (loanData && loanData.emi > 0) {
    const bankHolding = assetsList.find((h) => new RegExp(emiGuard.account || 'bank', 'i').test(h.cust) && new RegExp(emiGuard.vehicle || 'savings', 'i').test(h.veh));
    if (bankHolding && bankHolding.val < (emiGuard.min || 50000)) {
      const due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), loanData.emiDay || 5));
      if (due < now) due.setUTCMonth(due.getUTCMonth() + 1);
      emiAlert = {
        bank: bankHolding.cust,
        bal: bankHolding.val,
        emi: loanData.emi,
        min: emiGuard.min || 50000,
        due: dayKey(due),
        critical: bankHolding.val < loanData.emi
      };
    }
  }

  // --- Invest ---
  const portHoldings = assetsList.filter((h) => !/savings|rewards|voucher/i.test(h.veh));
  const investTotal = sum(portHoldings.map((h) => h.val));
  const alloc = {
    purpose: groupBySum(portHoldings, (h) => h.fn, (h) => h.val),
    cls: groupBySum(portHoldings, (h) => h.cls, (h) => h.val),
    liq: groupBySum(portHoldings, (h) => h.liq, (h) => h.val),
    cust: groupBySum(portHoldings, (h) => h.cust, (h) => h.val)
  };
  const typeMap = {};
  for (const h of portHoldings) {
    const t = h.veh || h.cls || 'Other';
    if (!typeMap[t]) typeMap[t] = { k: t, v: 0, items: [] };
    typeMap[t].v += h.val;
    typeMap[t].items.push({ key: h.key, name: h.name, cust: h.cust, val: h.val, xirr: h.xirr });
  }
  const types = Object.values(typeMap).sort((a, b) => b.v - a.v);

  // --- EPF ---
  const epfLines = epfRes.rows.map((l) => ({
    fy: l.fy,
    k: dayKey(l.tx_date),
    m: l.month_label,
    kind: l.kind,
    emp: l.employer,
    ee: Number(l.ee_share),
    er: Number(l.er_share),
    wages: Number(l.wages),
    pen: Number(l.pension)
  }));
  const epfFyMap = {};
  for (const l of epfLines) {
    if (!epfFyMap[l.fy]) epfFyMap[l.fy] = { fy: l.fy, ee: 0, er: 0, intEe: 0, intEr: 0 };
    if (l.kind === 'Interest') {
      epfFyMap[l.fy].intEe += l.ee;
      epfFyMap[l.fy].intEr += l.er;
    } else if (l.kind === 'Withdrawal') {
      epfFyMap[l.fy].ee -= l.ee;
      epfFyMap[l.fy].er -= l.er;
    } else {
      epfFyMap[l.fy].ee += l.ee;
      epfFyMap[l.fy].er += l.er;
    }
  }
  const epfHolding = assetsList.find((h) => /epf|provident/i.test(h.name) && /epfo/i.test(h.cust));
  const epfTotal = epfHolding ? epfHolding.val : sum(epfLines.map((l) => (l.kind === 'Withdrawal' ? -(l.ee + l.er) : l.ee + l.er)));

  // --- Insurance Policies ---
  const polMap = {};
  for (const r of insRes.rows) {
    const key = `${r.person}|${r.policy_type || r.category}|${r.insurer}`;
    if (!polMap[key]) polMap[key] = { key, person: r.person, type: r.policy_type || r.category, provider: r.insurer, lines: [] };
    polMap[key].lines.push({
      k: r.premium_date ? dayKey(r.premium_date) : null,
      amt: Number(r.premium_amount || 0) || null,
      cover: Number(r.cover_amount || 0),
      start: r.start_date ? dayKey(r.start_date) : null,
      end: r.end_date ? dayKey(r.end_date) : null,
      paid: !/upcoming|due/i.test(r.status)
    });
  }
  const policies = Object.values(polMap).map((p) => {
    const paid = p.lines.filter((l) => l.paid && l.amt != null);
    const last = paid[paid.length - 1] || null;
    const first = paid[0] || null;
    const upcoming = p.lines.find((l) => !l.paid);
    return {
      ...p,
      last,
      first,
      due: upcoming?.k || null,
      dueAmt: upcoming?.amt || last?.amt || null,
      dueEst: !upcoming?.amt,
      total: sum(paid.map((l) => l.amt)),
      cover: last?.cover || p.lines[0]?.cover || 0,
      cagr: first && last && paid.length > 1 && first.amt > 0 ? Math.pow(last.amt / first.amt, 1 / (paid.length - 1)) - 1 : 0,
      linked: true
    };
  });
  const insurance = policies.map((p, idx) => ({
    person: p.person,
    cat: /term|life/i.test(p.type) ? 'Life' : 'Health',
    type: p.type,
    by: p.provider,
    cover: p.cover,
    policy: idx
  }));

  // --- Subscriptions ---
  const subMap = {};
  for (const r of subsRes.rows) {
    const key = `${r.entity}|${r.plan_type}`;
    if (!subMap[key]) {
      subMap[key] = {
        id: 's' + Object.keys(subMap).length,
        name: r.entity,
        plan: r.plan_type,
        kind: /donat|seva|one-off/i.test(r.enrollment) ? 'Other' : 'Subscriptions',
        lines: []
      };
    }
    subMap[key].lines.push({
      k: dayKey(r.billing_date),
      amt: Number(r.total_amount || 0),
      base: Number(r.base_amount || r.total_amount || 0),
      tax: Number(r.tax_amount || 0),
      start: r.start_date ? dayKey(r.start_date) : null,
      end: r.expiry_date ? dayKey(r.expiry_date) : null,
      plan: r.plan_type,
      type: r.enrollment,
      freq: r.frequency,
      status: r.status
    });
  }
  const subItems = Object.values(subMap).map((s) => {
    const last = s.lines[s.lines.length - 1];
    const first = s.lines[0];
    return {
      ...s,
      freq: last.freq,
      type: last.type,
      status: last.status,
      total: sum(s.lines.map((l) => l.amt)),
      n: s.lines.length,
      undated: 0,
      first: first.k,
      last: last.k,
      until: last.end,
      cur: last.amt,
      curBase: last.base,
      curTax: last.tax,
      recurring: !/one-off/i.test(last.freq),
      active: !/cancel|expired/i.test(last.status),
      monthly: /year|annual/i.test(last.freq) ? last.amt / 12 : last.amt,
      due: last.end,
      dueEst: false,
      overdue: false,
      changes: [],
      cagr: 0
    };
  });

  // --- Health Ratios ---
  const liquidCash = sum(assetsList.filter((h) => /tier 1/i.test(h.liq)).map((h) => h.val));
  const safetyAssets = sum(assetsList.filter((h) => /safety/i.test(h.fn)).map((h) => h.val));
  const annualSpendEst = monthAvg * 12;
  const savingsRate = fyEstInc > 0 ? Math.max(0, (fyEstInc - annualSpendEst - (curTax?.liab || 0)) / fyEstInc) : 0;
  const ratios = [
    {
      n: 'Savings rate',
      v: savingsRate,
      fmt: 'pct',
      st: savingsRate >= 0.3 ? 'g' : savingsRate >= 0.15 ? 'a' : 'r',
      sub: 'Target ≥ 30%',
      kv: [['Est. annual income', Math.round(fyEstInc)], ['Est. annual spend', Math.round(annualSpendEst)], ['Est. tax', Math.round(curTax?.liab || 0)]]
    },
    {
      n: 'Emergency cover',
      v: monthAvg > 0 ? safetyAssets / monthAvg : 0,
      fmt: 'mo',
      st: monthAvg > 0 && safetyAssets / monthAvg >= 6 ? 'g' : 'a',
      sub: 'Target ≥ 6 months',
      kv: [['Safety assets', Math.round(safetyAssets)], ['Monthly spend avg', Math.round(monthAvg)]]
    },
    {
      n: 'Liquidity',
      v: totalAssets > 0 ? liquidCash / totalAssets : 0,
      fmt: 'pct',
      st: totalAssets > 0 && liquidCash / totalAssets >= 0.1 ? 'g' : 'a',
      sub: 'Tier 1 instant access',
      kv: [['Liquid cash', Math.round(liquidCash)], ['Total assets', Math.round(totalAssets)]]
    },
    {
      n: 'Debt to assets',
      v: totalAssets > 0 ? totalLiab / totalAssets : 0,
      fmt: 'pct',
      st: totalAssets > 0 && totalLiab / totalAssets <= 0.4 ? 'g' : 'r',
      sub: 'Target ≤ 40%',
      kv: [['Liabilities', Math.round(totalLiab)], ['Total assets', Math.round(totalAssets)]]
    }
  ];

  // --- Locker ---
  const latestVisit = lockerVisitsRes.rows[0] || null;
  const locker = {
    meta: lockerMetaRes.rows.map((m) => [m.label, m.val]),
    items: latestVisit ? latestVisit.after_items : [],
    visits: lockerVisitsRes.rows.map((v) => ({
      d: dayKey(v.visit_date),
      by: v.visited_by,
      added: v.added || [],
      removed: v.removed || [],
      after: v.after_items || [],
      txn: v.txn_note || ''
    }))
  };

  return {
    at: now.getTime(),
    today: todayStr,
    range: { from, to },
    closeLabel,
    sheetName: 'PostgreSQL',
    sheetUrl: '#postgres',
    home: {
      nw,
      assets: totalAssets,
      liab: totalLiab,
      deltas,
      series,
      firstClose: series[0]?.k || null,
      lastClose: lastSnap?.k || null,
      markets,
      marketsAgainst: lastSnap?.k || null,
      movers,
      moveShare: prevNw ? (nw - prevNw) / prevNw : 0,
      shown: movers.length,
      emiAlert,
      target: { target: Number(targetCfg.value || 0), targetDate: targetCfg.date || null }
    },
    income: {
      fy: curFy,
      fyStart: curTax?.Y || fyInfo.start,
      months: FY_MONTHS,
      last: Math.max(0, lastPayIdx),
      monthTot: monthTotInc,
      est: aheadM > 0,
      ahead: aheadM,
      toDate: incToDate,
      fyEst: fyEstInc,
      sources,
      netLast: lastPayIdx >= 0 ? curSlips[lastPayIdx].gross - curSlips[lastPayIdx].ded : 0
    },
    tax: taxList,
    payslips,
    spend: {
      fy: curFy,
      tab: 'PostgreSQL',
      month: FY_MONTHS[activeMi],
      mi: activeMi,
      day: fyInfo.day,
      dim: fyInfo.dim,
      pace,
      thisMonth: thisMonthSpend,
      estMonth: fyInfo.day > 0 ? (thisMonthSpend / fyInfo.day) * fyInfo.dim : thisMonthSpend,
      fixedNow: sum(fyExpenses.filter((e) => e.month_idx === activeMi && e.is_fixed).map((e) => e.amount)),
      varNow: sum(fyExpenses.filter((e) => e.month_idx === activeMi && !e.is_fixed).map((e) => e.amount)),
      monthAvg,
      avgCell: `${usedMonths} months`,
      ytdPlanned: sum(spendMonthTot),
      totalCell: '',
      ytd: spendYtd,
      rangeTotal,
      txs: spendTxs,
      monthTot: spendMonthTot,
      cats,
      loan: loanData ? { emi: loanData.emi, outstanding: loanData.outstanding } : null,
      rewards: {
        total: sum(rewardProgrammes.map((p) => p.val)),
        totalVal: sum(rewardProgrammes.map((p) => p.val)),
        totalPts: sum(rewardProgrammes.map((p) => p.pts)),
        programmes: rewardProgrammes,
        balances: [],
        months: []
      }
    },
    invest: {
      total: investTotal,
      d: 0,
      port: portHoldings.map((h) => ({ key: h.key, name: h.name, val: h.val, xirr: h.xirr })),
      alloc,
      types,
      fd: fdRate
    },
    holdings: holdingsMap,
    epf: {
      split: { ee: sum(epfLines.map((l) => l.ee)), er: sum(epfLines.map((l) => l.er)) },
      passbook: { fys: Object.values(epfFyMap).reverse(), lines: epfLines.slice().reverse() },
      total: epfTotal
    },
    loan: loanData,
    check: {
      ratios,
      insurance,
      policies,
      locker,
      checks: [{ n: 'PostgreSQL data integrity', sub: `${allHoldings.length} holdings · ${fyExpenses.length} expenses`, ok: true, cells: [] }]
    },
    subs: {
      items: subItems,
      payments: subsRes.rows.length,
      undated: 0
    },
    issues: []
  };
}

module.exports = { buildAppData, currentFyInfo };
