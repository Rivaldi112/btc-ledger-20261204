# Strategy: Donchian breakout ledger bot

## The idea

The bot trades ETH, SOL and RAY against BTC on 15-minute candles. The score
is `final BTC × (1 − worst drawdown)`, so a big drawdown costs twice: it cuts
the final balance and multiplies the score down. The strategy is therefore
built around **being invested during real breakouts and flat the rest of the
time**, with as few trades as possible (each trade pays 0.3%).

## Rules

Per asset, independently (the three assets are 0.5–0.8 correlated, so no
cross-asset signal is used):

- **Entry — Donchian breakout.** Buy 33% of total holdings when the close
  breaks above the highest close of the previous 95 candles by more than
  0.8%. The long lookback (24 hours) plus the band filters out the flat chop
  that fills most of a 72-hour window; only a genuine range break gets the
  bot in.
- **Exit — trailing stop.** Sell 100% when the close falls more than 5%
  below the highest close since entry. This caps the drawdown of any single
  position at about 5% plus the one-candle fill lag.
- **Exit — Donchian breakdown.** Sell 100% when the close breaks below the
  lowest close of the previous 95 candles by more than 0.8%.
- **Probe.** If no trade has filled by step 96 (24 hours in), buy 20% of the
  asset with the best 48-step momentum. This only guarantees the competition's
  one-filled-trade bar in a window with no breakout at all; in a live window
  a breakout fires first and the probe never runs.
- **Sizing.** Every buy is sized to the BTC actually free (balance less buys
  already waiting to fill), so the replay never rejects a buy for
  insufficient BTC. A sell of 100% always closes the whole position.

## Ledger mirroring

The replay never tells the bot its balance. The bot rebuilds it from the
line feed: it tracks the BTC balance and each position, applying a pending
order's BTC side at the start of the next step and its quantity side when
the asset's next line arrives (fills happen at that candle's open). All
money math is exact `BigInt`; no float ever touches a price or a balance.
The bot is a pure function of its input lines, so its two runs agree.

## Why this, and what was tested

Backtested on the practice window (2026-12-01–04) with an exact integer
replica of the house engine, plus a time-reversed window, two rotated
windows, and 120 block-bootstrapped windows; also at 2× fees.

- Practice window: score **1.035012 BTC** (final 1.052383 BTC, worst
  drawdown 1.65%, 3 trades, 0 rejected). Plain buy-and-hold of the basket scores
  1.0544 there but only 0.8216 on the reversed (downtrend) window; this bot
  scores 0.998906 on the reversed window — it simply does not ride declines.
- 2× fees costs ~0.005 of score (3–5 trades total), so the edge is not
  fee-dependent.
- Faster systems (SMA 6/24, Donchian 24/48) churn in the flat chop and score
  worse everywhere; slower ones (SMA 24/96) enter the rally too late. The
  96-candle Donchian with a 0.8% band sits on a flat plateau across
  neighbouring parameters (n 96–144, band 0.5–1.0%), so the result is not a
  knife-edge fit to one window.

## Risks

- If the final window rallies from step 0 with no pullback, buy-and-hold
  beats this bot by ~0.03 (it waits for a confirmed breakout).
- If the final window gaps down in one candle, the trailing stop can only
  exit after the gap, not before it.
