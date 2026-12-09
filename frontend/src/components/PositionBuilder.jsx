import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { adminFetch, AuthError, getAdminToken } from '../api'
import AdminTokenForm from './AdminTokenForm'
import { resolveLegs, analyse, legsKey, legTags, probabilityLadder, cdfFor } from '../strategy'

const inr = (v) => {
  if (v == null || Number.isNaN(v)) return '—'
  const abs = Math.abs(v)
  const s = abs >= 1e7 ? `${(abs / 1e7).toFixed(2)}Cr` : abs >= 1e5 ? `${(abs / 1e5).toFixed(2)}L` : Math.round(abs).toLocaleString('en-IN')
  return `${v < 0 ? '−' : ''}₹${s}`
}
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v.toFixed(d)}%`)
const pts = (v) => Math.round(v).toLocaleString('en-IN')

const BIAS = {
  bullish: { label: 'Bullish', color: '#047857', bg: '#ecfdf5', read: 'sell puts' },
  neutral: { label: 'Neutral', color: '#1d4ed8', bg: '#eff6ff', read: 'sell both sides' },
  bearish: { label: 'Bearish', color: '#b91c1c', bg: '#fef2f2', read: 'sell calls' },
}
const WARN = {
  risk: { color: '#b91c1c', bg: '#fef2f2', icon: '⚠' },
  warn: { color: '#b45309', bg: '#fffbeb', icon: '!' },
  info: { color: '#475569', bg: '#f1f5f9', icon: 'i' },
}

const LOTS_KEY = 'thetagrid_builder_lots'
const loadLots = (index) => { try { return JSON.parse(localStorage.getItem(LOTS_KEY) || '{}')[index] || 1 } catch { return 1 } }
const saveLots = (index, lots) => {
  try {
    const all = JSON.parse(localStorage.getItem(LOTS_KEY) || '{}')
    localStorage.setItem(LOTS_KEY, JSON.stringify({ ...all, [index]: lots }))
  } catch { /* ignore */ }
}

const marginBody = (index, legs, lots) => JSON.stringify({
  index, product: 'NRML', legs: legs.map(l => ({ token: l.token, action: l.action, lots })),
})

// Margin for a set of legs, fetched once per (legs, lots) and kept for the session
function useMargins(index) {
  const [margins, setMargins] = useState({})
  const pending = useRef(new Set())
  const request = useCallback((legs, lots) => {
    if (!legs.length || legs.some(l => !l.token)) return
    const key = `${index}|${legsKey(legs)}|${lots}`
    if (pending.current.has(key)) return
    pending.current.add(key)
    adminFetch('/trade/margin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: marginBody(index, legs, lots) })
      .then(d => setMargins(m => ({ ...m, [key]: d })))
      .catch(e => setMargins(m => ({ ...m, [key]: { error: e.message } })))
  }, [index])
  const get = useCallback((legs, lots) => margins[`${index}|${legsKey(legs)}|${lots}`], [margins, index])
  return { request, get }
}

function Metric({ label, value, color, sub }) {
  return (
    <div className="pb-metric">
      <div className="pb-metric-label">{label}</div>
      <div className="pb-metric-value" style={color ? { color } : undefined}>{value}</div>
      {sub && <div className="pb-metric-sub">{sub}</div>}
    </div>
  )
}

function Tags({ tags }) {
  if (!tags?.length) return null
  return (
    <div className="pb-tags">
      {tags.map((t, i) => <span key={i} className={`pb-tag ${t.ok ? 'ok' : 'bad'}`}>{t.ok ? '✓' : '!'} {t.text}</span>)}
    </div>
  )
}

const LEVEL = {
  strong: { label: 'Strong', color: '#047857' },
  medium: { label: 'Medium', color: '#2563eb' },
  weak: { label: 'Weak', color: '#b45309' },
  conflict: { label: 'Conflicting', color: '#b91c1c' },
}
const sigColor = (v) => (v > 0.15 ? '#047857' : v < -0.15 ? '#b91c1c' : '#64748b')

// Market read: direction, how strong, what that means for size; details on tap
function InsightPanel({ data }) {
  const [open, setOpen] = useState(false)
  const ins = data.insight
  if (!ins) return null
  const dir = BIAS[ins.direction]
  const lvl = LEVEL[ins.level] || LEVEL.medium
  const pcrBias = BIAS[data.bias_auto]
  const closing = ins.closing
  return (
    <div className="pb-ins">
      <button className="pb-ins-head" onClick={() => setOpen(o => !o)}>
        <div className="pb-ins-main">
          <span style={{ color: dir.color }}>{dir.label}</span>
          <span className="pb-ins-level" style={{ color: lvl.color }}>{lvl.label} {ins.conviction}</span>
          <div className="pb-ins-bar"><div style={{ width: `${ins.conviction}%`, background: lvl.color }} /></div>
        </div>
        <div className="pb-ins-sub">
          PCR {data.pcr != null ? data.pcr.toFixed(2) : '—'} → {pcrBias.label}, {pcrBias.read} · Size <b>{Math.round(ins.size * 100)}%</b> of usual
          {ins.reasons.length > 0 && <> · {ins.reasons.join('; ')}</>}
          <span className="pb-ins-more">{open ? '▴' : '▾'}</span>
        </div>
      </button>
      {closing?.text && (
        <div className={`pb-ins-close ${closing.signal}`}>
          <b>Closing writers{closing.today ? ' today' : ` (${new Date(`${closing.date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })})`}:</b> {closing.text}
        </div>
      )}
      {open && (
        <div className="pb-ins-detail">
          <div className="pb-sigs">
            {ins.signals.map(sg => (
              <span key={sg.key} className="pb-sig" style={{ color: sigColor(sg.score) }}>
                {sg.label} <b>{sg.value}</b>
              </span>
            ))}
            {!ins.signals.length && <span className="pb-sig">Not enough live data yet</span>}
          </div>
          {ins.vol && <div className="pb-ins-line">{ins.vol.text}</div>}
          {(ins.walls?.PE || ins.walls?.CE) && (
            <div className="pb-ins-line">
              OI walls: {ins.walls.PE && <>put <b>{pts(ins.walls.PE.strike)}</b> ({(ins.walls.PE.oi / 1e5).toFixed(1)}L)</>}
              {ins.walls.PE && ins.walls.CE && ' · '}
              {ins.walls.CE && <>call <b>{pts(ins.walls.CE.strike)}</b> ({(ins.walls.CE.oi / 1e5).toFixed(1)}L)</>}
            </div>
          )}
          <div className="pb-ins-line muted">Spot {pts(data.spot || 0)} · IV {data.atm_iv ? data.atm_iv.toFixed(1) : '—'}% · {data.dte ?? '—'} DTE · 1σ ±{data.expected_move ? pts(data.expected_move) : '—'} · PCR bands {data.bands.bearish} / {data.bands.bullish}</div>
        </div>
      )}
    </div>
  )
}

