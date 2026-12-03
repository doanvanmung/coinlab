---
name: sweep
description: Run a headless strategy/parameter sweep over index.html (the Coin Signal Lab app) — every strategy x timeframe x coin against live Binance data — and print a ranked table of return, win rate, profit factor and max drawdown versus buy & hold.
disable-model-invocation: true
---

# Strategy sweep

Comparing strategies in the browser means clicking **Analyze** once per
combination and squinting at the KPI row. This runs the whole grid in Node and
ranks it.

`sweep.mjs` lifts the pure functions (`fetchCandles`, `compute`, `genSignals`,
`backtest`, `scoreAt`) straight out of `index.html` at runtime — there is
no second copy of the logic to drift. It hits the same live Binance endpoints the
browser does, so the numbers match what the UI shows for the same parameters.

## Run it

```bash
node .claude/skills/sweep/sweep.mjs
```

The full default grid is 16 coins x 3 timeframes x 5 strategies = 48 fetches.
Narrow it while iterating:

```bash
node .claude/skills/sweep/sweep.mjs --coins BTC,ETH,SOL --intervals 4h
node .claude/skills/sweep/sweep.mjs --strategies score,ema --sort edge
node .claude/skills/sweep/sweep.mjs --coins BTC --intervals 1h --th 25 --sl 5
node .claude/skills/sweep/sweep.mjs --csv sweep.csv
```

| Flag | Default | Meaning |
|---|---|---|
| `--coins` | the app's `COINS` list | Comma-separated symbols |
| `--intervals` | `1h,4h,1d` | Timeframes |
| `--strategies` | all five | `score,ema,macd,rsi,bb` |
| `--limit` | `500` | Candles per series |
| `--sort` | `ret` | `ret`, `edge`, `pf`, `win`, `dd` |
| `--csv` | – | Also write results to a CSV |
| `--mc` | `0` | Monte Carlo reshuffles per row; adds p5 / p95 / P(win) columns |
| `--riskPct` | `0` | Risk per trade as % of equity; 0 = all-in (the old behaviour) |
| `--realFunding` | `on` | Fetch historical funding from Binance USD-M; `off` uses the flat estimate |
| `--maint` | `0.5` | Maintenance margin %, used by the liquidation floor |
| `--slip` | `0.02` | Slippage % per side, charged on top of the fee |
| `--fast --slow --rsi --os --ob --th --sl --tp --fee` | app defaults | Override Advanced parameters |

## Reading the output

**Edge vs buy & hold is the column that matters.** In a bull sample almost any
long-only strategy shows a positive return; the question is whether it beat doing
nothing. Note that the app charges fees on both sides for the strategy but only on
entry for buy & hold, so Edge is slightly pessimistic.

The script flags its own results. Take those seriously:

- **`DEMO` in the Data column** — Binance was unreachable and the row ran on
  `demoCandles()`, a seeded random walk. Those numbers describe nothing real.
- **Returns over +500%** — on a long-only backtest of 500 candles this is far more
  likely a look-ahead or fill bug than an edge.
- **Infinite profit factor on a handful of trades** — no losses *yet*.
- **Zero closed trades** — thresholds too tight, or the warmup ate the window.

- **`--mc` says P(win) is under 50% on a positive row** — the headline return came
  from the order the trades happened in, not from an edge. Reshuffle the same
  trades and most orderings lose.

A strategy that wins across every coin and timeframe is a bug report, not a
discovery. When the sweep looks too good, hand it to the `indicator-math-reviewer`
subagent before acting on it.

**This sweep is in-sample by construction.** Every row is scored on the same bars
you would tune against, so a good number here is necessary but not sufficient.
Before changing a default, confirm it with `/walkforward`, which optimises and
scores on disjoint windows.

## After changing the app

Re-run the sweep after any edit to the indicators, scoring, signals or backtest.
A large unexplained shift in the table is the fastest signal that a change broke
something the eye would not catch in the UI.
