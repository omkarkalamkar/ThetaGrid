import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react'
import './index.css'
import TopBar from './components/TopBar'
import SpotCard from './components/SpotCard'
import StraddleChart from './components/StraddleChart'
import KeyLevels from './components/KeyLevels'
import OIHeatmap from './components/OIHeatmap'
import Positions from './components/Positions'
import PCRChart, { PCRHeader } from './components/PCRChart'
import OIBuildupPanel from './components/OIBuildupPanel'
import BrokerLoginModal from './components/BrokerLoginModal'
import { API_URL } from './api'
import { wsUrl } from './session'
import MemberPanel from './components/MemberPanel'
import SessionTag from './components/SessionTag'
import MobileDashboard from './components/MobileDashboard'
import EventsPanel from './components/EventsPanel'
import { TrendStrip } from './components/TrendCard'
const PositionBuilder = lazy(() => import('./components/PositionBuilder'))
const AlgoPanel = lazy(() => import('./components/AlgoPanel'))
import SecurityCodePrompt from './components/SecurityCodePrompt'
import { expiryIndex } from './expiry'
import { usePositionsFeed } from './components/Positions'
import { createAlertState, evaluateAlerts } from './alerts'
import { AlertToasts, loadPrefs, savePrefs, loadLog, saveLog, playBeep, desktopNotify } from './components/Alerts'

// Straddle chart window (IST, from the backend timestamp) — matches the backend's history window
const CHART_START = '09:15'
const CHART_END = '15:40'

