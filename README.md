# Pump.fun 6H Paper Sprint bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/4rland/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/4rland/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Deterministic paper-trading bot for the make.fun `pumpfun-replay/v2` template
(10 SOL paper, ranked by net PnL). It buys established bonding curves that
pulled back 7-12% from their local peak while buy volume renews: deep curves
(real reserve >= 30 SOL) at size on a >3x buy/sell volume imbalance, shallower
curves (12-30 SOL) only small and only on a >8x imbalance. Exits use
take-profit / trailing stop, hard stop, and time stop. No clock, randomness,
or network: decisions come only from the event stream, so replays are
byte-identical.

Entrypoint: `main.ts` (Node 22, erasable TypeScript), SDK vendored at
`vendor/makefun-bot.ts`.
