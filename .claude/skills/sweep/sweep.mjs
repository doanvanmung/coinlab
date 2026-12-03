#!/usr/bin/env node
// Headless strategy sweep for coin-signal-lab.html.
//
// The app's indicator, signal and backtest functions are pure and dependency-free,
// so we lift them straight out of the HTML and run them in Node — no browser, no
// copy of the logic to drift out of sync. Node also has no CORS restriction, so
// this reaches live Binance data even when opening the file via file:// cannot.
//
// Usage:
//   node sweep.mjs [--coins BTC,ETH] [--intervals 1h,4h,1d] [--strategies score,ema]
//                  [--limit 500] [--sort ret|pf|win|dd] [--csv out.csv] [--html path]
//                  [--fast 20] [--slow 50] [--rsi 14] [--os 30] [--ob 70]
//                  [--th 40] [--sl 8] [--tp 0] [--fee 0.1]

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

/* ---------------------------------------------------------------- args --- */

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const num = (name, fallback) => {
  const v = parseFloat(arg(name, NaN));
  return Number.isNaN(v) ? fallback : v;
};
const list = (name, fallback) => {
  const v = arg(name, null);
  return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : fallback;
};

const HTML_PATH = path.resolve(
  arg('html', path.join(import.meta.dirname, '..', '..', '..', 'coin-signal-lab.html'))
);
const ALL_STRATEGIES = ['score', 'ema', 'macd', 'rsi', 'bb', 'cvd', 'funding'];
const STRATEGIES = list('strategies', ALL_STRATEGIES);
const INTERVALS = list('intervals', ['1h', '4h', '1d']);
// --years wins over --limit; the candle count depends on the timeframe.
const YEARS = num('years', 0);
const LIMIT = num('limit', 500);
const SORT = arg('sort', 'ret');
const CSV = arg('csv', null);
const MC = num('mc', 0);
const REAL_FUNDING = arg('realFunding', 'on') !== 'off';
const CONCURRENCY = 3;

