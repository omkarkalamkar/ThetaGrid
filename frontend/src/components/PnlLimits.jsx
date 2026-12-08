import { useState, useEffect } from 'react'
import { adminFetch } from '../api'

const inr = (v) => `₹${Math.round(Math.abs(v)).toLocaleString('en-IN')}`

// Overall P&L target and stop-loss. The server watches them every 5s (even with the app
// closed): it sends a phone notification and, if auto exit is on, exits every position.
export default function PnlLimits({ pnl }) {
  const [limits, setLimits] = useState(null)
  const [edit, setEdit] = useState(false)
  const [form, setForm] = useState({ target: '', stoploss: '', auto_exit: false })
  const [error, setError] = useState(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => { adminFetch('/pnl-limits').then(setLimits).catch(() => {}) }, [])

  const open = () => {
    setForm({ target: limits?.target ?? '', stoploss: limits?.stoploss ?? '', auto_exit: !!limits?.auto_exit })
    setError(null)
    setEdit(true)
  }

  const save = async (clear = false) => {
    setSaving(true)
    setError(null)
    const n = (v) => (v === '' || v == null ? null : Number(v))
    const body = clear ? { target: null, stoploss: null, auto_exit: false } : { target: n(form.target), stoploss: n(form.stoploss), auto_exit: form.auto_exit }
    if (!clear && [body.target, body.stoploss].some(v => v != null && !(v > 0))) {
      setError('Enter amounts above ₹0')
      setSaving(false)
      return
    }
    try {
      setLimits(await adminFetch('/pnl-limits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
      setEdit(false)
    } catch (e) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }

  const t = limits?.target
  const sl = limits?.stoploss
  const set = t || sl
  return (
    <>
      <button className={`pnl-limits ${set ? 'on' : ''}`} onClick={open}>
        {set ? (
          <>
            <span>Target <b className="up">{t ? `+${inr(t)}` : '—'}</b></span>
            <span>SL <b className="down">{sl ? `-${inr(sl)}` : '—'}</b></span>
            {limits.auto_exit && <span className="pnl-auto">AUTO EXIT</span>}
            {t && pnl > 0 && <span className="pnl-left">{Math.min(100, Math.round(pnl / t * 100))}% to target</span>}
          </>
        ) : <span>Set overall P&amp;L target / stop-loss</span>}
      </button>

      {edit && (
        <div className="pb-sheet-backdrop" onClick={() => !saving && setEdit(false)}>
          <div className="pb-sheet" onClick={e => e.stopPropagation()}>
            <div className="pb-sheet-head">
              <div>
                <div className="pb-sheet-title">Overall P&amp;L limits</div>
                <div className="pb-sheet-sub">Today's total P&amp;L across all positions</div>
              </div>
              <button className="pb-x" onClick={() => setEdit(false)} aria-label="Close">×</button>
            </div>
            <div className="pb-sheet-body">
              <label className="pnl-field">
                <span>Target profit (₹)</span>
                <input type="number" inputMode="numeric" min="0" placeholder="e.g. 5000" value={form.target} onChange={e => setForm(f => ({ ...f, target: e.target.value }))} />
              </label>
              <label className="pnl-field">
                <span>Stop-loss (₹)</span>
                <input type="number" inputMode="numeric" min="0" placeholder="e.g. 3000" value={form.stoploss} onChange={e => setForm(f => ({ ...f, stoploss: e.target.value }))} />
              </label>
              <label className="pnl-check">
                <input type="checkbox" checked={form.auto_exit} onChange={e => setForm(f => ({ ...f, auto_exit: e.target.checked }))} />
                <span><b>Auto exit all</b> when either is hit (market orders, buy-backs first)</span>
              </label>
              <div className="pb-confirm-note">
                {form.auto_exit
                  ? 'The server exits every open position on its own when the P&L reaches the target or the stop-loss, even if the app is closed.'
                  : 'You get a phone notification when the P&L reaches the target or the stop-loss. Nothing is exited.'}
                {' '}Each fires once a day; saving again re-arms it.
              </div>
              {error && <div className="pb-msg risk">{error}</div>}
              <div className="pb-row">
                <button className="pb-secondary" disabled={saving || !set} onClick={() => save(true)}>Remove</button>
                <button className={`pb-primary ${form.auto_exit ? 'danger' : ''}`} disabled={saving} onClick={() => save(false)}>{saving ? 'Saving…' : 'Save'}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
