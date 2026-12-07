import { useState, useEffect, useCallback, memo } from 'react'
import { API_URL } from '../api'

// Short tags for the four OI/price combinations, written from the option seller's side
const KIND = {
  'Short Buildup':  { tag: 'WRITE', label: 'Writers adding',   color: '#0f172a', bg: '#e2e8f0' },
  'Short Covering': { tag: 'COVER', label: 'Writers covering', color: '#b45309', bg: '#fef3c7' },
  'Long Buildup':   { tag: 'BUY',   label: 'Buyers adding',    color: '#7c3aed', bg: '#ede9fe' },
  'Long Unwinding': { tag: 'EXIT',  label: 'Buyers exiting',   color: '#64748b', bg: '#f1f5f9' },
  'Neutral':        { tag: '—',     label: 'No clear signal',  color: '#94a3b8', bg: '#f8fafc' },
}

const SIDE = {
  call: { title: 'Call writers', role: 'Resistance above', accent: '#dc2626', tint: '#fcfcfd', border: '#e7e9ee' },
  put:  { title: 'Put writers',  role: 'Support below',    accent: '#16a34a', tint: '#fcfcfd', border: '#e7e9ee' },
}

const formatOI = (oi, sign = true) => {
  if (!oi) return '0'
  const abs = Math.abs(oi)
  const prefix = sign && oi > 0 ? '+' : oi < 0 ? '-' : ''
  if (abs >= 1e7) return `${prefix}${(abs / 1e7).toFixed(2)}Cr`
  if (abs >= 1e5) return `${prefix}${(abs / 1e5).toFixed(1)}L`
  if (abs >= 1e3) return `${prefix}${(abs / 1e3).toFixed(0)}K`
  return `${prefix}${abs}`
}

// One-line plain reading of what writers are doing, for a seller
function sellerRead(d) {
  const cw = d.call_writing || 0
  const pw = d.put_writing || 0
  if (cw < 0 && pw < 0) return { tone: 'risk', text: 'Writers covering on both sides: a bigger move is likely, short straddles are at risk.' }
  if (cw < 0) return { tone: 'bull', text: 'Call writers are covering: resistance is weakening, CE sellers be careful.' }
  if (pw < 0) return { tone: 'bear', text: 'Put writers are covering: support is weakening, PE sellers be careful.' }
  if (cw === 0 && pw === 0) return { tone: 'neutral', text: 'No meaningful writing yet today.' }
  const ratio = Math.max(cw, pw) / Math.max(Math.min(cw, pw), 1)
  if (ratio < 1.5) return { tone: 'neutral', text: 'Both sides are writing evenly: range-bound, premium decay favours sellers.' }
  return pw > cw
    ? { tone: 'bull', text: 'Put writing is stronger: support building below, puts are being sold with confidence.' }
    : { tone: 'bear', text: 'Call writing is stronger: resistance building above, calls are being sold with confidence.' }
}

const TONE_STYLE = {
  bull: { color: '#047857', bg: '#ecfdf5', border: '#a7f3d0' },
  bear: { color: '#b91c1c', bg: '#fef2f2', border: '#fecaca' },
  risk: { color: '#b45309', bg: '#fffbeb', border: '#fde68a' },
  neutral: { color: '#475569', bg: '#f8fafc', border: '#e2e8f0' },
}

function FlowBar({ flow }) {
  const parts = ['Short Buildup', 'Short Covering', 'Long Buildup', 'Long Unwinding'].map(k => [k, flow?.[k] || 0])
  const total = parts.reduce((s, [, v]) => s + v, 0)
  if (!total) return <div style={{ height: '6px', borderRadius: '3px', background: '#f1f5f9' }} />
  return (
    <div style={{ display: 'flex', height: '6px', borderRadius: '3px', overflow: 'hidden', background: '#f1f5f9' }}>
      {parts.map(([k, v]) => v > 0 && (
        <div key={k} title={`${KIND[k].label}: ${formatOI(v, false)}`} style={{ width: `${(v / total) * 100}%`, background: KIND[k].color === '#0f172a' ? '#334155' : KIND[k].color }} />
      ))}
    </div>
  )
}

