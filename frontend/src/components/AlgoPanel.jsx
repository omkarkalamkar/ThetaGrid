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
  { title: 'Risk (must)', keys: ['max_loss_day', 'sl_pct', 'target_pct', 'max_profit_day', 'trail_start_pct', 'trail_gap_pct'] },
  { title: 'Trade', keys: ['index', 'lots', 'wing_mult', 'adjust_trigger', 'max_adjustments', 'slippage_pct'] },
  { title: 'Timing', keys: ['entry_start', 'entry_end', 'exit_time'] },
  { title: 'Filters', keys: ['need_below_vwap', 'vwap_exit_pct', 'vwap_exit_min', 'max_vix', 'skip_events'] },
]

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
  const status = !algo.enabled && t?.status !== 'open' ? (t?.trades ? t.status : 'off') : (t?.status || 'waiting')
  const st = STATUS[status] || STATUS.waiting
  const c0 = t?.credit0 || 0
  const traded = t && (t.status === 'open' || t.trades > 0)
  const statusText = {
    off: `Off. Turn on to paper trade from ${cfg.entry_start} today.`,
    waiting: t?.wait || `Waiting for the entry window (${cfg.entry_start}–${cfg.entry_end})`,
    open: `${t?.index} iron fly at ${t?.center ? pts(t.center) : '—'} · ${t?.qty} qty · adjustments ${t?.adjustments}/${cfg.max_adjustments}`,
  }[status] || t?.reason
  const stats = algo.stats

  return (
    <div className="al">
      <div className="al-head">
        <div>
          <div className="al-title">Algo · ATM Iron Fly <span className="al-paper">PAPER</span></div>
          <div className="al-sub">Sells ATM CE + PE, buys wings; no real orders</div>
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
        <div><span>Max loss / day</span><b className="down">{rs(cfg.max_loss_day)}</b></div>
        <div><span>Stop-loss</span><b>{cfg.sl_pct}% of credit</b></div>
        <div><span>Target</span><b>{cfg.target_pct}% of credit</b></div>
      </div>

      {traded && (
        <div className="al-live">
          <div className="al-pnl-row">
            <div>
              <div className="pos-label">Algo P&amp;L today</div>
              <div className={`al-pnl ${cls(t.pnl)}`}>{inr(t.pnl)}</div>
            </div>
            {t.status === 'open' && (
              <button className="al-exit" disabled={busy} onClick={() => { if (window.confirm('Exit the paper position now?')) post('/algo/exit') }}>Exit now</button>
            )}
          </div>
          {c0 > 0 && <RiskBar pnl={t.pnl} sl={Math.min(cfg.sl_pct / 100 * c0, cfg.max_loss_day)} target={cfg.target_pct / 100 * c0} />}
          <div className="pos-stats al-stats">
            <div><span>Credit</span><b>{rs(c0)}</b></div>
            <div><span>Fly max loss</span><b className="down">{rs(t.max_loss)}</b></div>
            <div><span>Peak</span><b className={cls(t.peak)}>{inr(t.peak)}</b></div>
          </div>
          {t.legs?.length > 0 && (
            <table className="al-legs">
              <thead><tr><th>Leg</th><th>Entry</th><th>LTP</th><th>P&amp;L</th></tr></thead>
              <tbody>
                {t.legs.map((l, i) => {
                  const p = (l.action === 'SELL' ? l.entry - l.ltp : l.ltp - l.entry) * t.qty
                  return (
                    <tr key={i}>
                      <td><span className={`pb-act ${l.action === 'SELL' ? 'sell' : 'buy'}`}>{l.action[0]}</span> {pts(l.strike)} {l.type}</td>
                      <td>{l.entry.toFixed(2)}</td>
                      <td>{l.ltp.toFixed(2)}</td>
                      <td className={cls(p)}>{inr(p)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
          {t.mtm?.length > 1 && <PnlCurve points={t.mtm.map(([tt, v]) => ({ t: tt, v }))} height={100} />}
        </div>
      )}

      {t?.log?.length > 0 && (
        <div className="al-log">
          <div className="al-group-title">Today</div>
          {[...t.log].reverse().map((e, i) => <div key={i} className="al-log-row"><span>{e.t.slice(0, 5)}</span>{e.text}</div>)}
        </div>
      )}

      <button className="al-rules-toggle" onClick={() => setShowRules(s => !s)}>{showRules ? '▴ Hide rules' : '▾ Rules: entry, risk, adjustments'}</button>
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
                <span>{new Date(`${h.date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} · {h.index}</span>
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
