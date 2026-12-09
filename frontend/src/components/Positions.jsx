import { useState, useEffect, useMemo, useCallback } from 'react'
import { adminFetch, AuthError, getAdminToken, clearAdminToken } from '../api'
import AdminTokenForm from './AdminTokenForm'
import Flash from './Flash'
import PositionDoctor from './PositionDoctor'
import ExitAll from './ExitAll'
import PnlLimits from './PnlLimits'
import MtmChart from './MtmChart'

// Angel One returns `netqty` in units (e.g. -75 for one short NIFTY lot),
// so value = price × |netqty|. Multiplying by lot size again overstates it.
const qtyOf = (pos) => parseInt(pos.netqty || 0, 10)

const formatINR = (v) => {
  const abs = Math.abs(v)
  if (abs >= 1e7) return `₹${(v / 1e7).toFixed(2)}Cr`
  if (abs >= 1e5) return `₹${(v / 1e5).toFixed(2)}L`
  return `₹${Math.round(v).toLocaleString('en-IN')}`
}

// Short leg: how much of the sold premium has decayed. Long legs are hedges.
function DecayCell({ pos }) {
  const qty = qtyOf(pos)
  const avg = parseFloat(pos.netprice || 0)
  const ltp = parseFloat(pos.ltp || 0)
  if (qty === 0 || avg <= 0) return null
  if (qty > 0) return <span className="pos-hedge">Hedge</span>
  const pct = ((avg - ltp) / avg) * 100
  const color = pct >= 50 ? '#059669' : pct >= 0 ? '#2563eb' : '#dc2626'
  return (
    <div className="pos-decay" title={`${pct.toFixed(1)}% of the sold premium has decayed · ${formatINR(ltp * -qty)} left`}>
      <div className="pos-bar"><div style={{ width: `${Math.max(0, Math.min(100, pct))}%`, background: color }} /></div>
      <span style={{ color }}>{pct.toFixed(0)}%</span>
    </div>
  )
}

/**
 * Positions polled every 3s with P&L moved by the live feed. Lives in App so the
 * pinned P&L bar and the Positions card share one poll.
 */
export function usePositionsFeed({ isConfigured, adminRequired, liveLtp }) {
  const [positions, setPositions] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [tokenSaved, setHasToken] = useState(!!getAdminToken())
  // No token needed when the server has ADMIN_TOKEN unset (public mode)
  const hasToken = !adminRequired || tokenSaved

  const fetchPositions = useCallback(async () => {
    setIsRefreshing(true)
    try {
      const data = await adminFetch('/positions')
      if (data.status === 'success') {
        setPositions(data.data || [])
        setError(null)
      } else {
        setError(data.message || 'Failed to fetch positions')
      }
    } catch (err) {
      if (err instanceof AuthError) setHasToken(false)
      setError(err.message)
    } finally {
      setLoading(false)
      setIsRefreshing(false)
    }
  }, [])

  useEffect(() => {
    if (!isConfigured || !hasToken) return
    fetchPositions()
    const interval = setInterval(fetchPositions, 3000)
    return () => clearInterval(interval)
  }, [isConfigured, hasToken, fetchPositions])

  // Between REST refreshes, move LTP and P&L with the live feed:
  // P&L changes by qty × (live LTP − LTP Angel last reported)
  const livePositions = useMemo(() => positions.map(pos => {
    const live = liveLtp?.[pos.symboltoken]
    const qty = qtyOf(pos)
    const restLtp = parseFloat(pos.ltp || 0)
    if (!live || qty === 0 || !restLtp) return pos
    return { ...pos, ltp: live, pnl: parseFloat(pos.pnl || 0) + qty * (live - restLtp) }
  }), [positions, liveLtp])

  const totalPnL = livePositions.reduce((acc, pos) => acc + parseFloat(pos.pnl || 0), 0)
  const openCount = livePositions.filter(p => qtyOf(p) !== 0).length
  const ready = isConfigured && hasToken && !loading && !error && livePositions.length > 0

  return {
    livePositions, setPositions, loading, setLoading, error, setError, isRefreshing,
    hasToken, setHasToken, fetchPositions, totalPnL, openCount, ready,
  }
}

export function formatSignedINR(v) {
  return `${v > 0 ? '+' : v < 0 ? '-' : ''}${formatINR(Math.abs(v))}`
}

