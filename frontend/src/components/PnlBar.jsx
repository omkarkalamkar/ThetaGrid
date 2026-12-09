import { formatSignedINR } from './Positions'

// Mobile: day P&L pinned above the tab bar on every screen. Tap to jump to positions.
export default function PnlBar({ feed, onOpen }) {
  if (!feed.ready) return null
  const v = feed.totalPnL
  return (
    <button className="m-pnlbar" onClick={onOpen}>
      <span className="m-pnlbar-label">Day P&amp;L</span>
      <span className={`m-pnlbar-val ${v > 0 ? 'up' : v < 0 ? 'down' : ''}`}>{formatSignedINR(v)}</span>
      <span className="m-pnlbar-open">{feed.openCount ? `${feed.openCount} open` : 'all closed'}</span>
    </button>
  )
}
