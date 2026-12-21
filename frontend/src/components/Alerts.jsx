import { useState, useEffect, useRef } from 'react'
import { pushSupport, currentSubscription, enablePush, disablePush, syncPush, testPush, isIOS } from '../push'
import { adminFetch, deviceStatus, forgetDevice } from '../api'

// Security code status for this device, and a way to sign devices out
function DeviceSecurity() {
  const [st, setSt] = useState(null)
  const [msg, setMsg] = useState(null)
  const load = () => deviceStatus().then(setSt).catch(() => setSt(null))
  useEffect(() => { load() }, [])
  if (!st) return null
  const revoke = async (all) => {
    if (all && !window.confirm('Sign out every device? Each one will need the security code again.')) return
    try {
      await adminFetch('/auth/devices/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: all ? null : st.id }) })
      forgetDevice()
      setMsg(all ? 'All devices signed out.' : 'This device is forgotten.')
    } catch (e) { setMsg(e.message) }
    load()
  }
  return (
    <div className="sc-dev">
      🔒 {!st.configured ? <span>Security code not set on the server</span>
        : st.trusted ? <><b className="ok">This device is trusted</b>
          <button onClick={() => revoke(false)}>Forget this device</button>
          <button onClick={() => revoke(true)}>Sign out all devices</button></>
        : <span>Orders, exits and the algo will ask for the security code</span>}
      {msg && <span>{msg}</span>}
    </div>
  )
}

const PREFS_KEY = 'thetagrid_alert_prefs'
const LOG_KEY = 'thetagrid_alert_log'
const MAX_LOG = 50

export const TONE = {
  bullish: { color: '#047857', bg: '#ecfdf5', border: '#a7f3d0', icon: '▲' },
  bearish: { color: '#b91c1c', bg: '#fef2f2', border: '#fecaca', icon: '▼' },
  risk: { color: '#b45309', bg: '#fffbeb', border: '#fde68a', icon: '⚠' },
  info: { color: '#1d4ed8', bg: '#eff6ff', border: '#bfdbfe', icon: '●' },
}

const DEFAULT_PREFS = { enabled: true, sound: true, desktop: false, pcr: true, straddle: true, level: true, closing: true, pnl: true, doctor: true, pnllive: false, algo: true, daily: true, gap: true, event: true, writers: true, trend: true }

export function loadPrefs() {
  try { return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') } } catch { return DEFAULT_PREFS }
}
export function savePrefs(p) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)) } catch { /* storage full or blocked */ }
}
export function loadLog() {
  try {
    const log = JSON.parse(localStorage.getItem(LOG_KEY) || '[]')
    const today = new Date().toDateString()
    return log.filter(a => new Date(a.time).toDateString() === today) // keep only today's
  } catch { return [] }
}
export function saveLog(log) {
  try { localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(0, MAX_LOG))) } catch { /* ignore */ }
}

let audioCtx = null
export function playBeep(tone) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)()
    const notes = tone === 'risk' ? [880, 660, 880] : tone === 'bearish' ? [660, 440] : [520, 780]
    notes.forEach((f, i) => {
      const osc = audioCtx.createOscillator()
      const gain = audioCtx.createGain()
      const t = audioCtx.currentTime + i * 0.16
      osc.frequency.value = f
      gain.gain.setValueAtTime(0.0001, t)
      gain.gain.exponentialRampToValueAtTime(0.15, t + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.14)
      osc.connect(gain).connect(audioCtx.destination)
      osc.start(t)
      osc.stop(t + 0.15)
    })
  } catch { /* audio not available */ }
}

export function desktopNotify(alert) {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') return
    new Notification(`ThetaGrid: ${alert.title}`, { body: alert.message, tag: alert.key, icon: '/icon-192.png' })
  } catch { /* mobile browsers need a service worker for this; the toast still shows */ }
}

const notificationSupport = () => {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported'
  return Notification.permission // default | granted | denied
}

const fmtTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })

function Toggle({ label, checked, onChange, disabled }) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', fontSize: '12px', color: disabled ? '#94a3b8' : '#334155', cursor: disabled ? 'default' : 'pointer', padding: '3px 0' }}>
      {label}
      <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} style={{ accentColor: '#0f172a', cursor: 'inherit' }} />
    </label>
  )
}

function AlertRow({ alert }) {
  const t = TONE[alert.tone] || TONE.info
  return (
    <div style={{ display: 'flex', gap: '8px', padding: '7px 0', borderBottom: '1px solid #f1f5f9' }}>
      <span style={{ color: t.color, fontSize: '11px', lineHeight: '16px', width: '12px', textAlign: 'center', flexShrink: 0 }}>{t.icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '6px' }}>
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#0f172a' }}>{alert.title}</span>
          <span style={{ fontSize: '10px', color: '#94a3b8', fontFamily: 'var(--font-mono)', flexShrink: 0 }}>{fmtTime(alert.time)}</span>
        </div>
        <div style={{ fontSize: '11px', color: '#475569', marginTop: '1px' }}>{alert.message}</div>
      </div>
    </div>
  )
}

