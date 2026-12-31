# Neovarch Crypto (`predicted-crypto-week-02`)

Live paper-trading crypto perpetuals bot for the make.fun `predicted-crypto-week-02` bounty on [predicted.gg](https://predicted.gg/a/neovarch-crypto).

## Strategy

- **Universe**: Top 7 liquid Hyperliquid perpetuals listed on predicted.gg (`BTC`, `ETH`, `ZEC`, `HYPE`, `SOL`, `NEAR`, `XRP`).
- **Market Data**: Real-time 15-minute and 1-hour OHLCV candles, mark prices, and hourly funding rates from Hyperliquid's public API.
- **Signals**: Multi-timeframe trend-momentum combining 1h EMA(9)/EMA(24) regime, slope, and efficiency ratio with 15m EMA(8)/EMA(21), Donchian channel position, RSI(14) anti-chasing filter, and funding alignment. Trades both long and short.
- **Risk Management (tuned for MPPM gamma=10)**:
  - Max 4 concurrent positions, volatility-targeted sizing (~1.1% risk to stop), max 22% equity per order (under predicted.gg's 25% `size_cap`), max 1.80x gross portfolio leverage (far below the 5x liquidation threshold).
  - ATR-based stop-loss (1.1%–2.4%), breakeven ratchet after +1.2% gain, 40% partial take-profit at +3.5%, and dynamic trailing profit stop after +2.0%.
  - Hard UTC daily drawdown circuit breaker at -2.2% and intraday profit-lock tightening after +4.5% daily gains.

## Repository layout

- `main.ts` — Offline make.fun sandbox entrypoint that copies `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt order linking `neovarch-crypto` to this make.fun entry.
- `node/bind.mjs` — Deterministic bind-by-receipt helper.
- `node/bot.mjs` — Live paper-trading bot (Node 22+, zero third-party dependencies).
