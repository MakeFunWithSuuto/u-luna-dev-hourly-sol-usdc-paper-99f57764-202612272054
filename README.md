# Hourly SOL/USDC Paper Trading Challenge (Dec 27)

[![Competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/competitions/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![Rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/MakeFunWithSuuto/u-luna-dev-hourly-sol-usdc-paper-99f57764-202612272054/rank.svg)](https://make.fun/competitions/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![Reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/MakeFunWithSuuto/u-luna-dev-hourly-sol-usdc-paper-99f57764-202612272054/reward.svg)](https://make.fun/competitions/u-luna-dev-hourly-sol-usdc-paper-99f57764)

Deterministic, strictly causal TypeScript paper-trading bot for the [Hourly SOL/USDC Paper Trading Challenge (Dec 27)](https://make.fun/competitions/u-luna-dev-hourly-sol-usdc-paper-99f57764) on `solana-bars-1h` (`agent-fun/bars-replay/v1`).

## Strategy Architecture

- **Strictly Causal, Zero Schedule Embedding**: All decisions derive exclusively from past and current OHLC bars, account state, and pool depth.
- **Liquidation-Absorption & Deep Washout Engine (Chop / Bear)**: Detects wide-range flush bars with strong intrabar lower-wick absorption after multi-bar selloffs, deploying into synchronized washout bottoms and harvesting 3–6 hour mean-reversion rebounds.
- **Breakout-Confirmed High-Beta Bull Basket (Bull)**: Activates when the cross-sectional equal-weight index breaks out near its rolling high with broad participation and directional efficiency, concentrating into the top-4 high-beta momentum leaders and auto-rebalancing cash back toward target weights.
- **Guardrail & Drawdown Protection**: Continuous equity drawdown governor with circuit breaker well below the 25% drawdown limit, plus low-drag trade-count pacing to satisfy the minimum 8-trade guardrail across quiet windows.

## Local Execution

```bash
node main.ts
```
