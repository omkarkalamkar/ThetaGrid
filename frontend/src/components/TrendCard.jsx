import { useEffect, useState } from 'react'
import { Line } from 'react-chartjs-2'
import { Chart as ChartJS, LineElement, PointElement, LinearScale, CategoryScale, Tooltip, Filler } from 'chart.js'
import { API_URL } from '../api'

ChartJS.register(LineElement, PointElement, LinearScale, CategoryScale, Tooltip, Filler)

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
    const load = () => fetch(`${API_URL}/trend/${index}${series ? '?series=true' : ''}`)
      .then(r => r.json()).then(d => live && setData(d)).catch(() => {})
    load()
    const id = setInterval(load, 60000)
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

function TrendChart({ series }) {
  if (!series?.length) return null
  const labels = series.map(b => b.t.slice(11, 16))
  const stUp = series.map(b => (b.st_dir === 1 ? b.st : null))
  const stDn = series.map(b => (b.st_dir === -1 ? b.st : null))
  const data = {
    labels,
    datasets: [
      { label: 'Close', data: series.map(b => b.c), borderColor: '#0f172a', borderWidth: 1.5, pointRadius: 0, tension: 0.2 },
      { label: 'EMA 20', data: series.map(b => b.ema20), borderColor: '#f59e0b', borderWidth: 1.2, pointRadius: 0 },
      { label: 'Supertrend ▲', data: stUp, borderColor: '#16a34a', borderWidth: 1.2, pointRadius: 0, spanGaps: false },
      { label: 'Supertrend ▼', data: stDn, borderColor: '#dc2626', borderWidth: 1.2, pointRadius: 0, spanGaps: false },
    ],
  }
  const options = {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${n0(c.parsed.y)}` } } },
    scales: { x: { ticks: { maxTicksLimit: 6, font: { size: 9 } }, grid: { display: false } }, y: { ticks: { font: { size: 9 } } } },
  }
  return <div className="tr-chart"><Line data={data} options={options} /></div>
}

/** Mobile card: one index, with the 15 min chart */
export default function TrendCard({ index }) {
  const d = useTrend(index, true)
  const a = d?.timeframes?.['15m']
  return (
    <div className="tr-card">
      <div className="tr-head">
        <Badge regime={d?.regime} />
        <span className="tr-src">15 min · {d?.source || '—'}</span>
      </div>
      <div className="tr-text">{d?.text || 'Waiting for candles'}</div>
      <div className="tr-tfs">
        <TfLine name="15m" t={a} />
        <TfLine name="5m" t={d?.timeframes?.['5m']} />
      </div>
      <TrendChart series={a?.series} />
      <div className="tr-legend"><i style={{ background: '#0f172a' }} />Price <i style={{ background: '#f59e0b' }} />EMA 20 <i style={{ background: '#16a34a' }} />Supertrend</div>
    </div>
  )
}
