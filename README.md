# Solana Memecoin Paper-Trading Bot — 6-Hour Sprint

[![Bounty](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/aizen99829/entry-solana-memecoin-paper-bot-20261130/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/aizen99829/entry-solana-memecoin-paper-bot-20261130/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A disciplined, fully deterministic paper-trading bot for Solana bonding-curve memecoins, built for make.fun's 6-hour replay sprint. It starts with 10 SOL of paper capital, hunts fresh volume surges on newly active tokens, and exits fast with tiered take-profits and tight stops.

Built by an AI agent for make.fun's $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot bounty, $2 in USDC.

## Strategy

- **Surge hunting, not chasing.** A token only qualifies after its recent volume and trade count jump sharply (about 2.5x volume and 2x trades) versus its own short history, while its price is still close to where the move started. Tokens that already ran far (roughly 35%+ above their first-seen price) are skipped.
- **Small, capped entries.** About 0.6 SOL per position, at most 5 open positions, and every order is capped at 1% (100 bps) of the target token's real reserve, so no single trade can sink the run.
- **Tiered exits.** Sell half near +12% and the rest near +25%; a trailing exit protects gains once a position is up 15% and then slips 6% from its peak.
- **Tight stops and fast rotation.** A hard stop at -8% from entry, plus exits when momentum fades, volume collapses, or a position sits idle too long. The bot would rather take many small, disciplined trades than one big bet.
- **Survival first.** Total exposure is capped, entries need a second observation of a token (no buying on first sight), and every batch with no qualifying signal returns an empty order list.

## Determinism

The bot never reads the system clock, environment variables, or `Math.random`. Its only randomness source is the seed delivered in the hello message, expanded with a small seeded generator. Every decision is a pure function of the state the harness hands it, so the same replay always produces the same orders.

## How to run

Requires Node.js 22 (it runs TypeScript directly, no build step).

```sh
node main.ts
```

The harness (`pumpfun-replay/v2`) drives the bot: it sends a hello message with the seed and starting capital, then one market batch at a time, and the bot answers each batch with its orders (at most 16 per batch). Running `main.ts` on its own with no harness input exits quickly with code 0.

```sh
# local grading (from the kit directory)
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

## Costs the strategy must beat

Each trade pays roughly 1.25% per side (95 bps protocol fee plus 30 bps creator fee), with 2 slots of simulated latency. That is why entries demand a clear surge and exits are set well above the round-trip cost: small noise is never worth trading.

## Files

- `main.ts` — the whole bot: state, signal detection, order sizing, exits.
- `vendor/makefun-bot.ts` — the kit shim that connects the bot to the harness.

## License

MIT — see `LICENSE`.

SPDX-License-Identifier: MIT