export default function Positions({ feed, isConfigured, onLoginClick, onLoggedOut, adminRequired, spots }) {
  const {
    livePositions, setPositions, loading, setLoading, error, setError, isRefreshing,
    hasToken, setHasToken, fetchPositions,
  } = feed
  const [showExit, setShowExit] = useState(false)

  // Active (qty != 0) first, closed last
  const sortedPositions = useMemo(() => {
    return [...livePositions].sort((a, b) => {
      const aActive = qtyOf(a) !== 0
      const bActive = qtyOf(b) !== 0
      if (aActive && !bActive) return -1
      if (!aActive && bActive) return 1
      return 0
    })
  }, [livePositions])

  const totalPnL = sortedPositions.reduce((acc, pos) => acc + parseFloat(pos.pnl || 0), 0)

  // Option-seller view of open legs. Short legs: premium sold at avg price, and what is
  // still left to capture at LTP. Long legs are treated as hedges.
  const sellerStats = useMemo(() => {
    let sold = 0, left = 0, hedgeCost = 0, hedgeValue = 0
    for (const pos of sortedPositions) {
      const qty = qtyOf(pos)
      const avg = parseFloat(pos.netprice || 0)
      const ltp = parseFloat(pos.ltp || 0)
      if (qty < 0) {
        sold += avg * -qty
        left += ltp * -qty
      } else if (qty > 0) {
        hedgeCost += avg * qty
        hedgeValue += ltp * qty
      }
    }
    // Profit captured: open legs' P&L (shorts' decay net of what the hedges lost)
    // as a share of the most they can make, the net credit (premium sold − hedge cost)
    const netCredit = sold - hedgeCost
    const openPnl = (sold - left) + (hedgeValue - hedgeCost)
    const captured = netCredit > 0 ? (openPnl / netCredit) * 100 : null
    return { sold, left, captured, hedgeCost, hedgeValue, netCredit, openPnl }
  }, [sortedPositions])

  const handleLogout = async () => {
    if (!window.confirm('Disconnect Angel One and remove the saved broker credentials from the server?')) return
    try {
      await adminFetch('/broker/logout', { method: 'POST' })
      setPositions([])
      onLoggedOut?.()
    } catch (e) {
      if (e instanceof AuthError) setHasToken(false)
      setError(e.message)
    }
  }

  const lockDashboard = () => {
    clearAdminToken()
    setHasToken(false)
    setPositions([])
  }

  if (!isConfigured) {
    return (
      <div className="card fade-in" style={{ margin: 'var(--space-md)' }}>
        <div className="card-header">
          <span className="card-title">Positions</span>
        </div>
        <div style={{ padding: '60px', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '16px' }}>
          <div style={{ color: 'var(--text-muted)', fontSize: '14px' }}>
            Connect your broker account to view your live positions and real-time P&L directly on the dashboard.
          </div>
          <button 
            onClick={onLoginClick}
            style={{
              padding: '10px 24px', background: '#0f172a', color: 'white',
              border: 'none', borderRadius: '6px', fontWeight: 'bold',
              cursor: 'pointer', fontSize: '14px', letterSpacing: '0.5px'
            }}
          >
            LOGIN TO BROKER
          </button>
        </div>
      </div>
    )
  }

  if (!hasToken) {
    return (
      <div className="card fade-in" style={{ margin: 'var(--space-md)' }}>
        <div className="card-header">
          <span className="card-title">Positions</span>
        </div>
        <div style={{ padding: '24px', display: 'flex', justifyContent: 'center' }}>
          <AdminTokenForm onUnlocked={() => { setHasToken(true); setLoading(true); setError(null) }} />
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="card fade-in" style={{ margin: 'var(--space-md)' }}>
        <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="card-title">Positions</span>
          <button 
            onClick={onLoginClick}
            style={{ 
              background: 'none', border: '1px solid #cbd5e1', borderRadius: '4px', 
              padding: '2px 8px', fontSize: '10px', color: '#64748b', cursor: 'pointer',
              fontWeight: 600
            }}
          >
            SWITCH ACCOUNT
          </button>
        </div>
        <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>
          Loading positions from Angel One...
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="card fade-in" style={{ margin: 'var(--space-md)' }}>
        <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="card-title">Positions</span>
          <button 
            onClick={onLoginClick}
            style={{ 
              background: 'none', border: '1px solid #cbd5e1', borderRadius: '4px', 
              padding: '2px 8px', fontSize: '10px', color: '#64748b', cursor: 'pointer',
              fontWeight: 600
            }}
          >
            SWITCH ACCOUNT
          </button>
        </div>
        <div style={{ padding: '40px', textAlign: 'center', color: 'var(--red)' }}>
          Error: {error}
        </div>
      </div>
    )
  }

  const open = sortedPositions.filter(p => qtyOf(p) !== 0)
  const closed = sortedPositions.filter(p => qtyOf(p) === 0)
  const closedPnL = closed.reduce((a, p) => a + parseFloat(p.pnl || 0), 0)
  const signed = (v) => `${v > 0 ? '+' : v < 0 ? '-' : ''}${formatINR(Math.abs(v))}`
  const pnlClass = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
  const captured = sellerStats.captured

  return (
    <div className="card fade-in pos-card">
      <div className="pos-head">
        <div className="pos-title">
          Positions
          <span className="pos-count">{open.length} open</span>
          <span className={`pos-live ${isRefreshing ? 'busy' : ''}`} title={isRefreshing ? 'Refreshing' : 'Live, updates every 3s'} />
        </div>
        <div className="pos-actions">
          {open.length > 0 && <button className="exit-all" onClick={() => setShowExit(true)}>Exit all</button>}
          <button onClick={onLoginClick}>Switch</button>
          <button className="danger" onClick={handleLogout}>Logout</button>
          {adminRequired && <button onClick={lockDashboard} title="Forget the admin token in this browser">Lock</button>}
        </div>
      </div>

      <div className="pos-hero">
        <div>
          <div className="pos-label">Day P&amp;L</div>
          <div className={`pos-pnl ${pnlClass(totalPnL)}`}>{signed(totalPnL)}</div>
        </div>
        {captured != null && (
          <div className="pos-capture" title="Open legs' profit (hedges included) as a share of the max profit: premium sold minus hedge cost">
            <div className="pos-label">Profit captured</div>
            <div className="pos-capture-row">
              <div className="pos-bar"><div style={{ width: `${Math.max(0, Math.min(100, captured))}%`, background: captured < 0 ? '#dc2626' : captured >= 50 ? '#059669' : '#2563eb' }} /></div>
              <span className={captured < 0 ? 'down' : ''}>{captured.toFixed(0)}%</span>
            </div>
          </div>
        )}
      </div>

      <MtmChart live={totalPnL} />

      <div className="pos-stats">
        <div title="Premium collected on open short legs (avg price × qty)"><span>Sold</span><b>{formatINR(sellerStats.sold)}</b></div>
        <div title="Premium still in short legs at LTP: the most you can still make on them"><span>Left</span><b>{formatINR(sellerStats.left)}</b></div>
        <div title="Current value of long (hedge) legs"><span>Hedges</span><b>{formatINR(sellerStats.hedgeValue)}</b></div>
      </div>

      <PnlLimits pnl={totalPnL} />

      <PositionDoctor openCount={open.length} />
      {showExit && <ExitAll onClose={() => setShowExit(false)} onDone={fetchPositions} />}

      <div className="pos-list">
        {open.length === 0 && <div className="pos-empty">No open positions</div>}
        {open.map((pos, i) => <PositionRow key={pos.symboltoken || i} pos={pos} spots={spots} />)}
        {closed.length > 0 && (
          <details className="pos-closed">
            <summary>
              <span>Closed today ({closed.length})</span>
              <span className={pnlClass(closedPnL)}>{signed(closedPnL)}</span>
            </summary>
            {closed.map((pos, i) => <PositionRow key={pos.symboltoken || i} pos={pos} />)}
          </details>
        )}
      </div>
    </div>
  )
}

