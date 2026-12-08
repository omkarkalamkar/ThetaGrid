import { useState, useEffect, useRef } from 'react'
import { adminFetch } from '../api'

// Exit every open option position: shows the exact orders first, places them only on confirm.
const inr = (v) => `${v < 0 ? '-' : ''}₹${Math.round(Math.abs(v)).toLocaleString('en-IN')}`

export default function ExitAll({ onClose, onDone }) {
  const [plan, setPlan] = useState(null)
  const [step, setStep] = useState('loading') // loading, confirm, placing, done
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const ref = useRef(`exit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

  const load = async () => {
    setStep('loading')
    setError(null)
    try {
      setPlan(await adminFetch('/trade/exit-all'))
      setStep('confirm')
    } catch (e) {
      setError(e.message)
      setStep('confirm')
    }
  }
  useEffect(() => { load() }, [])

  const place = async () => {
    setStep('placing')
    setError(null)
    try {
      const r = await adminFetch('/trade/exit-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signature: plan.signature, client_ref: ref.current }),
      })
      setResult(r)
      setStep('done')
      onDone?.()
    } catch (e) {
      setError(e.message)
      setStep('confirm')
    }
  }

  const count = plan ? plan.groups.reduce((a, g) => a + g.legs.length, 0) : 0

  return (
    <div className="pb-sheet-backdrop" onClick={step === 'placing' ? undefined : onClose}>
      <div className="pb-sheet" onClick={e => e.stopPropagation()}>
        <div className="pb-sheet-head">
          <div>
            <div className="pb-sheet-title">Exit all positions</div>
            <div className="pb-sheet-sub">Market orders · open P&amp;L {plan ? inr(plan.open_pnl) : '—'}</div>
          </div>
          {step !== 'placing' && <button className="pb-x" onClick={onClose} aria-label="Close">×</button>}
        </div>

        {step === 'loading' && <div className="pb-sheet-body"><div className="pb-confirm-note">Reading positions…</div></div>}

        {(step === 'confirm' || step === 'placing') && (
          <div className="pb-sheet-body">
            {plan && count > 0 && (
              <>
                <div className="pb-confirm-note">Sold legs are bought back first; hedges are sold only after those fill, so nothing is left naked.</div>
                {plan.groups.map(g => (
                  <div key={`${g.index}${g.product}`}>
                    <div className="ex-group">{g.index} · {g.product}</div>
                    <ol className="pb-orders">
                      {[...g.legs].sort((x, y) => (x.action === y.action ? 0 : x.action === 'BUY' ? -1 : 1)).map(l => (
                        <li key={l.token}>
                          <span className={`pb-act ${l.action === 'SELL' ? 'sell' : 'buy'}`}>{l.action}</span>
                          <span className="pb-order-sym">{l.symbol}</span>
                          <span className="pb-order-qty">{l.qty} qty · ~{Number(l.ltp).toFixed(2)}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                ))}
              </>
            )}
            {plan && count === 0 && <div className="pb-msg info">No open option positions to exit.</div>}
            {plan?.skipped?.length > 0 && <div className="pb-msg warn">Not included (close these in the Angel app): {plan.skipped.join(', ')}</div>}
            {plan && !plan.market_open && <div className="pb-msg risk">Market is closed.</div>}
            {error && <div className="pb-msg risk">{error}</div>}
            <div className="pb-row">
              <button className="pb-secondary" disabled={step === 'placing'} onClick={error ? load : onClose}>{error ? 'Refresh' : 'Cancel'}</button>
              <button className="pb-primary danger" disabled={step === 'placing' || !plan || !count || !plan.market_open} onClick={place}>
                {step === 'placing' ? 'Exiting…' : `Exit all · ${count} orders`}
              </button>
            </div>
          </div>
        )}

        {step === 'done' && result && (
          <div className="pb-sheet-body">
            <div className={`pb-msg ${result.ok ? 'ok' : 'risk'}`}>{result.message}</div>
            {result.groups.filter(g => !g.ok).map(g => <div key={g.index + g.product} className="pb-msg warn">{g.index} {g.product}: {g.message}</div>)}
            <ol className="pb-orders">
              {result.orders.map((o, i) => (
                <li key={i}>
                  <span className={`pb-act ${o.action === 'SELL' ? 'sell' : 'buy'}`}>{o.action}</span>
                  <span className="pb-order-sym">{o.symbol}</span>
                  <span className="pb-order-qty" style={{ color: o.ok ? '#047857' : '#b91c1c' }}>
                    {o.ok ? `${o.status || 'placed'}${o.avg_price ? ` @ ${o.avg_price.toFixed(2)}` : ''}` : o.message}
                  </span>
                </li>
              ))}
            </ol>
            <button className="pb-primary" onClick={onClose}>Done</button>
          </div>
        )}
      </div>
    </div>
  )
}