// Defaults mirror the Advanced-parameters inputs in the HTML.
const P = {
  fast: num('fast', 20),
  slow: num('slow', 50),
  rsiP: num('rsi', 14),
  os: num('os', 30),
  ob: num('ob', 70),
  th: num('th', 40),
  sl: num('sl', 8),
  tp: num('tp', 0),
  // Futures taker, not the spot 0.1%. Slippage is a separate, conservative
  // estimate for a market order on a liquid pair.
  fee: num('fee', 0.05),
  slip: num('slip', 0.02),
  // 0 = all-in per trade (the old behaviour). > 0 sizes each position so that
  // hitting the stop costs exactly that % of equity.
  riskPct: num('riskPct', 0),
  maintMargin: num('maint', 0.5),
  // Defaults match the UI. The exit ladder is OPT-IN: measured over 3 years it
  // tripled trade counts, and at 0.2% round-trip the fee drag alone buried it.
  // 3xATR beat a fixed 8% stop on a 3-year sweep (+14.6% vs +2.9% mean). The
  // curve peaks there: 2x gets shaken out by noise (-11.6%), 6x loses too much
  // per trade (-2.7%).
  stopMode: arg('stopMode', 'atr'),
  atrMult: num('atrMult', 3),
  trail: num('trail', 0),
  scaleR: num('scaleR', 0),
  timeStop: num('timeStop', 0),
  exitTh: num('exitTh', -100),
  // Defaults chosen from a 3-year sweep, not guessed: minHold 10 and the ADX
  // gate (mean-reversion only) were the two settings that improved the mean.
  regime: arg('regime', 'on'),
  adxTh: num('adxTh', 25),
  minHold: num('minHold', 10),
  // Futures: side both = long+short, leverage > 1 enables liquidation checks,
  // funding is a flat estimate (longs pay when positive, shorts receive).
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
if (P.fast >= P.slow) P.slow = P.fast + 1;

/* ------------------------------------------------------------- loading --- */

function loadLab(htmlPath) {
  if (!fs.existsSync(htmlPath)) {
    console.error(`Cannot find ${htmlPath} — pass --html <path>.`);
    process.exit(1);
  }
  const html = fs.readFileSync(htmlPath, 'utf8');

  // Bare <script> only; the CDN tags carry a src and no body.
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  if (!blocks.length) {
    console.error('No inline <script> found in the HTML.');
    process.exit(1);
  }
  let src = blocks.reduce((a, b) => (b.length > a.length ? b : a));

  // Everything from the UI WIRING banner down touches the DOM and calls analyze()
  // on load. Cut it; the pure logic all sits above.
  const cut = src.indexOf('/* ============================== UI WIRING');
  if (cut > 0) src = src.slice(0, cut);

  const sandbox = {
    // Chart.defaults.* is assigned at the top level of the CHART HELPERS section.
    Chart: { defaults: { font: {} } },
    document: { getElementById: () => ({}), querySelectorAll: () => [] },
    console,
    fetch,
    AbortController,
    setTimeout,
    clearTimeout,
  };
  const ctx = vm.createContext(sandbox);

  // Appended inside the same script text so these resolve lexically — top-level
  // `const` does not become a property of the context.
  const exposed =
    '\n;globalThis.__lab = { COINS, fetchCandles, fetchFunding, compute, genSignals, backtest, scoreAt, monteCarlo, recLabel, INTERVAL_MS, MAX_CANDLES };';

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

/* ------------------------------------------------------------ sweeping --- */

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const jobs = [];
for (const sym of COINS) for (const interval of INTERVALS) jobs.push({ sym, interval });

process.stderr.write(
  `Sweeping ${COINS.length} coins x ${INTERVALS.length} timeframes x ${STRATEGIES.length} strategies ` +
    `(${jobs.length} fetches)...\n`
);

const rows = [];
const errors = [];

const want = (interval) =>
  YEARS > 0
    ? Math.min(lab.MAX_CANDLES, Math.ceil((YEARS * 365 * 24 * 3600 * 1000) / lab.INTERVAL_MS[interval]))
    : LIMIT;

await mapLimit(jobs, CONCURRENCY, async ({ sym, interval }) => {
  let data;
  try {
    data = await lab.fetchCandles(sym, interval, want(interval));
  } catch (e) {
    errors.push(`${sym} ${interval}: ${e.message}`);
    return;
  }
  const C = data.candles;
  if (!C || C.length < P.slow + 30) {
    errors.push(`${sym} ${interval}: only ${C?.length ?? 0} candles, need ${P.slow + 30}`);
    return;
  }

  // Indicators depend only on the candles and P, so compute once per series and
  // reuse across all strategies.
  const I = lab.compute(C, P);
  if (REAL_FUNDING) {
    const fc = await lab.fetchFunding(sym, C);
    if (fc) { I.fundCum = fc; I.fundReal = true; }
  }
  const score = lab.scoreAt(C.length - 1, C, I, P).s;

  for (const strategy of STRATEGIES) {
    const sig = lab.genSignals(strategy, C, I, P);
    const bt = lab.backtest(C, sig, P, I);
    const mc = MC ? lab.monteCarlo(bt, MC) : null;
    rows.push({
      mc,
      fundReal: !!I.fundReal,
      sym,
      interval,
      strategy,
      live: data.live,
      bars: C.length,
      liq: bt.trades.some((t) => t.why === '💀 THANH LÝ'),
      n: bt.n,
      winRate: bt.winRate,
      ret: bt.ret,
      bhRet: bt.bhRet,
      edge: bt.ret - bt.bhRet,
      mdd: bt.mdd,
      pf: bt.pf,
      signals: sig.length,
      score,
      rec: lab.recLabel(score).t,
    });
  }
  process.stderr.write('.');
});
process.stderr.write('\n\n');

/* -------------------------------------------------------------- output --- */

const SORTS = {
  ret: (a, b) => b.ret - a.ret,
  edge: (a, b) => b.edge - a.edge,
  pf: (a, b) => (b.pf === Infinity ? 1e9 : b.pf) - (a.pf === Infinity ? 1e9 : a.pf),
  win: (a, b) => b.winRate - a.winRate,
  dd: (a, b) => a.mdd - b.mdd,
};
rows.sort(SORTS[SORT] ?? SORTS.ret);

const pct = (v, d = 1) => (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%';
const COLUMNS = [
  ['Coin', (r) => r.sym],
  ['TF', (r) => r.interval],
  ['Strategy', (r) => r.strategy],
  ['Trades', (r) => String(r.n)],
  ['Win%', (r) => (r.n ? (r.winRate * 100).toFixed(0) + '%' : '-')],
  ['Return', (r) => pct(r.ret)],
  ['B&H', (r) => pct(r.bhRet)],
  ['Edge', (r) => pct(r.edge)],
  ['MaxDD', (r) => '-' + (r.mdd * 100).toFixed(1) + '%'],
  ['PF', (r) => (r.pf === Infinity ? 'inf' : r.pf.toFixed(2))],
  ['Liq', (r) => (r.liq ? 'DEAD' : '-')],
  ['Bars', (r) => String(r.bars)],
  ['Data', (r) => (r.live ? 'live' : 'DEMO')],
  ['Fund', (r) => (r.fundReal ? 'real' : 'est')],
  // Monte Carlo: the 5th percentile and the odds of ending up positive once the
  // trade order is reshuffled. A single return number hides both.
  ...(MC
    ? [
        ['MC p5', (r) => (r.mc ? pct(r.mc.p5, 0) : '-')],
        ['MC p95', (r) => (r.mc ? pct(r.mc.p95, 0) : '-')],
        ['P(win)', (r) => (r.mc ? (r.mc.pPos * 100).toFixed(0) + '%' : '-')],
      ]
    : []),
];

if (rows.length) {
  const cells = rows.map((r) => COLUMNS.map(([, f]) => f(r)));
  const widths = COLUMNS.map(([h], i) =>
    Math.max(h.length, ...cells.map((c) => c[i].length))
  );
  const line = (vals) => vals.map((v, i) => v.padStart(widths[i])).join('  ');
  console.log(line(COLUMNS.map(([h]) => h)));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const c of cells) console.log(line(c));
} else {
  console.log('No results.');
}

/* --------------------------------------------------------- sanity flags --- */

const warn = [];
const demo = rows.filter((r) => !r.live);
if (demo.length) {
  warn.push(
    `${demo.length}/${rows.length} rows ran on SIMULATED data (Binance unreachable). ` +
      `demoCandles() is a seeded random walk — those returns describe nothing real. Ignore them.`
  );
}
const silly = rows.filter((r) => r.live && r.ret > 5 && P.leverage <= 1);
if (silly.length) {
  warn.push(
    `${silly.length} rows returned over +500% at 1x. More likely a look-ahead or fill ` +
      `bug than an edge — run the indicator-math-reviewer subagent before believing it.`
  );
}
const dead = rows.filter((r) => r.liq);
if (dead.length) {
  warn.push(
    `${dead.length}/${rows.length} combinations were LIQUIDATED at ${P.leverage}x. Those ` +
      `are total losses, not -100% returns you could have traded out of.`
  );
}
const impossible = rows.filter((r) => r.mdd > 1.0001);
if (impossible.length) {
  warn.push(
    `BUG: ${impossible.length} rows report a drawdown over 100%, which is impossible. ` +
      `Equity went negative — the liquidation floor is not being applied.`
  );
}
const thinInf = rows.filter((r) => r.pf === Infinity && r.n > 0 && r.n < 6);
if (thinInf.length) {
  warn.push(
    `${thinInf.length} rows show an infinite profit factor on fewer than 6 trades — ` +
      `no losses yet, not a demonstrated edge.`
  );
}
const luck = rows.filter((r) => r.mc && r.ret > 0 && r.mc.pPos < 0.5);
if (luck.length) {
  warn.push(
    `${luck.length} rows show a positive return but lose money in most Monte Carlo ` +
      `reshuffles. The headline number came from the order the trades happened in, not an edge.`
  );
}
const noTrades = rows.filter((r) => r.n === 0);
if (noTrades.length) {
  warn.push(
    `${noTrades.length}/${rows.length} combinations produced zero closed trades. ` +
      `Check the strategy thresholds or widen the candle count.`
  );
}

if (warn.length) {
  console.log('\nSanity checks:');
  for (const w of warn) console.log(`  ! ${w}`);
}
if (errors.length) {
  console.log('\nErrors:');
  for (const e of errors.slice(0, 10)) console.log(`  x ${e}`);
  if (errors.length > 10) console.log(`  ... and ${errors.length - 10} more`);
}

const stopDesc = P.stopMode === 'atr' ? `${P.atrMult}xATR` : `${P.sl}%`;
console.log(
  `\nParams: EMA ${P.fast}/${P.slow} · RSI ${P.rsiP} (${P.os}/${P.ob}) · score threshold ${P.th} · ` +
    `stop ${stopDesc} · trail ${P.trail ? P.trail + 'xATR' : 'off'} · ` +
    `scale-out ${P.scaleR ? P.scaleR + 'R' : 'off'} · time stop ${P.timeStop || 'off'} · ` +
    `exit score ${P.exitTh} · regime ${P.regime}${P.regime === 'on' ? ` (ADX ${P.adxTh})` : ''} · ` +
    `minHold ${P.minHold || 'off'} · side ${P.side} · ${P.leverage}x · ` +
    `risk ${P.riskPct ? P.riskPct + '%/trade' : 'all-in'} · maint ${P.maintMargin}% · ` +
    `funding ${REAL_FUNDING ? 'real (Binance)' : `${P.funding}%x${P.barsPerFunding}/bar`} · ` +
    `TP ${P.tp || 'off'} · fee ${P.fee}% + slip ${P.slip}%/side · ` +
    (YEARS > 0 ? `${YEARS}y history` : `${LIMIT} candles`)
);

if (CSV) {
  const head = COLUMNS.map(([h]) => h).join(',');
  const body = rows
    .map((r) =>
      [r.sym, r.interval, r.strategy, r.n, r.winRate, r.ret, r.bhRet, r.edge, r.mdd, r.pf, r.live]
        .join(',')
    )
    .join('\n');
  fs.writeFileSync(CSV, `${head}\n${body}\n`);
  console.log(`\nWrote ${rows.length} rows to ${CSV}`);
}
