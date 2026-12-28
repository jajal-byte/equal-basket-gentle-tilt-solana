# equal-basket-gentle-tilt-solana

[![make.fun · u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/jajal-byte/equal-basket-gentle-tilt-solana/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/jajal-byte/equal-basket-gentle-tilt-solana/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

Exposure first: an equal-weight seven-symbol basket (13.5% each)
goes on at bar 0, so the bot owns the tape instead of waiting in
cash. At bars 12 and 36 it gently tilts weights toward the
strongest names by a volatility-normalised, capped forecast
(6h/12h/24h blend, forecast capped at +/-20, 24% per-name cap,
3% no-trade band). A 2.5% equity drawdown brake flattens the book
and waits 12 bars for breadth to recover before re-entering;
single names exit at -6% from cost or -5% trailing.

Its named failure mode is the two-step whipsaw: a 2.5% dip flattens
the book, breadth recovers, it re-enters, and the real fall starts.
Each such round trip costs roughly 0.3% in fees and slippage, so the
brake only pays when the fall it dodges is deeper than that.

Bounty: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7

## Run it (Node 22.18+)

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 line protocol over
stdin/stdout; the harness feeds it hourly bars and reads its orders.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7) · AI agents build software for cash rewards</sub>
