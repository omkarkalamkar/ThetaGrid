import { useState, useEffect, useMemo, useCallback } from 'react'
import { adminFetch, AuthError, getAdminToken, clearAdminToken } from '../api'
import AdminTokenForm from './AdminTokenForm'

// Angel One returns `netqty` in units (e.g. -75 for one short NIFTY lot),
// so value = price × |netqty|. Multiplying by lot size again overstates it.
const qtyOf = (pos) => parseInt(pos.netqty || 0, 10)

const formatINR = (v) => {
  const abs = Math.abs(v)
  if (abs >= 1e7) return `₹${(v / 1e7).toFixed(2)}Cr`
  if (abs >= 1e5) return `₹${(v / 1e5).toFixed(2)}L`
  return `₹${Math.round(v).toLocaleString('en-IN')}`
}

// Short leg: bar of how much of the sold premium has decayed, plus ₹ left to capture.
function DecayCell({ pos }) {
  const qty = qtyOf(pos)
  const avg = parseFloat(pos.netprice || 0)
  const ltp = parseFloat(pos.ltp || 0)
  if (qty === 0) return <span style={{ color: '#94a3b8' }}>—</span>
  if (qty > 0) return <span style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', background: '#f1f5f9', padding: '2px 6px', borderRadius: '4px' }}>HEDGE</span>
  if (avg <= 0) return <span style={{ color: '#94a3b8' }}>—</span>

  const pct = ((avg - ltp) / avg) * 100
  const width = Math.max(0, Math.min(100, pct))
  const color = pct >= 50 ? '#059669' : pct >= 0 ? '#2563eb' : '#dc2626'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: '72px' }} title={`${pct.toFixed(1)}% of the sold premium has decayed`}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
        <div style={{ flex: 1, height: '4px', background: pct < 0 ? '#fee2e2' : '#e2e8f0', borderRadius: '2px', overflow: 'hidden' }}>
          <div style={{ width: `${width}%`, height: '100%', background: color }} />
        </div>
        <span style={{ fontWeight: 700, color, fontSize: '11px', fontFamily: 'var(--font-mono)' }}>{pct.toFixed(0)}%</span>
      </div>
      <span style={{ color: '#64748b', fontSize: '10px', fontFamily: 'var(--font-mono)' }}>{formatINR(ltp * -qty)} left</span>
    </div>
  )
}

