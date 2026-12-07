// Expiry payoff maths for multi-leg option positions (all values per unit of underlying).

const ncdf = (x) => {
  // Abramowitz-Stegun approximation of the standard normal CDF
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const d = 0.3989423 * Math.exp(-x * x / 2)
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
  return x > 0 ? 1 - p : p
}

// Resolve template legs ({action, type, strike}) against the live chain
export function resolveLegs(legs, chain) {
  const byStrike = new Map((chain || []).map(r => [r.strike, r]))
  return legs.map(l => {
    const row = byStrike.get(l.strike)
    const side = l.type === 'CE' ? 'call' : 'put'
    return {
      ...l,
      token: row?.[`${side}_token`] || null,
      symbol: row?.[`${side}_symbol`] || null,
      ltp: row?.[`${side}_ltp`] || 0,
      delta: row?.[`${side}_delta`] ?? null,
    }
  })
}

const sign = (l) => (l.action === 'SELL' ? 1 : -1)
const intrinsic = (l, s) => (l.type === 'CE' ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s))

export function payoffAt(legs, s) {
  return legs.reduce((acc, l) => acc + sign(l) * (l.ltp - intrinsic(l, s)), 0)
}

// P(S_T < x) under a lognormal with the ATM IV (no drift)
function probBelow(x, spot, iv, t) {
  if (x <= 0) return 0
  const sd = iv * Math.sqrt(t)
  if (!(sd > 0)) return x > spot ? 1 : 0
  return ncdf((Math.log(x / spot) + 0.5 * sd * sd) / sd)
}

/**
 * Per-unit metrics at expiry. maxLoss is negative; null max values mean unlimited.
 * ctx: { spot, ivPct, tYears }
 */
export function analyse(legs, ctx) {
  if (!legs.length || legs.some(l => !l.ltp)) return null
  const strikes = [...new Set(legs.map(l => l.strike))].sort((a, b) => a - b)
  const span = Math.max(strikes[strikes.length - 1] - strikes[0], ctx.spot * 0.05)
  const lo = Math.max(0.01, strikes[0] - span)
  const hi = strikes[strikes.length - 1] + span
  const pts = [lo, ...strikes, hi]
  const vals = pts.map(s => payoffAt(legs, s))

  // Unbounded if the payoff still slopes at the far ends
  const slopeHi = payoffAt(legs, hi + 1000) - vals[vals.length - 1]
  const slopeLo = payoffAt(legs, Math.max(0.01, lo - 1000)) - vals[0]
  const unlimitedLossUp = slopeHi < -1e-6
  const unlimitedLossDown = slopeLo < -1e-6 && lo > 1

  const credit = legs.reduce((a, l) => a + sign(l) * l.ltp, 0)
  const maxProfit = Math.max(...vals)
  const maxLoss = unlimitedLossUp || unlimitedLossDown ? null : Math.min(...vals)

  const breakevens = []
  for (let i = 0; i < pts.length - 1; i++) {
    const a = vals[i], b = vals[i + 1]
    if (a === 0) breakevens.push(pts[i])
    else if (a * b < 0) breakevens.push(pts[i] + (pts[i + 1] - pts[i]) * (a / (a - b)))
  }

  // Probability of finishing in profit: sum the intervals where the payoff is positive
  let pop = null
  const iv = (ctx.ivPct || 0) / 100
  if (iv > 0 && ctx.tYears > 0 && ctx.spot > 0) {
    const edges = [0, ...breakevens, Infinity]
    pop = 0
    for (let i = 0; i < edges.length - 1; i++) {
      const a = edges[i], b = edges[i + 1]
      const mid = b === Infinity ? a + span : (a + b) / 2
      if (payoffAt(legs, mid) > 0) {
        pop += (b === Infinity ? 1 : probBelow(b, ctx.spot, iv, ctx.tYears)) - probBelow(a, ctx.spot, iv, ctx.tYears)
      }
    }
  }

  const netDelta = legs.reduce((a, l) => a - sign(l) * (l.delta || 0), 0)
  return { credit, maxProfit, maxLoss, breakevens, pop, netDelta }
}

export const legsKey = (legs) => legs.map(l => `${l.action}${l.type}${l.strike}`).join('|')

const lakh = (v) => `${(v / 1e5).toFixed(1)}L`

// Same checks as the backend's leg_tags, so the editor updates as strikes change
export function legTags(legs, walls, spot, em) {
  const out = []
  for (const l of legs) {
    if (l.action !== 'SELL') continue
    const w = walls?.[l.type]
    if (w) {
      const behind = l.type === 'PE' ? l.strike <= w.strike : l.strike >= w.strike
      out.push({ kind: 'wall', ok: behind, text: `${behind ? 'Behind' : 'Inside'} ${l.type === 'PE' ? 'put' : 'call'} wall ${Math.round(w.strike).toLocaleString('en-IN')} (${lakh(w.oi)})` })
    }
    if (em && spot) {
      const edge = l.type === 'PE' ? spot - em : spot + em
      const outside = l.type === 'PE' ? l.strike <= edge : l.strike >= edge
      out.push({ kind: 'em', ok: outside, text: `${outside ? 'Outside' : 'Inside'} 1σ move (${Math.round(edge).toLocaleString('en-IN')})` })
    }
  }
  return out
}
