import { useEffect, useRef, useState } from 'react'

// Briefly tints its content green or red when `value` moves up or down, like a broker app tick.
export default function Flash({ value, children, className = '', as: Tag = 'span' }) {
  const prev = useRef(value)
  const [tick, setTick] = useState({ dir: '', n: 0 })
  useEffect(() => {
    const before = prev.current
    prev.current = value
    if (value == null || before == null || value === before) return
    setTick(t => ({ dir: value > before ? 'up' : 'down', n: t.n + 1 }))
  }, [value])
  // A new key restarts the CSS animation on every move
  return <Tag key={tick.n} className={`${className} ${tick.dir ? `flash-${tick.dir}` : ''}`}>{children}</Tag>
}
