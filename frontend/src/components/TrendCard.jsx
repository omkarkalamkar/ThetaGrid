import { useEffect, useState } from 'react'
import { Chart } from 'react-chartjs-2'
import { Chart as ChartJS, LineElement, PointElement, BarElement, LineController, BarController, LinearScale, CategoryScale, Tooltip, Filler } from 'chart.js'
import { API_URL } from '../api'

ChartJS.register(LineElement, PointElement, BarElement, LineController, BarController, LinearScale, CategoryScale, Tooltip, Filler)

const REGIME = {
  up: { label: 'UPTREND', color: '#047857', bg: '#ecfdf5', icon: '▲' },
  down: { label: 'DOWNTREND', color: '#b91c1c', bg: '#fef2f2', icon: '▼' },
  range: { label: 'RANGE', color: '#1d4ed8', bg: '#eff6ff', icon: '↔' },
}
const n0 = v => (v == null ? '—' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: 0 }))

export function useTrend(index, series = false) {
  const [data, setData] = useState(null)
  useEffect(() => {
    let live = true
    setData(null)
    const load = () => fetch(`${API_URL}/trend/${index}${series ? '?series=true' : ''}`)
      .then(r => r.json()).then(d => live && setData(d)).catch(() => {})
    load()
    // the chart's forming candle moves every second from the live feed; this brings closed bars and indicators
    const id = setInterval(load, series ? 15000 : 30000)
    return () => { live = false; clearInterval(id) }
  }, [index, series])
  return data
}

function Badge({ regime, small }) {
  const r = REGIME[regime]
  if (!r) return <span className="tr-badge" style={{ color: '#64748b', background: '#f1f5f9' }}>…</span>
  return <span className={`tr-badge${small ? ' sm' : ''}`} style={{ color: r.color, background: r.bg }}>{r.icon} {r.label}</span>
}

function TfLine({ name, t }) {
  if (!t) return <span className="tr-tf"><b>{name}</b> waiting</span>
  const st = t.st_dir === 1 ? '▲' : t.st_dir === -1 ? '▼' : ''
  const rsiCol = t.rsi >= 70 ? '#b91c1c' : t.rsi <= 30 ? '#b91c1c' : '#0f172a'
  return (
    <span className="tr-tf" title={`Supertrend (10,3) ${n0(t.st)} · EMA 20 ${n0(t.ema20)} · EMA 50 ${n0(t.ema50)} · RSI 14 ${t.rsi}`}>
      <b>{name}</b>
      <span>RSI <b style={{ color: rsiCol }}>{t.rsi ?? '—'}</b></span>
      <span>ST <b style={{ color: t.st_dir === 1 ? '#047857' : '#b91c1c' }}>{st} {n0(t.st)}</b></span>
      <span>EMA20 <b>{n0(t.ema20)}</b></span>
    </span>
  )
}

/** Desktop strip: both indices in one line */
export function TrendStrip() {
  const n = useTrend('NIFTY')
  const s = useTrend('SENSEX')
  return (
    <div className="tr-strip">
      {[['NIFTY', n], ['SENSEX', s]].map(([name, d]) => (
        <div key={name} className="tr-strip-item" title={d?.text}>
          <span className="tr-name">{name}</span>
          <Badge regime={d?.regime} small />
          <TfLine name="15m" t={d?.timeframes?.['15m']} />
          <TfLine name="5m" t={d?.timeframes?.['5m']} />
        </div>
      ))}
    </div>
  )
}

const DAY = d => new Date(d.slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })

/** Candles with EMA 20 and Supertrend. 5m: today only; 15m: the last 3 sessions. */
// Start of the bar (IST, aligned to 09:15) that contains now, as 'YYYY-MM-DDTHH:MM:00'; null outside 09:15-15:30
function currentBar(minutes) {
  const ist = new Date(Date.now() + 5.5 * 3600e3)
  const m = ist.getUTCHours() * 60 + ist.getUTCMinutes()
  const day = ist.getUTCDay()
  if (day === 0 || day === 6 || m < 555 || m >= 930) return null
  const start = Math.floor((m - 555) / minutes) * minutes + 555
  return `${ist.toISOString().slice(0, 10)}T${String(Math.floor(start / 60)).padStart(2, '0')}:${String(start % 60).padStart(2, '0')}:00`
}

