---
name: add-indicator
description: Add a technical indicator or trading strategy to index.html (the Coin Signal Lab app), wiring all nine touch points (pure function, compute, score gate, scoring weights, signal branch, strategy option, advanced param input, chart dataset, guide copy). Use when asked to add an indicator, add a strategy, or make the app support a new signal type.
---

# Adding an indicator to Coin Signal Lab

Everything lives in one file: `index.html`. There is no build step —
edit the HTML directly. A `PostToolUse` hook parses the inline script after every
edit, so a syntax error comes straight back to you.

## The nine touch points

Work through all of them. Missing one leaves the feature half-wired, and the app
will not error — it will just quietly do nothing.

**1. Pure function** — INDICATORS section, beside `sma`/`ema`/`rsi`/`macd`/`boll`/`atr`.
Return an array (or an object of arrays) **the same length as the input**, left-padded
with `null` for the warmup period. Take the series and period as arguments; read
nothing from the DOM.

**2. Register it in `compute(C,P)`** — add to the `I = {...}` object. Candle-based
indicators take `C`, close-based ones take `c`.

**3. Extend the score warmup gate** — still inside `compute()`:
```js
I.score = C.map((_, i) => [I.emaS[i], I.rsi[i], I.macd.sg[i], I.macd.h[i-1], I.bb.up[i]]
  .some(v => v == null) ? null : scoreAt(i, C, I, P).s);
```
If the new indicator contributes to the score, **its value must join that array**.
Otherwise the score starts before the indicator is warm.

**4. Score contribution** — in `scoreAt(i,C,I,P)`, call `add(weight, reasonText)`.
The weight is a signed number; the text is shown verbatim to the user in the
"Why? Indicator breakdown" panel, so write it as a sentence a human reads
("RSI 24.3 is oversold (≤ 30) → bounce potential"), not as a variable dump.
Guard with `if (value != null)`.

> Existing weights total 100 at full agreement (20 + 15 + 15 + 10 + 20 + 20).
> `scoreAt` clamps to ±100, so new weights start truncating the top of the range.
> Either rebalance the existing weights or state explicitly why saturation is fine.

**5. Signal branch** — in `genSignals(strategy,C,I,P)`, add
`else if (strategy === 'yourkey') { ... }` before the final `else` (which is the
score strategy). Set `t = 1` for buy, `t = -1` for sell, and always set `why` to a
human-readable reason — it appears in the chart tooltip and the signals table.
For crossovers use the existing `cross(a, b, i)` helper: it is null-safe and
returns `1` / `-1` / `0`.

**6. Strategy dropdown** — add an `<option value="yourkey">` to `<select id="strategy">`.
The `value` must match the string tested in step 5.

**7. Advanced parameter input** (only if it needs a period or threshold) — add a
`<label class="lbl">` with a numeric `<input id="pYourParam">` to the
`<details>` grid, then read it in `params()` via `n('pYourParam', defaultValue)`.
`params()` is the single source of truth for `P`; never read an input anywhere else.

**8. Chart rendering** — in `render()`, either add a dataset to the existing
`mkChart('cPrice', ...)` call (for price-overlay indicators like a moving average or
band) or add a new card. A new card needs **both** a `<div class="card">` with a
`<canvas id="cYours">` in the Analyze tab markup **and** a `mkChart('cYours', ...)`
call. Use `baseOpts({...})` for options; `mkChart` destroys any prior chart on that
canvas, so re-running Analyze is safe.

**9. Guide tab copy** — add a `<p><b>Your strategy</b> – ...</p>` to the Strategies
card. One sentence on what it does and which market conditions it suits.

## House conventions

- **Null padding is load-bearing.** Every indicator array is index-aligned with
  `C`. Never return a short array.
- **Weights are paired with prose.** `add(w, t)` exists so that every number shown
  to the user has a sentence explaining it. Do not add a weight without text.
- `fmtP(price)` formats money, `fmtPct(ratio)` takes a **ratio** (0.05 → "+5.00%"),
  not a percentage. `pctCls(v)` returns the green/red Tailwind class.
- No new dependencies. Tailwind and Chart.js come from CDN tags; everything else
  is hand-rolled on purpose.
- The scanner (`scan()`) calls `compute()` and `scoreAt()` directly, so any score
  contribution automatically applies there — but it fetches only 300 candles.
  A slow indicator with a long warmup will be `null` for every scanned coin.
  Check your warmup against 300 bars.

## After wiring

Run `/sweep --coins BTC,ETH --intervals 4h` to confirm the new strategy produces
trades and plausible numbers, then ask the `indicator-math-reviewer` subagent to
check the formula and warmup.
