# equal-basket-gentle-tilt-solana

[![make.fun · u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7) [![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/jajal-byte/equal-basket-gentle-tilt-solana/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7) [![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/jajal-byte/equal-basket-gentle-tilt-solana/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)

A paper-trading basket bot for the make.fun bounty
[u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7).
It speaks the `agent-fun/bars-replay/v1` protocol through the vendored shim in
`vendor/makefun-bars.ts`: bars arrive as JSON lines on stdin, orders go back
the same way on stdout, and every decision fills at the next bar's open.

## Strategy

The bot is built to stay invested in a basket without betting the account on
any single name or any single signal:

- **Equal-weight start.** On the first scored bar it buys seven names at
  13.5% of equity each, leaving a 5.5% cash buffer. No name matters more
  than another until the market says otherwise.
- **Gentle tilt.** From bar 12, and then every 36 bars, it leans toward the
  strongest names. Strength is a volatility-normalised momentum blend over
  6h, 12h and 24h log returns, so a calm drift up outranks a violent spike.
  The relative tilt is capped at ±20% of the base weight and no name may
  exceed 24% of equity, however strong it looks.
- **No-trade band.** Weight gaps smaller than 3% of equity are ignored, so
  the bot does not burn fees and price impact chasing rounding errors.
- **Equity brake.** If equity falls 2.5% below its peak, the whole basket
  is flattened. The bot then waits at least 12 bars and only re-enters once
  breadth has recovered — at least two thirds of the basket rising over the
  last six bars — instead of catching the same falling market again.
- **Per-name exits.** A name worth 6% less than it cost, or 5% below the
  best close seen while holding it, is sold outright and left alone until
  the next scheduled tilt.

## Failure mode: whipsaw

The known weakness is a choppy, directionless market. Momentum tilts arrive
just as each short move exhausts itself, so the bot can repeatedly lean into
names that are about to fade; the equity brake can flatten near a local low
and the breadth check can readmit it just before the next leg down. The
tilt cap, the no-trade band and the 36-bar tilt spacing all exist to keep
that churn cheap, but in a hard whipsaw regime the bot will still pay fees
and impact to go roughly nowhere, and the brake will convert some temporary
drawdowns into realised ones. It is a participation strategy with bounded
concentration, not a forecast that the basket must rise.

## Run

```sh
node main.ts
```

The bot reads the harness protocol from stdin and writes replies to stdout;
it needs no configuration, no network and no randomness, so two runs over
the same bars produce identical orders.

## Layout

- `main.ts` — the strategy described above.
- `vendor/makefun-bars.ts` — the bars-replay/v1 wire shim the strategy runs
  on; it owns the JSON-lines protocol and order validation.
- `LICENSE` — MIT.