function TrendChart({ tf, spot }) {
  if (!tf?.series?.length) return <div className="tr-chart tr-empty">Waiting for candles</div>
  const { series, live, name } = tf
  let bars = series.map(b => ({ ...b }))
  if (live && live.t.slice(0, 16) > bars[bars.length - 1].t.slice(0, 16)) bars.push({ ...live, ema20: null, st: null, st_dir: null, live: true })
  // Move the forming candle with every live tick, and open the next one on time
  const cur = spot ? currentBar(name === '5m' ? 5 : 15) : null
  if (cur) {
    const last = bars[bars.length - 1]
    if (last.t.slice(0, 16) === cur.slice(0, 16)) {
      bars[bars.length - 1] = { ...last, h: Math.max(last.h, spot), l: Math.min(last.l, spot), c: spot, live: true }
    } else if (cur > last.t) {
      bars.push({ t: cur, o: last.c, h: Math.max(last.c, spot), l: Math.min(last.c, spot), c: spot, ema20: null, st: null, st_dir: null, live: true })
    }
  }
  const days = [...new Set(bars.map(b => b.t.slice(0, 10)))]
  const keep = name === '5m' ? days.slice(-1) : days.slice(-3)
  bars = bars.filter(b => keep.includes(b.t.slice(0, 10)))

  const labels = bars.map((b, i) => (i === 0 || b.t.slice(0, 10) !== bars[i - 1].t.slice(0, 10) ? `${DAY(b.t)} ${b.t.slice(11, 16)}` : b.t.slice(11, 16)))
  const up = bars.map(b => b.c >= b.o)
  const col = i => (up[i] ? '#16a34a' : '#dc2626')
  // Supertrend: one line per side, joined at the flip so it does not look broken
  const stUp = bars.map(b => (b.st_dir === 1 ? b.st : null))
  const stDn = bars.map(b => (b.st_dir === -1 ? b.st : null))
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].st_dir && bars[i - 1].st_dir && bars[i].st_dir !== bars[i - 1].st_dir) {
      if (bars[i].st_dir === 1) stUp[i - 1] = bars[i - 1].st
      else stDn[i - 1] = bars[i - 1].st
    }
  }
  const data = {
    labels,
    datasets: [
      { type: 'bar', label: 'Range', data: bars.map(b => [b.l, b.h]), backgroundColor: bars.map((_, i) => col(i)), barPercentage: 0.12, categoryPercentage: 1, grouped: false, order: 3 },
      { type: 'bar', label: 'Body', data: bars.map(b => (Math.abs(b.c - b.o) < 0.5 ? [b.o - 0.5, b.o + 0.5] : [Math.min(b.o, b.c), Math.max(b.o, b.c)])),
        backgroundColor: bars.map((b, i) => (b.live ? (up[i] ? '#86efac' : '#fca5a5') : col(i))), barPercentage: 0.7, categoryPercentage: 1, grouped: false, order: 2 },
      { type: 'line', label: 'EMA 20', data: bars.map(b => b.ema20), borderColor: '#f59e0b', borderWidth: 1.4, pointRadius: 0, order: 1 },
      { type: 'line', label: 'Supertrend ▲', data: stUp, borderColor: '#16a34a', borderWidth: 1.4, borderDash: [4, 3], pointRadius: 0, order: 1 },
      { type: 'line', label: 'Supertrend ▼', data: stDn, borderColor: '#dc2626', borderWidth: 1.4, borderDash: [4, 3], pointRadius: 0, order: 1 },
    ],
  }
  const vals = bars.flatMap(b => [b.l, b.h, b.ema20, b.st]).filter(v => v != null)
  const lo = Math.min(...vals), hi = Math.max(...vals), pad = (hi - lo) * 0.06 || 10
  const options = {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        filter: c => c.dataset.label !== 'Range',
        callbacks: {
          title: items => { const b = bars[items[0].dataIndex]; return `${DAY(b.t)} ${b.t.slice(11, 16)}${b.live ? ' (forming)' : ''}` },
          label: c => {
            const b = bars[c.dataIndex]
            if (c.dataset.label === 'Body') return `O ${n0(b.o)}  H ${n0(b.h)}  L ${n0(b.l)}  C ${n0(b.c)}`
            return c.parsed.y == null ? null : `${c.dataset.label}: ${n0(c.parsed.y)}`
          },
        },
      },
    },
    scales: {
      x: {
        ticks: {
          autoSkip: false, maxRotation: 0, font: { size: 9 },
          // 15 min: the date at each session start; 5 min: every full hour
          callback: (_, i) => {
            const b = bars[i]
            if (!b) return ''
            const dayStart = i === 0 || b.t.slice(0, 10) !== bars[i - 1].t.slice(0, 10)
            if (name === '15m') return dayStart ? DAY(b.t) : ''
            return b.t.slice(14, 16) === '15' && Number(b.t.slice(11, 13)) % 2 === 1 ? b.t.slice(11, 16) : ''
          },
        },
        grid: { color: (c) => (c.index > 0 && bars[c.index] && bars[c.index].t.slice(0, 10) !== bars[c.index - 1]?.t.slice(0, 10) ? '#cbd5e1' : 'transparent') },
      },
      y: { position: 'right', beginAtZero: false, min: Math.floor(lo - pad), max: Math.ceil(hi + pad), ticks: { font: { size: 9 }, callback: v => n0(v) }, grid: { color: '#f1f5f9' } },
    },
  }
  return <div className="tr-chart"><Chart type="bar" data={data} options={options} /></div>
}

/** Mobile card: one index, with the 15 min chart */
export default function TrendCard({ index, spot }) {
  const d = useTrend(index, true)
  const [tf, setTf] = useState('5m')
  const t = d?.timeframes?.[tf]
  return (
    <div className="tr-card">
      <div className="tr-head">
        <Badge regime={d?.regime} />
        <span className="tr-src">{d?.source === 'broker' ? 'Angel candles' : d?.source || '—'}</span>
      </div>
      <div className="tr-text">{d?.text || 'Waiting for candles'}</div>
      <div className="tr-tfs">
        <TfLine name="15m" t={d?.timeframes?.['15m']} />
        <TfLine name="5m" t={d?.timeframes?.['5m']} />
      </div>
      <div className="tr-switch">
        {[['5m', '5 min · today'], ['15m', '15 min · 3 days']].map(([k, l]) => (
          <button key={k} className={tf === k ? 'on' : ''} onClick={() => setTf(k)}>{l}</button>
        ))}
      </div>
      <TrendChart tf={t && { ...t, name: tf }} spot={spot} />
      <div className="tr-legend"><i style={{ background: '#f59e0b' }} />EMA 20 <i style={{ background: '#16a34a' }} />Supertrend up <i style={{ background: '#dc2626' }} />down</div>
    </div>
  )
}
