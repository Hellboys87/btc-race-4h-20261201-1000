# btc-race-4h-scalper-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Hellboys87/btc-race-4h-scalper-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Hellboys87/btc-race-4h-scalper-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A 1-minute cbBTC scalper for the [BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000) ($1,000 paper USDC, long-only, orders fill at the next bar's open).

One-minute bars are nearly efficient at this scale — a full-size round trip costs ~15 bps at $100 slices while a typical 1-minute move is only ~7 bps — so the bot is built around the hourly swings (often 50–150 bps), with a small scalp overlay for trade count:

- **Core:** a Donchian-60 breakout (close above the 60-bar high by 10 bps) that only fires when the last hour was itself strong (60-bar return above +80 bps). It buys up to $700 in $100 slices, one per bar, so each fill meets a fresh pool and pays almost no price impact. It exits on a 100 bps trailing stop, +150 bps take-profit, −100 bps stop, a breakdown below the 60-bar low, or after 240 bars.
- **Profit ladder:** while the core is on, every +50 bps of gain banks one $100 slice, and a 20 bps pullback from the peak buys it back — locking in gains and adding trades during slow grinds.
- **Scalp:** a $200 overlay that buys a 5-bar jump of +10 bps or a 5-bar dip of −15 bps and exits at +60/−80 bps, on a 30 bps reversal, or after 30 bars.
- **Pace control:** the bot counts its own filled orders; if it falls 4+ trades behind the pace needed for 20 trades in 240 bars, the scalp thresholds tighten until the pace recovers.

Dev grade (kit's `grade-local`, 24 h dev window): **net PnL +$5.78, 183 trades, max drawdown 0.93%** — guardrails met.

## Run it

Grade locally with the competition kit (from the kit directory, Docker not needed):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

The bot is `main.ts` (Node 22, standard library only, erasable TypeScript); `vendor/makefun-bars.ts` is a byte-for-byte copy of the kit's SDK shim. It is deterministic: no clock, no network, no randomness, no environment reads.

<sub>Entered on [make.fun](https://make.fun/?ref=9xcq3bkm&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
