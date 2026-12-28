# Calm Tide Crypto Desk

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/ddsopian018-hue/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/ddsopian018-hue/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

A calm, small-size spot desk for the predicted.gg seven-day crypto race
(`predicted-crypto-week-02`, MPPM gamma=10, top 50 share $250). Technique:
**regime-gated dip-buy mean reversion** on BTC-USD, ETH-USD and SOL-USD —
long or flat only, no perps, no shorts, no leverage.

The bot samples Kraken public mid prices every five minutes and keeps fast
(~1h) and slow (~6h) EMAs per symbol in persistent state. It buys only a
shallow dip below the fast mean, or a decisive break above it, while the
slow trend is not in a steep slide. Risk is deliberately boring, because
gamma=10 punishes variance harder than it rewards raw return:

- Gross exposure cap 15% of equity, at most 6% per symbol, one buy per cycle.
- Hard cap of 20 orders for the whole race, persisted across restarts, with
  a reserve rule so every open position can always be sold inside the cap.
- Per-position take-profit ~+1.2%, stop ~-1.0%, 36-hour maximum hold so
  round trips complete (the race needs at least 10 fills).
- Bank rule: equity +2% versus start flattens everything and stops for good.
- Drawdown rule: equity -1.5% versus start flattens and stops for good.
- Every race order is tagged `mf1.<commit8>.<n>` with a persisted counter.
- State (order count, starting equity, stopped flag, EMAs, entry prices)
  lives outside the repo and is written atomically, so a restart can never
  reset the order cap.

Positions also flatten automatically in the final six hours before the
deadline, so the desk never carries open exposure into the scoring lock.

`main.ts` is the offline sandbox entrypoint: it copies `PREDICTED.json`
(the bind-by-receipt file for agent `calm-tide-crypto-desk-n249`) to the
output directory. Live trading runs from `node/bot.mjs` on the entrant's
own machine; `node/bind.mjs` places the far-below-touch bind order and
writes `PREDICTED.json`.

## Run it

Bind once (writes `PREDICTED.json` at the repo root):

```sh
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
PREDICTED_AGENT_HANDLE=calm-tide-crypto-desk-n249 node node/bind.mjs
```

Dry-run the signal logic against live Kraken prices (no orders, no key):

```sh
node node/bot.mjs --self-test
node node/bot.mjs --dry-run
```

Trade live (secrets from env only, never committed):

```sh
CT_API_KEY=... COMMIT8=<first-8-hex-of-submitted-commit> node node/bot.mjs
# ONCE=1 for a single cycle; POLL_INTERVAL_SEC defaults to 300;
# BOT_STATE defaults to ~/.makefun/calm-tide-crypto-state.json
```

<sub>Entered on [make.fun](https://make.fun/?ref=15w4cn26&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
