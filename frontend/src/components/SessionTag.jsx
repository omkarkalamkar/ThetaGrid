// Small pill shown on a chart that is displaying the previous session's data
export default function SessionTag({ date }) {
  if (!date) return null
  const label = new Date(`${date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
  return (
    <span title="Market closed: showing the last trading session" style={{
      fontSize: '9px', fontWeight: 700, color: '#64748b', background: '#f1f5f9',
      border: '1px solid #e2e8f0', borderRadius: '999px', padding: '1px 7px', marginLeft: '6px',
      textTransform: 'uppercase', letterSpacing: '0.4px', whiteSpace: 'nowrap',
    }}>Last session · {label}</span>
  )
}