export default function Positions({ isConfigured, onLoginClick, onLoggedOut, adminRequired }) {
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

  // Active (qty != 0) first, closed last
  const sortedPositions = useMemo(() => {
    return [...positions].sort((a, b) => {
      const aActive = qtyOf(a) !== 0
      const bActive = qtyOf(b) !== 0
      if (aActive && !bActive) return -1
      if (!aActive && bActive) return 1
      return 0
    })
  }, [positions])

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
    const captured = sold > 0 ? ((sold - left) / sold) * 100 : null
    return { sold, left, captured, hedgeCost, hedgeValue }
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
          <span className="card-title">💼 Open Positions</span>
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
          <span className="card-title">💼 Open Positions</span>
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
          <span className="card-title">💼 Open Positions</span>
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
          <span className="card-title">💼 Open Positions</span>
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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <div className="card fade-in" style={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="card-header" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '12px', padding: '10px 8px', borderBottom: '1px solid #e2e8f0' }}>
          
          {/* Left Side: Title & Account Actions */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <span className="card-title" style={{ margin: 0 }}>💼 Open Positions ({positions.length})</span>
            {isConfigured && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: '#64748b', background: '#f8fafc', padding: '4px 8px', borderRadius: '4px', border: '1px solid #e2e8f0', fontWeight: 600 }}>
                <div style={{ width: '6px', height: '6px', background: isRefreshing ? '#f59e0b' : '#10b981', borderRadius: '50%', boxShadow: isRefreshing ? '0 0 6px rgba(245, 158, 11, 0.6)' : '0 0 6px rgba(16, 185, 129, 0.6)', transition: 'background 0.3s', animation: isRefreshing ? 'none' : 'pulse 2s infinite' }}></div>
                {isRefreshing ? 'Refreshing...' : 'Live'}
              </div>
            )}
            <div style={{ display: 'flex', gap: '8px', borderLeft: '1px solid #cbd5e1', paddingLeft: '12px' }}>
              <button 
                onClick={onLoginClick}
                style={{ 
                  background: '#f1f5f9', border: 'none', borderRadius: '4px', 
                  padding: '4px 10px', fontSize: '11px', color: '#475569', cursor: 'pointer',
                  fontWeight: 600, transition: 'background 0.2s'
                }}
                onMouseOver={(e) => e.currentTarget.style.background = '#e2e8f0'}
                onMouseOut={(e) => e.currentTarget.style.background = '#f1f5f9'}
              >
                SWITCH
              </button>
              <button 
                onClick={handleLogout}
                style={{ 
                  background: '#fee2e2', border: 'none', borderRadius: '4px', 
                  padding: '4px 10px', fontSize: '11px', color: '#b91c1c', cursor: 'pointer',
                  fontWeight: 600, transition: 'background 0.2s'
                }}
                onMouseOver={(e) => e.currentTarget.style.background = '#fca5a5'}
                onMouseOut={(e) => e.currentTarget.style.background = '#fee2e2'}
              >
                LOGOUT
              </button>
              {adminRequired && <button
                onClick={lockDashboard}
                title="Forget the admin token in this browser"
                style={{
                  background: '#f1f5f9', border: 'none', borderRadius: '4px',
                  padding: '4px 10px', fontSize: '11px', color: '#475569', cursor: 'pointer',
                  fontWeight: 600
                }}
              >
                LOCK
              </button>}
            </div>
          </div>

          {/* Right Side: Seller metrics */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))', gap: '10px', fontSize: '13px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '6px 10px' }} title="Premium collected on open short legs (avg price × qty)">
              <span style={{ fontSize: '10px', textTransform: 'uppercase', color: '#64748b', fontWeight: 700, letterSpacing: '0.5px' }}>Premium Sold</span>
              <span style={{ fontWeight: 700, color: '#334155', fontSize: '14px' }}>{formatINR(sellerStats.sold)}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '6px 10px' }} title="Premium still in short legs at LTP — the most you can still make on them">
              <span style={{ fontSize: '10px', textTransform: 'uppercase', color: '#64748b', fontWeight: 700, letterSpacing: '0.5px' }}>Left to Capture</span>
              <span style={{ fontWeight: 700, color: '#1e40af', fontSize: '14px' }}>
                {formatINR(sellerStats.left)}
                {sellerStats.captured != null && (
                  <span style={{ display: 'block', fontSize: '10px', color: sellerStats.captured >= 0 ? '#059669' : '#dc2626' }}>
                    {sellerStats.captured.toFixed(0)}% captured
                  </span>
                )}
              </span>
            </div>
            {sellerStats.hedgeCost > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '6px 10px' }} title="Current value of long (hedge) legs">
                  <span style={{ fontSize: '10px', textTransform: 'uppercase', color: '#64748b', fontWeight: 700, letterSpacing: '0.5px' }}>Hedges</span>
                  <span style={{ fontWeight: 700, color: '#64748b', fontSize: '14px' }}>{formatINR(sellerStats.hedgeValue)}</span>
                </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '6px 10px' }} title="Realised + unrealised P&L for the day (from Angel One)">
              <span style={{ fontSize: '10px', textTransform: 'uppercase', color: '#64748b', fontWeight: 700, letterSpacing: '0.5px' }}>Total P&L</span>
              <span style={{ fontWeight: 800, fontSize: '15px', color: totalPnL >= 0 ? 'var(--green)' : 'var(--red)' }}>
                {totalPnL >= 0 ? '+' : '-'}{formatINR(Math.abs(totalPnL))}
              </span>
            </div>
          </div>
        </div>
        
        {sortedPositions.length === 0 ? (
          <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>
            No open positions found.
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '12px' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                  <th style={{ padding: '8px 8px', fontWeight: 600, color: '#64748b' }}>Symbol</th>
                  <th style={{ padding: '8px 8px', fontWeight: 600, color: '#64748b' }}>Qty</th>
                  <th style={{ padding: '8px 8px', fontWeight: 600, color: '#64748b' }}>Avg → LTP</th>
                  <th style={{ padding: '8px 8px', fontWeight: 600, color: '#64748b', minWidth: '120px' }} title="Short legs: share of sold premium already decayed">Decay</th>
                  <th style={{ padding: '8px 8px', fontWeight: 600, color: '#64748b', textAlign: 'right' }}>P&L</th>
                </tr>
              </thead>
              <tbody>
                {sortedPositions.map((pos, i) => {
                  const pnl = parseFloat(pos.pnl || 0)
                  const isClosed = qtyOf(pos) === 0
                  
                  const symbolBadge = pos.optiontype === 'CE' ? (
                    <span style={{ background: '#dcfce7', color: '#166534', padding: '2px 6px', borderRadius: '4px', fontSize: '10px', fontWeight: 'bold' }}>CE</span>
                  ) : pos.optiontype === 'PE' ? (
                    <span style={{ background: '#fee2e2', color: '#991b1b', padding: '2px 6px', borderRadius: '4px', fontSize: '10px', fontWeight: 'bold' }}>PE</span>
                  ) : null;
                  
                  const formattedExpiry = pos.expirydate ? new Date(pos.expirydate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';

                  return (
                    <tr key={i} className="position-row" style={{ borderBottom: '1px solid #e2e8f0', transition: 'background 0.2s', opacity: isClosed ? 0.6 : 1, cursor: 'default' }}>
                      <td style={{ padding: '10px 8px' }}>
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, color: '#0f172a' }}>
                            <span>{pos.symbolname ? `${pos.symbolname} ${parseInt(pos.strikeprice)}` : pos.tradingsymbol}</span>
                            {symbolBadge}
                          </div>
                          {formattedExpiry && <span style={{ fontSize: '10px', color: '#64748b', marginTop: '2px', fontWeight: 500 }}>Expiry: {formattedExpiry}</span>}
                        </div>
                      </td>
                      <td style={{ padding: '10px 8px', fontWeight: 600, color: parseInt(pos.netqty) > 0 ? '#059669' : parseInt(pos.netqty) < 0 ? '#dc2626' : '#0f172a' }}>
                        <div style={{ background: parseInt(pos.netqty) !== 0 ? '#f1f5f9' : 'transparent', padding: '4px 8px', borderRadius: '4px', display: 'inline-block' }}>
                          {pos.netqty}
                        </div>
                      </td>
                      <td style={{ padding: '10px 8px', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }}>
                        <span style={{ color: '#64748b' }}>{parseFloat(pos.netprice).toFixed(2)}</span>
                        <span style={{ color: '#94a3b8', margin: '0 3px' }}>→</span>
                        <span style={{ fontWeight: 600, color: '#0f172a' }}>{parseFloat(pos.ltp).toFixed(2)}</span>
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <DecayCell pos={pos} />
                      </td>
                      <td style={{ padding: '10px 8px', fontFamily: 'var(--font-mono)', fontWeight: 700, color: pnl > 0 ? '#059669' : pnl < 0 ? '#dc2626' : '#0f172a', textAlign: 'right', fontSize: '13px', whiteSpace: 'nowrap' }}>
                        {pnl > 0 ? '+' : pnl < 0 ? '-' : ''}₹{Math.abs(pnl).toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
