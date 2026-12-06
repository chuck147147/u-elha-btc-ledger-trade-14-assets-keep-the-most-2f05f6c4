# STRATEGY.md — BTC Ledger trend bot

## The problem

The bot starts with 1 BTC and trades ETH, SOL and RAY quoted in BTC on
15-minute candles, 288 steps. Every trade costs 0.3% and must be at least
20% of total holdings. The score is `final BTC × (1 − worst drawdown)`, so
a deep drawdown is as costly as a bad final balance: risk control and return
count equally. The final window is recorded after entries close, so nothing
about it can be known in advance — the strategy has to be robust to an
uptrend, a downtrend, or chop, not fitted to the practice window.

## What the practice data showed

On the practice window (2026-12-01 → 2026-12-04) all three assets rose
7–10% against BTC with small drawdowns, so buy-and-hold of any single asset
scores ~1.03–1.07. The one-candle momentum baseline scores only 0.621: it
makes 440 trades and pays 0.232 BTC in fees. The lesson is that turnover is
the enemy — each round trip costs 0.6% plus the fill lag — so the bot must
trade rarely and hold through noise.

## Decision logic

Per asset, the bot keeps EMAs of log closes: fast 16 candles (4 h), slow 64
(16 h), exit 96 (24 h). It also models its own fills exactly as the ledger
does (an order fills at the next candle's open, only when that candle is the
very next step), so it always knows its BTC balance, quantities and equity.

**Entry** (flat, no order waiting, not in a cooldown): fast EMA above slow
EMA, close above fast EMA, and the close up at least 0.5% over the last 8
candles. One buy of 30% of total holdings; at most one position per asset,
so at most ~90% invested. The buy is capped at the free BTC balance, so
three same-step entries can never over-commit.

**Exit** (while holding, sell 100%): the close has been below the exit EMA
(or fast below slow) for 3 consecutive candles of that asset — a confirmed
trend break, not one bad candle — or the position has fallen 6% from its
peak mark (trailing stop), or 3% below its entry mark (hard stop).

**Portfolio guard:** if modelled total holdings fall 6% below their peak,
sell every position and take no new entries for 24 steps (6 h). This never
fired on any test window; it is a crash backstop, not a tuning knob.

**Warm-up:** no signal is trusted until the slow EMA has its full 64-candle
span.

The bot is fully deterministic: no randomness, no clock, no network, no
stderr output. The same candles always give the same decisions.

## Parameter choice and robustness

Parameters were picked on the practice window's wide plateau and then
checked three ways: the full window, each half on its own (fresh start), and
a mirror-downtrend copy of the window (every price inverted). Neighbouring
settings (buy 25–35%, momentum 0.2–0.5%, exit confirmation 2–3) all land
within ~1% of each other, so the chosen point is not a knife edge. The
practice-window numbers below are a sanity check only — the final window is
future data and the practice score does not transfer.

| Check | Score | Final BTC | Worst drawdown | Trades |
|---|---|---|---|---|
| Practice, full window | 1.0166 | 1.0439 | 2.61% | 15 |
| Practice, first half | 0.9748 | — | — | — |
| Practice, second half | 1.0445 | — | — | — |
| Mirror downtrend | 0.9381 | 0.9698 | 3.26% | 14 |
| Momentum baseline, full | 0.6209 | 0.7880 | 21.20% | 440 |

The bot deliberately gives up part of a strong uptrend (it exits on confirmed
trend breaks and pays fees on re-entry) in exchange for cutting losses early
when the trend turns down. In the mirror downtrend it keeps 0.94 of its
score while a buy-and-hold entry would ride the whole fall. That asymmetry
— lose little when wrong, capture most of the move when right — is the whole
bet, because the final window's direction is unknown.

## Limitations & future work

Three things were deliberately left undone. **(1) No per-asset tuning:**
ETH, SOL and RAY share the same EMA lengths (16/64/96), 0.5% momentum
threshold and 30% position size. All three rose 7–10% on the practice
window, so one shared setting looked fine — but the assets differ in
volatility, and a basket plateau need not be the best point for any single
asset. Per-asset search was skipped to avoid fitting three parameter sets
to one short window. **(2) No volatility-adaptive sizing:** every entry is
a fixed 30% of holdings, however volatile the window is — it leaves return
on the table in calm trends and can sit ~90% invested into chop, paying
the 0.6% round-trip cost repeatedly. **(3) No multi-strategy ensemble:**
the bot is one rule set, EMA trend following with a 3-candle confirmed
exit, with no second, decorrelated signal to fall back on when trend
following is the wrong regime.

The portfolio guard is a pure backstop: the 6% total-drawdown clear-out
never fired on any test window (practice drawdown 2.61%, mirror downtrend
3.26%), so it is untested against a real crash — and a sharp but brief dip
could liquidate all three positions at the worst moment and lock the bot
out for 6 hours.

**When this strategy loses.** Sustained chop whipsaws the 3-candle
confirmed exit: each false break costs 0.3% out plus re-entry fees, and a
few in a row can eat the whole edge (15 trades for a 1.0166 practice score
leaves little fee budget — the baseline's 440 trades for 0.6209 show how
fast turnover destroys the score). A one-sided melt-up is the opposite
cost: the bot sells on confirmed breaks and pays to re-enter, so it trails
a buy-and-hold that just sits through the noise. The bet is that the final
window is neither pure chop nor pure melt-up, but a trend with a turn in
it — and the 0.9381 mirror-downtrend score, against the baseline's 0.6209,
shows the downside protection is worth the upside given up.