const legText = (l) => `${l.action === 'SELL' ? 'S' : 'B'} ${pts(l.strike)} ${l.type}`

function StrategyCard({ s, legs, a, lotSize, margin, onOpen }) {
  const q = lotSize || 0
  const roi = a && margin?.required ? (a.maxProfit * q) / margin.required * 100 : null
  return (
    <button className={`pb-card ${s.recommended ? 'rec' : ''}`} onClick={onOpen}>
      <div className="pb-card-head">
        <span className="pb-card-name">{s.name}{s.recommended && <span className="pb-rec">RECOMMENDED</span>}{s.smart && <span className="pb-smart">SMART</span>}</span>
        <span className="pb-card-legs">{legs.map(legText).join(' · ')}</span>
      </div>
      <div className="pb-card-note">{s.note}{legs.some(l => l.smart_pending) ? ' · finding the best hedge…' : ''}</div>
      {a ? (
        <div className="pb-card-grid">
          <Metric label="Max profit" value={inr(a.maxProfit * q)} color="#047857" />
          <Metric label="Max loss" value={a.maxLoss == null ? 'Unlimited' : inr(a.maxLoss * q)} color="#b91c1c" />
          <Metric label="Margin" value={margin?.required ? inr(margin.required) : margin?.error ? 'n/a' : '…'} />
          <Metric label="ROI" value={pct(roi)} />
          <Metric label="POP" value={a.pop == null ? '—' : pct(a.pop * 100, 0)} />
        </div>
      ) : <div className="pb-card-note">Waiting for prices…</div>}
      <Tags tags={s.tags} />
      <div className="pb-card-foot">per lot · tap to edit and place</div>
    </button>
  )
}

