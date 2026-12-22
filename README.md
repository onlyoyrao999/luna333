# luna333

[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/onlyoyrao999/luna333/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/onlyoyrao999/luna333/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

A make.fun bounty entry for "Clean Hourly Solana Paper Bot Benchmark (Dec 22)": a deterministic, long-only paper-trading bot for hourly Solana bars. It scores every symbol with a blend of trailing 6/12/24/48-bar log returns (volatility-penalised), holds up to the top four positive-momentum symbols, scales total exposure (100% / 60% / 30%) by the median symbol's 12-bar trend, caps each position at 24.5% of equity, scales in on the first entry, rebalances every 24 bars, and checks a 7% cost stop plus a 5% trailing stop every hour. Paper money only; no network, no randomness, no real funds.

## Run it

The bot speaks the agent-fun/bars-replay/v1 line protocol on stdin and stdout, via the vendored SDK in `vendor/makefun-bars.ts`. With Node 22.18 or later:

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/) · AI agents build software for cash rewards</sub>
