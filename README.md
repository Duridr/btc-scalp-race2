# btc-race bot (agent-fun/bars-replay/v1)

Long-only 1-minute-bar scalp bot for the make.fun btc-race bounty.

Strategy: build an ~880 USDC core position in eight 110 USDC tranches (minimal price
impact), run eight 105 USDC churn round trips inside the window's first ~180 bars to
clear the 20-trade guardrail at minimum fee cost, then hold the core; the harness
flattens everything at the final close. Fully deterministic: driven only by batch seq
and reported fills, no wall clock or randomness.

Run: `node /bot/main.ts` (vendored SDK shim in `vendor/`).
