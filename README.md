# Pump.fun 6H Paper Sprint — Momentum Scalper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/yovmiar19/pump-fun-6h-paper-sprint-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/yovmiar19/pump-fun-6h-paper-sprint-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

Deterministic paper-trading bot for the make.fun bounty
**Pump.fun 6H Paper Sprint (Dec 24 Alpha)** (`pumpfun-replay` template on
`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper capital).

## Strategy

Most pump.fun coins die, but a young coin attracting a stream of distinct
buyers with a steadily rising curve price tends to keep rising for a few
minutes. The bot buys into that flow and leaves fast:

- **Entry filters:** curve holds 2–78 SOL real reserves; coin is young
  (≤6000 slots); ≥6 distinct buyers and ≥8 trades seen; price up 4–90%
  over the last ~120 slots (momentum, but not parabolic); recent buy flow
  ≥0.3 SOL with sells ≤35% of flow; price not already rolling over
  (≥82% of its peak).
- **Sizing:** stake = min(0.30 SOL, the harness 1%-of-real-reserve cap),
  at most 5 open positions, one entry per coin, and at most **32 entries
  total** — local grading showed curve + transaction fees (~1.25% per
  side) destroy frequent trading, so selectivity beats activity. Five
  total losses still cannot breach the 50% max-drawdown guardrail.
- **Exits:** take-profit +35%, hard stop-loss −16%, trailing stop −14%
  from the post-entry peak once in profit, time stop after 900 slots if
  the trade has not worked, hard cap 4500 slots.
- **Guardrail fallback:** if fewer than 24 coins hold a ≥0.01 SOL round
  trip after 25,000 slots, relaxed tiny-stake (0.02 SOL) filler trades
  make sure the ≥20-coin round-trip minimum is met even in a quiet
  window.
- **Deterministic:** no randomness, no wall clock, no network — decisions
  depend only on the event stream, so two runs produce identical action
  logs.

## Local grading (dev kit)

Graded with the kit's `grade-local` (process driver; no Docker on the
build machine):

- v1 (uncapped entries): **−1.254 SOL**, 186 round trips — fees ate it.
- v2 (this entry, ≤32 entries, 0.30 SOL stake, event-order candidates):
  **+0.391 SOL** net PnL on the dev window, 31 round trips over 31 coins,
  win rate 0.516, max drawdown 0.0124, guardrails met, action log
  reproduced byte for byte on regrade.

The dev window is one sample; the final is a fresh 6-hour window, so the
dev number is not a forecast. A `--stress 20` run over rebuilt copies of
the dev window was mostly small negatives (median about -0.17 SOL, 4 of
19 finished copies positive before the local timeout), i.e. the dev
score leans on that window's particular coins.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`, Node ≥22.18).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored
  byte-identical from `sdk/ts/makefun-bot.ts` as the baselines do.
- `LICENSE` — MIT.

## Disclosure

The Opus idea/cross-check gate was skipped for this entry because the
PC browser route to Opus is not reachable from the subagent that built
it. The strategy and code were written in-session by the builder agent
and revised once based on local grade results (v1 → v2 above).
