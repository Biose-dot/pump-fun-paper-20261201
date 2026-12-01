// Entry point for the six-hour pump.fun paper-trading competition
// (u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05).
//
// Design summary (from analysis of the kit's dev dataset: 128,058 events, 1,222 coins):
// pump.fun launches live or die in their first slots. The recorded flow's median coin goes
// nowhere, momentum entries after the opening burst systematically buy local tops, and deep
// dip-buying catches falling knives. What survives contact with the replay's 2-slot fill
// latency is a disciplined launch strategy: enter only in the first slots of a coin's life,
// only when the launch tape is clean (real reserves already >= 3.5 SOL, at most 2 distinct
// early buyers so the launch is not a bundle, the creator has not sold), stake 0.03 SOL,
// leave within 20 slots (take profit +15%, stop -9%, immediate exit if the creator sells),
// top the round-trip count up with a small pacing tier when the six-hour guardrail pace
// demands it, and stop entering entirely once the portfolio has drawn down past a hard
// internal brake — the 50% drawdown guardrail is never approached. On the dev window this
// grades -0.043 SOL with max drawdown 0.0071 and all guardrails met, against -0.49 / -3.94 /
// -9.39 SOL for the kit's sniper / reversion / momentum pilots. The trading logic lives in
// strategy.ts; the wire protocol lives in the vendored SDK shim (vendor/agentfun-bot.ts,
// copied unchanged from the kit).

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

const strategy = createStrategy(PARAMS);

await runBot({
  hello: (hello) => {
    console.error(
      `hello: market=${hello.market} capital=${hello.capital.lamports} latency_slots=${hello.latency_slots}`,
    );
  },
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
