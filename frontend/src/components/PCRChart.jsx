import { useMemo } from 'react'
import { Line } from 'react-chartjs-2'
import {
  Chart as ChartJS, CategoryScale, LinearScale, PointElement, LineElement, Tooltip, Legend,
} from 'chart.js'

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Tooltip, Legend)

const SERIES = [
  { key: 'NIFTY', color: '#2563eb' },
  { key: 'SENSEX', color: '#7c3aed' },
]

// Rising PCR = more put OI vs call OI (put writers active, supportive / bullish).
// Falling PCR = call writers gaining (resistive / bearish).
function Summary({ label, color, history, live }) {
  const first = history?.[0]?.pcr
  const current = live ?? history?.[history.length - 1]?.pcr
  if (current == null) {
    return <span style={{ fontSize: '11px', color: '#94a3b8' }}>{label} —</span>
  }
  const delta = first != null ? current - first : null
  const deltaColor = delta > 0 ? '#16a34a' : delta < 0 ? '#dc2626' : '#64748b'
  return (
    <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: '4px', fontFamily: 'var(--font-mono)' }}>
      <span style={{ fontSize: '10px', fontWeight: 700, color }}>{label}</span>
      <span style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a' }}>{current.toFixed(2)}</span>
      {delta != null && (
        <span style={{ fontSize: '10px', fontWeight: 700, color: deltaColor }} title="Change since first reading today">
          {delta > 0 ? '▲' : delta < 0 ? '▼' : '●'}{Math.abs(delta).toFixed(2)}
        </span>
      )}
    </span>
  )
}

export function PCRHeader({ history, marketData }) {
  return (
    <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
      {SERIES.map(s => (
        <Summary
          key={s.key}
          label={s.key}
          color={s.color}
          history={history[s.key]}
          live={marketData?.[s.key.toLowerCase()]?.pcr}
        />
      ))}
    </div>
  )
}

export default function PCRChart({ history, only }) {
  const series = only ? SERIES.filter(s => s.key === only) : SERIES
  const chartData = useMemo(() => {
    // Union of minutes across both indices so the lines share one time axis
    const minutes = [...new Set(
      series.flatMap(s => (history[s.key] || []).map(p => p.time.substring(0, 5)))
    )].sort()

    const datasets = series.map(s => {
      const byMinute = new Map((history[s.key] || []).map(p => [p.time.substring(0, 5), p]))
      return {
        label: s.key,
        data: minutes.map(m => byMinute.get(m)?.pcr ?? null),
        chgPcr: minutes.map(m => byMinute.get(m)?.chg_pcr ?? null),
        borderColor: s.color,
        backgroundColor: s.color,
        borderWidth: 1.5,
        tension: 0.1,
        pointRadius: 0,
        pointHitRadius: 8,
        pointHoverRadius: 4,
        spanGaps: true,
      }
    })

    datasets.push({
      label: 'PCR 1.0',
      data: minutes.map(() => 1),
      borderColor: 'rgba(100, 116, 139, 0.5)',
      borderDash: [4, 4],
      borderWidth: 1,
      pointRadius: 0,
      pointHitRadius: 0,
    })

    return { labels: minutes, datasets }
  }, [history, only]) // eslint-disable-line react-hooks/exhaustive-deps

  const options = useMemo(() => ({
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 200 },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: {
        display: !only,
        position: 'top',
        labels: {
          usePointStyle: true, boxWidth: 6, boxHeight: 6, padding: 8,
          font: { family: "'Inter', sans-serif", size: 9, weight: '600' },
          filter: (item) => item.text !== 'PCR 1.0',
        },
      },
      tooltip: {
        backgroundColor: 'rgba(15, 23, 42, 0.92)',
        padding: 7,
        cornerRadius: 4,
        filter: (item) => item.dataset.label !== 'PCR 1.0' && item.parsed.y != null,
        callbacks: {
          label: (ctx) => {
            const chg = ctx.dataset.chgPcr?.[ctx.dataIndex]
            return `${ctx.dataset.label}: ${ctx.parsed.y.toFixed(3)}` + (chg != null ? `  (Chg-OI PCR ${chg.toFixed(2)})` : '')
          },
        },
      },
    },
    scales: {
      x: {
        grid: { display: false },
        ticks: { color: '#64748b', font: { size: 9, weight: '600' }, maxTicksLimit: 6, maxRotation: 0, autoSkip: true },
        border: { color: '#cbd5e1' },
      },
      y: {
        grid: { color: 'rgba(0,0,0,0.04)' },
        ticks: { color: '#64748b', font: { size: 9 }, maxTicksLimit: 5, callback: (v) => Number(v).toFixed(2) },
        border: { display: false },
        grace: '5%',
      },
    },
  }), [only])

  const hasData = chartData.labels.length > 0
  return (
    <div style={{ height: '100%', width: '100%', position: 'relative', minHeight: 0 }}>
      {hasData ? (
        <Line data={chartData} options={options} />
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#94a3b8', fontSize: '12px', textAlign: 'center' }}>
          PCR history builds from 09:15 IST, one point per minute
        </div>
      )}
    </div>
  )
}
