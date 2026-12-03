---
name: walkforward
description: Walk-forward validation for index.html (the Coin Signal Lab app) — optimise parameters on a rolling train window, trade them forward on the unseen test window that follows, and report the out-of-sample return next to the in-sample one. Use to check whether a tuned default is a real edge or curve fitting.
disable-model-invocation: true
---

# Walk-forward validation

`/sweep` answers "what were the best parameters over this history". That is the
wrong question, and answering it is how every default in this app got set:
`atrMult 3`, `minHold 10`, `adxTh 25` were all chosen by optimising on the same
three years they were then measured on.

This skill answers the question that matters: **would those parameters have made
money on data they had never seen?**

```
[--- train ---][- test -]
         [--- train ---][- test -]
                  [--- train ---][- test -]
```

Each train window is optimised over a parameter grid. The winner is then traded
forward, unchanged, over the test window that follows. Only the test windows are
compounded, so no parameter that produced the headline return ever saw the bars
it was scored on.

## Run it

```bash
node .claude/skills/walkforward/walkforward.mjs
node .claude/skills/walkforward/walkforward.mjs --coins BTC,ETH --intervals 4h
node .claude/skills/walkforward/walkforward.mjs --grid wide --folds 8 --csv wf.csv
node .claude/skills/walkforward/walkforward.mjs --riskPct 2 --objective calmar
```

| Flag | Default | Meaning |
|---|---|---|
| `--coins` | the app's `COINS` list | Comma-separated symbols |
| `--intervals` | `4h,1d` | Timeframes |
| `--strategies` | all five | `score,ema,macd,rsi,bb` |
| `--years` | `3` | History to split |
| `--folds` | `6` | Number of train/test steps |
| `--train` | `0.7` | Train fraction of each fold |
| `--grid` | `small` | `small` (18 points) or `wide` (300) |
| `--objective` | `calmar` | `calmar`, `ret` or `pf` — what the optimiser maximises |
| `--riskPct` | `0` | Risk per trade; 0 = all-in |
| `--realFunding` | `on` | Fetch historical funding from Binance USD-M |
| `--csv` | – | Also write results to a CSV |

Cost is `coins x timeframes x strategies x folds x grid` backtests. The default
grid is deliberately small: a wide grid over a short train window is itself a way
to overfit, and the walk-forward would only be measuring how badly.

## Reading the output

**`OUT-of-sample` is the only column that describes money you could have made.**
`In-sample` is shown beside it purely so you can see the gap.

- **WFE (walk-forward efficiency)** = out-of-sample ÷ in-sample. Above ~0.5 means
  most of the edge survived. Below that is the classic overfitting signature:
  the parameters described the past, not the market.
- **Folds `4/6`** — four of six test windows were profitable. A combination that
  made all its money in one fold is one lucky quarter, not a strategy.
- **Param sets `6/6`** — the optimiser picked a *different* winner in every fold.
  Parameters that never agree across windows are fitting noise. A robust setting
  wins repeatedly.
- **Worst fold** is your realistic bad quarter. Size positions for that number,
  not for the mean.

The script prints a verdict block. If it says the out-of-sample mean is not
positive, that is the finding — do not go looking for a grid that makes it
positive, because that is in-sample optimisation one level up.

## After changing the app

Re-run this, not just `/sweep`, before changing any default. A default that
improves the sweep but not the walk-forward has made the backtest prettier and
the strategy no better.
