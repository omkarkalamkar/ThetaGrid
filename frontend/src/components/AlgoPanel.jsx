import { useCallback, useEffect, useState } from 'react'
import { adminFetch } from '../api'
import { PnlCurve } from './MtmChart'

const inr = (v) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '-' : ''}₹${Math.round(Math.abs(v)).toLocaleString('en-IN')}`)
const rs = (v) => (v == null ? '—' : `₹${Math.round(Math.abs(v)).toLocaleString('en-IN')}`)
const pts = (v) => Math.round(v).toLocaleString('en-IN')
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '')

const STATUS = {
  off: { label: 'OFF', tone: 'muted' },
  waiting: { label: 'WAITING', tone: 'info' },
  open: { label: 'IN TRADE', tone: 'live' },
  done: { label: 'DONE', tone: 'muted' },
  skipped: { label: 'SKIPPED', tone: 'warn' },
  stopped: { label: 'MAX LOSS', tone: 'risk' },
}

// Rules shown in groups; keys come from the server's spec
const GROUPS = [
  { title: 'Capital & risk (must)', keys: ['capital', 'sizing', 'margin_use_pct', 'max_loss_day', 'lock_at', 'lock_keep_pct', 'max_profit_day', 'gap_safe', 'lots'] },
  { title: 'Each side (CE / PE)', keys: ['leg_target_pct', 'leg_sl_pct', 'max_rolls', 'wing_mult'] },
  { title: 'Timing', keys: ['entry_start', 'entry_end', 'roll_until', 'exit_time'] },
  { title: 'Filters', keys: ['index', 'need_below_vwap', 'max_vix', 'skip_events', 'slippage_pct'] },
]

const SIDE_STATUS = { open: 'OPEN', booked: 'BOOKED', stopped: 'SL HIT · OUT', closed: 'CLOSED' }

function SideCard({ s, qty, maxRolls }) {
  const sh = s.short
  const live = s.status === 'open'
  const pnl = s.realized + (live ? ((sh.entry - sh.ltp) + (s.hedge.ltp - s.hedge.entry)) * qty : 0)
  // Where the sold leg sits between its stop-loss (left) and target (right)
  const span = s.sl_px - s.target_px
  const at = span > 0 ? Math.max(0, Math.min(100, ((s.sl_px - sh.ltp) / span) * 100)) : 50
  return (
    <div className={`al-side ${s.status}`}>
      <div className="al-side-head">
        <b>{s.type} side</b>
        <span className={`al-side-st ${s.status}`}>{SIDE_STATUS[s.status] || s.status}</span>
        <span className="al-side-roll">roll {Math.max(0, s.rolls)}/{maxRolls}</span>
        <b className={`al-side-pnl ${cls(pnl)}`}>{inr(pnl)}</b>
      </div>
      {live ? (
        <>
          <div className="al-side-line">Sold <b>{pts(sh.strike)} {s.type}</b> @ {sh.entry.toFixed(2)} → <b>{sh.ltp.toFixed(2)}</b> · hedge {pts(s.hedge.strike)} @ {s.hedge.ltp.toFixed(2)}</div>
          <div className="al-bar">
            <div className="al-bar-track"><div className={`al-bar-dot ${sh.ltp <= sh.entry ? 'up' : 'down'}`} style={{ left: `${at}%` }} /></div>
            <div className="al-bar-ends"><span className="down">SL ≥ {s.sl_px.toFixed(2)}</span><span className="up">Target ≤ {s.target_px.toFixed(2)}</span></div>
          </div>
        </>
      ) : (
        <div className="al-side-line">{s.status === 'stopped' ? 'Stop-loss hit: staying out of this side today.' : s.status === 'booked' ? 'Booked.' : 'Closed.'} Booked {s.booked || 0}× today.</div>
      )}
    </div>
  )
}

function Rules({ algo, onSaved }) {
  const [form, setForm] = useState(algo.config)
  const [err, setErr] = useState(null)
  const [saving, setSaving] = useState(false)
  const dirty = JSON.stringify(form) !== JSON.stringify(algo.config)
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  const save = async () => {
    setSaving(true)
    setErr(null)
    try {
      const d = await adminFetch('/algo/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) })
      setForm(d.config)
      onSaved(d)
    } catch (e) {
      setErr(e.message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="al-rules">
      {GROUPS.map(g => (
        <div key={g.title} className="al-group">
          <div className="al-group-title">{g.title}</div>
          {g.keys.map(k => {
            const sp = algo.spec[k]
            if (!sp) return null
            if (sp.type === 'bool') {
              return (
                <label key={k} className="al-field al-check">
                  <input type="checkbox" checked={!!form[k]} onChange={e => set(k, e.target.checked)} />
                  <span>{sp.label}</span>
                </label>
              )
            }
            if (k === 'sizing') {
              return (
                <label key={k} className="al-field">
                  <span>{sp.label}</span>
                  <select value={form[k]} onChange={e => set(k, e.target.value)}>
                    <option value="risk">Risk (safer)</option>
                    <option value="margin">Full margin</option>
                  </select>
                </label>
              )
            }
            if (k === 'index') {
              return (
                <label key={k} className="al-field">
                  <span>{sp.label}</span>
                  <select value={form[k]} onChange={e => set(k, e.target.value)}>
                    <option value="auto">Auto (expiry)</option>
                    <option value="NIFTY">NIFTY</option>
                    <option value="SENSEX">SENSEX</option>
                  </select>
                </label>
              )
            }
            return (
              <label key={k} className={`al-field ${k === 'max_loss_day' ? 'must' : ''}`}>
                <span>{sp.label}</span>
                <input
                  type={sp.type === 'str' ? 'time' : 'number'}
                  inputMode="decimal"
                  value={form[k] ?? ''}
                  step={sp.type === 'int' ? 1 : 'any'}
                  onChange={e => set(k, sp.type === 'str' ? e.target.value : e.target.value === '' ? '' : Number(e.target.value))}
                />
              </label>
            )
          })}
        </div>
      ))}
      {err && <div className="pb-msg risk">{err}</div>}
      <button className="pb-primary" disabled={!dirty || saving} onClick={save}>{saving ? 'Saving…' : dirty ? 'Save rules' : 'Saved'}</button>
    </div>
  )
}

function RiskBar({ pnl, sl, target }) {
  if (!(target > 0)) return null
  // From −stop-loss (left) through 0 to +target (right)
  const span = sl + target
  if (!(span > 0)) return null
  const at = Math.max(0, Math.min(1, (pnl + sl) / span)) * 100
  const zero = (sl / span) * 100
  return (
    <div className="al-bar">
      <div className="al-bar-track">
        <div className="al-bar-zero" style={{ left: `${zero}%` }} />
        <div className={`al-bar-dot ${cls(pnl)}`} style={{ left: `${at}%` }} />
      </div>
      <div className="al-bar-ends"><span className="down">SL {inr(-sl)}</span><span className="up">Target {inr(target)}</span></div>
    </div>
  )
}

export default function AlgoPanel() {
  const [algo, setAlgo] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [showRules, setShowRules] = useState(false)

  const load = useCallback(() => adminFetch('/algo').then(d => { setAlgo(d); setError(null) }).catch(e => setError(e.message)), [])
  useEffect(() => {
    load()
    const id = setInterval(load, 5000)
    return () => clearInterval(id)
  }, [load])

  const post = async (path, body) => {
    setBusy(true)
    try {
      setAlgo(await adminFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }))
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  if (error && !algo) return <div className="al"><div className="pb-msg risk">Algo: {error}</div></div>
  if (!algo) return <div className="al"><div className="al-empty">Loading algo…</div></div>

  const t = algo.today
  const cfg = algo.config
  const status = !algo.enabled && t?.status !== 'open' ? (t?.sells ? t.status : 'off') : (t?.status || 'waiting')
  const st = STATUS[status] || STATUS.waiting
  const traded = t && (t.status === 'open' || t.sells > 0)
  const statusText = {
    off: `Off. Turn on to paper trade from ${cfg.entry_start} today.`,
    waiting: t?.wait || `Waiting for the entry window (${cfg.entry_start}–${cfg.entry_end})`,
    open: `${t?.index} rolling straddle · ${t?.lots} lots · each side: target ${cfg.leg_target_pct}% decay, SL ${cfg.leg_sl_pct}% rise`,
  }[status] || t?.reason
  const stats = algo.stats

  return (
    <div className="al">
      <div className="al-head">
        <div>
          <div className="al-title">Algo · Rolling Straddle <span className="al-paper">PAPER</span></div>
          <div className="al-sub">ATM CE + PE, each side hedged and managed on its own; no real orders</div>
        </div>
        <button
          className={`al-switch ${algo.enabled ? 'on' : ''}`}
          disabled={busy}
          onClick={() => post('/algo/enable', { enabled: !algo.enabled })}
          aria-label={algo.enabled ? 'Turn algo off' : 'Turn algo on'}
        ><span /></button>
      </div>

      <div className={`al-status ${st.tone}`}>
        <b>{st.label}</b> <span>{statusText}</span>
      </div>

      <div className="al-limits">
        <div><span>Capital</span><b>{rs(cfg.capital)}</b></div>
        <div><span>Max loss / day</span><b className="down">{rs(cfg.max_loss_day)}</b></div>
        <div><span>Side target / SL</span><b>{cfg.leg_target_pct}% / {cfg.leg_sl_pct}%</b></div>
      </div>

      {traded && (
        <div className="al-live">
          <div className="al-pnl-row">
            <div>
              <div className="pos-label">Algo P&amp;L today · {t.index} · {t.lots} lots ({t.qty} qty)</div>
              <div className={`al-pnl ${cls(t.pnl)}`}>{inr(t.pnl)} <small>{cfg.capital ? `${(t.pnl / cfg.capital * 100).toFixed(2)}% of capital` : ''}</small></div>
            </div>
            {t.status === 'open' && (
              <button className="al-exit" disabled={busy} onClick={() => { if (window.confirm('Exit the paper position now?')) post('/algo/exit') }}>Exit now</button>
            )}
          </div>
          <RiskBar pnl={t.pnl} sl={cfg.max_loss_day} target={cfg.max_profit_day || Math.max(cfg.max_loss_day, t.peak || 0)} />
          {t.sizing && (
            <div className="pos-stats al-stats">
              <div><span>Margin used</span><b>{rs(t.sizing.margin_used)}</b></div>
              <div><span>Of capital</span><b>{(t.sizing.margin_used / cfg.capital * 100).toFixed(0)}%</b></div>
              <div><span>Day low / high</span><b><span className="down">{inr(t.low)}</span> / <span className="up">{inr(t.peak)}</span></b></div>
            </div>
          )}
          {t.sizing && (
            <div className="al-size-note">
              {t.lots} lots set by <b>{t.sizing.limit}</b>: margin allows {t.sizing.by_margin} (₹{Math.round(t.sizing.margin_lot).toLocaleString('en-IN')}/lot{t.sizing.margin_src === 'estimate' ? ', estimated' : ''}),
              max loss allows {t.sizing.by_loss} (worst ₹{Math.round(t.sizing.loss_lot).toLocaleString('en-IN')}/lot{cfg.gap_safe ? ' incl. a gap' : ''})
            </div>
          )}
          {['CE', 'PE'].map(k => t.sides?.[k] && <SideCard key={k} s={t.sides[k]} qty={t.qty} maxRolls={cfg.max_rolls} />)}
          {t.mtm?.length > 1 && <PnlCurve points={t.mtm.map(([tt, v]) => ({ t: tt, v }))} height={100} />}
        </div>
      )}

      {t?.log?.length > 0 && (
        <div className="al-log">
          <div className="al-group-title">Today</div>
          {[...t.log].reverse().map((e, i) => <div key={i} className="al-log-row"><span>{e.t.slice(0, 5)}</span>{e.text}</div>)}
        </div>
      )}

      <button className="al-rules-toggle" onClick={() => setShowRules(s => !s)}>{showRules ? '▴ Hide rules' : '▾ Rules: capital, risk, each side'}</button>
      {showRules && <Rules algo={algo} onSaved={setAlgo} />}

      <div className="al-hist">
        <div className="al-group-title">Paper results</div>
        {stats.days ? (
          <>
            <div className="pos-stats al-stats">
              <div><span>Days</span><b>{stats.days}</b></div>
              <div><span>Total</span><b className={cls(stats.total)}>{inr(stats.total)}</b></div>
              <div><span>Win rate</span><b>{stats.win_rate}%</b></div>
            </div>
            <div className="al-hist-sub">Best {inr(stats.best)} · Worst {inr(stats.worst)}</div>
            {algo.history.map(h => (
              <div key={h.date} className="al-hist-row">
                <span>{new Date(`${h.date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} · {h.index}{h.lots ? ` · ${h.lots}L` : ''}</span>
                <span className="al-hist-why">{h.result}</span>
                <b className={cls(h.pnl)}>{inr(h.pnl)}</b>
              </div>
            ))}
          </>
        ) : <div className="al-empty">No paper days yet. Results show here from the first day it trades.</div>}
      </div>
      {error && <div className="pb-msg warn">{error}</div>}
    </div>
  )
}
