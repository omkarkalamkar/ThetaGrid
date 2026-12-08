// Seller alerts evaluated in the browser on every live tick.
// Pure logic (no React) so it can be tested on its own.

export const ALERT_CONFIG = {
  pcrCrossBand: 0.02,        // PCR must clear 1.0 by this much to count as a cross (no flapping)
  pcrFastDelta: 0.10,        // PCR move that counts as "fast"...
  pcrFastWindowMin: 15,      // ...within this many minutes
  straddleBuffer: 0.005,     // premium must be 0.5% above Day Avg
  straddleFrom: '09:30',     // ignore the noisy first 15 minutes
  srNear: { NIFTY: 40, SENSEX: 130 },       // points from the level = "approaching"
  srBreakBuffer: { NIFTY: 10, SENSEX: 30 }, // points beyond the level = "broken"
  cooldownMs: 10 * 60 * 1000,
  pcrFastCooldownMs: 15 * 60 * 1000,
}

const INDICES = ['NIFTY', 'SENSEX']
const MARKET_OPEN = '09:15'
const MARKET_CLOSE = '15:30'

export function createAlertState() {
  return { pcrSide: {}, straddleAbove: {}, sr: {}, lastFired: {} }
}

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function fire(state, out, key, nowMs, cooldownMs, alert) {
  const last = state.lastFired[key]
  if (last && nowMs - last < cooldownMs) return
  state.lastFired[key] = nowMs
  out.push({ id: `${key}-${nowMs}`, key, time: nowMs, ...alert })
}

// PCR value at (now - window), from the per-minute history; null if there is no point close enough
function pcrMinutesAgo(history, nowHM, minutes) {
  const target = toMinutes(nowHM) - minutes
  let best = null
  for (const p of history || []) {
    const t = toMinutes(p.time.substring(0, 5))
    if (t <= target && t >= target - 3) best = p
  }
  return best ? best.pcr : null
}

/**
 * Returns the alerts triggered by this tick and updates `state` in place.
 * The first observation of anything only sets a baseline: nothing fires on page load.
 */
