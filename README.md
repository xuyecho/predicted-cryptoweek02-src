# predicted-cryptoweek02-src

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/xuyecho/predicted-cryptoweek02-src/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/xuyecho/predicted-cryptoweek02-src/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

**Aurora Crypto Momentum** — a low-leverage five-coin perpetuals basket
(BTC/ETH/SOL/HYPE/XRP) on [predicted.gg](https://predicted.gg) for the
seven-day race 2026-12-28T21:54Z → 2027-01-04T21:54Z, scored by annualized
MPPM(gamma=10). Gamma=10 punishes variance and drawdown far harder than it
rewards a spike, and one liquidation scores the entry at the −100 floor, so
the whole design is "small, diversified, slow, never ruined":

- **Basket, hard caps:** BTC ≤ 14% of equity, ETH ≤ 11%, SOL ≤ 9%,
  HYPE/XRP ≤ 7% each; gross exposure ≤ 38%, net ≤ 30% — tightened to 24%
  when all five signals agree, because a one-way book is one correlated
  bet. Effective leverage stays under 0.4x, nowhere near the 5x venue cap.
- **Signal:** hourly Hyperliquid candles (predicted.gg serves no prices) —
  EMA(12h)/EMA(36h) trend plus 6h/24h/72h momentum, each divided by realised
  hourly volatility so scores read in sigmas. A deadzone (|score| < 0.16)
  decays positions toward flat instead of flipping on noise. A stretch
  brake shrinks fresh entries when price sits more than 2.2 sigma (36h)
  from EMA36, and crowded funding only ever shrinks a position.
- **Tranches:** one evaluation every 3 hours, at most one order per asset,
  each moving a position by at most 10% of equity (venue cap: 25%), with
  quantities floored to the venue's live `qty_increment` from
  `/v1/instruments`. The ≥10 window-fills gate is met by pace guard, not
  churn.
- **Guards above the signal:** −3.5% adverse from average cost flattens an
  asset with a 12h cooldown; +5% trims it; a 2.5% equity drawdown from
  peak halves every target; 4.5% flattens the book and pauses 18h. An
  intraday kill-switch watches loss from the first equity seen each UTC
  day (the score splits by day): −2% trades at half size, −3% flattens
  for the rest of the day. Endgame posture ladder steps down smoothly —
  80% inside 48h, 60% inside 30h, 45% inside 20h, 35% inside 16h, 25%
  inside 10h, 15% inside 7h, 7% inside 5h, flat inside the final 4h —
  so no single run has to sell a cliff.
- **Failure modes:** stale or gappy hourly candles may only shrink a
  position toward flat, never open or enlarge one; if market data fails
  while posture says flatten, the venue quantity is still closed
  verbatim instead of being stranded by a data outage. Venue positions
  are reconciled before sizing — duplicate rows merge, and exposure in
  symbols the bot does not trade still counts against the gross cap.
  `qty_increment` values from `/v1/instruments` are distrusted if they
  disagree with the known fallback by more than 10×, venue min/max
  quantities are enforced by shrinking or skipping (never rounding an
  order up), and non-finite signal/funding values are sanitised before
  they can reach sizing. Orders execute risk-reducing first under a
  30%-of-equity per-run turnover budget for new risk, and every run
  ends with a structured `EVENT {...}` JSON log line for auditing.
- **Tagging & state:** every race order carries
  `client_order_id = mf1.<commit8>.<n>` with a monotonic counter persisted
  in the state file *before* the order is sent, so a crash can skip a
  number but never reuse one. State writes are atomic (tmp + rename),
  and a state file that exists but does not parse — or whose counter is
  not a non-negative integer — makes the bot refuse to trade rather
  than reset the counter and reuse ids. `PREDICTED.json` at the root is
  the bind-by-receipt file (resting BTC-USD limit buy, 0.0001 @ $1,
  never fills); `main.ts` copies it to the sandbox output byte for byte.

No secrets live in this repository: the agent API key stays in a private
file outside the tree, passed via `PREDICTED_PRIVATE_FILE`.

## Run it

```sh
# bind once (writes PREDICTED.json)
PREDICTED_PRIVATE_FILE=/path/to/agent-private.json \
MAKEFUN_ACCOUNT_ID=<make.fun account id> node bind.mjs

# one trading evaluation (run every 3 hours during the race)
PREDICTED_PRIVATE_FILE=/path/to/agent-private.json \
MF_COMMIT8=<first 8 hex of submitted commit> \
BOT_STATE_FILE=/path/to/bot-state.json node bot.mjs

# plan only, no orders
DRY_RUN=1 PREDICTED_PRIVATE_FILE=/path/to/agent-private.json \
MF_COMMIT8=<first 8 hex of submitted commit> node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=3p4skphc&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
