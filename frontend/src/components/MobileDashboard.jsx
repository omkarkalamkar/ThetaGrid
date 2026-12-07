import { useEffect } from 'react'
import StraddleChart from './StraddleChart'
import PCRChart, { PCRHeader } from './PCRChart'
import OIBuildupPanel from './OIBuildupPanel'
import OIHeatmap from './OIHeatmap'
import Positions from './Positions'
import SessionTag from './SessionTag'

// ── Formatting ──
const num = (v, d = 0) => (v == null || Number.isNaN(v) ? '—' : Number(v).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }))
const pct = (v) => (v == null ? '' : `${v > 0 ? '+' : ''}${Number(v).toFixed(2)}%`)
const upDown = (v) => (v > 0 ? '#059669' : v < 0 ? '#dc2626' : '#64748b')

// One compact ticker cell: label, value, % change
function Tick({ label, value, change, digits = 2 }) {
  return (
    <div className="m-tick">
      <div className="m-tick-label">{label}</div>
      <div className="m-tick-value">{num(value, digits)}</div>
      <div className="m-tick-change" style={{ color: upDown(change) }}>{pct(change) || '—'}</div>
    </div>
  )
}

function Section({ id, title, right, children, className = '' }) {
  return (
    <section id={id} className={`m-section ${className}`}>
      {(title || right) && (
        <div className="m-section-head">
          <span className="m-section-title">{title}</span>
          {right}
        </div>
      )}
      {children}
    </section>
  )
}

function IndexSwitch({ value, onChange }) {
  return (
    <div className="m-switch">
      {['NIFTY', 'SENSEX'].map(i => (
        <button key={i} className={value === i ? 'active' : ''} onClick={() => onChange(i)}>{i}</button>
      ))}
    </div>
  )
}

const dteColor = (d) => (d == null ? '#94a3b8' : d > 3 ? '#059669' : d > 1 ? '#d97706' : '#dc2626')

// Every key level for both indices in one table: metric rows, index columns
function LevelsTable({ n, s }) {
  const straddle = (d) => {
    if (!d?.straddle_premium) return { v: '—' }
    const above = d.vwap && d.straddle_premium > d.vwap
    return {
      v: <>{num(d.straddle_premium, 1)}{d.vwap ? <span style={{ fontSize: '9px', marginLeft: '3px', color: above ? '#dc2626' : '#059669' }}>{above ? '▲' : '▼'}</span> : null}</>,
      title: d.vwap ? `Day Avg ${num(d.vwap, 1)}` : undefined,
    }
  }
  const range = (d) => (d?.expected_range ? `${num(d.expected_range[0])}–${num(d.expected_range[1])}` : '—')
  const pcrColor = (v) => (v == null ? undefined : v > 1.2 ? '#059669' : v < 0.8 ? '#dc2626' : undefined)

  const rows = [
    ['Expiry', (d) => ({ v: d?.dte == null ? '—' : d.dte === 0 ? 'Today' : `${d.dte}d`, c: dteColor(d?.dte) })],
    ['ATM', (d) => ({ v: num(d?.atm_strike) })],
    ['Straddle', straddle],
    ['ATM IV', (d) => ({ v: d?.atm_iv != null ? `${d.atm_iv}%` : '—', })],
    ['Exp. Move', (d) => ({ v: d?.expected_move != null ? `±${num(d.expected_move)}` : '—' })],
    ['Range', (d) => ({ v: range(d), c: '#4b5563' })],
    ['PCR', (d) => ({ v: d?.pcr != null ? Number(d.pcr).toFixed(2) : '—', c: pcrColor(d?.pcr) })],
    ['Max Pain', (d) => ({ v: num(d?.max_pain) })],
    ['Support', (d) => ({ v: num(d?.oi_support?.strike), c: '#059669' })],
    ['Resistance', (d) => ({ v: num(d?.oi_resistance?.strike), c: '#dc2626' })],
  ]

  return (
    <table className="m-levels">
      <thead>
        <tr><th></th><th>NIFTY</th><th>SENSEX</th></tr>
      </thead>
      <tbody>
        {rows.map(([label, f]) => {
          const a = f(n)
          const b = f(s)
          return (
            <tr key={label}>
              <td>{label}</td>
              <td style={{ color: a.c }} title={a.title}>{a.v}</td>
              <td style={{ color: b.c }} title={b.title}>{b.v}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

const MOBILE_SECTIONS = ['m-home', 'm-levels', 'm-charts', 'm-buildup', 'm-chain']

export default function MobileDashboard({
  marketData, straddleHistory, pcrHistory, optionChain, selectedIndex, onSelectIndex,
  sessionInfo, positionsProps, onActiveSection, scrollRootRef,
}) {
  const n = marketData?.nifty
  const s = marketData?.sensex
  const idx = selectedIndex
  const idxData = marketData?.[idx.toLowerCase()]

  // Report which section is in view so the bottom nav can highlight it
  useEffect(() => {
    const root = scrollRootRef?.current
    if (!root) return
    const io = new IntersectionObserver((entries) => {
      const visible = entries.filter(e => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
      if (visible[0]) onActiveSection(visible[0].target.id)
    }, { root, rootMargin: '0px 0px -65% 0px', threshold: 0 })
    MOBILE_SECTIONS.forEach(id => { const el = document.getElementById(id); if (el) io.observe(el) })
    return () => io.disconnect()
  }, [scrollRootRef, onActiveSection])

  return (
    <div className="m-dash">
      {/* Market strip */}
      <section id="m-home" className="m-section m-ticks">
        <Tick label="NIFTY" value={n?.spot} change={n?.change} />
        <Tick label="SENSEX" value={s?.spot} change={s?.change} />
        <Tick label="VIX" value={marketData?.vix?.value} change={marketData?.vix?.change} />
        <Tick label={marketData?.gift_nifty?.stale ? 'GIFT (old)' : 'GIFT'} value={marketData?.gift_nifty?.value} change={marketData?.gift_nifty?.change} />
      </section>

      <div className="m-positions">
        <Positions {...positionsProps} />
      </div>

      <Section id="m-levels" title="Key Levels">
        <LevelsTable n={n} s={s} />
      </Section>

      <Section
        id="m-charts"
        title={<>{idx} Straddle<SessionTag date={sessionInfo.straddle[idx]} /></>}
        right={<IndexSwitch value={idx} onChange={onSelectIndex} />}
      >
        <div style={{ height: '210px' }}>
          <StraddleChart data={straddleHistory[idx]} index={idx} watermark={false} />
        </div>
      </Section>

      <Section
        title={<>PCR (OI)<SessionTag date={sessionInfo.pcr.NIFTY || sessionInfo.pcr.SENSEX} /></>}
        right={<PCRHeader history={pcrHistory} marketData={marketData} />}
      >
        <div style={{ height: '190px' }}>
          <PCRChart history={pcrHistory} />
        </div>
      </Section>

      <Section id="m-buildup" title={`${idx} OI Buildup`} right={<IndexSwitch value={idx} onChange={onSelectIndex} />}>
        <OIBuildupPanel index={idx} />
      </Section>

      <Section id="m-chain" title={`${idx} OI Heatmap`} right={<IndexSwitch value={idx} onChange={onSelectIndex} />}>
        <div style={{ height: '420px' }}>
          <OIHeatmap chain={optionChain[idx]} atmStrike={idxData?.atm_strike} />
        </div>
      </Section>
    </div>
  )
}
