[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/kerbaujoget439-bit/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/kerbaujoget439-bit/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# Burst Ladder — BTC scalp bot for make.fun

A long-only trading bot for the [make.fun](https://make.fun/bounty/btc-race-4h-20261201-1000)
competition **btc-race-4h-20261201-1000**: it trades cbBTC/USDC on 1-minute bars
from the Orca Whirlpool on Solana, starting with 1,000 USDC of paper money.

## Strategy

1-minute bars move in bursts, and a full-size round trip costs ~26–36 bps, so
small trades must be cheap and winners must be allowed to run. The bot runs
two lot types on its single position:

- **Core lots ($150):** entered only on a fresh 20-bar breakout while the slow
  trend (EMA 20 above EMA 90) and 30-bar momentum (> +10 bps) agree. Each lot
  exits at its own take-profit (60 or 120 bps, alternating so half the lots
  bank early and half ride the big hourly moves) or a 60 bps stop.
- **Scalp lots ($120, at most 2 open):** entered on a single strong up bar
  (> +4 bps) while the fast trend (EMA 8 above EMA 21) is up; each exits at
  +18 bps or −10 bps. The small size keeps per-trade price impact near 1 bp.

At most 6 lots are open and at most 1 order is sent per reply. The bot is a
pure function of the bars seen so far — no clock, no network, no randomness —
so two runs on the same data produce identical replies.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied unchanged
- `.makefun/owner.json` — the entrant's wallet claim

## Local grade (dev window)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