// How far the market is from the strike, in % of spot. Positive = still out of the money.
function awayPct(pos, spots) {
  const spot = spots?.[(pos.symbolname || '').toUpperCase()]
  const strike = parseFloat(pos.strikeprice)
  if (!spot || !strike || !pos.optiontype) return null
  const dist = pos.optiontype === 'CE' ? strike - spot : spot - strike
  return dist / spot * 100
}

function PositionRow({ pos, spots }) {
  const qty = qtyOf(pos)
  const pnl = parseFloat(pos.pnl || 0)
  const avg = parseFloat(pos.netprice || 0)
  const ltp = parseFloat(pos.ltp || 0)
  const expiry = pos.expirydate ? new Date(pos.expirydate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : ''
  const name = pos.symbolname ? `${pos.symbolname} ${parseInt(pos.strikeprice)}` : pos.tradingsymbol
  const side = qty < 0 ? 'SELL' : qty > 0 ? 'BUY' : 'CLOSED'
  return (
    <div className={`pos-row ${qty === 0 ? 'closed' : ''}`}>
      <div className="pos-row-main">
        <div className="pos-sym">
          {pos.optiontype && <span className={`pos-opt ${pos.optiontype === 'CE' ? 'ce' : 'pe'}`}>{pos.optiontype}</span>}
          <span className="pos-name">{name}</span>
          {expiry && <span className="pos-exp">{expiry}</span>}
          {qty !== 0 && (() => {
            const a = awayPct(pos, spots)
            if (a == null) return null
            return <span className={`pos-away ${a < 0 ? 'itm' : a < 1 ? 'near' : ''}`} title="Distance of the strike from spot">{a < 0 ? `ITM ${Math.abs(a).toFixed(2)}%` : `${a.toFixed(2)}% away`}</span>
          })()}
        </div>
        <div className="pos-meta">
          <span className={`pos-side ${side.toLowerCase()}`}>{side}{qty !== 0 && ` ${Math.abs(qty).toLocaleString('en-IN')}`}</span>
          <span>{avg.toFixed(2)} → <Flash as="b" value={ltp}>{ltp.toFixed(2)}</Flash></span>
        </div>
      </div>
      <div className="pos-row-right">
        <Flash as="div" value={Math.round(pnl)} className={`pos-row-pnl ${pnl > 0 ? 'up' : pnl < 0 ? 'down' : ''}`}>{pnl > 0 ? '+' : pnl < 0 ? '-' : ''}₹{Math.abs(pnl).toLocaleString('en-IN', { maximumFractionDigits: 0 })}</Flash>
        <DecayCell pos={pos} />
      </div>
    </div>
  )
}