const MOBILE_NAV = [
  { id: 'home', label: 'Home', icon: <><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><polyline points="9 22 9 12 15 12 15 22" /></> },
  { id: 'levels', label: 'Levels', icon: <><line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="18" x2="21" y2="18" /></> },
  { id: 'charts', label: 'Straddle', icon: <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" /> },
  { id: 'build', label: 'Build', icon: <><circle cx="12" cy="12" r="9" /><line x1="12" y1="8" x2="12" y2="16" /><line x1="8" y1="12" x2="16" y2="12" /></> },
  { id: 'algo', label: 'Algo', icon: <><rect x="5" y="7" width="14" height="12" rx="2" /><line x1="12" y1="3" x2="12" y2="7" /><circle cx="9.5" cy="12.5" r="1" /><circle cx="14.5" cy="12.5" r="1" /><line x1="9" y1="16" x2="15" y2="16" /></> },
  { id: 'oi', label: 'OI', icon: <><line x1="12" y1="20" x2="12" y2="10" /><line x1="18" y1="20" x2="18" y2="4" /><line x1="6" y1="20" x2="6" y2="16" /></> },
  { id: 'events', label: 'Events', icon: <><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></> },
]

function App({ user }) {
  const owner = !!user?.owner
  const [marketData, setMarketData] = useState(null)
  const [liveLtp, setLiveLtp] = useState({}) // token -> LTP from the fast tick, for live position P&L
  const [straddleHistory, setStraddleHistory] = useState({ NIFTY: [], SENSEX: [] })
  const [pcrHistory, setPcrHistory] = useState({ NIFTY: [], SENSEX: [] })
  const [optionChain, setOptionChain] = useState({ NIFTY: [], SENSEX: [] })
  const [selectedIndex, setSelectedIndexRaw] = useState(() => expiryIndex(null))
  const userPickedIndex = useRef(false) // once you tap NIFTY/SENSEX, stop auto-following expiry
  const setSelectedIndex = useCallback((i) => { userPickedIndex.current = true; setSelectedIndexRaw(i) }, [])
  const [connected, setConnected] = useState(false)
  const [isDemo, setIsDemo] = useState(true)
  const [isConfigured, setIsConfigured] = useState(false)
  const [adminRequired, setAdminRequired] = useState(false)
  const [showLoginModal, setShowLoginModal] = useState(false)
  const [mobileView, setMobileView] = useState('home') // mobile tab: home, levels, charts, build, oi, events
  const [showBuilder, setShowBuilder] = useState(false) // desktop: position builder overlay
  const [showAlgo, setShowAlgo] = useState(false) // desktop: algo overlay
  const wsRef = useRef(null)
  const lastMessageAt = useRef(0)
  const reconnectTimer = useRef(null)
  // Per chart/index: undefined = not loaded, 'YYYY-MM-DD' = showing that past session, null = today
  const sessionRef = useRef({ straddle: {}, pcr: {} })
  const [sessionInfo, setSessionInfo] = useState({ straddle: {}, pcr: {} })
  // ── Seller alerts ──
  const alertStateRef = useRef(createAlertState())
  const pcrHistoryRef = useRef(pcrHistory)
  useEffect(() => { pcrHistoryRef.current = pcrHistory }, [pcrHistory])
  const [alertPrefs, setAlertPrefs] = useState(loadPrefs)
  const alertPrefsRef = useRef(alertPrefs)
  const [alertLog, setAlertLog] = useState(loadLog)
  const [toasts, setToasts] = useState([])
  const defaultIndex = expiryIndex(marketData)
  const positionsFeed = usePositionsFeed({ isConfigured: owner && isConfigured, adminRequired, liveLtp })
  useEffect(() => { if (!userPickedIndex.current) setSelectedIndexRaw(defaultIndex) }, [defaultIndex])
  const [unreadAlerts, setUnreadAlerts] = useState(0)
  const updateAlertPrefs = useCallback((p) => {
    alertPrefsRef.current = p
    setAlertPrefs(p)
    savePrefs(p)
  }, [])
  const dismissToast = useCallback((id) => setToasts(t => t.filter(a => a.id !== id)), [])
  const showAlerts = useCallback((shown) => {
    if (!shown.length) return
    const prefs = alertPrefsRef.current
    setAlertLog(log => {
      const next = [...shown.slice().reverse(), ...log].slice(0, 50)
      saveLog(next)
      return next
    })
    setUnreadAlerts(n => n + shown.length)
    setToasts(t => [...t, ...shown].slice(-4))
    if (prefs.sound) playBeep(shown[0].tone)
    if (prefs.desktop) shown.forEach(desktopNotify)
  }, [])
  const handleAlerts = useCallback((data) => {
    // A chart still showing the last session must not be compared against today's PCR
    const hist = {}
    for (const idx of ['NIFTY', 'SENSEX']) hist[idx] = sessionRef.current.pcr[idx] ? [] : pcrHistoryRef.current[idx]
    // Always evaluate so the baselines stay current, even with alerts turned off
    const fired = evaluateAlerts(alertStateRef.current, data, hist, Date.now())
    const prefs = alertPrefsRef.current
    showAlerts(fired.filter(a => prefs.enabled && prefs[a.type] !== false))
  }, [showAlerts])
  if (import.meta.env.DEV) window.__thetagridTestAlert = showAlerts

  const syncSessionInfo = useCallback(() => {
    const s = sessionRef.current
    setSessionInfo({ straddle: { ...s.straddle }, pcr: { ...s.pcr } })
  }, [])

  const refreshStatus = useCallback(() => {
    fetch(`${API_URL}/status`)
      .then(r => r.json())
      .then(d => { setIsConfigured(d.is_configured); setAdminRequired(!!d.admin_enabled) })
      .catch(console.error)
  }, [])

  useEffect(() => { refreshStatus() }, [refreshStatus])

  const connectWebSocket = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return

    const ws = new WebSocket(wsUrl())

    ws.onopen = () => {
      lastMessageAt.current = Date.now()
      setConnected(true)
      console.log('[ThetaGrid] WebSocket connected')
    }

    ws.onmessage = (event) => {
      lastMessageAt.current = Date.now()
      try {
        const data = JSON.parse(event.data)

        // Fast tick between full snapshots: just prices, merged into the last snapshot
        if (data.type === 'tick') {
          setMarketData(prev => prev && {
            ...prev,
            nifty: data.nifty ? { ...prev.nifty, ...data.nifty } : prev.nifty,
            sensex: data.sensex ? { ...prev.sensex, ...data.sensex } : prev.sensex,
            vix: data.vix ? { ...prev.vix, ...data.vix } : prev.vix,
          })
          if (data.ltp) setLiveLtp(data.ltp)
          return
        }

        setMarketData(data)
        setIsDemo(data.demo_mode || false)

        // First live point of today replaces a chart that was showing the last session
        const nowHM = data.timestamp.substring(0, 5)
        if (nowHM >= CHART_START && nowHM < CHART_END) {
          const s = sessionRef.current
          let changed = false
          for (const idx of ['NIFTY', 'SENSEX']) {
            const snap = data[idx.toLowerCase()]
            if (!snap) continue
            if (s.straddle[idx] && snap._live_premium) {
              s.straddle[idx] = null
              setStraddleHistory(prev => ({ ...prev, [idx]: [] }))
              changed = true
            }
            if (s.pcr[idx] && snap.pcr != null && (snap.pcr_coverage ?? 0) >= 0.9) {
              s.pcr[idx] = null
              setPcrHistory(prev => ({ ...prev, [idx]: [] }))
              changed = true
            }
          }
          if (changed) syncSessionInfo()
        }

        handleAlerts(data)

        // Append straddle history (1 point per minute, live updating last point)
        setStraddleHistory(prev => {
          const updated = { ...prev }
          for (const idx of ['NIFTY', 'SENSEX']) {
            const idxLower = idx.toLowerCase()
            if (data[idxLower]) {
              // Only chart premiums that came from live option ticks
              if (!data[idxLower]._live_premium) continue

              const premium = data[idxLower].straddle_premium
              // Reject obviously glitched values
              const maxSane = idx === 'NIFTY' ? 600 : 1600
              if (!premium || premium <= 0 || premium > maxSane) continue

              const currentHM = data.timestamp.substring(0, 5)
              
              // Only plot during market hours
              if (currentHM < CHART_START || currentHM >= CHART_END) continue

              const newPoint = {
                time: data.timestamp,
                premium: premium,
                vwap: data[idxLower].vwap || premium,
              }
              
              const history = [...(prev[idx] || [])]

              if (history.length > 0) {
                const lastPoint = history[history.length - 1]
                const lastHM = lastPoint.time.substring(0, 5)
                
                if (currentHM === lastHM) {
                  // Same minute, update live
                  history[history.length - 1] = newPoint
                } else {
                  // New minute, append
                  history.push(newPoint)
                }
              } else {
                history.push(newPoint)
              }
              
              // Keep entire day (max ~375 mins)
              updated[idx] = history.slice(-400)
            }
          }
          return updated
        })

        // Live-update today's PCR line (1 point per minute, last point follows the live value)
        setPcrHistory(prev => {
          const currentHM = data.timestamp.substring(0, 5)
          if (currentHM < CHART_START || currentHM >= CHART_END) return prev
          const updated = { ...prev }
          for (const idx of ['NIFTY', 'SENSEX']) {
            const snap = data[idx.toLowerCase()]
            if (!snap || snap.pcr == null || (snap.pcr_coverage ?? 0) < 0.9) continue
            const point = { time: data.timestamp, pcr: snap.pcr, chg_pcr: snap.chg_pcr ?? null }
            const history = [...(prev[idx] || [])]
            if (history.length && history[history.length - 1].time.substring(0, 5) === currentHM) {
              history[history.length - 1] = point
            } else {
              history.push(point)
            }
            updated[idx] = history.slice(-400)
          }
          return updated
        })
      } catch (e) {
        console.error('[ThetaGrid] Parse error:', e)
      }
    }

    ws.onclose = () => {
      setConnected(false)
      console.log('[ThetaGrid] WebSocket disconnected. Reconnecting...')
      clearTimeout(reconnectTimer.current)
      reconnectTimer.current = setTimeout(connectWebSocket, 1500)
    }

    ws.onerror = (err) => {
      console.error('[ThetaGrid] WebSocket error:', err)
      ws.close()
    }

    wsRef.current = ws
  }, [syncSessionInfo, handleAlerts])

  // Fetch option chain data
  const fetchOptionChain = useCallback(async (index) => {
    try {
      const resp = await fetch(`${API_URL}/option-chain/${index}`)
      const data = await resp.json()
      if (data.chain) {
        setOptionChain(prev => ({ ...prev, [index]: data.chain }))
      }
    } catch (e) {
      console.error('[ThetaGrid] Option chain fetch error:', e)
    }
  }, [])

  const fetchPcrHistory = useCallback(async (index) => {
    try {
      const resp = await fetch(`${API_URL}/pcr-history/${index}`)
      const data = await resp.json()
      if (data.history) {
        // Already on today's live data: don't fall back to the last session
        if (data.is_last_session && sessionRef.current.pcr[index] === null) return
        sessionRef.current.pcr[index] = data.is_last_session ? data.session_date : null
        syncSessionInfo()
        setPcrHistory(prev => ({ ...prev, [index]: data.history }))
      }
    } catch (e) {
      console.error('[ThetaGrid] PCR history fetch error:', e)
    }
  }, [syncSessionInfo])

  // Fetch straddle history
  const fetchStraddleHistory = useCallback(async (index) => {
    try {
      const resp = await fetch(`${API_URL}/straddle-history/${index}`)
      const data = await resp.json()
      if (data.history) {
        if (data.is_last_session && sessionRef.current.straddle[index] === null) return
        sessionRef.current.straddle[index] = data.is_last_session ? data.session_date : null
        syncSessionInfo()
        setStraddleHistory(prev => ({ ...prev, [index]: data.history }))
      }
    } catch (e) {
      console.error('[ThetaGrid] Straddle history fetch error:', e)
    }
  }, [syncSessionInfo])

  useEffect(() => {
    connectWebSocket()
    // Fetch initial option chains and history
    fetchOptionChain('NIFTY')
    fetchOptionChain('SENSEX')
    fetchStraddleHistory('NIFTY')
    fetchStraddleHistory('SENSEX')
    fetchPcrHistory('NIFTY')
    fetchPcrHistory('SENSEX')

    // Refresh data every 30s
    const interval = setInterval(() => {
      fetchOptionChain('NIFTY')
      fetchOptionChain('SENSEX')
      fetchStraddleHistory('NIFTY')
      fetchStraddleHistory('SENSEX')
      fetchPcrHistory('NIFTY')
      fetchPcrHistory('SENSEX')
    }, 30000)

    return () => {
      clearInterval(interval)
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current)
      if (wsRef.current) {
        wsRef.current.onclose = null // don't schedule a reconnect after unmount
        wsRef.current.close()
      }
    }
  }, [connectWebSocket, fetchOptionChain, fetchStraddleHistory, fetchPcrHistory])

  // Watchdog: the server sends something every second. If nothing has arrived for a
  // few seconds (phone woke from sleep, network switched), the socket is dead even if
  // the browser still calls it open: drop it and connect a fresh one.
  useEffect(() => {
    const STALE_MS = 5000
    const reconnectIfStale = () => {
      const ws = wsRef.current
      if (!ws || ws.readyState === WebSocket.CONNECTING) return
      if (Date.now() - lastMessageAt.current < STALE_MS) return
      console.log('[ThetaGrid] No data for a while, reconnecting')
      ws.onclose = null
      ws.onerror = null
      ws.onmessage = null
      try { ws.close() } catch { /* already gone */ }
      wsRef.current = null
      setConnected(false)
      clearTimeout(reconnectTimer.current)
      connectWebSocket()
    }
    const id = setInterval(reconnectIfStale, 2000)
    const onVisible = () => { if (document.visibilityState === 'visible') reconnectIfStale() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', reconnectIfStale)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', reconnectIfStale)
    }
  }, [connectWebSocket])

  const idxData = marketData?.[selectedIndex.toLowerCase()]

  return (
    <div className="app">
      <BrokerLoginModal isOpen={showLoginModal} onClose={() => setShowLoginModal(false)} onConnected={refreshStatus} adminRequired={adminRequired} />
      
      <TopBar
        connected={connected}
        isDemo={isDemo}
        onBuild={() => setShowBuilder(true)}
        onAlgo={owner ? () => setShowAlgo(true) : null}
        user={user}
        alertProps={{
          alerts: alertLog,
          unread: unreadAlerts,
          prefs: alertPrefs,
          onPrefsChange: updateAlertPrefs,
          onOpen: () => { setUnreadAlerts(0); setToasts([]) },
          onClear: () => { setAlertLog([]); saveLog([]); setUnreadAlerts(0) },
          owner,
        }}
      />
      <AlertToasts toasts={toasts} onDismiss={dismissToast} />
      <SecurityCodePrompt />
      {showAlgo && (
        <div className="pb-modal-backdrop" onClick={() => setShowAlgo(false)}>
          <div className="pb-modal" onClick={e => e.stopPropagation()}>
            <div className="pb-modal-head">
              <span>Algo</span>
              <button className="pb-x" onClick={() => setShowAlgo(false)} aria-label="Close">×</button>
            </div>
            <div className="al-modal-body"><Suspense fallback={<div className="lazy-wait">Loading…</div>}><AlgoPanel /></Suspense></div>
          </div>
        </div>
      )}
      {showBuilder && (
        <div className="pb-modal-backdrop" onClick={() => setShowBuilder(false)}>
          <div className="pb-modal" onClick={e => e.stopPropagation()}>
            <div className="pb-modal-head">
              <span>Position Builder</span>
              <button className="pb-x" onClick={() => setShowBuilder(false)} aria-label="Close">×</button>
            </div>
            <Suspense fallback={<div className="lazy-wait">Loading…</div>}><PositionBuilder defaultIndex={defaultIndex} isConfigured={isConfigured} adminRequired={adminRequired} onLoginClick={() => setShowLoginModal(true)} /></Suspense>
          </div>
        </div>
      )}

      <main className="dashboard">

        {/* Desktop View - Always visible on desktop */}
        <div className="desktop-view">
          {/* ── ROW 1: Spot Cards strip ── */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: '6px', flexShrink: 0 }}>
            <SpotCard label="NIFTY 50" value={marketData?.nifty?.spot} change={marketData?.nifty?.change} pointsChange={marketData?.nifty?.points_change} delay={1} />
            <SpotCard label="SENSEX" value={marketData?.sensex?.spot} change={marketData?.sensex?.change} pointsChange={marketData?.sensex?.points_change} delay={2} />
            <SpotCard label="INDIA VIX" value={marketData?.vix?.value} change={marketData?.vix?.change} pointsChange={marketData?.vix?.points_change} suffix="" delay={3} />
            <SpotCard label={marketData?.gift_nifty?.stale ? "GIFT NIFTY (stale)" : "GIFT NIFTY"} value={marketData?.gift_nifty?.value} change={marketData?.gift_nifty?.change} pointsChange={marketData?.gift_nifty?.points_change} delay={4} />
            <SpotCard label="DTE" niftyDte={marketData?.nifty?.dte} sensexDte={marketData?.sensex?.dte} isDte delay={5} />
          </div>

          {/* ── ROW 2: Key Levels thin strip ── */}
          <div className="card fade-in" style={{ flexShrink: 0, padding: '4px 10px' }}>
            <KeyLevels niftyData={marketData?.nifty} sensexData={marketData?.sensex} />
          </div>
          <div className="card fade-in" style={{ flexShrink: 0, padding: '4px 10px' }}>
            <TrendStrip />
          </div>

          {/* ── ROW 3: Main 3-column grid (fills remaining height) ── */}
          <div style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr 1fr',
            gap: '6px',
            flex: 1,
            minHeight: 0
          }}>

            {/* Col 1: NIFTY Straddle + SENSEX Straddle stacked */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minHeight: 0 }}>
              <div className="card fade-in" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div className="card-header" style={{ marginBottom: '2px', flexShrink: 0 }}>
                  <span className="card-title">NIFTY Straddle Premium<SessionTag date={sessionInfo.straddle.NIFTY} /></span>
                  <span style={{ fontSize: '13px', fontWeight: 700, fontFamily: 'var(--font-mono)', color: '#2563eb' }}>
                    {marketData?.nifty?.straddle_premium ? Math.round(marketData.nifty.straddle_premium) : '—'}
                  </span>
                </div>
                <div style={{ flex: 1, minHeight: 0 }}>
                  <StraddleChart
                    data={straddleHistory['NIFTY']}
                    currentPremium={marketData?.nifty?.straddle_premium}
                    index="NIFTY"
                  />
                </div>
              </div>

              <div className="card fade-in" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div className="card-header" style={{ marginBottom: '2px', flexShrink: 0 }}>
                  <span className="card-title">SENSEX Straddle Premium<SessionTag date={sessionInfo.straddle.SENSEX} /></span>
                  <span style={{ fontSize: '13px', fontWeight: 700, fontFamily: 'var(--font-mono)', color: '#2563eb' }}>
                    {marketData?.sensex?.straddle_premium ? Math.round(marketData.sensex.straddle_premium) : '—'}
                  </span>
                </div>
                <div style={{ flex: 1, minHeight: 0 }}>
                  <StraddleChart
                    data={straddleHistory['SENSEX']}
                    currentPremium={marketData?.sensex?.straddle_premium}
                    index="SENSEX"
                  />
                </div>
              </div>

              <div className="card fade-in" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div className="card-header" style={{ marginBottom: '2px', flexShrink: 0 }}>
                  <span className="card-title">{sessionInfo.pcr.NIFTY || sessionInfo.pcr.SENSEX ? 'PCR (OI)' : 'PCR (OI) — Today'}<SessionTag date={sessionInfo.pcr.NIFTY || sessionInfo.pcr.SENSEX} /></span>
                  <PCRHeader history={pcrHistory} marketData={marketData} />
                </div>
                <div style={{ flex: 1, minHeight: 0 }}>
                  <PCRChart history={pcrHistory} />
                </div>
              </div>
            </div>

            {/* Col 2: OI Buildup (top) + OI Heatmap (bottom) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minHeight: 0 }}>

              {/* OI Buildup — 50% */}
              <div className="card fade-in" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
                <div className="card-header" style={{ marginBottom: '4px', flexShrink: 0 }}>
                  <span className="card-title">OI Buildup</span>
                  <div className="tab-switcher">
                    <button className={`tab-btn ${selectedIndex === 'NIFTY' ? 'active' : ''}`} onClick={() => setSelectedIndex('NIFTY')}>NIFTY</button>
                    <button className={`tab-btn ${selectedIndex === 'SENSEX' ? 'active' : ''}`} onClick={() => setSelectedIndex('SENSEX')}>SENSEX</button>
                  </div>
                </div>
                <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                  <OIBuildupPanel index={selectedIndex} />
                </div>
              </div>

              {/* OI Heatmap — 50% */}
              <div className="card fade-in" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
                <div className="card-header" style={{ marginBottom: '2px', flexShrink: 0 }}>
                  <span className="card-title">OI Heatmap</span>
                  <div className="tab-switcher">
                    <button className={`tab-btn ${selectedIndex === 'NIFTY' ? 'active' : ''}`} onClick={() => setSelectedIndex('NIFTY')}>NIFTY</button>
                    <button className={`tab-btn ${selectedIndex === 'SENSEX' ? 'active' : ''}`} onClick={() => setSelectedIndex('SENSEX')}>SENSEX</button>
                  </div>
                </div>
                <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
                  <OIHeatmap
                    chain={optionChain[selectedIndex]}
                    atmStrike={idxData?.atm_strike}
                  />
                </div>
              </div>

            </div>

            {/* Col 3: Positions Panel */}
            <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
              {!owner ? <MemberPanel user={user} chain={optionChain[selectedIndex]} atmStrike={idxData?.atm_strike} index={selectedIndex} onSelectIndex={setSelectedIndex} /> : <Positions 
                isConfigured={isConfigured} 
                onLoginClick={() => setShowLoginModal(true)} 
                onLoggedOut={refreshStatus}
                adminRequired={adminRequired}
                feed={positionsFeed}
                spots={{ NIFTY: marketData?.nifty?.spot, SENSEX: marketData?.sensex?.spot }}
              />}
            </div>

          </div>
        </div>

        {/* Mobile: one screen per tab */}
        <div className="mobile-view">
          <MobileDashboard
            page={mobileView}
            eventsPanel={<EventsPanel />}
            algo={mobileView === 'algo' ? <Suspense fallback={<div className="lazy-wait">Loading…</div>}><AlgoPanel /></Suspense> : null}
            builder={mobileView === 'build' ? <Suspense fallback={<div className="lazy-wait">Loading…</div>}><PositionBuilder defaultIndex={defaultIndex} isConfigured={isConfigured} adminRequired={adminRequired} onLoginClick={() => setShowLoginModal(true)} /></Suspense> : null}
            marketData={marketData}
            straddleHistory={straddleHistory}
            pcrHistory={pcrHistory}
            optionChain={optionChain}
            selectedIndex={selectedIndex}
            onSelectIndex={setSelectedIndex}
            sessionInfo={sessionInfo}
            positionsProps={{
              isConfigured,
              onLoginClick: () => setShowLoginModal(true),
              onLoggedOut: refreshStatus,
              adminRequired,
              feed: positionsFeed,
              spots: { NIFTY: marketData?.nifty?.spot, SENSEX: marketData?.sensex?.spot },
              member: owner ? null : <MemberPanel user={user} chain={optionChain[selectedIndex]} atmStrike={idxData?.atm_strike} index={selectedIndex} onSelectIndex={setSelectedIndex} />,
            }}
          />
        </div>

        <nav className="mobile-nav">
          {MOBILE_NAV.filter(item => owner || item.id !== 'algo').map(item => (
            <button
              key={item.id}
              className={`mobile-nav-btn ${mobileView === item.id ? 'active' : ''}`}
              onClick={() => setMobileView(item.id)}
            >
              <svg className="mobile-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                {item.icon}
              </svg>
              <span className="mobile-nav-label">{item.label}</span>
            </button>
          ))}
        </nav>

      </main>
    </div>
  )
}

export default App