export function AlertBell({ alerts, unread, prefs, onPrefsChange, onOpen, onClear, owner = true }) {
  const [open, setOpen] = useState(false)
  const [perm, setPerm] = useState(notificationSupport)
  const ref = useRef(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('touchstart', onDoc)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('touchstart', onDoc) }
  }, [open])

  const toggleOpen = () => {
    const next = !open
    setOpen(next)
    if (next) onOpen()
  }

  const [push, setPush] = useState({ support: pushSupport(), on: false, busy: false, msg: null })
  useEffect(() => {
    currentSubscription().then(sub => setPush(p => ({ ...p, on: !!sub }))).catch(() => {})
  }, [])

  const set = (k) => (v) => {
    const next = { ...prefs, [k]: v }
    onPrefsChange(next)
    if (push.on) syncPush(next).catch(() => {})
  }

  const togglePush = async (v) => {
    setPush(p => ({ ...p, busy: true, msg: null }))
    try {
      if (v) {
        await enablePush(prefs)
        await testPush().catch(() => {})
        setPush(p => ({ ...p, on: true, busy: false, msg: 'On. A test notification was sent.' }))
      } else {
        await disablePush()
        setPush(p => ({ ...p, on: false, busy: false, msg: null }))
      }
    } catch (e) {
      setPush(p => ({ ...p, busy: false, support: pushSupport(), msg: e.message }))
    }
  }

  const enableDesktop = async (v) => {
    if (!v) return set('desktop')(false)
    try {
      const p = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission
      setPerm(p)
      set('desktop')(p === 'granted')
    } catch { setPerm('unsupported') }
  }

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        onClick={toggleOpen}
        aria-label="Alerts"
        title={prefs.enabled ? 'Seller alerts' : 'Seller alerts (off)'}
        style={{
          position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center',
          width: '30px', height: '30px', borderRadius: '8px', border: '1px solid #e2e8f0',
          background: open ? '#f1f5f9' : 'white', cursor: 'pointer', color: prefs.enabled ? '#0f172a' : '#94a3b8',
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
          {!prefs.enabled && <line x1="3" y1="3" x2="21" y2="21" />}
        </svg>
        {unread > 0 && (
          <span style={{
            position: 'absolute', top: '-5px', right: '-5px', minWidth: '16px', height: '16px', padding: '0 4px',
            borderRadius: '999px', background: '#dc2626', color: 'white', fontSize: '10px', fontWeight: 700,
            display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
          }}>{unread > 9 ? '9+' : unread}</span>
        )}
      </button>

      {open && (
        <div className="alert-panel" style={{
          position: 'absolute', top: '38px', right: 0, width: '320px', maxWidth: 'calc(100vw - 16px)',
          background: 'white', border: '1px solid #e2e8f0', borderRadius: '10px',
          boxShadow: '0 12px 28px rgba(15,23,42,0.18)', zIndex: 1000, overflow: 'hidden',
        }}>
          <div style={{ padding: '10px 12px', borderBottom: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
              <span style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a' }}>Seller Alerts</span>
              <span style={{ fontSize: '10px', color: '#94a3b8' }}>09:15–15:32 IST</span>
            </div>
            <Toggle label="Alerts on" checked={prefs.enabled} onChange={set('enabled')} />
            <div style={{ paddingLeft: '10px', borderLeft: '2px solid #f1f5f9', margin: '2px 0' }}>
              <Toggle label="PCR crosses 1.0 / moves fast (15 min)" checked={prefs.pcr} onChange={set('pcr')} disabled={!prefs.enabled} />
              <Toggle label="Straddle crosses VWAP (up or down)" checked={prefs.straddle} onChange={set('straddle')} disabled={!prefs.enabled} />
              <Toggle label="Spot near / breaks OI support-resistance" checked={prefs.level} onChange={set('level')} disabled={!prefs.enabled} />
              <Toggle label="Closing writers tip (15:25)" checked={prefs.closing} onChange={set('closing')} disabled={!prefs.enabled} />
              <Toggle label="P&L target / stop-loss hit (phone)" checked={prefs.pnl} onChange={set('pnl')} disabled={!prefs.enabled} />
              <Toggle label="Position needs action / ready to book (phone)" checked={prefs.doctor} onChange={set('doctor')} disabled={!prefs.enabled} />
              <Toggle label="15:20 daily review reminder (phone)" checked={prefs.daily} onChange={set('daily')} disabled={!prefs.enabled} />
              <Toggle label="GIFT Nifty gap alarm 8:45–9:07 (phone)" checked={prefs.gap} onChange={set('gap')} disabled={!prefs.enabled} />
              <Toggle label="Big event in 30 min: RBI, CPI, FOMC… (phone)" checked={prefs.event} onChange={set('event')} disabled={!prefs.enabled} />
              <Toggle label="Writers leaving the OI wall (phone)" checked={prefs.writers} onChange={set('writers')} disabled={!prefs.enabled} />
              <Toggle label="Trend: Supertrend flip, EMA break, RSI vs your shorts (phone)" checked={prefs.trend} onChange={set('trend')} disabled={!prefs.enabled} />
              <Toggle label="Algo entries, adjustments and exits (phone)" checked={prefs.algo} onChange={set('algo')} disabled={!prefs.enabled} />
              <Toggle label="Live P&L on lock screen · every 5 min (phone)" checked={prefs.pnllive} onChange={set('pnllive')} disabled={!prefs.enabled} />
            </div>
            {owner && <div className="push-box">
              <Toggle
                label={<b>Phone notifications · even when closed</b>}
                checked={push.on}
                onChange={togglePush}
                disabled={push.busy || push.support !== 'ok'}
              />
              {push.support === 'ios-home' && <div className="push-hint">iPhone: tap Share → <b>Add to Home Screen</b>, open ThetaGrid from the home screen, then turn this on.</div>}
              {push.support === 'denied' && <div className="push-hint">Notifications are blocked for this site. Allow them in {isIOS() ? 'Settings → Notifications → ThetaGrid' : 'the browser site settings'}.</div>}
              {push.support === 'unsupported' && <div className="push-hint">This browser cannot receive push notifications.</div>}
              {push.on && (
                <button className="push-test" disabled={push.busy} onClick={() => testPush().then(() => setPush(p => ({ ...p, msg: 'Test sent.' }))).catch(e => setPush(p => ({ ...p, msg: e.message })))}>Send test</button>
              )}
              {push.msg && <div className="push-hint">{push.msg}</div>}
            </div>}
            <Toggle label="Sound" checked={prefs.sound} onChange={set('sound')} disabled={!prefs.enabled} />
            <Toggle
              label={perm === 'denied' ? 'Desktop notifications (blocked in browser)' : perm === 'unsupported' ? 'Desktop notifications (not supported)' : 'Desktop notifications'}
              checked={prefs.desktop && perm === 'granted'}
              onChange={enableDesktop}
              disabled={!prefs.enabled || perm === 'denied' || perm === 'unsupported'}
            />
            {owner && <DeviceSecurity />}
          </div>
          <div style={{ maxHeight: '300px', overflowY: 'auto', padding: '0 12px' }}>
            {alerts.length === 0 ? (
              <div style={{ padding: '18px 0', textAlign: 'center', fontSize: '12px', color: '#94a3b8' }}>No alerts today</div>
            ) : alerts.map(a => <AlertRow key={a.id} alert={a} />)}
          </div>
          {alerts.length > 0 && (
            <div style={{ padding: '6px 12px', borderTop: '1px solid #e2e8f0', textAlign: 'right' }}>
              <button onClick={onClear} style={{ background: 'none', border: 'none', color: '#64748b', fontSize: '11px', fontWeight: 600, cursor: 'pointer' }}>Clear</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Toast({ alert, onDismiss }) {
  const t = TONE[alert.tone] || TONE.info
  useEffect(() => {
    const id = setTimeout(() => onDismiss(alert.id), 12000)
    return () => clearTimeout(id)
  }, [alert.id, onDismiss])
  return (
    <div className="alert-toast" style={{
      display: 'flex', gap: '8px', alignItems: 'flex-start', padding: '10px 12px',
      background: t.bg, border: `1px solid ${t.border}`, borderLeft: `4px solid ${t.color}`, borderRadius: '8px',
      boxShadow: '0 8px 20px rgba(15,23,42,0.15)', pointerEvents: 'auto',
    }}>
      <span style={{ color: t.color, fontSize: '13px', lineHeight: '18px' }}>{t.icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a' }}>{alert.title}</div>
        <div style={{ fontSize: '12px', color: '#334155', marginTop: '2px' }}>{alert.message}</div>
      </div>
      <button onClick={() => onDismiss(alert.id)} aria-label="Dismiss" style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: '16px', lineHeight: 1, padding: 0 }}>×</button>
    </div>
  )
}

export function AlertToasts({ toasts, onDismiss }) {
  if (!toasts.length) return null
  return (
    <div className="alert-toasts">
      {toasts.map(a => <Toast key={a.id} alert={a} onDismiss={onDismiss} />)}
    </div>
  )
}
