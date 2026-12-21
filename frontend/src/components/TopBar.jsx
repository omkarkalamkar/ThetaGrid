import { useState, useEffect } from 'react'
import { AlertBell } from './Alerts'

// IST wall-clock parts, independent of the viewer's own time zone
function istParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(date).map(p => [p.type, p.value])
  )
  return {
    weekday: parts.weekday, // Mon..Sun
    secs: (+parts.hour % 24) * 3600 + +parts.minute * 60 + +parts.second,
  }
}

const PRE_OPEN = 9 * 3600         // 09:00
const OPEN = 9 * 3600 + 15 * 60   // 09:15
const CLOSE = 15 * 3600 + 30 * 60 // 15:30

const fmtDuration = (s) => {
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

// NSE/BSE regular session. Exchange holidays are not modelled.
export function getMarketStatus(date = new Date()) {
  const { weekday, secs } = istParts(date)
  const weekend = weekday === 'Sat' || weekday === 'Sun'
  if (weekend) return { state: 'closed', label: 'Market Closed', detail: 'Weekend' }
  if (secs >= OPEN && secs < CLOSE) return { state: 'open', label: 'Market Open', detail: `closes in ${fmtDuration(CLOSE - secs)}` }
  if (secs >= PRE_OPEN && secs < OPEN) return { state: 'pre', label: 'Pre-open', detail: `opens in ${fmtDuration(OPEN - secs)}` }
  if (secs < PRE_OPEN) return { state: 'closed', label: 'Market Closed', detail: `opens in ${fmtDuration(OPEN - secs)}` }
  return { state: 'closed', label: 'Market Closed', detail: weekday === 'Fri' ? 'opens Monday 09:15' : 'opens 09:15' }
}

const STATUS_STYLE = {
  open: { color: '#047857', bg: 'rgba(16,185,129,0.12)', border: 'rgba(16,185,129,0.35)', dot: '#10b981' },
  pre: { color: '#b45309', bg: 'rgba(245,158,11,0.12)', border: 'rgba(245,158,11,0.35)', dot: '#f59e0b' },
  closed: { color: '#475569', bg: 'rgba(100,116,139,0.10)', border: 'rgba(100,116,139,0.30)', dot: '#94a3b8' },
}

function AccountChip({ user }) {
  if (!user) return null
  const initial = (user.name || user.email || '?').trim()[0].toUpperCase()
  const plan = user.owner ? 'Owner' : user.tier === 'pro' ? 'Pro' : 'Basic'
  const warn = !user.owner && user.days_left != null && user.days_left <= 5
  return (
    <a className={`acct-chip${warn ? ' warn' : ''}`} href="/#account" title={user.owner ? 'Owner account' : `${plan} · ${user.days_left} days left`}>
      <span className="acct-av">{initial}</span>
      <span className="acct-plan">{plan}{warn ? ` · ${user.days_left}d` : ''}</span>
    </a>
  )
}

export default function TopBar({ connected, isDemo, alertProps, onBuild, onAlgo, user }) {
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    const interval = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(interval)
  }, [])

  const time = now.toLocaleTimeString('en-IN', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Kolkata',
  })
  const market = getMarketStatus(now)
  const ms = STATUS_STYLE[market.state]

  return (
    <header className="topbar">
      <div className="topbar-brand">
        <div className="topbar-logo">θ</div>
        <div>
          <div className="topbar-title">
            ThetaGrid
            <span className="topbar-subtitle"> — Options Intelligence</span>
          </div>
        </div>
      </div>

      <div className="topbar-status">
        <div
          className="market-status"
          title="NSE/BSE regular session, 09:15–15:30 IST (exchange holidays not shown)"
          style={{
            display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '3px 10px', borderRadius: '999px',
            fontSize: '11px', fontWeight: 700, color: ms.color, background: ms.bg, border: `1px solid ${ms.border}`,
            whiteSpace: 'nowrap',
          }}
        >
          <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: ms.dot, animation: market.state === 'open' ? 'pulse 2s infinite' : 'none' }} />
          {market.label}
          <span className="market-status-detail" style={{ fontWeight: 500, opacity: 0.85 }}>· {market.detail}</span>
        </div>

        <div className={`status-badge ${isDemo ? 'demo' : 'live'}`}>
          <span className="status-dot"></span>
          {isDemo ? 'Demo Mode' : 'Live'}
        </div>

        <div className={`status-badge ${connected ? 'live conn-ok' : 'demo'}`}>
          <span className="status-dot"></span>
          {connected ? 'Connected' : 'Disconnected'}
        </div>

        <span className="topbar-time">{time} IST</span>

        {onAlgo && <button className="topbar-build" onClick={onAlgo} title="Paper algo">Algo</button>}
        {onBuild && <button className="topbar-build" onClick={onBuild} title="Build a position">+ Build</button>}
        {alertProps && <AlertBell {...alertProps} />}
        <AccountChip user={user} />
      </div>
    </header>
  )
}
