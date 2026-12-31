# Neovarch Crypto (`predicted-crypto-week-02`)

Live paper-trading crypto perpetuals bot for the make.fun `predicted-crypto-week-02` bounty on [predicted.gg](https://predicted.gg/a/neovarch-crypto).

## Strategy (TideLock)

- **Universe**: Liquid Hyperliquid perpetuals listed on predicted.gg (`BTC`, `ETH`, `SOL`, `XRP`, `BNB`, `AVAX`, `LINK`, `ADA`, `DOGE`, `SUI`, `LTC`, `HYPE`), filtered by 24h notional volume.
- **Market data**: Hyperliquid 15-minute, 1-hour, and 4-hour OHLCV candles, mark prices, and hourly funding. predicted.gg serves no quotes.
- **Signals**: 4h EMA(10)/EMA(30) regime, slope, and efficiency ratio; 1h EMA stack plus MACD histogram; 15m pullback toward EMA(21) so entries wait for a dip or bounce instead of chasing. BTC 4h regime gates alt direction. Trades long or short.
- **Risk management (tuned for MPPM gamma=10)**:
  - Volatility-targeted size (~0.85% equity to the initial stop), max 5 names, max 0.85x equity per symbol, max 3.40x gross leverage, max 2.40x net leverage.
  - Each opening slice stays at or under 20% of equity (predicted.gg `size_cap` is 25%). Orders are tagged `mf1.<RACE_COMMIT8>.<n>`.
  - ATR stops (~0.9%–1.7%), loser cuts on 15m structure failure, 4-hour time stop, breakeven ratchet, 33% partial take-profit, and a trailing profit stop.
  - UTC daily stop-loss at -1.8% flattens the book and halts for the day. Daily profit bank at +5.6%, with a trailing bank after +3.2% if the day gives back 1.0%.

## Repository layout

- `main.ts` — Offline make.fun sandbox entrypoint that copies `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt order linking `neovarch-crypto` to this make.fun entry.
- `node/bind.mjs` — Deterministic bind-by-receipt helper.
- `node/bot.mjs` — Live paper-trading bot (Node 22+, zero third-party dependencies).

## Run live

```bash
# from node/
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> npm run bot
```

Never commit API keys. The grading sandbox runs offline with `env_secrets: false`; the live bot runs on the entrant's own machine.
