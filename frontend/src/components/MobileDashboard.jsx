import { useState } from 'react'
import TrendCard from './TrendCard'
import StraddleChart from './StraddleChart'
import PCRChart, { PCRHeader } from './PCRChart'
import OIBuildupPanel from './OIBuildupPanel'
import OIHeatmap from './OIHeatmap'
import Positions from './Positions'
import SessionTag from './SessionTag'
import Flash from './Flash'

// ── Formatting ──
const num = (v, d = 0) => (v == null || Number.isNaN(v) ? '—' : Number(v).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }))
const pct = (v) => (v == null ? '' : `${v > 0 ? '+' : ''}${Number(v).toFixed(2)}%`)
const upDown = (v) => (v > 0 ? '#059669' : v < 0 ? '#dc2626' : '#64748b')

// One compact ticker cell: label, value, % change
function Tick({ label, value, change, digits = 2 }) {
  return (
    <div className="m-tick">
      <div className="m-tick-label">{label}</div>
      <Flash as="div" value={value} className="m-tick-value">{num(value, digits)}</Flash>
      <div className="m-tick-change" style={{ color: upDown(change) }}>{pct(change) || '—'}</div>
    </div>
  )
}

function Section({ title, right, children, className = '' }) {
  return (
    <section className={`m-section ${className}`}>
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

// Tap a chart to see it full screen (rotate the phone for a wider view)
function Zoomable({ title, children }) {
  const [big, setBig] = useState(false)
  return (
    <>
      <div className="m-zoomable" onClick={() => setBig(true)}>
        {children}
        <span className="m-zoom-hint" aria-hidden>⤢</span>
      </div>
      {big && (
        <div className="m-zoom">
          <div className="m-zoom-head">
            <span>{title}</span>
            <button onClick={() => setBig(false)} aria-label="Close">×</button>
          </div>
          <div className="m-zoom-body">{children}</div>
        </div>
      )}
    </>
  )
}

function Page({ children }) {
  return <div className="m-page">{children}</div>
}

/**
 * Mobile app: one screen per tab, no page scrolling. Charts stretch to fill the
 * space that is left; long lists scroll inside their own card.
 */
export default function MobileDashboard({
  page, marketData, straddleHistory, pcrHistory, optionChain, selectedIndex, onSelectIndex,
  sessionInfo, positionsProps, eventsPanel, builder, algo,
}) {
  const n = marketData?.nifty
  const s = marketData?.sensex
  const idx = selectedIndex
  const idxData = marketData?.[idx.toLowerCase()]

  if (page === 'levels') return (
    <Page>
      <Section title={`${idx} Trend · RSI / EMA / Supertrend`} right={<IndexSwitch value={idx} onChange={onSelectIndex} />}>
        <TrendCard index={idx} />
      </Section>
      <Section title="Key Levels">
        <LevelsTable n={n} s={s} />
      </Section>
      <Section
        className="m-fill"
        title={<>PCR (OI)<SessionTag date={sessionInfo.pcr.NIFTY || sessionInfo.pcr.SENSEX} /></>}
        right={<PCRHeader history={pcrHistory} marketData={marketData} />}
      >
        <div className="m-fill-body">
          <Zoomable title="PCR (OI) · NIFTY & SENSEX"><PCRChart history={pcrHistory} /></Zoomable>
        </div>
      </Section>
    </Page>
  )

  if (page === 'charts') {
    const prem = idxData?.straddle_premium
    const above = prem && idxData?.vwap && prem > idxData.vwap
    return (
      <Page>
        <div className="m-page-switch"><IndexSwitch value={idx} onChange={onSelectIndex} /></div>
        <Section
          className="m-fill"
          title={<>{idx} Straddle<SessionTag date={sessionInfo.straddle[idx]} /></>}
          right={
            <span className="m-big-num">
              {prem ? num(prem, 1) : '—'}
              {idxData?.vwap ? <span className="m-vwap" style={{ color: above ? '#dc2626' : '#059669' }}>{above ? '▲' : '▼'} VWAP {num(idxData.vwap, 1)}</span> : null}
            </span>
          }
        >
          <div className="m-fill-body">
            <Zoomable title={`${idx} Straddle`}><StraddleChart data={straddleHistory[idx]} index={idx} watermark={false} /></Zoomable>
          </div>
        </Section>
        <Section
          className="m-fill m-fill-lg"
          title={<>{idx} PCR (OI)<SessionTag date={sessionInfo.pcr[idx]} /></>}
          right={<span className="m-big-num">{idxData?.pcr != null ? Number(idxData.pcr).toFixed(2) : '—'}</span>}
        >
          <div className="m-fill-body">
            <Zoomable title={`${idx} PCR (OI)`}><PCRChart history={pcrHistory} only={idx} /></Zoomable>
          </div>
        </Section>
      </Page>
    )
  }

  if (page === 'oi') return (
    <Page>
      <div className="m-page-switch"><IndexSwitch value={idx} onChange={onSelectIndex} /></div>
      <Section className="m-fill m-fill-lg" title="OI Buildup · since open">
        <div className="m-fill-body"><OIBuildupPanel index={idx} /></div>
      </Section>
      <Section className="m-fill" title="OI by strike">
        <div className="m-fill-body"><OIHeatmap chain={optionChain[idx]} atmStrike={idxData?.atm_strike} /></div>
      </Section>
    </Page>
  )

  if (page === 'build') return (
    <Page>
      <section className="m-section m-fill pb-page">{builder}</section>
    </Page>
  )

  if (page === 'algo') return (
    <Page>
      <section className="m-section m-fill m-scroll">{algo}</section>
    </Page>
  )

  if (page === 'events') return (
    <Page>
      <Section className="m-fill m-scroll" title="Next 7 days">
        {eventsPanel}
      </Section>
    </Page>
  )

  // Home
  return (
    <Page>
      <section className="m-section m-ticks">
        <Tick label="NIFTY" value={n?.spot} change={n?.change} />
        <Tick label="SENSEX" value={s?.spot} change={s?.change} />
        <Tick label="VIX" value={marketData?.vix?.value} change={marketData?.vix?.change} />
        <Tick label={marketData?.gift_nifty?.stale ? 'GIFT (old)' : 'GIFT'} value={marketData?.gift_nifty?.value} change={marketData?.gift_nifty?.change} />
      </section>
      <div className="m-positions m-fill m-scroll">
        <Positions {...positionsProps} />
      </div>
    </Page>
  )
}
