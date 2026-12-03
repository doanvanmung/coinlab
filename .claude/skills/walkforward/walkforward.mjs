#!/usr/bin/env node
// Walk-forward validation for coin-signal-lab.html.
//
// Every default in this app (atrMult 3, minHold 10, ADX 25) was chosen by
// optimising on the same three years it was then measured on. That is in-sample
// fitting, and it reliably produces numbers that do not survive contact with new
// data. This script does the honest version:
//
//   [--- train 365 bars ---][- test 90 -]
//              [--- train 365 bars ---][- test 90 -]
//                         [--- train 365 bars ---][- test 90 -]
//
// Optimise on each train window, trade the winner forward over the test window
// that follows it, and compound only the test windows. The resulting return is
// out-of-sample: no parameter that produced it ever saw the bars it was scored on.
//
// Usage:
//   node walkforward.mjs [--coins BTC,ETH] [--intervals 4h] [--strategies score]
//                        [--years 3] [--train 0.7] [--folds 6] [--grid small|wide]
//                        [--objective ret|pf|calmar] [--csv out.csv]

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

/* ---------------------------------------------------------------- args --- */

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : d;
};
const num = (n, d) => {
  const v = parseFloat(arg(n, NaN));
  return Number.isNaN(v) ? d : v;
};
const list = (n, d) => {
  const v = arg(n, null);
  return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : d;
};

const HTML_PATH = path.resolve(
  arg('html', path.join(import.meta.dirname, '..', '..', '..', 'coin-signal-lab.html'))
);
const STRATEGIES = list('strategies', ['score', 'ema', 'macd', 'rsi', 'bb']);
const INTERVALS = list('intervals', ['4h', '1d']);
const YEARS = num('years', 3);
const FOLDS = Math.max(2, Math.round(num('folds', 6)));
const TRAIN_FRAC = Math.min(0.9, Math.max(0.3, num('train', 0.7)));
const OBJECTIVE = arg('objective', 'calmar');
const GRID_SIZE = arg('grid', 'small');
const CSV = arg('csv', null);
const REAL_FUNDING = arg('realFunding', 'on') !== 'off';
const CONCURRENCY = 3;

// Base parameters. The grid below overrides a few of these per fold; everything
// not in the grid is held fixed so the comparison stays interpretable.
const BASE = {
  fast: num('fast', 20),
  slow: num('slow', 50),
  rsiP: num('rsi', 14),
  os: num('os', 30),
  ob: num('ob', 70),
  th: num('th', 40),
  sl: num('sl', 8),
  tp: num('tp', 0),
  fee: num('fee', 0.05),
  slip: num('slip', 0.02),
  riskPct: num('riskPct', 0),
  maintMargin: num('maint', 0.5),
  stopMode: arg('stopMode', 'atr'),
  atrMult: num('atrMult', 3),
  trail: num('trail', 0),
  scaleR: num('scaleR', 0),
  timeStop: num('timeStop', 0),
  exitTh: num('exitTh', -100),
  regime: arg('regime', 'on'),
  adxTh: num('adxTh', 25),
  minHold: num('minHold', 10),
  side: arg('side', 'both'),
  leverage: num('leverage', 1),
  funding: num('funding', 0.01),
  barsPerFunding: num('fundPerBar', 0.5),
  // Order-flow strategies. cvdTh is a ratio (UI shows %), cvdW 0 keeps CVD out of the score.
  cvdP: num('cvdP', 20),
  cvdTh: num('cvdTh', 5) / 100,
  cvdW: num('cvdW', 0),
  fundHi: num('fundHi', 0.1),
  fundLo: num('fundLo', 0),
};

// The grid is deliberately small. Each extra axis multiplies the number of
// in-sample fits, and a wide grid over a short train window is itself a way to
// overfit — the walk-forward would then only be measuring how badly.
const GRIDS = {
  small: { atrMult: [2, 3, 4], minHold: [0, 10], th: [30, 40, 50] },
  wide: {
    atrMult: [1.5, 2, 3, 4, 6],
    minHold: [0, 5, 10, 20],
    th: [25, 30, 40, 50, 60],
    adxTh: [20, 25, 30],
  },
};
const GRID = GRIDS[GRID_SIZE] ?? GRIDS.small;

