# Quiet Launch — a pump.fun paper-trading bot

[![make.fun bounty](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![make.fun rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Biose-dot/pump-fun-paper-20261201/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![make.fun reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Biose-dot/pump-fun-paper-20261201/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Entry for the make.fun competition **u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05**:
a deterministic paper-trading bot for the `agent-fun/replay/v2` harness (pump.fun bonding
curves, 10 SOL paper capital, orders fill 2 slots after they are decided).

## Strategy

The dev dataset (128,058 events, 1,222 coins over 24h) was analysed before any code was
written. The findings that shaped the design:

- A coin's fate is mostly decided in its first slots. The median coin never moves; ~44%
  reach 5 SOL of real reserves; ~3% graduate. The opening price burst happens *inside* the
  harness's 2-slot fill latency, so anything decided on later information fills at worse
  prices than it was decided on.
- Momentum entries after the burst, dip-buying, whale-chasing and slow "confirmed trend"
  entries all measured **negative expectancy per trade** once that latency is priced in —
  the kit's own momentum pilot loses −9.39 SOL on the dev window, the reversion pilot
  −3.94 SOL, the sniper pilot −0.49 SOL.
- What degrades least is entering at the very start of the tape on *quiet, well-funded*
  launches and leaving within a few slots: the opening distribution is right-skewed, and a
  short hold caps how far a loser can run.

**Core tier.** Buy a coin only in its first 3 slots, and only when the launch tape is
clean: real reserves already ≥ 3.5 SOL (the creator and the market have committed real
money), at most 2 distinct non-creator buyers so far (a crowd in the first slots is usually
a bundle waiting to dump), the creator has not sold, and the creator's own create-slot buy
is ≤ 2.5 SOL. Buys carry a 25% slippage tolerance, so a fill that ran away during the
2-slot latency is refused by the harness at no cost. Stake is 0.03 SOL per coin (always
capped at 1% of the curve's real reserves, per the competition cap).

**Exits.** On liquidation value versus full cost (curve fees + tx fees paid): take profit
at +15%, stop at −9%, hard time stop after 20 slots, and exit immediately if the creator
sells while we hold.

**Pacing tier (guardrail insurance).** The core filter is strict — on the dev window it
fires ~45 times in 24h, which prorates to ~11 in the competition's 6 hours, short of the
20-distinct-coin round-trip guardrail. So the bot watches the qualifying round-trip count
against the pace the six-hour window demands (by block time) and, only when behind,
tops up with small 0.012 SOL buys on merely-decent launches (real reserves ≥ 1.2 SOL,
≤ 4 early buyers, age ≤ 6 slots). On the dev window this tier added 11 round trips for
about −0.002 SOL of extra cost.

**Drawdown brake.** Equity (cash + liquidation value of open positions) is tracked against
its peak every batch; at an 18% drawdown all new entries stop for the rest of the run. The
competition's 50% max-drawdown guardrail is never approached — the dev run's max drawdown
is 0.7%.

The bot is a pure function of the batches it is fed: no clock, no randomness, no I/O, so
the two graded executions produce byte-identical action logs.

## Dev-window results (kit grade-local, `--driver process`)

| Metric | This bot | Sniper pilot | Reversion pilot | Momentum pilot |
| --- | --- | --- | --- | --- |
| Net PnL | **−0.043 SOL** | −0.489 SOL | −3.944 SOL | −9.39 SOL |
| Round trips | 56 | 351 | 426 | — |
| Win rate | 26.8% | 12.8% | 26.1% | — |
| Max drawdown | 0.0071 | 0.053 | 0.482 | 0.95 |
| Guardrails (≥20 coins, DD ≤ 50%) | met | met | met | failed |

Fees paid on the dev run: 0.0367 SOL curve + 0.0121 SOL tx. The 90% interval for net PnL
is −0.112 .. +0.031 SOL: on this hostile dev window the strategy is roughly break-even
rather than profitable, and it is by far the least-negative active strategy measured —
every baseline that trades loses more, and the only entries above it (hold-cash,
equal-weight) fail the round-trip guardrail. A 12-copy stress run (rebuilt block
surrogates of the dev window) gives median −0.05 SOL, p10 −0.10, p90 +0.01, with 5 of 12
copies at or above zero — the outcome is dominated by which coins the window happens to
contain, and the strategy's job is to be near zero with minimal drawdown so a friendlier
window lands it positive. The final ranking runs on a fresh 6-hour window collected after
submissions close.

## Layout

- `main.ts` — entry point; wires the strategy into the vendored SDK shim.
- `strategy.ts` — the strategy (all parameters in `PARAMS`, with the reasoning inline).
- `vendor/agentfun-bot.ts` — the kit's SDK shim, copied unchanged (kept out of the
  entry's authored-line counts, as the kit intends).
