import { useEffect, useState } from 'react'
import { API_URL } from '../api'

const COUNTRY = {
  IN: { label: 'IN', color: '#b45309', bg: '#fff7ed' },
  US: { label: 'US', color: '#1d4ed8', bg: '#eff6ff' },
  CN: { label: 'CN', color: '#b91c1c', bg: '#fef2f2' },
  EU: { label: 'EU', color: '#4338ca', bg: '#eef2ff' },
  UK: { label: 'UK', color: '#0f766e', bg: '#f0fdfa' },
  JP: { label: 'JP', color: '#be123c', bg: '#fff1f2' },
}

const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())

function dayLabel(iso) {
  const today = istToday()
  const d = new Date(`${iso}T00:00:00`)
  const t = new Date(`${today}T00:00:00`)
  const diff = Math.round((d - t) / 86400000)
  const pretty = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
  if (diff === 0) return { main: 'Today', sub: pretty }
  if (diff === 1) return { main: 'Tomorrow', sub: pretty }
  return { main: pretty, sub: '' }
}

// When an event lands relative to the Indian session, which is what matters to a seller
function timingNote(time) {
  if (!time) return null
  if (time >= '15:30' || time < '09:00') return { text: 'After market · gap risk', color: '#b45309' }
  if (time >= '09:15') return { text: 'During market', color: '#2563eb' }
  return null
}

function EventRow({ e }) {
  const c = COUNTRY[e.country] || { label: e.country, color: '#475569', bg: '#f1f5f9' }
  const holiday = e.impact === 'holiday'
  const note = holiday ? null : timingNote(e.time)
  return (
    <div className={`ev-row ${holiday ? 'holiday' : ''}`}>
      <div className="ev-time">{holiday ? 'All day' : e.time || '—'}</div>
      <div className="ev-body">
        <div className="ev-title">{e.title}</div>
        <div className="ev-meta">
          <span className="ev-chip" style={{ color: c.color, background: c.bg }}>{c.label}</span>
          {holiday && <span className="ev-tag holiday">Market closed</span>}
          {e.expected && <span className="ev-tag" title="Date from the standard release calendar; can shift">Expected</span>}
          {note && <span className="ev-note" style={{ color: note.color }}>{note.text}</span>}
        </div>
      </div>
    </div>
  )
}

export default function EventsPanel() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    let alive = true
    const load = () => fetch(`${API_URL}/events?days=7`)
      .then(r => r.json())
      .then(d => { if (alive) { setData(d); setError(false) } })
      .catch(() => { if (alive) setError(true) })
    load()
    const id = setInterval(load, 30 * 60 * 1000)
    return () => { alive = false; clearInterval(id) }
  }, [])

  if (!data) return <div className="ev-empty">{error ? 'Could not load events' : 'Loading events...'}</div>

  const byDay = new Map()
  for (const e of data.events || []) {
    if (!byDay.has(e.date)) byDay.set(e.date, [])
    byDay.get(e.date).push(e)
  }
  const updated = data.global_updated_at
    ? new Date(data.global_updated_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
    : null

  return (
    <div className="ev-list">
      {byDay.size === 0 && <div className="ev-empty">No major events in the next 7 days</div>}
      {[...byDay.entries()].map(([day, items]) => {
        const l = dayLabel(day)
        return (
          <div key={day} className="ev-day">
            <div className="ev-day-head">{l.main}{l.sub && <span>{l.sub}</span>}</div>
            {items.map((e, i) => <EventRow key={`${day}-${i}`} e={e} />)}
          </div>
        )
      })}
      <div className="ev-foot">
        Times in IST · Global: high-impact only{updated ? `, updated ${updated}` : ''} · India: standard release calendar
      </div>
    </div>
  )
}