function SideCard({ side, d }) {
  const s = SIDE[side]
  const flow = d[`${side}_flow`] || {}
  const net = d[`${side}_writing`] || 0
  const movers = d[`top_${side}_movers`] || []
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', padding: '8px 9px', borderRadius: '8px', background: s.tint, border: `1px solid ${s.border}`, borderTop: `2px solid ${s.accent}`, minWidth: 0, minHeight: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '4px' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: '10px', fontWeight: 800, color: s.accent, textTransform: 'uppercase', letterSpacing: '0.5px', whiteSpace: 'nowrap' }}>{s.title}</div>
          <div style={{ fontSize: '9px', color: '#64748b' }}>{s.role}</div>
        </div>
        <div style={{ textAlign: 'right' }} title="OI added by writers minus OI they bought back, since the open">
          <div style={{ fontSize: '13px', fontWeight: 800, fontFamily: 'var(--font-mono)', color: net > 0 ? '#0f172a' : net < 0 ? '#b45309' : '#94a3b8' }}>{formatOI(net)}</div>
          <div style={{ fontSize: '8px', color: '#94a3b8', fontWeight: 600, textTransform: 'uppercase' }}>net writing</div>
        </div>
      </div>

      <FlowBar flow={flow} />
      <div style={{ display: 'flex', flexWrap: 'wrap', columnGap: '8px', fontSize: '10px', color: '#475569' }}>
        <span title="Writers adding (short buildup)">Written <b style={{ fontFamily: 'var(--font-mono)', color: '#0f172a' }}>{formatOI(flow['Short Buildup'] || 0, false)}</b></span>
        <span title="Writers buying back (short covering)">Covered <b style={{ fontFamily: 'var(--font-mono)', color: '#b45309' }}>{formatOI(flow['Short Covering'] || 0, false)}</b></span>
      </div>

      <div style={{ borderTop: `1px dashed ${s.border}`, paddingTop: '4px', overflow: 'auto', minHeight: 0 }}>
        {movers.length === 0
          ? <div style={{ fontSize: '10px', color: '#94a3b8' }}>No OI change yet</div>
          : movers.map(m => {
            const k = KIND[m.buildup] || KIND.Neutral
            const isAtm = m.strike === d.atm_strike
            return (
              <div key={m.strike} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto auto', alignItems: 'center', gap: '4px', padding: '2px 0' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '11px', color: '#1e293b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'clip' }}>
                  {m.strike.toLocaleString('en-IN')}{isAtm && <span style={{ fontSize: '7px', color: '#2563eb', marginLeft: '2px', verticalAlign: 'top' }}>ATM</span>}
                </span>
                <span title={k.label} style={{ fontSize: '8px', fontWeight: 800, color: k.color, background: k.bg, padding: '1px 4px', borderRadius: '3px', letterSpacing: '0.3px' }}>{k.tag}</span>
                <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '11px', textAlign: 'right', minWidth: '38px', whiteSpace: 'nowrap', color: m.oi_change > 0 ? '#0f172a' : '#b45309' }}>{formatOI(m.oi_change)}</span>
              </div>
            )
          })}
      </div>
    </div>
  )
}

const OIBuildupPanel = memo(function OIBuildupPanel({ index }) {
  const [data, setData] = useState(null)

  const fetchData = useCallback(async () => {
    try {
      const resp = await fetch(`${API_URL}/buildup/${index}`)
      setData(await resp.json())
    } catch (e) {
      console.error('[ThetaGrid] Buildup fetch error:', e)
    }
  }, [index])

  useEffect(() => {
    fetchData()
    const interval = setInterval(fetchData, 30000)
    return () => clearInterval(interval)
  }, [fetchData])

  if (!data) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#94a3b8', fontSize: '12px' }}>Loading...</div>
  )
  if (!data.has_baseline) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#94a3b8', fontSize: '12px', textAlign: 'center', padding: '12px' }}>
      Waiting for the first market tick to set today's OI baseline
    </div>
  )

  const bull = Math.round((data.bull_share ?? 0.5) * 100)
  const read = sellerRead(data)
  const rs = TONE_STYLE[read.tone]
  const sentColor = data.sentiment === 'Bullish' ? '#16a34a' : data.sentiment === 'Bearish' ? '#dc2626' : '#64748b'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', height: '100%', fontSize: '12px', overflow: 'hidden' }}>
      {/* Bias: OI-weighted bull vs bear flow since the open */}
      <div style={{ flexShrink: 0 }} title="Share of today's OI change that is bullish vs bearish (weighted by size)">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '3px' }}>
          <span style={{ fontSize: '11px', fontWeight: 800, color: sentColor, letterSpacing: '0.4px' }}>
            {data.sentiment === 'Bullish' ? '▲ BULLISH' : data.sentiment === 'Bearish' ? '▼ BEARISH' : '→ NEUTRAL'}
          </span>
          <span style={{ fontSize: '10px', fontFamily: 'var(--font-mono)', color: '#64748b' }}>
            <span style={{ color: '#16a34a', fontWeight: 700 }}>{bull}%</span> bull · <span style={{ color: '#dc2626', fontWeight: 700 }}>{100 - bull}%</span> bear
          </span>
        </div>
        <div style={{ display: 'flex', height: '5px', borderRadius: '3px', overflow: 'hidden' }}>
          <div style={{ width: `${bull}%`, background: '#16a34a' }} />
          <div style={{ flex: 1, background: '#dc2626' }} />
        </div>
      </div>

      <div style={{ flexShrink: 0, fontSize: '10.5px', lineHeight: 1.35, color: rs.color, background: rs.bg, border: `1px solid ${rs.border}`, borderRadius: '5px', padding: '4px 7px' }}>
        {read.text}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px', flex: 1, minHeight: 0 }}>
        <SideCard side="call" d={data} />
        <SideCard side="put" d={data} />
      </div>
    </div>
  )
})

export default OIBuildupPanel
