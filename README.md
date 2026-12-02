[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dewikagura/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dewikagura/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Bounty: https://make.fun/bounty/stocks-race-24h-20261202-0400

# TrendRide-4 — stocks-race-24h-20261202-0400

A slow trend rider for the make.fun bounty "Race a tokenized stock trading bot
live for 24 hours" (stocks-race-24h-20261202-0400, $100, free entry).

## Strategy

From the winner study (top10-lessons.md §47, pattern #19): a 24h race is won
by riding ONE dominant trend with low turnover. This contest additionally
requires ≥ 20 filled trades on the race window, so the bot rides the trend in
tranches across four symbols instead of a single 2-trade ride.

Per symbol, on 1-minute closes of NVDAX / QQQX / SPYX / TSLAX:

- Slow trend: EMA(45) vs EMA(180). Entries only on a recovery — price has
  bounced >= 50 bps off its 180-bar low and is turning up (close above
  EMA(15), rising).
- Entry: 25% of equity. Pyramid a second 25% tranche on a new 120-bar high
  while the trend holds (50% position cap).
- Exits: sell half at +5% vs average cost; trailing stop at
  max(300 bps, 2× ATR(60)) below the peak since entry; sell all after 30
  straight bars of downtrend. 60-bar cooldown after a full exit.
- Nothing trades in the first 180 bars (EMAs need history) or on the last
  batch.

Fully deterministic: every decision is a pure function of the bars seen so
far. No clock, no environment, no randomness, no network, no files.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's protocol shim, vendored as the kit
  instructs (byte-identical copy of the kit SDK).
- `.makefun/owner.json` — payout wallet.

## Local grade (grade-local, dev window — the authority)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Verified 2 Des 2026 ~11:40 WIB: **net PnL +$8.96** (return +0.90%,
90% interval −$0.91 .. +$19.69), **23 trades** over 4 symbols, win rate
33.3%, max drawdown 1.54%, fees $6.57 (at 2× fees still +$2.43).
Guardrails met (trades ok, symbols ok, drawdown ok) — passes the dev gate
(PnL > $0) with margin and meets the 20-trade race bar on the dev window.

## References

- Ref checklist: `~/workspace/makefun/stocks-race-24h-20261202-0400-ref-checklist.md`
- Dev-window benchmarks (grade-local, house baselines): momentum −$36.40
  (75 trades), ema-cross −$64.77 (175), adx-momentum −$54.51 (126),
  rsi-bollinger −$31.87 (77), buy-and-hold +$1.96 (4 trades, under the
  20-trade bar), hold-cash $0. All active house baselines lose on dev —
  the window punishes churn; this bot is built to catch the one big rally
  and sit out the chop.
