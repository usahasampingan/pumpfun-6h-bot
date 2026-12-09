[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/usahasampingan/pumpfun-6h-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/usahasampingan/pumpfun-6h-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Pump.fun 6H Paper Bot — Selective Early Sniper

A deterministic paper-trading bot for the make.fun **Pump.fun 6H Paper Bot
Sprint** (`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`). It trades
10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve events,
ranked by net PnL.

## Strategy

Pump.fun coins mostly pump fast, then dump — and the average coin drifts down
from its first trade, so buying every new coin (or chasing a +25% run-up)
loses money after fees. The bot only buys the one pocket with a positive
edge found in the kit's dev window, the *organic* early pump:

1. **Entry (selective sniper).** Watch every new curve. Buy when:
   - its first trade is a mid-size buy, 0.5–2 SOL (not a whale/dev pump,
     not a dead coin),
   - its second trade is also a real buy, ≥ 0.3 SOL,
   - its real SOL reserve has reached 2 SOL (so the 1%-of-reserve size cap
     allows a ≥ 0.02 SOL bite),
   - it has at most 60 trades (early only).
2. **Sizing.** 0.20 SOL per buy, clipped by the harness cap, skipped below
   0.02 SOL — so every filled round trip clears the 0.01 SOL minimum bar with
   room for the 1.25% curve fee plus the 105,000-lamport tx fee per side.
   The large target only lands on burst entries whose reserve is already
   big (the 1% cap binds everywhere else), and the backtest shows those
   are the better coins.
   Sells are clipped to what the curve's real SOL reserve can actually pay
   out — a dumped curve holds almost no real SOL, so a large position is
   exited in reserve-sized chunks instead of one rejected whole-position
   sell, and dust too small to clear the tx fee is left for the harness
   flatten.
3. **Exits.** Sell everything at +8% (the early rise, banked fast); cut
   everything at −12%; force-exit anything still held after 15,000 slots
   so the 5 position slots keep recycling into fresh coins. No trailing
   stop: with 2-slot fill latency a trailing exit fires mid-dump and fills
   far below its trigger, while a take-profit fires mid-rise.
4. **Discipline.** One entry per coin, ever. At most 5 open positions and 4
   new buys per batch. A rejected or failed buy frees the coin for a later
   retry (after a 1,000-slot cooldown, so a too-small reserve cap is not
   retried every batch); the harness auto-closes completed curves.

## Determinism

The bot is a pure function of the batches the harness sends: no clock, no
randomness, no environment reads. Two runs on the same input produce
byte-identical action logs.

## How to run

```sh
node main.ts
```

The entrypoint speaks `agent-fun/replay/v2` on stdin/stdout via the vendored
SDK shim (`vendor/makefun-bot.ts`, copied unchanged from the kit). No
dependencies, no install step, no network.

## Files

- `main.ts` — the bot (strategy + entrypoint).
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim (vendor code).
- `README.md` — this file.
- `LICENSE` — MIT.

## License

MIT — see `LICENSE`.
