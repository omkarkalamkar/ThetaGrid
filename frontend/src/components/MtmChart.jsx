import { useEffect, useMemo, useState } from 'react'
import { Line } from 'react-chartjs-2'
import { Chart as ChartJS, CategoryScale, LinearScale, PointElement, LineElement, Tooltip, Filler } from 'chart.js'
import { adminFetch } from '../api'

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Tooltip, Filler)

const inr = (v) => `${v > 0 ? '+' : v < 0 ? '-' : ''}₹${Math.round(Math.abs(v)).toLocaleString('en-IN')}`
const UP = '#059669'
const DOWN = '#dc2626'

// Line of ₹ P&L over time: green above zero, red below
export function PnlCurve({ points, height = 110 }) {
  const vals = points.map(p => p.v)
  const data = {
    labels: points.map(p => p.t),
    datasets: [{
      data: vals,
      borderWidth: 2,
      pointRadius: 0,
      tension: 0.25,
      segment: { borderColor: (c) => ((c.p0.parsed.y + c.p1.parsed.y) / 2 >= 0 ? UP : DOWN) },
      fill: { target: { value: 0 }, above: 'rgba(5,150,105,0.10)', below: 'rgba(220,38,38,0.10)' },
    }],
  }
  const options = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: { legend: { display: false }, tooltip: { displayColors: false, callbacks: { label: (c) => inr(c.parsed.y) } } },
    scales: {
      x: { ticks: { maxTicksLimit: 6, font: { size: 10 }, color: '#94a3b8' }, grid: { display: false } },
      y: {
        ticks: { maxTicksLimit: 4, font: { size: 10 }, color: '#94a3b8', callback: (v) => (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(0)}k` : v) },
        grid: { color: (c) => (c.tick.value === 0 ? '#cbd5e1' : '#f1f5f9') },
      },
    },
  }
  return <div className="mtm-chart" style={{ height }}><Line data={data} options={options} /></div>
}

// Day MTM from the open: one point a minute from the server, plus the live figure at the end
export default function MtmChart({ live }) {
  const [hist, setHist] = useState(null)
  useEffect(() => {
    let alive = true
    const load = () => adminFetch('/pnl-history').then(d => { if (alive) setHist(d) }).catch(() => {})
    load()
    const id = setInterval(load, 60000)
    return () => { alive = false; clearInterval(id) }
  }, [])

  const istNow = new Date(Date.now() + 5.5 * 3600e3).toISOString()
  const todayIST = istNow.slice(0, 10)
  const isToday = hist?.day === todayIST
  // Resets at 09:15: before that the last session's curve, from then on only today's
  const opened = istNow.slice(11, 16) >= '09:15'
  const points = useMemo(() => {
    if (!isToday && opened) {
      return live != null && Number.isFinite(live) ? [{ t: '09:15', v: 0 }, { t: istNow.slice(11, 16), v: live }] : []
    }
    const pts = (hist?.points || []).map(([t, v]) => ({ t, v }))
    if (isToday && pts.length && pts[0].t > '09:15') pts.unshift({ t: '09:15', v: 0 }) // day P&L starts at 0
    if (isToday && live != null && Number.isFinite(live)) {
      const now = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(11, 16)
      if (now >= '09:15' && now <= '15:30') {
        if (pts.length && pts[pts.length - 1].t === now) pts[pts.length - 1] = { t: now, v: live }
        else pts.push({ t: now, v: live })
      }
    }
    return pts
  }, [hist, live, isToday, opened]) // eslint-disable-line react-hooks/exhaustive-deps

  if (points.length < 2) return null
  const vals = points.map(p => p.v)
  const hi = Math.max(...vals)
  const lo = Math.min(...vals)
  const hiAt = points[vals.indexOf(hi)].t
  const loAt = points[vals.indexOf(lo)].t
  return (
    <div className="mtm">
      <div className="mtm-head">
        <span>MTM {isToday || opened ? 'today' : hist?.day ? `· ${new Date(`${hist.day}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : ''}</span>
        <span className="mtm-hl">
          High <b className={hi >= 0 ? 'up' : 'down'}>{inr(hi)}</b> {hiAt} · Low <b className={lo >= 0 ? 'up' : 'down'}>{inr(lo)}</b> {loAt}
        </span>
      </div>
      <PnlCurve points={points} />
    </div>
  )
}