export function evaluateAlerts(state, data, pcrHistory, nowMs, cfg = ALERT_CONFIG) {
  const out = []
  if (!data || data.demo_mode || !data.timestamp) return out
  const hm = data.timestamp.substring(0, 5)

  // Closing writers: one tip per index per day, in the last minutes of the session
  if (hm >= '15:25' && hm < '15:32') {
    for (const idx of INDICES) {
      const tip = data[idx.toLowerCase()]?.closing_tip
      if (!tip?.signal) continue
      fire(state, out, `closing-${idx}-${tip.date}`, nowMs, 24 * 3600 * 1000, {
        type: 'closing',
        tone: tip.signal === 'bullish' ? 'bullish' : 'bearish',
        title: `${idx} closing: writers ${tip.signal}${tip.strength === 'strong' ? ' (strong)' : ''}`,
        message: tip.text,
      })
    }
  }

  if (hm < MARKET_OPEN || hm >= MARKET_CLOSE) return out

  for (const idx of INDICES) {
    const snap = data[idx.toLowerCase()]
    if (!snap) continue

    // --- 1. Seller direction: PCR crossing 1.0, or moving fast ---
    const pcr = snap.pcr
    if (pcr != null && (snap.pcr_coverage ?? 0) >= 0.9) {
      const prevSide = state.pcrSide[idx]
      let side = prevSide
      if (pcr >= 1 + cfg.pcrCrossBand) side = 'above'
      else if (pcr <= 1 - cfg.pcrCrossBand) side = 'below'
      if (prevSide && side !== prevSide) {
        fire(state, out, `pcr-cross-${idx}-${side}`, nowMs, cfg.cooldownMs, {
          type: 'pcr',
          tone: side === 'above' ? 'bullish' : 'bearish',
          title: `${idx} PCR crossed ${side} 1.0`,
          message: side === 'above'
            ? `PCR ${pcr.toFixed(2)}: put writers now ahead (supportive)`
            : `PCR ${pcr.toFixed(2)}: call writers now ahead (resistive)`,
        })
      }
      state.pcrSide[idx] = side

      const past = pcrMinutesAgo(pcrHistory?.[idx], hm, cfg.pcrFastWindowMin)
      if (past != null) {
        const delta = pcr - past
        if (Math.abs(delta) >= cfg.pcrFastDelta) {
          const up = delta > 0
          fire(state, out, `pcr-fast-${idx}-${up ? 'up' : 'down'}`, nowMs, cfg.pcrFastCooldownMs, {
            type: 'pcr',
            tone: up ? 'bullish' : 'bearish',
            title: `${idx} PCR ${up ? 'rising' : 'falling'} fast`,
            message: `${past.toFixed(2)} → ${pcr.toFixed(2)} in ${cfg.pcrFastWindowMin} min: ${up ? 'put writing picking up' : 'call writing picking up'}`,
          })
        }
      }
    }

    // --- 2. Straddle expansion: premium crosses above Day Avg ---
    const prem = snap.straddle_premium
    const avg = snap.vwap
    if (snap._live_premium && prem > 0 && avg > 0 && hm >= cfg.straddleFrom) {
      const wasAbove = state.straddleAbove[idx]
      if (prem > avg * (1 + cfg.straddleBuffer)) {
        if (wasAbove === false) {
          fire(state, out, `straddle-up-${idx}`, nowMs, cfg.cooldownMs, {
            type: 'straddle',
            tone: 'risk',
            title: `${idx} straddle crossed above VWAP`,
            message: `Premium ${prem.toFixed(1)} > VWAP ${avg.toFixed(1)}: volatility rising, risk for sellers`,
          })
        }
        state.straddleAbove[idx] = true
      } else if (prem < avg * (1 - cfg.straddleBuffer)) {
        if (wasAbove === true) {
          fire(state, out, `straddle-down-${idx}`, nowMs, cfg.cooldownMs, {
            type: 'straddle',
            tone: 'bullish',
            title: `${idx} straddle back below VWAP`,
            message: `Premium ${prem.toFixed(1)} < VWAP ${avg.toFixed(1)}: premium decaying again, good for sellers`,
          })
        }
        state.straddleAbove[idx] = false
      }
    }

    // --- 3. Spot approaching / breaking OI support & resistance ---
    const spot = snap.spot
    const levels = [
      { kind: 'support', strike: snap.oi_support?.strike },
      { kind: 'resistance', strike: snap.oi_resistance?.strike },
    ]
    const RANK = { far: 0, near: 1, broken: 2 }
    for (const { kind, strike } of levels) {
      if (!spot || !strike) continue
      const near = cfg.srNear[idx]
      const buf = cfg.srBreakBuffer[idx]
      const broken = kind === 'support' ? spot < strike - buf : spot > strike + buf
      const isNear = !broken && Math.abs(spot - strike) <= near
      const zone = broken ? 'broken' : isNear ? 'near' : 'far'
      const k = `${idx}-${kind}-${strike}`
      const prev = state.sr[k]
      if (prev !== undefined && RANK[zone] > RANK[prev]) {
        const level = strike.toLocaleString('en-IN')
        fire(state, out, `sr-${k}-${zone}`, nowMs, cfg.cooldownMs, zone === 'broken'
          ? {
            type: 'level',
            tone: kind === 'support' ? 'bearish' : 'bullish',
            title: `${idx} broke OI ${kind} ${level}`,
            message: `Spot ${spot.toFixed(1)} is ${kind === 'support' ? 'below' : 'above'} the highest ${kind === 'support' ? 'put' : 'call'} OI strike`,
          }
          : {
            type: 'level',
            tone: 'info',
            title: `${idx} near OI ${kind} ${level}`,
            message: `Spot ${spot.toFixed(1)} is ${Math.abs(spot - strike).toFixed(0)} pts from the ${kind}`,
          })
      }
      state.sr[k] = zone
    }
  }
  return out
}
