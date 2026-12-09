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
export function probBelow(x, spot, iv, t) {
  if (x <= 0) return 0
  const sd = iv * Math.sqrt(t)
  if (!(sd > 0)) return x > spot ? 1 : 0
  return ncdf((Math.log(x / spot) + 0.5 * sd * sd) / sd)
}

/**
 * P(expiry < x) as the market prices it: the chain's per-strike `below` (from each strike's own
 * IV, skew included), interpolated between strikes. Lognormal on the ATM IV past the chain's
 * ends, scaled to meet the last strike, and wherever the chain has no `below` yet.
 */
export function cdfFor(ctx) {
  const iv = (ctx.ivPct || 0) / 100
  const ln = (x) => probBelow(x, ctx.spot, iv, ctx.tYears)
  const pts = (ctx.chain || []).filter(r => r.below != null).map(r => [r.strike, r.below]).sort((a, b) => a[0] - b[0])
  if (pts.length < 2) return ln
  const [k0, p0] = pts[0]
  const [k1, p1] = pts[pts.length - 1]
  return (x) => {
    if (x <= 0) return 0
    if (x <= k0) { const b = ln(k0); return b > 0 ? Math.min(p0, ln(x) * p0 / b) : 0 }
    if (x >= k1) { const b = 1 - ln(k1); return b > 0 ? Math.max(p1, 1 - (1 - ln(x)) * (1 - p1) / b) : 1 }
    let i = 1
    while (pts[i][0] < x) i++
    const [ka, pa] = pts[i - 1], [kb, pb] = pts[i]
    return pa + (pb - pa) * (x - ka) / (kb - ka)
  }
}

/**
 * Per-unit metrics at expiry. maxLoss is negative; null max values mean unlimited.
 * ctx: { spot, ivPct, tYears, chain? } (chain rows with `below` make POP skew-aware)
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
    const cdf = cdfFor(ctx)
    const edges = [0, ...breakevens, Infinity]
    pop = 0
    for (let i = 0; i < edges.length - 1; i++) {
      const a = edges[i], b = edges[i + 1]
      const mid = b === Infinity ? a + span : (a + b) / 2
      if (payoffAt(legs, mid) > 0) {
        pop += (b === Infinity ? 1 : cdf(b)) - cdf(a)
      }
    }
  }

  // Chance of the full max loss: expiry beyond the outermost hedges, where the payoff is flat at its worst
  let pMaxLoss = null
  if (pop != null && maxLoss != null && maxLoss < 0) {
    const cdf = cdfFor(ctx)
    pMaxLoss = 0
    if (Math.abs(vals[0] - maxLoss) < 1e-6) pMaxLoss += cdf(strikes[0])
    if (Math.abs(vals[vals.length - 1] - maxLoss) < 1e-6) pMaxLoss += 1 - cdf(strikes[strikes.length - 1])
  }

  const netDelta = legs.reduce((a, l) => a - sign(l) * (l.delta || 0), 0)
  return { credit, maxProfit, maxLoss, breakevens, pop, pMaxLoss, netDelta }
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

// Probability ladder: for each target (96% .. 85%), sell the strike whose chance of expiring
// out of the money is closest to it, with a hedge further out at about 0.4x the sold delta.
// For both sides (neutral) each side gets half the miss, so the condor as a whole hits the target.
export const LADDER_TARGETS = [96, 95, 94, 93, 92, 91, 90, 89, 88, 87, 86, 85]
const HEDGE_RATIO = 0.4

export function probabilityLadder(chain, ctx, bias, targets = LADDER_TARGETS) {
  const iv = (ctx.ivPct || 0) / 100
  if (!(iv > 0 && ctx.tYears > 0 && ctx.spot > 0) || !chain?.length) return []
  const types = bias === 'bullish' ? ['PE'] : bias === 'bearish' ? ['CE'] : ['PE', 'CE']
  const cdf = cdfFor({ ...ctx, chain })
  const rows = {}
  for (const t of types) {
    const side = t === 'CE' ? 'call' : 'put'
    rows[t] = chain
      .filter(r => r[`${side}_ltp`] > 0 && r[`${side}_token`])
      .map(r => {
        const below = r.below ?? cdf(r.strike)
        return { strike: r.strike, delta: Math.abs(r[`${side}_delta`] || 0), otm: t === 'CE' ? below : 1 - below }
      })
  }
  const out = []
  const seen = new Set()
  for (const target of targets) {
    const per = 1 - (1 - target / 100) / types.length
    const legs = []
    const otm = {}
    let ok = true
    for (const t of types) {
      const rs = rows[t]
      if (!rs.length) { ok = false; break }
      const sell = rs.reduce((b, r) => (Math.abs(r.otm - per) < Math.abs(b.otm - per) ? r : b))
      const beyond = rs.filter(r => (t === 'PE' ? r.strike < sell.strike : r.strike > sell.strike))
      if (!beyond.length) { ok = false; break }
      const want = Math.max(0.01, sell.delta * HEDGE_RATIO)
      const hedge = beyond.reduce((b, r) => (Math.abs(r.delta - want) < Math.abs(b.delta - want) ? r : b))
      legs.push({ action: 'SELL', type: t, strike: sell.strike }, { action: 'BUY', type: t, strike: hedge.strike })
      otm[t] = sell.otm
    }
    if (!ok) continue
    legs.sort((x, y) => (x.action === y.action ? 0 : x.action === 'SELL' ? -1 : 1))
    const key = legsKey(legs)
    if (seen.has(key)) continue
    seen.add(key)
    const prob = types.reduce((p, t) => p - (1 - otm[t]), 1)
    out.push({ target, prob, legs })
  }
  return out
}