// Same setup at every probability from 96% down to 85%: less probability, more premium
function ProbabilityLadder({ rows, lotSize, margins, onOpen }) {
  if (!rows.length) return null
  const strikesOf = (legs, action) => legs.filter(l => l.action === action).map(l => `${pts(l.strike)}${l.type === 'CE' ? 'C' : 'P'}`).join(' · ')
  return (
    <div className="pb-ladder">
      <div className="pb-ladder-title">By probability <span>per lot · tap a row to edit</span></div>
      <table>
        <thead><tr><th>Prob</th><th>Sell / hedge</th><th>Profit / loss</th><th>ROI</th></tr></thead>
        <tbody>
          {rows.map(r => {
            const m = margins.get(r.live, 1)
            const roi = r.a && m?.required ? (r.a.maxProfit * lotSize) / m.required * 100 : null
            return (
              <tr key={r.key} onClick={() => onOpen(r)}>
                <td className="pl-prob">{Math.round(r.prob * 100)}%</td>
                <td><div>S {strikesOf(r.legs, 'SELL')}</div><div className="pl-sub">B {strikesOf(r.legs, 'BUY')}</div></td>
                <td><div className="pl-pos">{r.a ? inr(r.a.maxProfit * lotSize) : '…'}</div><div className="pl-neg">{r.a?.maxLoss != null ? inr(r.a.maxLoss * lotSize) : '—'}</div></td>
                <td>{pct(roi, 2)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="pb-ladder-foot">Prob = chance the sold strike expires worthless, from option prices (skew included). Hedge at about 0.4× the sold delta.</div>
    </div>
  )
}

function Stepper({ value, onChange, min = 1, max = 50 }) {
  return (
    <div className="pb-stepper">
      <button onClick={() => onChange(Math.max(min, value - 1))} disabled={value <= min} aria-label="Less">−</button>
      <span>{value}</span>
      <button onClick={() => onChange(Math.min(max, value + 1))} disabled={value >= max} aria-label="More">+</button>
    </div>
  )
}

// Every hedge for one sold strike, so the trade-off between ROI and protection is visible
function HedgeScan({ index, type, sellStrike, hedgeStrike, onPick, cdf }) {
  const [scan, setScan] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let alive = true
    setScan(null)
    const load = () => adminFetch(`/trade/hedges/${index}?type=${type}&strike=${sellStrike}`)
      .then(d => { if (alive) { setScan(d); setError(null) } })
      .catch(e => { if (alive) setError(e.message) })
    load()
    const id = setInterval(load, 30000)
    return () => { alive = false; clearInterval(id) }
  }, [index, type, sellStrike])

  if (error) return <div className="pb-msg warn">Hedge scan: {error}</div>
  if (!scan) return <div className="pb-hs-empty">Checking hedges for {pts(sellStrike)} {type}…</div>
  if (!scan.rows.length) return null
  return (
    <div className="pb-hs">
      <div className="pb-hs-title">
        Hedge for {pts(sellStrike)} {type}
        <span>{scan.basis === 'margin' ? 'ROI on margin, per lot' : 'Margin unavailable: return on risk'}</span>
      </div>
      <table>
        <thead><tr><th>Hedge</th><th>Credit</th><th>Max loss</th><th title="Chance expiry is beyond this hedge: the full max loss">Loss %</th><th>ROI</th></tr></thead>
        <tbody>
          {scan.rows.map(r => (
            <tr key={r.strike} className={`${r.strike === hedgeStrike ? 'cur' : ''}`} onClick={() => onPick(r.strike)}>
              <td>{pts(r.strike)}{r.recommended && <span className="pb-best">BEST</span>}<div className="pb-hs-d">Δ {r.delta.toFixed(3)}</div></td>
              <td>{r.credit.toFixed(2)}</td>
              <td>{inr(r.max_loss)}</td>
              <td>{cdf ? pct((type === 'PE' ? cdf(r.strike) : 1 - cdf(r.strike)) * 100, 1) : '—'}</td>
              <td><b>{r.roi.toFixed(2)}%</b></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="pb-hs-foot">BEST = the closest hedge within {Math.round((1 - scan.tolerance) * 100)}% of the top ROI ({scan.best_roi?.toFixed(2)}%). Tap a row to use it.</div>
    </div>
  )
}

function Editor({ data, strategy, funds, margins, onClose, onPlaced }) {
  const [legs, setLegs] = useState(strategy.legs)
  const [usual] = useState(() => loadLots(data.index)) // what the user normally trades
  const size = data.insight?.size ?? 1
  const suggested = Math.max(1, Math.round(usual * size))
  const [lots, setLots] = useState(suggested)
  const [step, setStep] = useState('edit') // edit | confirm | placing | done
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const refRef = useRef(`${Date.now()}-${Math.random().toString(36).slice(2)}`)

  const strikes = useMemo(() => data.chain.map(r => r.strike), [data.chain])
  const live = useMemo(() => resolveLegs(legs, data.chain), [legs, data.chain])
  const ctx = { spot: data.spot, ivPct: data.atm_iv, tYears: data.t_years, chain: data.chain }
  const a = useMemo(() => analyse(live, ctx), [live, ctx.spot, ctx.ivPct, ctx.tYears, ctx.chain])
  const cdf = useMemo(() => cdfFor(ctx), [ctx.spot, ctx.ivPct, ctx.tYears, ctx.chain]) // eslint-disable-line react-hooks/exhaustive-deps // eslint-disable-line react-hooks/exhaustive-deps
  const qty = lots * data.lot_size

  // Margin for the actual lots (and for 1 lot, to show how many lots fit)
  const ready = live.every(l => l.token)
  useEffect(() => {
    if (!ready) return
    const id = setTimeout(() => { margins.request(live, lots); margins.request(live, 1) }, 300)
    return () => clearTimeout(id)
  }, [legsKey(live), lots, ready]) // eslint-disable-line react-hooks/exhaustive-deps
  const m = margins.get(live, lots)
  const m1 = margins.get(live, 1)
  const fits = funds?.available != null && m1?.required ? Math.floor(funds.available / m1.required) : null
  const shortfall = funds?.available != null && m?.required ? m.required - funds.available : null

  // Moving a sold strike moves its hedge by the same steps, so the spread keeps its width
  const [hedgeFollows, setHedgeFollows] = useState(true)
  const shiftStrike = (i, dir) => {
    setLegs(ls => {
      const moved = ls[i]
      const step = (l) => {
        const next = strikes[strikes.indexOf(l.strike) + dir]
        return next == null ? null : { ...l, strike: next }
      }
      const self = step(moved)
      if (!self) return ls
      const follow = hedgeFollows && moved.action === 'SELL'
      const out = ls.map((l, j) => {
        if (j === i) return self
        if (follow && l.action === 'BUY' && l.type === moved.type) return step(l) || l
        return l
      })
      return out
    })
  }

  const setLotsSaved = (n) => { setLots(n); saveLots(data.index, n) }

  const legProblem = (() => {
    for (const t of ['PE', 'CE']) {
      const sells = live.filter(l => l.type === t && l.action === 'SELL')
      const buys = live.filter(l => l.type === t && l.action === 'BUY')
      for (const s of sells) {
        if (!buys.length) return `${t} sold without a hedge`
        if (buys.some(b => b.strike === s.strike)) return 'Hedge and sold strike are the same'
        const covered = buys.some(b => (t === 'PE' ? b.strike < s.strike : b.strike > s.strike))
        if (!covered) return `${t} hedge is on the wrong side of the sold strike`
      }
    }
    return null
  })()

  const em = data.expected_move
  const beNotes = a ? a.breakevens.map(be => {
    const dist = be - data.spot
    const sig = em ? Math.abs(dist) / em : null
    return `${pts(be)} (${dist > 0 ? '+' : ''}${pts(dist)}${sig != null ? `, ${sig.toFixed(1)}σ` : ''})`
  }) : []

  const place = async () => {
    setStep('placing')
    setError(null)
    try {
      const r = await adminFetch('/trade/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ index: data.index, product: 'NRML', client_ref: refRef.current, legs: live.map(l => ({ token: l.token, action: l.action, lots })) }),
      })
      setResult(r)
      setStep('done')
      onPlaced?.()
    } catch (e) {
      setError(e.message)
      setStep('confirm')
    }
  }

  const ordered = [...live].sort((x, y) => (x.action === y.action ? 0 : x.action === 'BUY' ? -1 : 1))
  const canPlace = data.market_open && ready && a && !legProblem && lots >= 1

  return (
    <div className="pb-sheet-backdrop" onClick={step === 'placing' ? undefined : onClose}>
      <div className="pb-sheet" onClick={e => e.stopPropagation()}>
        <div className="pb-sheet-head">
          <div>
            <div className="pb-sheet-title">{strategy.name}</div>
            <div className="pb-sheet-sub">{data.index} · expiry {data.expiry} · lot {data.lot_size}</div>
          </div>
          {step !== 'placing' && <button className="pb-x" onClick={onClose} aria-label="Close">×</button>}
        </div>

        {step === 'edit' && (
          <div className="pb-sheet-body">
            <div className="pb-legs">
              {live.map((l, i) => (
                <div key={i} className="pb-leg">
                  <span className={`pb-act ${l.action === 'SELL' ? 'sell' : 'buy'}`}>{l.action}</span>
                  <div className="pb-strike">
                    <button onClick={() => shiftStrike(i, -1)} aria-label="Lower strike">−</button>
                    <span>{pts(l.strike)} <b>{l.type}</b></span>
                    <button onClick={() => shiftStrike(i, 1)} aria-label="Higher strike">+</button>
                  </div>
                  <div className="pb-leg-px">
                    <span>{l.ltp ? l.ltp.toFixed(2) : '—'}</span>
                    <small>Δ {l.delta != null ? Math.abs(l.delta).toFixed(3) : '—'}</small>
                  </div>
                </div>
              ))}
            </div>

            {live.filter(l => l.action === 'SELL').map(sl => {
              const hedge = live.find(l => l.action === 'BUY' && l.type === sl.type)
              if (!hedge) return null
              return (
                <HedgeScan
                  key={`${sl.type}-${sl.strike}`}
                  index={data.index}
                  type={sl.type}
                  sellStrike={sl.strike}
                  hedgeStrike={hedge.strike}
                  cdf={cdf}
                  onPick={(k) => setLegs(ls => ls.map(l => (l.action === 'BUY' && l.type === sl.type ? { ...l, strike: k } : l)))}
                />
              )
            })}

            <label className="pb-follow">
              <input type="checkbox" checked={hedgeFollows} onChange={e => setHedgeFollows(e.target.checked)} />
              Hedge moves with the sold strike (keeps the spread width)
            </label>

            <Tags tags={legTags(live, data.insight?.walls, data.spot, data.expected_move)} />

            <div className="pb-lots">
              <span>Lots</span>
              <Stepper value={lots} onChange={setLotsSaved} max={data.max_lots} />
              <span className="pb-lots-qty">{qty} qty</span>
              {suggested != null && suggested !== lots && (
                <button className="pb-fit sug" onClick={() => setLots(suggested)} title={`${Math.round(data.insight.size * 100)}% of your usual ${usual} lots`}>Suggested {suggested}</button>
              )}
              {fits != null && <button className="pb-fit" onClick={() => setLotsSaved(Math.max(1, Math.min(fits, data.max_lots)))}>Fits {fits}</button>}
            </div>

            {size < 1 && (
              <div className="pb-msg warn">
                Size cut to {Math.round(size * 100)}% of your usual {usual} lot{usual > 1 ? 's' : ''}: {data.insight.reasons.join('; ')}
              </div>
            )}

            {a && (
              <div className="pb-grid">
                <Metric label="Credit" value={inr(a.credit * qty)} sub={`${a.credit.toFixed(2)} pts`} />
                <Metric label="Max profit" value={inr(a.maxProfit * qty)} color="#047857" />
                <Metric label="Max loss" value={a.maxLoss == null ? 'Unlimited' : inr(a.maxLoss * qty)} color="#b91c1c" />
                <Metric label="Margin" value={m?.required ? inr(m.required) : m?.error ? 'n/a' : '…'} sub={m?.benefit ? `hedge saves ${inr(m.benefit)}` : undefined} />
                <Metric label="ROI on margin" value={m?.required ? pct(a.maxProfit * qty / m.required * 100) : '—'} />
                <Metric label="Risk : reward" value={a.maxLoss == null || !a.maxProfit ? '—' : `${(Math.abs(a.maxLoss) / a.maxProfit).toFixed(2)} : 1`} />
                <Metric label="POP" value={a.pop == null ? '—' : pct(a.pop * 100, 0)} sub="from option prices, skew incl." />
                <Metric label="Max-loss chance" value={a.pMaxLoss == null ? '—' : pct(a.pMaxLoss * 100, 1)} color="#b91c1c" sub="expiry beyond a hedge" />
                <Metric label="Net delta" value={(a.netDelta * qty).toFixed(0)} sub={a.netDelta > 0.05 ? 'bullish' : a.netDelta < -0.05 ? 'bearish' : 'flat'} />
                <Metric label="Loss % of margin" value={m?.required && a.maxLoss != null ? pct(Math.abs(a.maxLoss * qty) / m.required * 100, 0) : '—'} />
              </div>
            )}
            {beNotes.length > 0 && (
              <div className="pb-be">Breakeven {beNotes.join(' / ')}{em ? ` · expected move ±${pts(em)}` : ''}</div>
            )}

            {m?.error && <div className="pb-msg warn">Margin: {m.error}</div>}
            {legProblem && <div className="pb-msg risk">{legProblem}</div>}
            {shortfall > 0 && <div className="pb-msg risk">Needs {inr(shortfall)} more margin than is free ({inr(funds.available)}).</div>}
            {!data.market_open && <div className="pb-msg info">Market is closed. You can plan now and place it after 09:15.</div>}

            <button className="pb-primary" disabled={!canPlace} onClick={() => setStep('confirm')}>Review orders</button>
          </div>
        )}

        {(step === 'confirm' || step === 'placing') && (
          <div className="pb-sheet-body">
            <div className="pb-confirm-note">These market orders go to Angel One ({'NRML'}). Hedges first; sells only after every hedge is filled.</div>
            <ol className="pb-orders">
              {ordered.map((l, i) => (
                <li key={i}>
                  <span className={`pb-act ${l.action === 'SELL' ? 'sell' : 'buy'}`}>{l.action}</span>
                  <span className="pb-order-sym">{l.symbol || `${pts(l.strike)} ${l.type}`}</span>
                  <span className="pb-order-qty">{qty} qty · ~{l.ltp.toFixed(2)}</span>
                </li>
              ))}
            </ol>
            <div className="pb-confirm-sum">
              Credit ~{inr(a.credit * qty)} · Max loss {a.maxLoss == null ? 'Unlimited' : inr(a.maxLoss * qty)} · Margin {m?.required ? inr(m.required) : '—'}
            </div>
            {error && <div className="pb-msg risk">{error}</div>}
            <div className="pb-row">
              <button className="pb-secondary" disabled={step === 'placing'} onClick={() => setStep('edit')}>Back</button>
              <button className="pb-primary danger" disabled={step === 'placing'} onClick={place}>
                {step === 'placing' ? 'Placing…' : `Place ${ordered.length} orders`}
              </button>
            </div>
          </div>
        )}

        {step === 'done' && result && (
          <div className="pb-sheet-body">
            <div className={`pb-msg ${result.ok ? 'ok' : 'risk'}`}>{result.message}</div>
            <ol className="pb-orders">
              {result.orders.map((o, i) => (
                <li key={i}>
                  <span className={`pb-act ${o.action === 'SELL' ? 'sell' : 'buy'}`}>{o.action}</span>
                  <span className="pb-order-sym">{o.symbol}</span>
                  <span className="pb-order-qty" style={{ color: o.ok ? '#047857' : '#b91c1c' }}>
                    {o.ok ? `${o.status || 'placed'}${o.avg_price ? ` @ ${o.avg_price.toFixed(2)}` : ''}` : o.message}
                  </span>
                </li>
              ))}
            </ol>
            <button className="pb-primary" onClick={onClose}>Done</button>
          </div>
        )}
      </div>
    </div>
  )
}

export default function PositionBuilder({ adminRequired, isConfigured, onLoginClick, defaultIndex = 'NIFTY' }) {
  const [index, setIndexRaw] = useState(defaultIndex)
  const picked = useRef(false) // follow the expiry index until you pick one yourself
  const setIndex = (i) => { picked.current = true; setIndexRaw(i) }
  useEffect(() => { if (!picked.current) setIndexRaw(defaultIndex) }, [defaultIndex])
  const [bias, setBias] = useState('auto')
  const [data, setData] = useState(null)
  const [funds, setFunds] = useState(null)
  const [error, setError] = useState(null)
  const [open, setOpen] = useState(null) // strategy being edited
  const [allWarnings, setAllWarnings] = useState(false)
  const [tokenSaved, setTokenSaved] = useState(!!getAdminToken())
  const hasToken = !adminRequired || tokenSaved
  const margins = useMargins(index)

  const load = useCallback(async () => {
    try {
      const d = await adminFetch(`/trade/suggest/${index}?bias=${bias}`)
      setData(d)
      setError(null)
    } catch (e) {
      if (e instanceof AuthError) setTokenSaved(false)
      setError(e.message)
    }
  }, [index, bias])

  const loadFunds = useCallback(async () => {
    try { setFunds(await adminFetch('/trade/funds')) } catch (e) {
      if (e instanceof AuthError) setTokenSaved(false)
      setFunds({ error: e.message })
    }
  }, [])

  useEffect(() => {
    if (!hasToken || !isConfigured) return
    load()
    const id = setInterval(load, 2000)
    return () => clearInterval(id)
  }, [load, hasToken, isConfigured])

  useEffect(() => {
    if (!hasToken || !isConfigured) return
    loadFunds()
    const id = setInterval(loadFunds, 20000)
    return () => clearInterval(id)
  }, [loadFunds, hasToken, isConfigured])

  // Data for another index or bias is stale until the next load
  useEffect(() => { setData(null) }, [index, bias])

  const cards = useMemo(() => {
    if (!data || data.index !== index) return []
    const ctx = { spot: data.spot, ivPct: data.atm_iv, tYears: data.t_years, chain: data.chain }
    return data.strategies.map(s => {
      const legs = resolveLegs(s.legs, data.chain)
      return { s, legs, a: analyse(legs, ctx) }
    })
  }, [data, index])

  const ladder = useMemo(() => {
    if (!data || data.index !== index) return []
    const ctx = { spot: data.spot, ivPct: data.atm_iv, tYears: data.t_years, chain: data.chain }
    return probabilityLadder(data.chain, ctx, data.bias).map(r => {
      const live = resolveLegs(r.legs, data.chain)
      return { ...r, live, a: analyse(live, ctx), key: legsKey(r.legs) }
    })
  }, [data, index])

  useEffect(() => {
    for (const c of cards) if (c.legs.every(l => l.token)) margins.request(c.legs, 1)
    for (const r of ladder) if (r.live.every(l => l.token)) margins.request(r.live, 1)
  }, [[...cards.map(c => legsKey(c.legs)), ...ladder.map(r => r.key)].join(',')]) // eslint-disable-line react-hooks/exhaustive-deps

  const openLadder = (r) => setOpen({
    id: `pop-${r.key}`,
    name: `${Math.round(r.prob * 100)}% probability`,
    note: 'Sold strike picked for its chance of expiring worthless; hedge at about 0.4× its delta',
    legs: r.legs,
  })

  if (!isConfigured) return (
    <div className="pb-empty">
      Connect Angel One to build positions.
      <button className="pb-primary" onClick={onLoginClick}>Connect broker</button>
    </div>
  )
  if (!hasToken) return <div className="pb-empty"><AdminTokenForm onUnlocked={() => setTokenSaved(true)} /></div>

  const b = data ? BIAS[data.bias] : null
  const auto = data ? BIAS[data.bias_auto] : null

  return (
    <div className="pb">
      <div className="pb-top">
        <div className="m-switch">
          {['NIFTY', 'SENSEX'].map(i => <button key={i} className={index === i ? 'active' : ''} onClick={() => setIndex(i)}>{i}</button>)}
        </div>
        <div className="pb-funds">
          <span>Free margin</span>
          <b>{funds?.available != null ? inr(funds.available) : funds?.error ? 'n/a' : '…'}</b>
        </div>
      </div>

      {data && <InsightPanel data={data} />}

      <div className="pb-bias">
        {['auto', 'bullish', 'neutral', 'bearish'].map(k => (
          <button key={k} className={bias === k ? 'active' : ''} onClick={() => setBias(k)}>
            {k === 'auto' ? 'Auto' : BIAS[k].label}
          </button>
        ))}
      </div>

      {data?.warnings?.length > 0 && (
        <div className="pb-warns">
          {(allWarnings ? data.warnings : data.warnings.slice(0, 1)).map((w, i) => {
            const t = WARN[w.level] || WARN.info
            return <div key={i} className="pb-warn" style={{ color: t.color, background: t.bg }}><span>{t.icon}</span>{w.text}</div>
          })}
          {data.warnings.length > 1 && (
            <button className="pb-warn-more" onClick={() => setAllWarnings(v => !v)}>
              {allWarnings ? 'Show less' : `+${data.warnings.length - 1} more risk${data.warnings.length > 2 ? 's' : ''} before expiry`}
            </button>
          )}
        </div>
      )}

      <div className="pb-list">
        {error && <div className="pb-msg risk">{error}</div>}
        {!data && !error && <div className="pb-empty">Loading…</div>}
        {data && !cards.length && <div className="pb-empty">No live option prices yet for {index}.</div>}
        {b && cards.length > 0 && <div className="pb-list-head">{b.label} setups · {data.lot_size} qty per lot</div>}
        {cards.map(({ s, legs, a }) => (
          <StrategyCard key={s.id} s={s} legs={legs} a={a} lotSize={data.lot_size} margin={margins.get(legs, 1)} onOpen={() => setOpen(s)} />
        ))}
        {data && cards.length > 0 && <ProbabilityLadder rows={ladder} lotSize={data.lot_size} margins={margins} onOpen={openLadder} />}
      </div>

      {open && data && (
        <Editor
          key={`${index}-${open.id}`}
          data={data}
          strategy={open}
          funds={funds}
          margins={margins}
          onClose={() => setOpen(null)}
          onPlaced={loadFunds}
        />
      )}
    </div>
  )
}
