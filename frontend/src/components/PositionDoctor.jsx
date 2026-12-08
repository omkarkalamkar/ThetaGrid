import { useState, useEffect, useRef, useCallback } from 'react'
import { adminFetch } from '../api'
import { loadPrefs, playBeep, desktopNotify } from './Alerts'

// Live check-up of the open positions (rule-based), plus an on-demand AI review.
// Every adjustment is shown as exact orders and placed only after the user confirms.

const STATUS = {
  hold: { label: 'Hold', cls: 'hold', icon: '🟢' },
  watch: { label: 'Watch', cls: 'watch', icon: '🟡' },
  book: { label: 'Book', cls: 'book', icon: '💰' },
  act: { label: 'Act', cls: 'act', icon: '🔴' },
}
const AI_ACTION = {
  hold: 'Hold', book_profit: 'Book profit', book_loss: 'Book loss', roll: 'Roll',
  add_hedge: 'Add hedge', reduce: 'Reduce size', watch_closely: 'Watch closely',
}
const URGENCY = { now: 'Abhi', before_close: 'Close se pehle', monitor: 'Monitor' }

const inr = (v) => `${v < 0 ? '-' : ''}₹${Math.round(Math.abs(v)).toLocaleString('en-IN')}`
const pts = (v) => Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })
const day = (iso) => new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
const sideName = (s) => {
  const strikes = s.legs.map(l => l.strike).sort((a, b) => (s.type === 'PE' ? b - a : a - b))
  return `${s.index} ${day(s.expiry)} ${s.type} ${strikes.map(pts).join('/')}`
}

function Orders({ legs }) {
  const ordered = [...legs].sort((x, y) => (x.action === y.action ? 0 : x.action === 'BUY' ? -1 : 1))
  return (
    <ol className="pb-orders">
      {ordered.map((l, i) => (
        <li key={i}>
          <span className={`pb-act ${l.action === 'SELL' ? 'sell' : 'buy'}`}>{l.action}</span>
          <span className="pb-order-sym">{l.symbol || `${l.index || ''} ${pts(l.strike)} ${l.type}`}</span>
          <span className="pb-order-qty">{l.lots} lot{l.lots > 1 ? 's' : ''}{l.closing ? ' · closes existing' : ' · new'}</span>
        </li>
      ))}
    </ol>
  )
}

