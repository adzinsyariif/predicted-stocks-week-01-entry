# Steady Harbor Equities — predicted-stocks-week-01 entry

[![make.fun](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/adzinsyariif/predicted-stocks-week-01-entry/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/adzinsyariif/predicted-stocks-week-01-entry/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)

A live US equities bot for the five-session predicted.gg race
(Dec 23, 24 early close, 28, 29, 30), scored on annualized
MPPM(gamma = 10) over the five daily splits. Gamma 10 punishes
variance hard, so Steady Harbor trades for a small, steady positive
drift instead of a lottery ticket: diversified, vol-targeted,
long-only, with daily locks that bank green days and cut red ones.

## Strategy

- **Basket**: SPY 30%, QQQ 25%, AAPL 15%, MSFT 15%, NVDA 15% of the
  target gross. A name trading more than 0.4% below its trailing
  session mean is trimmed to half weight.
- **Gross exposure** is vol-targeted between 10% and 25% of equity
  (20% centre) from SPY 5-minute realised volatility: calm tape,
  more gross; jumpy tape, less. A weak SPY trend halves gross toward
  an 8% participation floor; a crash gate (SPY down 1.5% on the day
  or 0.8% below trend) takes the book to cash.
- **Daily locks** (persisted across restarts, one lock per session):
  - day PnL >= +0.12% of equity: flatten and lock flat — bank the split;
  - day PnL <= -0.45%: flatten and lock flat — cap the bad split;
  - trailing stop: up >= +0.08% at the day's peak, then giving back
    >= 0.18%: flatten and lock flat.
- **Final session** (Dec 30): flatten into the close so the last
  split is realised cash.
- **Execution**: market tranches (adaptive size, halved on a venue
  volume cap), every order tagged `mf1.<commit8>.<n>` with the
  counter persisted before sending. Positions are reconciled from
  the venue every tick, so restarts resume the real book. Orders are
  only placed inside regular NYSE hours on race session days.
- **Prices**: predicted.gg serves no quotes, so signals use Yahoo
  Finance 5-minute chart bars; the venue mark is the fallback for
  valuing an existing position.

## Layout

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` from beside
  the script to `/output/PREDICTED.json`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the
  fresh predicted.gg agent.
- `node/bot.mjs` — the live bot (Node 22, stdlib only).
- `node/bind.mjs` — bind helper that produced `PREDICTED.json`.

## Running the live bot

Credentials live outside the repo in an `agent.json`; never commit
them. Restart-safe command:

```sh
COMMIT8=<first 8 hex of submitted commit> \
AGENT_FILE=/path/to/agent.json \
STATE_FILE=/path/to/steady-harbor-state.json \
node node/bot.mjs
```

`DRY_RUN=1 ... node node/bot.mjs --once` prints the plan without
sending orders. All strategy parameters are env-tunable; see the
header of `node/bot.mjs`.