function expandGrid(grid) {
  let combos = [{}];
  for (const [key, values] of Object.entries(grid)) {
    combos = combos.flatMap((c) => values.map((v) => ({ ...c, [key]: v })));
  }
  return combos;
}
const COMBOS = expandGrid(GRID);

/* ------------------------------------------------------------- loading --- */

function loadLab(htmlPath) {
  if (!fs.existsSync(htmlPath)) {
    console.error(`Cannot find ${htmlPath} — pass --html <path>.`);
    process.exit(1);
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  if (!blocks.length) {
    console.error('No inline <script> found in the HTML.');
    process.exit(1);
  }
  let src = blocks.reduce((a, b) => (b.length > a.length ? b : a));
  const cut = src.indexOf('/* ============================== UI WIRING');
  if (cut > 0) src = src.slice(0, cut);

  const sandbox = {
    Chart: { defaults: { font: {} } },
    document: { getElementById: () => ({}), querySelectorAll: () => [] },
    console,
    fetch,
    AbortController,
    setTimeout,
    clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  const exposed =
    '\n;globalThis.__lab = { COINS, fetchCandles, fetchFunding, compute, genSignals, backtest, monteCarlo, INTERVAL_MS, MAX_CANDLES };';
  try {
    new vm.Script(src + exposed).runInContext(ctx);
  } catch (e) {
    console.error(`Failed to evaluate the app logic: ${e.message}`);
    process.exit(1);
  }
  const lab = sandbox.globalThis?.__lab ?? ctx.__lab;
  if (!lab?.backtest) {
    console.error('Loaded the script but could not find the expected functions.');
    process.exit(1);
  }
  return lab;
}

const lab = loadLab(HTML_PATH);
const COINS = list('coins', lab.COINS);

/* -------------------------------------------------------- window runner --- */

// Run one window with warmup bars prepended. Indicators need history, but the
// warmup must not contribute trades or the "out-of-sample" window would be
// scored partly on bars the optimiser already saw — so signals landing inside
// the warmup are dropped before the backtest.
function runWindow(C, fundCum, P, strategy, from, to, warmup) {
  const lo = Math.max(0, from - warmup);
  const slice = C.slice(lo, to);
  const offset = from - lo;
  if (slice.length < P.slow + 30 || slice.length - offset < 10) return null;

  const I = lab.compute(slice, P);
  if (fundCum) {
    const base = fundCum[lo];
    I.fundCum = fundCum.slice(lo, to).map((v) => v - base);
  }
  const sig = lab.genSignals(strategy, slice, I, P).filter((s) => s.i >= offset);
  const bt = lab.backtest(slice, sig, P, I);

  // Buy & hold over the scored window only, not over the warmup.
  const cost = (P.fee + (P.slip || 0)) / 100;
  const bhRet =
    (1 - cost) * (slice[slice.length - 1].c / slice[offset].c) * (1 - cost) - 1;
  return { ...bt, bhRet, edge: bt.ret - bhRet };
}

// Calmar (return per unit of drawdown) is the default because return alone picks
// the fold winner that took the most risk, which is exactly the parameter set
// least likely to survive the next window.
function scoreOf(bt) {
  if (!bt || bt.n === 0) return -Infinity;
  if (OBJECTIVE === 'ret') return bt.ret;
  if (OBJECTIVE === 'pf') return bt.pf === Infinity ? 1e6 : bt.pf;
  return bt.mdd > 0.001 ? bt.ret / bt.mdd : bt.ret * 10;
}

/* ----------------------------------------------------------- the sweep --- */

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

const jobs = [];
for (const sym of COINS) for (const interval of INTERVALS) jobs.push({ sym, interval });

process.stderr.write(
  `Walk-forward: ${COINS.length} coins x ${INTERVALS.length} timeframes x ` +
    `${STRATEGIES.length} strategies x ${FOLDS} folds x ${COMBOS.length} grid points ` +
    `= ${COINS.length * INTERVALS.length * STRATEGIES.length * FOLDS * COMBOS.length} fits...\n`
);

const rows = [];
const errors = [];

await mapLimit(jobs, CONCURRENCY, async ({ sym, interval }) => {
  const want = Math.min(
    lab.MAX_CANDLES,
    Math.ceil((YEARS * 365 * 24 * 3600 * 1000) / lab.INTERVAL_MS[interval])
  );
  let data;
  try {
    data = await lab.fetchCandles(sym, interval, want);
  } catch (e) {
    errors.push(`${sym} ${interval}: ${e.message}`);
    return;
  }
  const C = data.candles;
  const warmup = Math.max(BASE.slow, 60) + 40;
  if (!C || C.length < warmup + FOLDS * 60) {
    errors.push(`${sym} ${interval}: only ${C?.length ?? 0} candles, need ${warmup + FOLDS * 60}`);
    return;
  }

  let fundCum = null;
  if (REAL_FUNDING) fundCum = await lab.fetchFunding(sym, C);

  // Anchor the first train window after the warmup, then roll forward in equal
  // steps so the last test window ends on the most recent bar.
  const usable = C.length - warmup;
  const step = Math.floor(usable / (FOLDS + TRAIN_FRAC / (1 - TRAIN_FRAC)));
  const testLen = step;
  const trainLen = Math.floor((testLen * TRAIN_FRAC) / (1 - TRAIN_FRAC));

  for (const strategy of STRATEGIES) {
    let oos = 1,
      ins = 1,
      bh = 1;
    const picks = [],
      foldRets = [];
    let trades = 0,
      wins = 0,
      closed = 0;

    for (let f = 0; f < FOLDS; f++) {
      const trainTo = warmup + trainLen + f * testLen;
      const trainFrom = trainTo - trainLen;
      const testTo = Math.min(C.length, trainTo + testLen);
      if (testTo - trainTo < 10) break;

      // In-sample: pick the grid point that scores best on the train window.
      let best = null;
      for (const g of COMBOS) {
        const P = { ...BASE, ...g };
        if (P.fast >= P.slow) P.slow = P.fast + 1;
        const bt = runWindow(C, fundCum, P, strategy, trainFrom, trainTo, warmup);
        const s = scoreOf(bt);
        if (!best || s > best.s) best = { s, P, g, bt };
      }
      if (!best || best.s === -Infinity) continue;

      // Out-of-sample: trade those exact parameters forward, untouched.
      const test = runWindow(C, fundCum, best.P, strategy, trainTo, testTo, warmup);
      if (!test) continue;

      oos *= 1 + test.ret;
      ins *= 1 + best.bt.ret;
      bh *= 1 + test.bhRet;
      foldRets.push(test.ret);
      trades += test.n;
      closed += test.n;
      wins += Math.round(test.winRate * test.n);
      picks.push(Object.values(best.g).join('/'));
    }

    if (!foldRets.length) {
      errors.push(`${sym} ${interval} ${strategy}: no usable folds`);
      continue;
    }
    const oosRet = oos - 1;
    const insRet = ins - 1;
    rows.push({
      sym,
      interval,
      strategy,
      folds: foldRets.length,
      live: data.live,
      fundReal: !!fundCum,
      insRet,
      oosRet,
      bhRet: bh - 1,
      // Walk-forward efficiency: how much of the in-sample edge survived. Under
      // ~0.5 is the classic overfitting signature.
      wfe: insRet > 0 ? oosRet / insRet : null,
      posFolds: foldRets.filter((v) => v > 0).length,
      worstFold: Math.min(...foldRets),
      bestFold: Math.max(...foldRets),
      trades,
      winRate: closed ? wins / closed : 0,
      stable: new Set(picks).size,
      picks,
    });
    process.stderr.write('.');
  }
});
process.stderr.write('\n\n');

/* -------------------------------------------------------------- output --- */

rows.sort((a, b) => b.oosRet - a.oosRet);

const pct = (v, d = 1) => (v == null ? '-' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%');
const COLUMNS = [
  ['Coin', (r) => r.sym],
  ['TF', (r) => r.interval],
  ['Strategy', (r) => r.strategy],
  ['Folds', (r) => `${r.posFolds}/${r.folds}`],
  ['In-sample', (r) => pct(r.insRet)],
  ['OUT-of-sample', (r) => pct(r.oosRet)],
  ['B&H', (r) => pct(r.bhRet)],
  ['WFE', (r) => (r.wfe == null ? '-' : r.wfe.toFixed(2))],
  ['Worst fold', (r) => pct(r.worstFold)],
  ['Best fold', (r) => pct(r.bestFold)],
  ['Trades', (r) => String(r.trades)],
  ['Win%', (r) => (r.trades ? (r.winRate * 100).toFixed(0) + '%' : '-')],
  ['Param sets', (r) => `${r.stable}/${r.folds}`],
  ['Data', (r) => (r.live ? 'live' : 'DEMO')],
];

if (rows.length) {
  const cells = rows.map((r) => COLUMNS.map(([, f]) => f(r)));
  const widths = COLUMNS.map(([h], i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (v) => v.map((x, i) => x.padStart(widths[i])).join('  ');
  console.log(line(COLUMNS.map(([h]) => h)));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const c of cells) console.log(line(c));
} else {
  console.log('No results.');
}

/* ------------------------------------------------------------- verdict --- */

if (rows.length) {
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const meanIns = mean(rows.map((r) => r.insRet));
  const meanOos = mean(rows.map((r) => r.oosRet));
  const posOos = rows.filter((r) => r.oosRet > 0).length;
  const beatBh = rows.filter((r) => r.oosRet > r.bhRet).length;
  const wfes = rows.map((r) => r.wfe).filter((v) => v != null);

  console.log('\nVerdict:');
  console.log(`  In-sample mean:      ${pct(meanIns)}  (what the optimiser saw)`);
  console.log(`  Out-of-sample mean:  ${pct(meanOos)}  (what you would have traded)`);
  console.log(`  Positive OOS:        ${posOos}/${rows.length} combinations`);
  console.log(`  Beat buy & hold OOS: ${beatBh}/${rows.length} combinations`);
  if (wfes.length) console.log(`  Median WFE:          ${median(wfes).toFixed(2)}`);

  const notes = [];
  if (meanOos <= 0)
    notes.push(
      'Out-of-sample mean is NOT positive. The in-sample numbers were curve fit; ' +
        'trading these defaults forward would have lost money.'
    );
  if (wfes.length && median(wfes) < 0.5)
    notes.push(
      `Median walk-forward efficiency is ${median(wfes).toFixed(2)} — under half the ` +
        'in-sample edge survived. That is the signature of overfitting, not of an edge.'
    );
  const unstable = rows.filter((r) => r.folds >= 3 && r.stable / r.folds > 0.75);
  if (unstable.length)
    notes.push(
      `${unstable.length}/${rows.length} combinations picked a different parameter set in ` +
        'almost every fold. Parameters that never agree across windows are fitting noise.'
    );
  if (rows.some((r) => !r.live))
    notes.push('Some rows ran on SIMULATED data (Binance unreachable). Ignore those numbers.');
  if (!rows.some((r) => r.fundReal))
    notes.push('Historical funding could not be fetched; the flat estimate was used instead.');

  if (notes.length) {
    console.log('\nSanity checks:');
    for (const n of notes) console.log(`  ! ${n}`);
  }
}

function median(a) {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

if (errors.length) {
  console.log('\nErrors:');
  for (const e of errors.slice(0, 10)) console.log(`  x ${e}`);
  if (errors.length > 10) console.log(`  ... and ${errors.length - 10} more`);
}

console.log(
  `\nSetup: ${YEARS}y · ${FOLDS} folds · train/test ${Math.round(TRAIN_FRAC * 100)}/` +
    `${Math.round((1 - TRAIN_FRAC) * 100)} · grid ${GRID_SIZE} (${COMBOS.length} points) · ` +
    `objective ${OBJECTIVE} · risk ${BASE.riskPct ? BASE.riskPct + '%/trade' : 'all-in'} · ` +
    `fee ${BASE.fee}% + slip ${BASE.slip}%/side · funding ${REAL_FUNDING ? 'real' : 'estimate'}`
);

if (CSV) {
  const head = 'coin,tf,strategy,folds,posFolds,insRet,oosRet,bhRet,wfe,worst,best,trades,winRate,paramSets,picks';
  const body = rows
    .map((r) =>
      [r.sym, r.interval, r.strategy, r.folds, r.posFolds, r.insRet, r.oosRet, r.bhRet,
       r.wfe ?? '', r.worstFold, r.bestFold, r.trades, r.winRate, r.stable,
       `"${r.picks.join(' ')}"`].join(',')
    )
    .join('\n');
  fs.writeFileSync(CSV, `${head}\n${body}\n`);
  console.log(`\nWrote ${rows.length} rows to ${CSV}`);
}
