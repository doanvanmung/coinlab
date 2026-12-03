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
const ALL_STRATEGIES = ['score', 'ema', 'macd', 'rsi', 'bb'];
const STRATEGIES = list('strategies', ALL_STRATEGIES);
const INTERVALS = list('intervals', ['1h', '4h', '1d']);
const LIMIT = num('limit', 500);
const SORT = arg('sort', 'ret');
const CSV = arg('csv', null);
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
  fee: num('fee', 0.1),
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
    '\n;globalThis.__lab = { COINS, fetchCandles, compute, genSignals, backtest, scoreAt, recLabel };';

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

await mapLimit(jobs, CONCURRENCY, async ({ sym, interval }) => {
  let data;
  try {
    data = await lab.fetchCandles(sym, interval, LIMIT);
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
  const score = lab.scoreAt(C.length - 1, C, I, P).s;

  for (const strategy of STRATEGIES) {
    const sig = lab.genSignals(strategy, C, I, P);
    const bt = lab.backtest(C, sig, P);
    rows.push({
      sym,
      interval,
      strategy,
      live: data.live,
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
  ['Data', (r) => (r.live ? 'live' : 'DEMO')],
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
const silly = rows.filter((r) => r.live && r.ret > 5);
if (silly.length) {
  warn.push(
    `${silly.length} rows returned over +500%. On a long-only backtest of ${LIMIT} candles ` +
      `that is far more likely a look-ahead or fill bug than an edge — run the ` +
      `indicator-math-reviewer subagent before believing it.`
  );
}
const thinInf = rows.filter((r) => r.pf === Infinity && r.n > 0 && r.n < 6);
if (thinInf.length) {
  warn.push(
    `${thinInf.length} rows show an infinite profit factor on fewer than 6 trades — ` +
      `no losses yet, not a demonstrated edge.`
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

console.log(
  `\nParams: EMA ${P.fast}/${P.slow} · RSI ${P.rsiP} (${P.os}/${P.ob}) · score threshold ${P.th} · ` +
    `SL ${P.sl}% · TP ${P.tp || 'off'} · fee ${P.fee}%/side · ${LIMIT} candles`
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
