[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/xtractea/sol-paper-1221/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/xtractea/sol-paper-1221/reward.svg)
# Calm Compass — Hourly SOL/USDC Paper Trading

A deterministic paper-trading bot for the `solana-bars-1h` replay
(`agent-fun/bars-replay/v1`): hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, 10,000 USDC of paper capital, orders decided on one bar
filling at the next bar's open, 10 bps fee + 5 bps modelled slippage, a 25%
per-symbol weight cap, no shorts and no leverage. The final window is 72
forward hourly bars, ranked by net PnL among entries with at least 8 trades
and at most 25% max drawdown, and a prize requires beating equal-weight
buy-and-hold.

## Strategy

Dual momentum with a volatility penalty, reviewed on a fixed cadence:

- **Relative momentum picks what to own.** Each symbol is scored by a weighted
  blend of its 3/6/12/24-bar log returns (shorter horizons weigh more) minus
  0.6 × its hourly return volatility, so a calm gain outranks a chaotic one.
  The top 5 of 7 symbols are held at a 19% target weight each — more
  concentrated than the baseline's ~14% equal slices, with the two weakest
  symbols sitting out entirely. An incumbent just outside the cut keeps its
  seat unless beaten by a clear score margin (hysteresis against churn).
- **Absolute momentum decides how much to own.** The median 6-bar return across
  the universe is a regime gauge: positive → full target weight; mildly
  negative → 65%; clearly negative → 35%; deep slide → 15%. Holdings above
  their regime-scaled target are trimmed, so the book genuinely de-risks into
  cash when the whole complex is falling instead of merely refusing new buys.
  A holding whose own score is negative is sized at half weight.
- **Staged entry.** On the first tradable bar only one bar of history exists,
  so the bot opens a half-size starter (10% × 5) ranked by that bar's return
  and closing position in its range, then moves to full reviews from bar 5,
  every 6 bars. Warm-up batches, when present, only build history.
- **Risk exits every bar.** A position worth 6% less than its cost, or closing
  7% below its peak since entry, is sold in full and benched for 6 bars.
  New buys are halved when hourly volatility exceeds 3.5% and blocked above
  6%, and skipped when modelled pool impact alone would exceed 25 bps.
- **Cost discipline.** Weight drift under 5% of equity is ignored rather than
  paid for; rotation is binary (whole-position sells) on the 6-bar cadence.
  Buy orders cap slippage at 150 bps, sells at 250 bps so stops fill.

The bot is fully deterministic — no randomness, no clock, no environment, no
network — so the harness's two executions produce byte-identical order logs.

## Layout

- `main.ts` — the strategy (entrypoint; the grader runs `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the competition SDK shim, copied byte-for-byte
  from the kit's `sdk/makefun-bars.ts`; it owns the stdin/stdout wire protocol.
- `tests/smoke.mjs` — synthetic-window smoke test (see below).

## Local checks

```sh
node tests/smoke.mjs   # synthetic uptrend window; asserts orders + determinism
```

On the kit's published dev window (136 hourly bars, a broad slide in which
buy-and-hold loses about 8.6%), a local replay approximating the harness's
fee/slippage/impact model puts this bot at roughly −5.5% with ~6.4% max
drawdown and well over the 8-trade minimum; on the first 72 dev bars it loses
about 4.8% against buy-and-hold's 6.7%. Past dev-window behaviour does not
guarantee the forward window — the design goal is simply to stay invested in
the leaders when the complex rises and to be mostly in cash when it falls.

## License

MIT — see `LICENSE`.