function ActionSheet({ side, action, marketOpen, onClose, onDone }) {
  const [step, setStep] = useState('confirm')
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const ref = useRef(`doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

  const place = async () => {
    setStep('placing')
    setError(null)
    try {
      const r = await adminFetch('/trade/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          index: side.index, product: side.product, client_ref: ref.current, adjust: true,
          legs: action.legs.map(l => ({ token: l.token, action: l.action, lots: l.lots, closing: !!l.closing })),
        }),
      })
      setResult(r)
      setStep('done')
      onDone?.()
    } catch (e) {
      setError(e.message)
      setStep('confirm')
    }
  }

  return (
    <div className="pb-sheet-backdrop" onClick={step === 'placing' ? undefined : onClose}>
      <div className="pb-sheet" onClick={e => e.stopPropagation()}>
        <div className="pb-sheet-head">
          <div>
            <div className="pb-sheet-title">{action.label}</div>
            <div className="pb-sheet-sub">{sideName(side)} · {side.product}</div>
          </div>
          {step !== 'placing' && <button className="pb-x" onClick={onClose} aria-label="Close">×</button>}
        </div>
        {step !== 'done' && (
          <div className="pb-sheet-body">
            <div className="pb-confirm-note">{action.note} Market orders to Angel One: every BUY first, SELLs only after the BUYs fill, so you are never left naked.</div>
            <Orders legs={action.legs} />
            {action.net != null && (
              <div className="pb-confirm-sum">Roll cash flow ~{inr(action.net)} {action.net < 0 ? '(debit)' : '(credit)'}</div>
            )}
            {!marketOpen && <div className="pb-msg risk">Market is closed.</div>}
            {error && <div className="pb-msg risk">{error}</div>}
            <div className="pb-row">
              <button className="pb-secondary" disabled={step === 'placing'} onClick={onClose}>Cancel</button>
              <button className="pb-primary danger" disabled={step === 'placing' || !marketOpen} onClick={place}>
                {step === 'placing' ? 'Placing…' : `Place ${action.legs.length} orders`}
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

function AiCard({ ai }) {
  if (!ai) return null
  const tone = ai.action === 'hold' ? 'hold' : ['book_profit'].includes(ai.action) ? 'book' : ai.urgency === 'now' ? 'act' : 'watch'
  return (
    <div className={`pd-ai-card ${tone}`}>
      <div className="pd-ai-top">
        <b>🤖 {AI_ACTION[ai.action] || ai.action}</b>
        <span>{URGENCY[ai.urgency] || ai.urgency} · {ai.confidence} confidence</span>
      </div>
      <div className="pd-ai-head">{ai.headline}</div>
      <ul>{ai.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
      {ai.invalidation && <div className="pd-ai-inv">Galat kab: {ai.invalidation}</div>}
    </div>
  )
}

function SideDetail({ side, ai, marketOpen, onAction, onClose }) {
  const m = side.metrics
  const st = STATUS[side.status]
  return (
    <div className="pb-sheet-backdrop" onClick={onClose}>
      <div className="pb-sheet" onClick={e => e.stopPropagation()}>
        <div className="pb-sheet-head">
          <div>
            <div className="pb-sheet-title">{sideName(side)}</div>
            <div className="pb-sheet-sub">{side.product} · {m.dte}d to expiry · P&amp;L <b className={m.pnl >= 0 ? 'up' : 'down'}>{inr(m.pnl)}</b></div>
          </div>
          <button className="pb-x" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="pb-sheet-body">
          <div className={`pd-status ${st.cls}`}>{st.icon} {st.label}</div>
          {m.short_strike != null && (
            <div className="pd-metrics">
              <div><span>Sold Δ</span><b>{m.short_delta?.toFixed(3) ?? '—'}</b></div>
              <div><span>Away</span><b>{m.distance_pct != null ? `${m.distance_pct.toFixed(2)}%` : '—'} · {pts(m.distance)} pts</b></div>
              <div><span>Premium</span><b>{m.premium_mult != null ? `${m.premium_mult}×` : '—'}</b></div>
              <div><span>Captured</span><b>{m.captured != null ? `${Math.round(m.captured * 100)}%` : '—'}</b></div>
              {m.max_loss != null && <div><span>Max loss</span><b>{inr(m.max_loss)}</b></div>}
              {m.em != null && <div><span>Exp. move</span><b>±{pts(m.em)}</b></div>}
            </div>
          )}
          {side.checks.length > 0 ? (
            <ul className="pd-checks">
              {side.checks.map((c, i) => <li key={i} className={c.level}>{c.text}</li>)}
            </ul>
          ) : <div className="pd-calm">Sab theek: strike door hai, koi khatra nahi dikh raha.</div>}
          <AiCard ai={ai} />
          <div className="pd-actions">
            {side.actions.map(a => (
              <button key={a.id} className={`pd-action ${a.kind}`} onClick={() => onAction(a)}>
                <b>{a.label}</b>
                <span>{a.note}{a.net != null ? ` · ~${inr(a.net)}` : ''}</span>
              </button>
            ))}
          </div>
          {!marketOpen && <div className="pb-msg info">Market closed: adjustments can be placed when it opens.</div>}
        </div>
      </div>
    </div>
  )
}

function AiPanel({ state, onStart, starting, error }) {
  if (!state) return null
  const running = state.status === 'running'
  const res = state.result
  if (!state.configured) {
    return <div className="pd-ai-off">🤖 AI review off: server .env mein ANTHROPIC_API_KEY daalni hai.</div>
  }
  return (
    <div className="pd-ai">
      <div className="pd-ai-bar">
        <button className="pd-ai-btn" disabled={running || starting} onClick={onStart}>
          {running ? '🤖 Soch raha hai… (~1 min)' : '🤖 AI review'}
        </button>
        <span className="pd-ai-budget" title="Reviews used today, estimated cost">
          {state.budget.used}/{state.budget.limit} today · ~₹{state.budget.cost_inr}
        </span>
      </div>
      {(error || state.status === 'error') && <div className="pb-msg risk">{error || state.error}</div>}
      {res && (
        <div className="pd-ai-result">
          <div className="pd-ai-summary">{res.summary}</div>
          <div className="pd-ai-market">{res.market_view}</div>
          {res.news?.length > 0 && (
            <details className="pd-news">
              <summary>News ({res.news.length})</summary>
              {res.news.map((n, i) => (
                <a key={i} href={n.url} target="_blank" rel="noreferrer noopener">
                  <b>{n.title}</b>{n.impact && <span>{n.impact}</span>}
                </a>
              ))}
            </details>
          )}
          <div className="pd-ai-meta">
            {state.at && new Date(state.at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} · {state.meta?.seconds}s · ~₹{state.meta?.cost_inr} · advice, not a guarantee
          </div>
        </div>
      )}
    </div>
  )
}

export default function PositionDoctor({ openCount }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [aiState, setAiState] = useState(null)
  const [aiError, setAiError] = useState(null)
  const [starting, setStarting] = useState(false)
  const [detail, setDetail] = useState(null) // side id
  const [action, setAction] = useState(null) // { side, action }
  const lastStatus = useRef({})

  const load = useCallback(async () => {
    try {
      const d = await adminFetch('/doctor')
      setData(d)
      setAiState(prev => (prev?.status === 'running' ? prev : d.ai))
      setError(null)
      // Alert when a side turns red or reaches the book-profit zone
      const prefs = loadPrefs()
      for (const s of d.sides) {
        const before = lastStatus.current[s.id]
        if (before && before !== s.status && (s.status === 'act' || s.status === 'book') && prefs.enabled) {
          const alert = { key: `doc-${s.id}-${s.status}`, title: `${STATUS[s.status].icon} ${sideName(s)}`, message: s.checks[0]?.text || STATUS[s.status].label }
          if (prefs.sound) playBeep(s.status === 'act' ? 'risk' : 'bullish')
          if (prefs.desktop) desktopNotify(alert)
        }
        lastStatus.current[s.id] = s.status
      }
    } catch (e) {
      setError(e.message)
    }
  }, [])

  useEffect(() => {
    if (!openCount) { setData(null); return }
    load()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [openCount, load])

  // Poll the AI job while it runs
  useEffect(() => {
    if (aiState?.status !== 'running') return
    const t = setInterval(async () => {
      try { setAiState(await adminFetch('/doctor/ai')) } catch (e) { setAiError(e.message) }
    }, 3000)
    return () => clearInterval(t)
  }, [aiState?.status])

  const startAi = async () => {
    setStarting(true)
    setAiError(null)
    try { setAiState(await adminFetch('/doctor/ai', { method: 'POST' })) } catch (e) { setAiError(e.message) }
    setStarting(false)
  }

  if (!openCount) return null
  if (error && !data) return <div className="pd-wrap"><div className="pd-err">Doctor: {error}</div></div>
  if (!data) return <div className="pd-wrap"><div className="pd-loading">🩺 Checking positions…</div></div>

  const aiFor = (id) => aiState?.result?.positions?.find(p => p.id === id)
  const sideById = (id) => data.sides.find(s => s.id === id)
  const open = detail && sideById(detail)

  return (
    <div className="pd-wrap">
      <div className="pd-head">
        <span>🩺 Position Doctor</span>
        <span className={`pd-chip ${STATUS[data.summary.status].cls}`}>{STATUS[data.summary.status].label}</span>
      </div>
      {data.sides.map(s => {
        const st = STATUS[s.status]
        const ai = aiFor(s.id)
        const first = s.checks.find(c => c.level === s.status) || s.checks[0]
        return (
          <button key={s.id} className={`pd-side ${st.cls}`} onClick={() => setDetail(s.id)}>
            <div className="pd-side-top">
              <span className="pd-side-name">{st.icon} {sideName(s)}</span>
              <span className={s.metrics.pnl >= 0 ? 'up' : 'down'}>{inr(s.metrics.pnl)}</span>
            </div>
            <div className="pd-side-why">
              {ai ? <><b>🤖 {AI_ACTION[ai.action]}:</b> {ai.headline}</> : first ? first.text : `Hold · ${s.metrics.distance_pct != null ? s.metrics.distance_pct.toFixed(2) : '—'}% away`}
            </div>
          </button>
        )
      })}
      <AiPanel state={aiState} onStart={startAi} starting={starting} error={aiError} />
      {open && (
        <SideDetail side={open} ai={aiFor(open.id)} marketOpen={data.market_open}
          onClose={() => setDetail(null)} onAction={(a) => { setAction({ side: open, action: a }); setDetail(null) }} />
      )}
      {action && (
        <ActionSheet side={action.side} action={action.action} marketOpen={data.market_open}
          onClose={() => setAction(null)} onDone={load} />
      )}
    </div>
  )
}
